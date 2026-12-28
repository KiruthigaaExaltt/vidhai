import { receiptAccounts } from "../lib/receivableAccounts";
import { disbursementAccounts } from "../lib/payableAccounts";
import { AP_DOCUMENT_SOURCES, AP_ID_SOURCES, AR_DOCUMENT_SOURCES, AR_ID_SOURCES, customerPaymentJournalTargetsReceivable, referenceNamesDocument, rowForSource, sharedBillNumbers, vendorPaymentForJournal, vendorPaymentJournalTargetsBill, vendorPaymentTargetsBill } from "../lib/ledgerMatching";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Router } from "express";
import {
  accountsPayableTable,
  accountsReceivableTable,
  and,
  asc,
  chartOfAccountsTable,
  db,
  desc,
  eq,
  journalEntriesTable,
  journalLinesTable,
  partyLedgerEntriesTable,
  inventoryTable,
  purchaseInvoicesTable,
  salesInvoicesTable,
  salesInvoiceItemsTable,
  salesPaymentsTable,
  contactsTable,
  vendorPaymentsTable,
} from "@workspace/db";
import { paginateQuery, paginationMetadata, wantsPage } from "../lib/pagination";
import { isPurchaseInvoicePostable, postMatchedPurchaseInvoice } from "../lib/procurementAutomation";
import { effectivePermissions, getAuthUser } from "../lib/access";
import { normalizePermissionKey } from "../lib/permissionCatalog";
import { firstExistingPath, resolveUploadPath } from "../lib/uploadStorage";
import { entryCounterAccountId, GROUP_CLEARING_NAME, GROUP_CLEARING_ROLE, groupMovement, isTransactionGroup, prepareGroupInput, resolveTransactionGroup, STATEMENT_HEADS } from "../lib/accountGroups";
import { accountNameClash, accountNameKey, validateAccountRename } from "../lib/accountNames";
import { findNumberClash, invoiceNumberFor, nextInvoiceSequence, normalizeNumber } from "../lib/documentNumbers";
import { buildBulkJournalLines, buildSetOff, bulkTexts, mirrorLines, nextSequence, payableStatuses, receivableStatus, resolveAllocations, type BulkKind } from "../lib/bulkPayments";
import { ADVANCE_ADJUSTMENT_SOURCE, planAdvanceApplication, type AdvanceKind, type OpenAdvance } from "../lib/advanceApplications";
import { buildFinancialStatements } from "../lib/financialStatements";
import { buildDocumentReport, buildLineReport, parseTallyFilters, TALLY_REPORTS, tallyReportCsv, tallyReportXml, type TallyReport, type TallyReportKey } from "../lib/tallyReports";
import { addBankChargeLines, BANK_CHARGES_ROLE, bankCashExportRow, bankChargeAccounts, bankChargesLedger, chosenAccount, buildBankChargeJournalLines, TRANSACTION_FEES_NAME, TRANSACTION_FEES_ROLE, transactionFeeLines, paymentDetails, paymentMethods, paymentMoney, prepareBankCash } from "../lib/accountPayments";
const router = Router(),
  m = (v: any) => {
    const parsed = Number(v?.$numberDecimal ?? v?.toString?.() ?? v ?? 0);
    return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : 0;
  },
  day = () => new Date().toISOString().slice(0, 10);
const canonical = [
  ["1030", "Cash in Hand", "Asset"],
  ["1100", "Accounts Receivable", "Asset"],
  ["1200", "Credit Note", "Asset"],
  ["2100", "Accounts Payable", "Liability"],
  ["2200", "Debit Note", "Liability"],
  ["3000", "Capital", "Equity"],
  ["3100", "Owner Withdrawal", "Equity"],
  ["4100", "Sales Revenue", "Revenue"],
  ["5100", "Purchase Expense", "Expense"],
  ["5140", "Claim Expense", "Expense"],
  ["5150", "Bank Charges", "Expense"],
  ["5160", "Miscellaneous Expenses", "Expense"],
] as const;
const accountTypes = ["Asset", "Liability", "Equity", "Revenue", "Expense"] as const;
const gstSeedAccounts = [
  ["Input CGST", "Asset"],
  ["Input SGST", "Asset"],
  ["Input IGST", "Asset"],
  ["Output CGST", "Liability"],
  ["Output SGST", "Liability"],
  ["Output IGST", "Liability"],
] as const;
const systemAccountCodes = new Set<string>(canonical.map(([code]) => code));
const norm = (value: any) => String(value ?? "").replace(/[\uFEFF\u200B\u00A0]/g, " ").trim().replace(/[\u2013\u2014]/g, "-").replace(/\s+/g, " ").toLowerCase();
const systemAccountNames = new Set<string>([
  ...canonical.map(([, name]) => norm(name)),
  ...gstSeedAccounts.map(([name]) => norm(name)),
]);
const isSystemAccountRow = (account: any) =>
  systemAccountCodes.has(String(account?.accountCode || "")) || systemAccountNames.has(norm(account?.accountName)) || Boolean(account?.systemRole);
const padRef = (value: number) => String(value).padStart(6, "0");
const refNumber = (reference: any, prefix: string) => {
  const match = String(reference || "").match(new RegExp(`^${prefix}-(\\d+)$`, "i"));
  return match ? Number(match[1]) : 0;
};
async function nextReference(org: number, prefix: string) {
  const { bankCashTransactionsTable } = await accountTables();
  const [journals, receivables, payables, bankCash] = await Promise.all([
    db.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, org)),
    db.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.organizationId, org)),
    db.select().from(accountsPayableTable).where(eq(accountsPayableTable.organizationId, org)),
    db.select().from(bankCashTransactionsTable).where(eq(bankCashTransactionsTable.organizationId, org)),
  ]);
  const refs = [
    ...journals.map((row: any) => row.reference),
    ...receivables.flatMap((row: any) => [row.invoiceNumber, row.creditNoteNumber]),
    ...payables.map((row: any) => row.billNumber),
    ...bankCash.map((row: any) => row.reference),
  ];
  const next = Math.max(0, ...refs.map((reference) => refNumber(reference, prefix))) + 1;
  return `${prefix}-${padRef(next)}`;
}
type PartyDocumentKind = "invoice" | "credit-note" | "bill" | "debit-note";
// Every number a manual receivable (or payable) entry must not reuse: the
// other receivables (payables) and the sales (purchase) invoices.
async function documentNumbersInUse(org: number, side: "ar" | "ap", excludeEntryId?: number) {
  if (side === "ar") {
    const [receivables, invoices] = await Promise.all([
      db.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.organizationId, org)),
      db.select().from(salesInvoicesTable),
    ]);
    return [
      ...(receivables as any[]).filter((row) => Number(row.id) !== excludeEntryId).flatMap((row) => {
        const label = `${row.entryType === "Credit Note" ? "credit note" : "receivable invoice"} of ${row.clientName || "a customer"}`;
        return [{ number: row.invoiceNumber, label }, { number: row.creditNoteNumber, label }];
      }),
      ...(invoices as any[]).map((row) => ({ number: row.invoiceNumber, label: `sales invoice of ${row.clientName || "a customer"}` })),
    ];
  }
  const [payables, invoices] = await Promise.all([
    db.select().from(accountsPayableTable).where(eq(accountsPayableTable.organizationId, org)),
    db.select().from(purchaseInvoicesTable).where(eq(purchaseInvoicesTable.organizationId, org)),
  ]);
  return [
    ...(payables as any[]).filter((row) => Number(row.id) !== excludeEntryId).map((row) => ({ number: row.billNumber, label: `${row.entryType === "Debit Note" ? "debit note" : "bill"} of ${row.vendorName || "a vendor"}` })),
    ...(invoices as any[]).map((row) => ({ number: row.invoiceNumber, label: `purchase invoice of ${row.vendorName || "a vendor"}` })),
  ];
}
async function documentNumberClash(org: number, side: "ar" | "ap", number: unknown, excludeEntryId?: number) {
  const clash = findNumberClash(number, await documentNumbersInUse(org, side, excludeEntryId));
  return clash ? `${String(number).trim()} is already used by a ${clash.label}. Enter a different number.` : "";
}
// The number Add Invoice / Credit Note / Bill / Debit Note starts with.
async function nextDocumentNumber(org: number, kind: PartyDocumentKind) {
  if (kind === "invoice") {
    // Customer invoices continue the Sales series (see lib/documentNumbers).
    const [invoices, receivables] = await Promise.all([
      db.select().from(salesInvoicesTable),
      db.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.organizationId, org)),
    ]);
    const used = [...(invoices as any[]).map((row) => row.invoiceNumber), ...(receivables as any[]).map((row) => row.invoiceNumber)];
    return invoiceNumberFor(nextInvoiceSequence(used, invoices.length + 1));
  }
  return nextReference(org, kind === "credit-note" ? "CN" : kind === "debit-note" ? "DN" : "PAY");
}
// Per-request memo: one request (e.g. a ledger) asks for the contact list
// several times through different helpers; read the collection once.
const requestMemo = new AsyncLocalStorage<Map<string, Promise<any>>>();
function memoized<T>(key: string, load: () => Promise<T>): Promise<T> {
  const store = requestMemo.getStore();
  if (!store) return load();
  if (!store.has(key)) store.set(key, load().catch((error) => { store.delete(key); throw error; }));
  return store.get(key) as Promise<T>;
}
router.use(async (req: any, res, next): Promise<any> => {
  const user = await getAuthUser(req);
  if (!user) return res.status(401).json({ error: "Not authenticated" });
  req.acc = {
    user,
    org: Number(user.organizationId ?? 1),
    p: await effectivePermissions(user),
  };
  // Only reads share the memo; a write sees its own changes.
  if (req.method === "GET") requestMemo.run(new Map(), () => next());
  else next();
});
// Stored permissions are normalized (e.g. "...edit" is saved as "...update"),
// so normalize the requested key the same way before comparing.
const can = (r: any, k: string) =>
    r.acc.p.includes("*") || r.acc.p.includes(k) || r.acc.p.includes(normalizePermissionKey(k) ?? k),
  need = (r: any, s: any, k: string) =>
    can(r, k)
      ? true
      : (s.status(403).json({ error: `Missing permission: ${k}` }), false);
const accountSourceRegistry = {
  financeDashboard: ["chart_of_accounts", "journal_entries", "journal_lines", "accounts_payable", "accounts_receivable", "party_ledger_entries", "bank_cash_transactions", "sales_invoices", "purchase_invoices", "sales_payments", "vendor_payments", "inventory"],
  customerLedger: ["accounts_receivable", "party_ledger_entries", "journal_entries", "journal_lines", "sales_invoices", "sales_payments", "sales_returns"],
  vendorLedger: ["accounts_payable", "party_ledger_entries", "journal_entries", "journal_lines", "purchase_invoices", "vendor_payments", "purchase_returns"],
  chartOfAccounts: ["chart_of_accounts", "account_groups", "account_cost_centers", "journal_lines", "bank_cash_transactions"],
  accountsPayable: ["accounts_payable", "party_ledger_entries", "journal_entries", "journal_lines", "purchase_invoices", "vendor_payments", "purchase_returns"],
  accountsReceivable: ["accounts_receivable", "party_ledger_entries", "journal_entries", "journal_lines", "sales_invoices", "sales_payments", "sales_returns"],
  journalEntries: ["journal_entries", "journal_lines", "chart_of_accounts", "account_documents", "bank_cash_transactions", "accounts_receivable", "accounts_payable"],
  financialStatements: ["chart_of_accounts", "journal_entries", "journal_lines", "account_groups", "account_cost_centers", "bank_cash_transactions", "accounts_receivable", "accounts_payable", "sales_invoices", "purchase_invoices", "sales_payments", "vendor_payments"],
  tallyExport: ["chart_of_accounts", "account_groups", "account_cost_centers", "journal_entries", "journal_lines", "bank_cash_transactions", "accounts_receivable", "accounts_payable", "sales_invoices", "purchase_invoices", "sales_payments", "vendor_payments"],
};
const defaultTransactionTypes = [
  ["OPENING_BALANCE", "Opening Balance", "Credit", "Journal"],
  ["OWNER_CONTRIBUTION", "Owner Contribution", "Credit", "Receipt"],
  ["OWNER_WITHDRAWAL", "Owner Withdrawal", "Debit", "Payment"],
  ["BANK_DEPOSIT", "Bank Deposit", "Credit", "Receipt"],
  ["BANK_WITHDRAWAL", "Bank Withdrawal", "Debit", "Payment"],
  ["BANK_TRANSFER", "Bank Transfer", "Transfer", "Contra"],
  ["MISC_INCOME", "Miscellaneous Income", "Credit", "Receipt"],
  ["MISC_EXPENSE", "Miscellaneous Expense", "Debit", "Payment"],
  ["ADJUSTMENT", "Adjustment", "Either", "Journal"],
] as const;
const sanitizeFileName = (value: string) =>
  String(value || "document")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "document";
async function accountTables() {
  return import("@workspace/db");
}
async function ensureAccountMasters(org: number) {
  const { accountGroupsTable, accountTransactionTypesTable } = await accountTables();
  const groups = [
    ["Bank Accounts", "Current Assets", "Asset"],
    ["Cash-in-Hand", "Current Assets", "Asset"],
    ["Capital Account", "Equity", "Equity"],
    ["Direct Expenses", "Expense", "Expense"],
    ["Indirect Expenses", "Expense", "Expense"],
    ["Sales Accounts", "Revenue", "Revenue"],
    ["Purchase Accounts", "Expense", "Expense"],
  ];
  const existingGroups = await db.select().from(accountGroupsTable).where(eq(accountGroupsTable.organizationId, org));
  for (const [name, parentName, accountType] of groups)
    if (!existingGroups.some((row: any) => String(row.name).toLowerCase() === name.toLowerCase()))
      await db.insert(accountGroupsTable).values({ organizationId: org, name, parentName, tallyGroupName: name, accountType, isSystem: true, isActive: true });
  const existingTypes = await db.select().from(accountTransactionTypesTable).where(eq(accountTransactionTypesTable.organizationId, org));
  for (const [code, name, direction, tallyVoucherType] of defaultTransactionTypes)
    if (!existingTypes.some((row: any) => String(row.code).toUpperCase() === code))
      await db.insert(accountTransactionTypesTable).values({ organizationId: org, code, name, direction, tallyVoucherType, isSystem: true, isActive: true });
}
async function repointAccountReferences(from: any, to: any) {
  if (Number(from.id) === Number(to.id)) return;
  await db.update(journalLinesTable).set({ accountId: to.id, accountCode: to.accountCode, accountName: to.accountName }).where(eq(journalLinesTable.accountId, from.id));
  const { bankCashTransactionsTable } = await accountTables();
  await db.update(bankCashTransactionsTable).set({ bankCashAccountId: to.id }).where(eq(bankCashTransactionsTable.bankCashAccountId, from.id));
  await db.update(bankCashTransactionsTable).set({ transferToAccountId: to.id }).where(eq(bankCashTransactionsTable.transferToAccountId, from.id));
  await db.update(bankCashTransactionsTable).set({ counterAccountId: to.id }).where(eq(bankCashTransactionsTable.counterAccountId, from.id));
  await db.delete(chartOfAccountsTable).where(eq(chartOfAccountsTable.id, from.id));
}
async function consolidateDuplicateAccounts(org: number, rows: any[]) {
  const choose = (items: any[]) =>
    [...items].sort((left, right) => {
      const leftSystem = isSystemAccountRow(left) ? 0 : 1;
      const rightSystem = isSystemAccountRow(right) ? 0 : 1;
      const leftTouched = m(left.currentBalance) !== 0 || m(left.openingBalance) !== 0 ? 0 : 1;
      const rightTouched = m(right.currentBalance) !== 0 || m(right.openingBalance) !== 0 ? 0 : 1;
      return leftSystem - rightSystem || leftTouched - rightTouched || Number(left.id) - Number(right.id);
    })[0];
  for (const key of ["accountCode", "accountName"] as const) {
    const groups = new Map<string, any[]>();
    for (const row of rows) {
      const normalized = norm(row[key]);
      if (!normalized) continue;
      groups.set(normalized, [...(groups.get(normalized) || []), row]);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const canonicalAccount = choose(group);
      for (const duplicate of group) await repointAccountReferences(duplicate, canonicalAccount);
    }
    rows = await db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, org));
  }
}
// Ids of accounts that have any posting or are named on an entry.
async function usedAccountIds(org: number) {
  const { bankCashTransactionsTable } = await accountTables();
  const [lines, bankRows, payableRows, receivableRows] = await Promise.all([
    db.select().from(journalLinesTable).where(eq(journalLinesTable.organizationId, org)),
    db.select().from(bankCashTransactionsTable).where(eq(bankCashTransactionsTable.organizationId, org)),
    db.select().from(accountsPayableTable).where(eq(accountsPayableTable.organizationId, org)),
    db.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.organizationId, org)),
  ]);
  const used = new Set<number>();
  const add = (value: unknown) => { if (value !== null && value !== undefined && Number(value)) used.add(Number(value)); };
  for (const line of lines as any[]) add(line.accountId);
  for (const row of bankRows as any[]) { add(row.bankCashAccountId); add(row.transferToAccountId); add(row.counterAccountId); }
  for (const row of [...(payableRows as any[]), ...(receivableRows as any[])]) add(row.coaAccountId);
  return used;
}
async function accountHasTransactions(org: number, accountId: number) {
  const journalRefs = await db.select().from(journalLinesTable).where(and(eq(journalLinesTable.organizationId, org), eq(journalLinesTable.accountId, accountId)));
  if (journalRefs.length) return true;
  const { bankCashTransactionsTable } = await accountTables();
  const [bankRows, payableRows, receivableRows] = await Promise.all([
    db.select().from(bankCashTransactionsTable).where(eq(bankCashTransactionsTable.organizationId, org)),
    db.select().from(accountsPayableTable).where(eq(accountsPayableTable.organizationId, org)),
    db.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.organizationId, org)),
  ]);
  return (bankRows as any[]).some((row) => [row.bankCashAccountId, row.transferToAccountId, row.counterAccountId].some((value) => Number(value) === accountId)) ||
    (payableRows as any[]).some((row) => Number(row.coaAccountId) === accountId) ||
    (receivableRows as any[]).some((row) => Number(row.coaAccountId) === accountId);
}
function accountInput(body: any, existing: any[] = [], currentId?: number) {
  const accountCode = String(body.accountCode || "").trim();
  const accountName = String(body.accountName || "").trim().replace(/\s+/g, " ");
  const accountType = String(body.accountType || "").trim();
  if (!accountCode || !accountName) throw new Error("Account code and account name are required");
  if (!accountTypes.includes(accountType as any)) throw new Error("Account type must be Asset, Liability, Equity, Revenue or Expense");
  const duplicateCode = existing.find((account: any) => Number(account.id) !== Number(currentId) && norm(account.accountCode) === norm(accountCode));
  if (duplicateCode) throw new Error(`Account code already exists: ${duplicateCode.accountCode}`);
  // Case, spacing and punctuation are ignored: "Cash-Annur" clashes with "cash annur".
  const duplicateName = accountNameClash(accountName, existing, currentId);
  if (duplicateName) throw new Error(`Account name already exists: ${duplicateName.accountName}`);
  const isBankCash = body.isBankCash === true || String(body.isBankCash).toLowerCase() === "true";
  return { accountCode, accountName, accountType, normalizedAccountCode: norm(accountCode), normalizedAccountName: norm(accountName), isBankCash };
}
async function saveAccountDocument(org: number, userId: number, sourceType: string, sourceId: number, data: any, journalEntryId?: number) {
  if (!data?.content || typeof data.content !== "string") return null;
  const match = data.content.match(/^data:([\w/+.-]+);base64,(.+)$/s);
  if (!match) throw new Error("Invalid account document upload");
  const allowed = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp", "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]);
  const mimeType = match[1];
  if (!allowed.has(mimeType)) throw new Error("Unsupported account document type");
  const buffer = Buffer.from(match[2], "base64");
  if (buffer.length > 10 * 1024 * 1024) throw new Error("Account document must not exceed 10 MB");
  const ext = mimeType.includes("pdf") ? "pdf" : mimeType.includes("png") ? "png" : mimeType.includes("webp") ? "webp" : mimeType.includes("spreadsheet") ? "xlsx" : mimeType.includes("excel") ? "xls" : "jpg";
  const directory = resolveUploadPath("accounts", sanitizeFileName(sourceType));
  await mkdir(directory, { recursive: true });
  const fileName = `${Date.now()}-${randomUUID()}-${sanitizeFileName(data.name || "document")}.${ext}`;
  await writeFile(path.join(directory, fileName), buffer);
  const { accountDocumentsTable } = await accountTables();
  const [row] = await db.insert(accountDocumentsTable).values({
    organizationId: org, sourceType, sourceId, journalEntryId: journalEntryId ?? null,
    fileName, originalName: data.name || fileName, mimeType, size: buffer.length,
    url: `/api/accounts/files/${sourceType}/${fileName}`, uploadedByUserId: userId,
  }).returning();
  return row;
}
async function documentsFor(sourceType: string, sourceIds: number[]) {
  if (!sourceIds.length) return new Map<number, any[]>();
  const { accountDocumentsTable } = await accountTables();
  const rows = await db.select().from(accountDocumentsTable);
  const map = new Map<number, any[]>();
  for (const row of rows as any[]) {
    if (row.sourceType !== sourceType || !sourceIds.includes(Number(row.sourceId))) continue;
    const list = map.get(Number(row.sourceId)) || [];
    list.push(row);
    map.set(Number(row.sourceId), list);
  }
  return map;
}
function tallyDate(value: any) {
  return String(value || day()).slice(0, 10).replace(/-/g, "");
}
function xml(value: any) {
  return String(value ?? "").replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c] || c);
}
function csv(value: any) {
  const text = String(value ?? "");
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
function downloadName(ext: string) {
  return `tally-export-${day()}.${ext}`;
}
function itemTaxAmount(line: any, key: "cgst" | "sgst" | "igst") {
  const quantity = m(line.quantity ?? line.qty ?? line.receivedQty ?? 0);
  const rate = m(line.rate ?? line.unitPrice ?? line.price ?? 0);
  const discountPercent = m(line.discountPercent ?? line.discount ?? 0);
  const taxable = Math.max(0, quantity * rate * (1 - discountPercent / 100));
  const amount = m(line[`${key}Amount`] ?? line[`${key}Value`] ?? line[`${key}Tax`] ?? 0);
  if (amount > 0) return amount;
  const percent = m(line[`${key}Percent`] ?? line[`${key}Pct`] ?? line[key] ?? 0);
  return m(taxable * percent / 100);
}
function purchaseInvoiceTaxAmount(invoice: any, key: "cgst" | "sgst" | "igst") {
  const items = Array.isArray(invoice.lineItems) ? invoice.lineItems : [];
  const fromItems = items.reduce((sum: number, line: any) => sum + itemTaxAmount(line, key), 0);
  return m(fromItems || invoice[`${key}Amount`] || invoice[`${key}Total`] || invoice[`${key}Value`] || 0);
}
function historySource(sourceType: any) {
  const value = String(sourceType || "").toLowerCase();
  if (value.startsWith("manual ar") || value.includes("ar receipt") || value.includes("ar payment")) return "Receivables";
  if (value.startsWith("manual ap") || value.includes("ap payment")) return "Payables";
  if (value.includes("credit note")) return "Credit Note";
  if (value.includes("debit note")) return "Debit Note";
  if (value.includes("payable") || value.includes("purchase") || value.includes("vendor")) return "Payables";
  if (value.includes("receivable") || value.includes("sales") || value.includes("customer")) return "Receivables";
  return "Manual";
}
// Shows the Bank & Cash group on each history line that came from one.
async function attachGroupNames(org: number, accounts: any[]) {
  const { bankCashTransactionsTable } = await accountTables();
  const [bankRows, groups] = await Promise.all([
    db.select().from(bankCashTransactionsTable).where(eq(bankCashTransactionsTable.organizationId, org)),
    transactionGroups(org),
  ]);
  const groupName = new Map(groups.map((group: any) => [Number(group.id), String(group.name)]));
  const byEntry = new Map((bankRows as any[]).filter((row) => row.groupId).map((row) => [Number(row.id), groupName.get(Number(row.groupId)) || ""]));
  for (const account of accounts)
    for (const line of account.lines || []) {
      const entryId = Number(line.metadata?.bankCashTransactionId || 0);
      if (entryId && String(line.sourceType || "").startsWith("Bank Cash Transaction")) line.groupName = byEntry.get(entryId) || "";
    }
}
function decorateHistoryLines(accounts: any[], receivables: any[], payables: any[], salesPayments: any[] = [], vendorPayments: any[] = [], clients: any[] = []) {
  const arById = new Map(receivables.map((row: any) => [Number(row.id), row]));
  const apById = new Map(payables.map((row: any) => [Number(row.id), row]));
  const sharedBills = sharedBillNumbers(payables);
  const findAr = (line: any) =>
    (line.metadata?.arId ? arById.get(Number(line.metadata.arId)) : undefined) ||
    receivables.find((row: any) => Boolean(line.reference) && (
      norm(row.invoiceNumber) === norm(line.reference) ||
      norm(row.creditNoteNumber) === norm(line.reference) ||
      referenceNamesDocument(line.reference, row.invoiceNumber)
    )) ||
    // sourceId is an AR id only for some source types (see ledgerMatching).
    rowForSource(line, receivables, AR_ID_SOURCES, AR_DOCUMENT_SOURCES);
  const findAp = (line: any) =>
    (line.metadata?.apId ? apById.get(Number(line.metadata.apId)) : undefined) ||
    payables.find((row: any) => Boolean(line.reference) && (
      norm(row.billNumber) === norm(line.reference) ||
      norm(row.debitNoteNumber) === norm(line.reference) ||
      referenceNamesDocument(line.reference, row.billNumber)
    )) ||
    rowForSource(line, payables, AP_ID_SOURCES, AP_DOCUMENT_SOURCES);
  // A line that names its party (bulk payments, advances, set-offs) keeps it.
  const namedParty = (metadata: any, kind: "vendor" | "client") => {
    const contact = clients.find((row: any) => Number(row.id) === Number(kind === "vendor" ? metadata.vendorId : metadata.clientId));
    return contact ? (kind === "vendor" ? { vendorId: contact.id, vendorName: contact.name } : { clientId: contact.id, clientName: contact.name }) : undefined;
  };
  for (const account of accounts as any[]) {
    for (const line of account.lines || []) {
      const source = historySource(line.sourceType);
      const metadata = line.metadata || {};
      let party: any;
      if (line.sourceType === "Bank Cash Transaction") {
        line.creditContactId = metadata.creditContactId ?? null;
        line.debitContactId = metadata.debitContactId ?? null;
        line.creditContactName = metadata.creditContactName || clients.find((row: any) => Number(row.id) === Number(metadata.creditContactId))?.name || "";
        line.debitContactName = metadata.debitContactName || clients.find((row: any) => Number(row.id) === Number(metadata.debitContactId))?.name || "";
        const contactId = metadata.creditContactId || metadata.debitContactId || metadata.clientId;
        const client = clients.find((row: any) => Number(row.id) === Number(contactId));
        party = client ? { clientId: client.id, clientName: client.name } : undefined;
      } else if (line.sourceType === "Manual AR Receipt") {
        party = arById.get(Number(metadata.arId));
      } else if (line.sourceType === "Customer Payment") {
        if (String(line.reference).startsWith("AUTO:AR:PAYMENT:")) party = arById.get(Number(line.sourceId));
        else {
          const payment = salesPayments.find((row: any) => Number(row.journalEntryId) === Number(line.journalEntryId));
          party = payment && receivables.find((row: any) => row.sourceType === "Sales Invoice" && Number(row.sourceId) === Number(payment.invoiceId));
          if (payment) { line.paymentMethod = payment.paymentMethod || ""; line.notes = payment.notes || ""; line.referenceId = payment.reference || party?.invoiceNumber || ""; }
        }
      } else if (source === "Payables" || source === "Debit Note") {
        const payment = vendorPayments.find((row: any) => Number(row.journalEntryId) === Number(line.journalEntryId)) || vendorPaymentForJournal(line, vendorPayments);
        party = payment
          ? payables.find((row: any) => vendorPaymentTargetsBill(payment, row, sharedBills)) || { vendorName: payment.vendorName }
          : (metadata.apId && findAp(line)) || namedParty(metadata, "vendor") || findAp(line);
        if (payment) { line.paymentMethod = payment.paymentMode || ""; line.notes = payment.notes || ""; line.referenceId = payment.invoiceReference || payment.transactionReference || ""; }
      } else if (source === "Receivables" || source === "Credit Note") party = (metadata.arId && findAr(line)) || namedParty(metadata, "client") || findAr(line);
      line.source = source;
      line.partyName = party?.vendorName || party?.clientName || metadata.vendorName || metadata.clientName || "N/A";
      if (line.sourceType === "Bank Cash Transaction" && metadata.mode === "Transfer") {
        line.partyName = [line.creditContactName && `Credit: ${line.creditContactName}`, line.debitContactName && `Debit: ${line.debitContactName}`].filter(Boolean).join("; ") || line.partyName;
      }
      line.partyId = party?.vendorId || party?.clientId || metadata.vendorId || metadata.clientId || "N/A";
      const docRefFromLine = typeof line.reference === "string" && line.reference.includes(" (AUTO:")
        ? line.reference.split(" (AUTO:")[0]
        : "";
      line.referenceId = metadata.documentReference || docRefFromLine || line.referenceId || line.reference || "";
      line.paymentMethod = metadata.paymentMethod || line.paymentMethod || "";
      line.notes = metadata.notes ?? line.notes ?? "";
      line.accountName = account.accountName;
      line.paymentDate = String(metadata.paymentDate || line.paymentDate || line.entryDate || "").slice(0, 10);
      line.fromAccountName = metadata.fromAccountName || line.fromAccountName || "";
      line.toAccountName = metadata.toAccountName || line.toAccountName || "";
    }
  }
}
async function coa(org: number) {
  let rows = await db
    .select()
    .from(chartOfAccountsTable)
    .where(eq(chartOfAccountsTable.organizationId, org));
  for (const [accountCode, accountName, accountType] of canonical) {
    const codeMatch = rows.find((x: any) => norm(x.accountCode) === norm(accountCode));
    const nameMatch = rows.find((x: any) => norm(x.accountName) === norm(accountName));
    // Merge a legacy duplicate only while the coded account still carries the
    // built-in name; once the user has renamed it (e.g. "Cash in Hand" ->
    // "Cash Annur") another account with the old name is a different ledger.
    if (codeMatch && nameMatch && Number(codeMatch.id) !== Number(nameMatch.id) && norm(codeMatch.accountName) === norm(accountName)) {
      await repointAccountReferences(nameMatch, codeMatch);
      rows = await db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, org));
    }
    const byCode = rows.find((x: any) => norm(x.accountCode) === norm(accountCode));
    const existing = byCode || rows.find((x: any) => norm(x.accountName) === norm(accountName));
    if (existing) {
      // System accounts are found by code; a name the user gave is kept.
      const keptName = byCode ? String(existing.accountName || accountName) : accountName;
      const patch: any = { accountCode, accountName: keptName, accountType, normalizedAccountCode: norm(accountCode), normalizedAccountName: norm(keptName), tallyLedgerName: existing.tallyLedgerName || keptName, isActive: existing.isActive !== false };
      await db.update(chartOfAccountsTable).set(patch).where(eq(chartOfAccountsTable.id, existing.id));
      continue;
    }
    const [created] = await db.insert(chartOfAccountsTable).values({
      organizationId: org,
      accountCode,
      accountName,
      accountType,
      normalizedAccountCode: norm(accountCode),
      normalizedAccountName: norm(accountName),
      currentBalance: 0,
      groupName: accountType,
      tallyLedgerName: accountName,
      tallyGroupName: accountType,
      isActive: true,
    }).returning();
    rows.push(created as any);
  }
  const usedCodes = new Set((rows as any[]).map((row) => String(row.accountCode)));
  const nextAccountCode = (accountType: string) => {
    const bases: Record<string, number> = { Asset: 1000, Liability: 2000, Equity: 3000, Revenue: 4000, Expense: 5000 };
    const used = (rows as any[])
      .filter((row) => String(row.accountType) === accountType)
      .map((row) => Number.parseInt(String(row.accountCode), 10))
      .filter(Number.isFinite);
    let code = Math.max(bases[accountType] || 9000, ...used) + 10;
    while (usedCodes.has(String(code))) code += 10;
    usedCodes.add(String(code));
    return String(code);
  };
  for (const [accountName, accountType] of gstSeedAccounts) {
    const existing = (rows as any[]).find((row) => norm(row.accountName) === norm(accountName));
    if (existing) {
      if (existing.accountType !== accountType)
        await db.update(chartOfAccountsTable).set({ accountType, groupName: accountType, tallyGroupName: accountType } as any).where(eq(chartOfAccountsTable.id, existing.id));
      continue;
    }
    const accountCode = nextAccountCode(accountType);
    try {
      const [created] = await db.insert(chartOfAccountsTable).values({
        organizationId: org,
        accountCode,
        accountName,
        accountType,
        normalizedAccountCode: norm(accountCode),
        normalizedAccountName: norm(accountName),
        currentBalance: 0,
        groupName: accountType,
        tallyLedgerName: accountName,
        tallyGroupName: accountType,
        isActive: true,
      }).returning();
      rows.push(created as any);
    } catch (error: any) {
      rows = await db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, org));
      if (!(rows as any[]).some((row) => norm(row.accountName) === norm(accountName))) throw error;
    }
  }
  // The system "Transaction Fees" expense ledger: every transaction fee is
  // debited to it. Found by its role (so a rename keeps working); an existing
  // expense account already named "Transaction Fees" is adopted.
  if (!(rows as any[]).some((row) => row.systemRole === TRANSACTION_FEES_ROLE)) {
    const named = (rows as any[]).find((row) => accountNameKey(row.accountName) === accountNameKey(TRANSACTION_FEES_NAME));
    if (named && named.accountType === "Expense" && !named.systemRole) {
      await db.update(chartOfAccountsTable).set({ systemRole: TRANSACTION_FEES_ROLE } as any).where(eq(chartOfAccountsTable.id, named.id));
    } else {
      let name = TRANSACTION_FEES_NAME;
      for (let n = 2; (rows as any[]).some((row) => accountNameKey(row.accountName) === accountNameKey(name)); n++) name = `${TRANSACTION_FEES_NAME} ${n}`;
      const accountCode = nextAccountCode("Expense");
      try {
        const [created] = await db.insert(chartOfAccountsTable).values({
          organizationId: org, accountCode, accountName: name, accountType: "Expense",
          normalizedAccountCode: norm(accountCode), normalizedAccountName: norm(name),
          currentBalance: 0, openingBalance: 0, groupName: "Expense", tallyLedgerName: name, tallyGroupName: "Indirect Expenses",
          systemRole: TRANSACTION_FEES_ROLE, isActive: true,
          description: "System ledger: transaction fees on payments, paid from the payment's bank/cash account.",
        } as any).returning();
        rows.push(created as any);
      } catch (error: any) {
        // A concurrent request created it first.
        rows = await db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, org));
        if (!(rows as any[]).some((row) => row.systemRole === TRANSACTION_FEES_ROLE)) throw error;
      }
    }
  }
  await consolidateDuplicateAccounts(org, rows);
  rows = await db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, org));
  for (const account of rows as any[]) {
    await db
      .update(chartOfAccountsTable)
      .set({ normalizedAccountCode: norm(account.accountCode), normalizedAccountName: norm(account.accountName) } as any)
      .where(eq(chartOfAccountsTable.id, Number(account.id)));
  }
  try {
    const { syncTableCustomIndexes } = await accountTables();
    await syncTableCustomIndexes(chartOfAccountsTable, [
      { key: { organizationId: 1, normalizedAccountCode: 1 }, name: "chart_of_accounts_org_normalized_code_unique", unique: true },
      { key: { organizationId: 1, normalizedAccountName: 1 }, name: "chart_of_accounts_org_normalized_name_unique", unique: true },
    ]);
  } catch (error: any) {
    // Ignore index creation errors to prevent blocking financial calculations
  }
  rows = await db
    .select()
    .from(chartOfAccountsTable)
    .where(eq(chartOfAccountsTable.organizationId, org))
    .orderBy(asc(chartOfAccountsTable.accountCode));
  const lines = await db
    .select()
    .from(journalLinesTable)
    .where(eq(journalLinesTable.organizationId, org));
  const entries = await db
    .select()
    .from(journalEntriesTable)
    .where(eq(journalEntriesTable.organizationId, org));

  const entriesById = new Map((entries as any[]).map((e: any) => [Number(e.id), e]));
  // A deleted document keeps its journal plus a mirror reversal dated on the
  // delete date (audit trail, Journal Entries list). In account history the
  // pair is left out: otherwise a period ending before the delete date (and
  // its export) still carries the deleted amount in its closing balance.
  // Only complete pairs are hidden, so the history still sums to the balance.
  const voidedEntryIds = new Set<number>();
  for (const e of entries as any[]) {
    const reversal = e.reversedByEntryId ? entriesById.get(Number(e.reversedByEntryId)) : undefined;
    if (reversal && Number(reversal.reversalOfEntryId) === Number(e.id)) {
      voidedEntryIds.add(Number(e.id));
      voidedEntryIds.add(Number(reversal.id));
    }
  }

  for (const a of rows as any[]) {
    const accountLines = lines.filter((l: any) => String(l.accountId ?? "") === String(a.id));
    const netDebit = accountLines.reduce((s: number, l: any) => s + Number(l.debit || 0) - Number(l.credit || 0), 0);
    const b = m(Number(a.openingBalance || 0) + netDebit);
    if (m(a.currentBalance) !== b) {
      await db.update(chartOfAccountsTable).set({ currentBalance: b } as any).where(eq(chartOfAccountsTable.id, a.id));
    }
    a.currentBalance = String(b);

    const historyLines = accountLines
      .filter((l: any) => !voidedEntryIds.has(Number(l.journalEntryId)))
      .map((l: any) => {
        const entry = entriesById.get(Number(l.journalEntryId));
        // Lines of a bulk receipt/payment carry the document they settle.
        const lineMeta = l.metadata && typeof l.metadata === "object" ? l.metadata : {};
        return {
          id: l.id,
          journalEntryId: l.journalEntryId,
          entryDate: entry?.entryDate || "",
          reference: lineMeta.documentReference || entry?.reference || l.memo || "",
          description: entry?.description || l.memo || "",
          sourceType: entry?.sourceType || "",
          sourceId: entry?.sourceId || "",
          metadata: { ...(entry?.metadata || {}), ...lineMeta },
          reversed: Boolean(entry?.reversedByEntryId),
          reversal: Boolean(entry?.reversalOfEntryId),
          bulkPaymentId: (entry?.metadata as any)?.bulkPaymentId ?? null,
          notes: l.memo || "",
          debit: Number(l.debit || 0),
          credit: Number(l.credit || 0),
          runningBalance: 0,
        };
      })
      .sort((x: any, y: any) => String(x.entryDate).localeCompare(String(y.entryDate)) || Number(x.id) - Number(y.id));

    let running = m(a.openingBalance || 0);
    for (const h of historyLines) {
      const lineNet = h.debit - h.credit;
      running = m(running + lineNet);
      h.runningBalance = running;
    }
    a.lines = historyLines;
    a.receivablePaymentEvents = historyLines.filter((line: any) => line.sourceType === "Manual AR Receipt" || line.sourceType === "Customer Payment" || line.sourceType === BULK_SOURCE.customer);
    a.payablePaymentEvents = historyLines.filter((line: any) => line.sourceType === "Manual AP Payment" || line.sourceType === "Vendor Payment" || line.sourceType === BULK_SOURCE.vendor);
  }

  const [receivableRows, payableRows, salesPaymentRows, vendorPaymentRows, salesInvoiceItemRows, purchaseInvoiceRows, partyLedgerRows] = await Promise.all([
    db.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.organizationId, org)),
    db.select().from(accountsPayableTable).where(eq(accountsPayableTable.organizationId, org)),
    db.select().from(salesPaymentsTable),
    db.select().from(vendorPaymentsTable).where(eq(vendorPaymentsTable.organizationId, org)),
    db.select().from(salesInvoiceItemsTable),
    db.select().from(purchaseInvoicesTable).where(eq(purchaseInvoicesTable.organizationId, org)),
    db.select().from(partyLedgerEntriesTable).where(eq(partyLedgerEntriesTable.organizationId, org)),
  ]);
  // Opening advances post no journal (Tally style): they appear on the
  // receivable/payable account as derived opening lines. Legacy ones still
  // carrying a live Capital journal already have their journal line.
  const liveJournalIds = new Set((entries as any[]).filter((entry: any) => !entry.reversedByEntryId).map((entry: any) => Number(entry.id)));
  const openingAdvanceLines = (partyType: "customer" | "vendor") =>
    (partyLedgerRows as any[])
      .filter((row) => String(row.partyType || "").toLowerCase() === partyType && row.entryType === "Opening Advance" && m(row.amount) > 0)
      .filter((row) => !row.journalEntryId || !liveJournalIds.has(Number(row.journalEntryId)))
      .map((row) => ({
        id: `${partyType === "customer" ? "ar" : "ap"}-open-adv-${row.id}`,
        journalEntryId: null,
        entryDate: row.entryDate,
        reference: row.reference,
        description: `Opening advance - ${(partyType === "customer" ? row.clientName : row.vendorName) || ""}`,
        sourceType: "Opening Advance",
        sourceId: row.id,
        opening: true,
        metadata: { clientId: row.clientId, vendorId: row.vendorId, clientName: row.clientName, vendorName: row.vendorName, documentReference: row.reference, notes: row.notes || "" },
        notes: row.notes || "",
        // A customer advance is a credit on the receivable; a vendor advance a debit on the payable.
        debit: partyType === "vendor" ? m(row.amount) : 0,
        credit: partyType === "customer" ? m(row.amount) : 0,
      }));
  const resetAccount = async (code: string, balance: number, derivedLines: any[]) => {
    const account = (rows as any[]).find((row: any) => String(row.accountCode) === code);
    if (!account) return;
    // Balances are debit positive (credit balances negative) like every other
    // account; `balance` arrives on the account's normal side.
    const isCreditNormal = ["Revenue", "Liability", "Equity"].includes(String(account.accountType));
    let running = m(account.openingBalance || 0);
    const currentBalance = m(Number(account.openingBalance || 0) + (isCreditNormal ? -balance : balance));
    account.currentBalance = String(currentBalance);
    await db.update(chartOfAccountsTable).set({ currentBalance } as any).where(eq(chartOfAccountsTable.id, account.id));
    account.lines = derivedLines
      .filter((line) => m(line.debit) > 0 || m(line.credit) > 0)
      .sort((left, right) => {
        const leftDate = String(left.metadata?.paymentDate || left.paymentDate || left.entryDate || "").slice(0, 10);
        const rightDate = String(right.metadata?.paymentDate || right.paymentDate || right.entryDate || "").slice(0, 10);
        const dateCompare = leftDate.localeCompare(rightDate);
        if (dateCompare !== 0) return dateCompare;
        if (isCreditNormal) {
          const leftCredit = m(left.credit) > 0 ? 1 : 0;
          const rightCredit = m(right.credit) > 0 ? 1 : 0;
          if (leftCredit !== rightCredit) return rightCredit - leftCredit;
        } else {
          const leftDebit = m(left.debit) > 0 ? 1 : 0;
          const rightDebit = m(right.debit) > 0 ? 1 : 0;
          if (leftDebit !== rightDebit) return rightDebit - leftDebit;
        }
        return String(left.reference || "").localeCompare(String(right.reference || "")) || Number(left.id || 0) - Number(right.id || 0);
      })
      .map((line, index) => {
        running = m(running + m(line.debit) - m(line.credit));
        return { id: line.id || `derived-${code}-${index}`, journalEntryId: line.journalEntryId ?? null, ...line, runningBalance: running };
      });
  };
  const invoices = (receivableRows as any[]).filter((row) => row.entryType !== "Credit Note");
  const bills = (payableRows as any[]).filter((row) => row.entryType !== "Debit Note");
  const sharedBills = sharedBillNumbers(payableRows as any[]);
  const latestDate = (dates: any[]) => dates.map((value) => String(value || "").slice(0, 10)).filter(Boolean).sort().pop() || "";
  const paidInvoiceDate = (row: any) =>
    (row.sourceType === "Sales Invoice"
      ? latestDate((salesPaymentRows as any[]).filter((payment) => Number(payment.invoiceId) === Number(row.sourceId)).map((payment) => payment.paymentDate))
      : latestDate(manualArPayments(row, entries, rows).map((payment) => payment.paymentDate))) || row.invoiceDate;
  const paidBillDate = (row: any) =>
    latestDate((vendorPaymentRows as any[]).filter((payment) => norm(payment.invoiceReference) === norm(row.billNumber)).map((payment) => payment.paymentDate)) || row.billDate;

  const arAccount = (rows as any[]).find((row: any) => String(row.accountCode) === "1100");
  const arJournalLines = arAccount?.lines ? [...arAccount.lines] : [];
  const derivedArLines: any[] = [...arJournalLines];

  for (const row of invoices) {
    const hasDebit = arJournalLines.some((l: any) =>
      m(l.debit) > 0 && !l.reversal && !l.reversed && (
        norm(l.reference) === norm(row.invoiceNumber) ||
        norm(l.metadata?.documentReference) === norm(row.invoiceNumber) ||
        (l.sourceType === "Sales Invoice" && Number(l.sourceId) === Number(row.sourceId))
      )
    );
    if (!hasDebit && m(row.amount) > 0) {
      derivedArLines.push({
        id: `ar-inv-${row.id}`,
        opening: isOpeningRow(row),
        journalEntryId: row.journalEntryId || null,
        entryDate: row.invoiceDate,
        reference: row.invoiceNumber,
        description: row.clientName || "Customer invoice",
        sourceType: row.sourceType === "Manual" ? "Manual AR" : row.sourceType || "Sales Invoice",
        sourceId: row.sourceId || row.id,
        metadata: {
          arId: row.id,
          clientId: row.clientId,
          clientName: row.clientName,
          documentReference: row.invoiceNumber,
          notes: row.notes || "",
        },
        notes: row.notes || "",
        debit: m(row.amount),
        credit: 0,
      });
    }

    const paymentsInJournal = arJournalLines.filter((l: any) =>
      m(l.credit) > 0 && !l.reversal && !l.reversed && (
        Number(l.metadata?.arId) === Number(row.id) ||
        norm(l.metadata?.documentReference) === norm(row.invoiceNumber) ||
        customerPaymentJournalTargetsReceivable(l, row, salesPaymentRows as any[]) ||
        referenceNamesDocument(l.reference, row.invoiceNumber)
      )
    );
    const totalPaidInJournal = paymentsInJournal.reduce((sum: number, l: any) => sum + m(l.credit), 0);
    const missingReceipt = m(row.receivedAmount) - totalPaidInJournal;
    if (missingReceipt > 0.009) {
      derivedArLines.push({
        id: `ar-hist-rcpt-${row.id}`,
        journalEntryId: null,
        entryDate: paidInvoiceDate(row),
        reference: row.invoiceNumber,
        description: `${row.clientName || "Customer"} payment received`,
        sourceType: "Manual AR Receipt",
        sourceId: row.id,
        metadata: {
          arId: row.id,
          clientId: row.clientId,
          clientName: row.clientName,
          documentReference: row.invoiceNumber,
          notes: row.notes || "",
        },
        notes: row.notes || "",
        debit: 0,
        credit: missingReceipt,
      });
    }

    const adjsInJournal = arJournalLines.filter((l: any) =>
      m(l.credit) > 0 && !l.reversal && !l.reversed && l.sourceType === "Credit Note" && (
        Number(l.sourceId) === Number(row.id) ||
        norm(l.reference) === norm(row.creditNoteNumber || row.invoiceNumber) ||
        norm(l.metadata?.documentReference) === norm(row.creditNoteNumber || row.invoiceNumber)
      )
    );
    const totalAdjInJournal = adjsInJournal.reduce((sum: number, l: any) => sum + m(l.credit), 0);
    const missingAdj = m(row.adjustedAmount) - totalAdjInJournal;
    if (missingAdj > 0.009) {
      derivedArLines.push({
        id: `ar-hist-adj-${row.id}`,
        journalEntryId: null,
        entryDate: row.invoiceDate,
        reference: row.creditNoteNumber || row.invoiceNumber,
        description: `${row.clientName || "Customer"} credit adjustment`,
        sourceType: "Credit Note",
        sourceId: row.id,
        metadata: {
          arId: row.id,
          clientId: row.clientId,
          clientName: row.clientName,
          documentReference: row.creditNoteNumber || row.invoiceNumber,
        },
        notes: row.notes || "",
        debit: 0,
        credit: missingAdj,
      });
    }
  }

  derivedArLines.push(...openingAdvanceLines("customer"));
  await resetAccount(
    "1100",
    invoices.reduce((sum, row) => sum + receivableOutstanding(row), 0),
    derivedArLines,
  );
  await resetAccount(
    "4100",
    invoices.reduce((sum, row) => sum + m(row.receivedAmount), 0),
    invoices.map((row) => ({
      entryDate: paidInvoiceDate(row),
      reference: row.invoiceNumber,
      description: row.clientName || "Customer payment received",
      sourceType: row.sourceType === "Manual" ? "Manual AR" : row.sourceType || "Sales Invoice",
      sourceId: row.sourceId || row.id,
      debit: 0,
      credit: m(row.receivedAmount),
    })),
  );
  const apAccount = (rows as any[]).find((row: any) => String(row.accountCode) === "2100");
  const apJournalLines = apAccount?.lines ? [...apAccount.lines] : [];
  const derivedApLines: any[] = [...apJournalLines];

  for (const row of bills) {
    const hasCredit = apJournalLines.some((l: any) =>
      m(l.credit) > 0 && !l.reversal && !l.reversed && (
        norm(l.reference) === norm(row.billNumber) ||
        norm(l.metadata?.documentReference) === norm(row.billNumber) ||
        (l.sourceType === "Purchase Invoice" && Number(l.sourceId) === Number(row.sourceId))
      )
    );
    if (!hasCredit && m(row.amount) > 0) {
      derivedApLines.push({
        id: `ap-bill-${row.id}`,
        opening: isOpeningRow(row),
        journalEntryId: row.journalEntryId || null,
        entryDate: row.billDate,
        reference: row.billNumber,
        description: row.vendorName || "Vendor bill",
        sourceType: row.sourceType === "Manual" ? "Manual AP" : row.sourceType || "Purchase Invoice",
        sourceId: row.sourceId || row.id,
        metadata: {
          apId: row.id,
          vendorId: row.vendorId,
          vendorName: row.vendorName,
          documentReference: row.billNumber,
          notes: row.notes || "",
        },
        notes: row.notes || "",
        debit: 0,
        credit: m(row.amount),
      });
    }

    const paymentsInJournal = apJournalLines.filter((l: any) =>
      m(l.debit) > 0 && !l.reversal && !l.reversed && (
        Number(l.metadata?.apId) === Number(row.id) ||
        norm(l.metadata?.documentReference) === norm(row.billNumber) ||
        vendorPaymentJournalTargetsBill(l, row, vendorPaymentRows as any[], sharedBills) ||
        referenceNamesDocument(l.reference, row.billNumber)
      )
    );
    const totalPaidInJournal = paymentsInJournal.reduce((sum: number, l: any) => sum + m(l.debit), 0);
    const missingPayment = m(row.paidAmount) - totalPaidInJournal;
    if (missingPayment > 0.009) {
      derivedApLines.push({
        id: `ap-hist-pay-${row.id}`,
        journalEntryId: null,
        entryDate: paidBillDate(row),
        reference: row.billNumber,
        description: `${row.vendorName || "Vendor"} payment made`,
        sourceType: "Manual AP Payment",
        sourceId: row.id,
        metadata: {
          apId: row.id,
          vendorId: row.vendorId,
          vendorName: row.vendorName,
          documentReference: row.billNumber,
          notes: row.notes || "",
        },
        notes: row.notes || "",
        debit: missingPayment,
        credit: 0,
      });
    }

    const adjsInJournal = apJournalLines.filter((l: any) =>
      m(l.debit) > 0 && !l.reversal && !l.reversed && l.sourceType === "Debit Note" && (
        Number(l.sourceId) === Number(row.id) ||
        norm(l.reference) === norm(row.debitNoteNumber || row.billNumber) ||
        norm(l.metadata?.documentReference) === norm(row.debitNoteNumber || row.billNumber)
      )
    );
    const totalAdjInJournal = adjsInJournal.reduce((sum: number, l: any) => sum + m(l.debit), 0);
    const missingAdj = m(row.adjustedAmount) - totalAdjInJournal;
    if (missingAdj > 0.009) {
      derivedApLines.push({
        id: `ap-hist-adj-${row.id}`,
        journalEntryId: null,
        entryDate: row.billDate,
        reference: row.debitNoteNumber || row.billNumber,
        description: `${row.vendorName || "Vendor"} debit adjustment`,
        sourceType: "Debit Note",
        sourceId: row.id,
        metadata: {
          apId: row.id,
          vendorId: row.vendorId,
          vendorName: row.vendorName,
          documentReference: row.debitNoteNumber || row.billNumber,
        },
        notes: row.notes || "",
        debit: missingAdj,
        credit: 0,
      });
    }
  }

  derivedApLines.push(...openingAdvanceLines("vendor"));
  await resetAccount(
    "2100",
    bills.reduce((sum, row) => sum + payableOutstanding(row), 0),
    derivedApLines,
  );
  await resetAccount(
    "5100",
    bills.reduce((sum, row) => sum + m(row.paidAmount), 0),
    bills.map((row) => ({
      entryDate: paidBillDate(row),
      reference: row.billNumber,
      description: row.vendorName || "Vendor payment made",
      sourceType: row.sourceType === "Manual" ? "Manual AP" : row.sourceType || "Purchase Invoice",
      sourceId: row.sourceId || row.id,
      debit: m(row.paidAmount),
      credit: 0,
    })),
  );
  const resetGstAccount = async (accountName: string, derivedLines: any[]) => {
    const account = (rows as any[]).find((row: any) => norm(row.accountName) === norm(accountName));
    if (!account) return;
    let running = m(account.openingBalance || 0);
    const filteredLines = derivedLines.filter((line) => m(line.debit) > 0 || m(line.credit) > 0);
    const balance = m(Number(account.openingBalance || 0) + filteredLines.reduce((sum, line) => sum + m(line.debit) - m(line.credit), 0));
    account.currentBalance = String(balance);
    await db.update(chartOfAccountsTable).set({ currentBalance: balance } as any).where(eq(chartOfAccountsTable.id, account.id));
    account.lines = filteredLines
      .sort((left, right) => String(left.entryDate).localeCompare(String(right.entryDate)) || String(left.reference).localeCompare(String(right.reference)))
      .map((line, index) => {
        running = m(running + m(line.debit) - m(line.credit));
        return { id: `derived-gst-${account.id}-${index}`, journalEntryId: null, runningBalance: running, ...line };
      });
  };
  const salesInvoicesById = new Map(invoices.filter((row) => row.sourceType === "Sales Invoice" && row.sourceId).map((row) => [Number(row.sourceId), row]));
  const salesGstLines = (key: "cgst" | "sgst" | "igst") => (salesInvoiceItemRows as any[]).reduce((map, item: any) => {
    const invoice = salesInvoicesById.get(Number(item.invoiceId));
    if (!invoice) return map;
    const value = itemTaxAmount(item, key);
    const current = map.get(Number(item.invoiceId)) || {
      entryDate: invoice.invoiceDate,
      reference: invoice.invoiceNumber,
      description: `${invoice.clientName || "Sales invoice"} GST`,
      sourceType: "Receivables",
      sourceId: invoice.id,
      debit: 0,
      credit: 0,
    };
    current.debit = m(current.debit + value);
    map.set(Number(item.invoiceId), current);
    return map;
  }, new Map<number, any>());
  const purchaseGstLines = (key: "cgst" | "sgst" | "igst") => (purchaseInvoiceRows as any[]).map((invoice: any) => ({
    entryDate: invoice.invoiceDate,
    reference: invoice.invoiceNumber,
    description: `${invoice.vendorName || "Purchase invoice"} GST`,
    sourceType: "Payables",
    sourceId: invoice.id,
    debit: 0,
    credit: purchaseInvoiceTaxAmount(invoice, key),
  }));
  await resetGstAccount("Input CGST", [...salesGstLines("cgst").values()]);
  await resetGstAccount("Input SGST", [...salesGstLines("sgst").values()]);
  await resetGstAccount("Input IGST", [...salesGstLines("igst").values()]);
  await resetGstAccount("Output CGST", purchaseGstLines("cgst"));
  await resetGstAccount("Output SGST", purchaseGstLines("sgst"));
  await resetGstAccount("Output IGST", purchaseGstLines("igst"));
  decorateHistoryLines(rows as any[], receivableRows as any[], payableRows as any[], salesPaymentRows as any[], vendorPaymentRows as any[], await contactsFor());
  await attachGroupNames(org, rows as any[]);
  return rows;
}
function assertJournalBalanced(lines: Array<{ debit?: number; credit?: number }>) {
  const ls = (lines || []).map((l: any) => ({
    ...l,
    debit: m(l.debit),
    credit: m(l.credit),
  }));
  const dr = m(ls.reduce((s: number, l: any) => s + l.debit, 0));
  const cr = m(ls.reduce((s: number, l: any) => s + l.credit, 0));
  if (!ls.length || dr <= 0 || cr <= 0 || Math.abs(dr - cr) > 0.009)
    throw Error("Journal debit and credit must balance");
  return { totalDebit: dr, totalCredit: cr, lines: ls };
}
async function post(org: number, b: any, userId?: number) {
  const { totalDebit: dr, totalCredit: cr, lines: ls } = assertJournalBalanced(b.lines || []);
  const dup = (
    await db
      .select()
      .from(journalEntriesTable)
      .where(
        and(
          eq(journalEntriesTable.organizationId, org),
          eq(journalEntriesTable.reference, String(b.reference)),
        ),
      )
  )[0];
  if (dup) return dup;
  if (b.sourceType && b.sourceType !== "Manual" && b.sourceId) {
    const sourceDuplicate = (
      await db
        .select()
        .from(journalEntriesTable)
        .where(eq(journalEntriesTable.organizationId, org))
    ).find(
      (entry: any) =>
        entry.sourceType === b.sourceType &&
        Number(entry.sourceId) === Number(b.sourceId),
    );
    if (sourceDuplicate) return sourceDuplicate;
  }
  const accounts = await coa(org);
  return db.transaction(async (tx) => {
    const [e] = await tx
      .insert(journalEntriesTable)
      .values({
        organizationId: org,
        entryDate: b.entryDate || day(),
        reference: b.reference || await nextReference(org, "JE"),
        description: b.description || "Journal entry",
        totalDebit: dr,
        totalCredit: cr,
        status: b.status || "Posted",
        approvalStatus: b.approvalStatus || "Approved",
        approvalLevel: b.approvalLevel ?? 1,
        requiredApprovals: b.requiredApprovals ?? 1,
        approvedByUserIds: b.approvedByUserIds || "[]",
        approvalRemarks: b.approvalRemarks || "",
        voucherType: b.voucherType || "Journal",
        tallyVoucherType: b.tallyVoucherType || b.voucherType || "Journal",
        metadata: b.metadata || {},
        sourceType: b.sourceType || "Manual",
        sourceId: b.sourceId,
        createdByUserId: userId,
      })
      .returning();
    for (const l of ls) {
      const a = accounts.find((x: any) => Number(x.id) === Number(l.accountId));
      if (!a) throw Error("Invalid account");
      await tx.insert(journalLinesTable).values({
        organizationId: org,
        journalEntryId: e.id,
        accountId: a.id,
        accountCode: a.accountCode,
        accountName: a.accountName,
        debit: l.debit,
        credit: l.credit,
        memo: l.memo || "",
      });
      await tx
        .update(chartOfAccountsTable)
        .set({
          currentBalance: m(Number(a.currentBalance) + l.debit - l.credit),
        })
        .where(eq(chartOfAccountsTable.id, a.id));
      // An account may appear on more than one line (e.g. a receipt and the
      // bank charges paid from the same bank): carry the running balance.
      a.currentBalance = m(Number(a.currentBalance) + l.debit - l.credit);
    }
    return e;
  });
}
async function reverseJournal(org: number, journalEntryId: number) {
  const [entry] = await db
    .select()
    .from(journalEntriesTable)
    .where(
      and(
        eq(journalEntriesTable.organizationId, org),
        eq(journalEntriesTable.id, journalEntryId),
      ),
    )
    .limit(1);
  if (!entry) return false;
  const lines = await db
    .select()
    .from(journalLinesTable)
    .where(eq(journalLinesTable.journalEntryId, journalEntryId));
  await db.transaction(async (tx) => {
    for (const line of lines) {
      const [account] = await tx
        .select()
        .from(chartOfAccountsTable)
        .where(eq(chartOfAccountsTable.id, line.accountId))
        .limit(1);
      if (account)
        await tx
          .update(chartOfAccountsTable)
          .set({
            currentBalance: m(
              Number(account.currentBalance) -
              Number(line.debit) +
              Number(line.credit),
            ),
          })
          .where(eq(chartOfAccountsTable.id, account.id));
    }
    // coa() recomputes balances from journal lines, so orphaned lines would
    // keep counting after the entry is gone.
    await tx
      .delete(journalLinesTable)
      .where(eq(journalLinesTable.journalEntryId, journalEntryId));
    await tx
      .delete(journalEntriesTable)
      .where(eq(journalEntriesTable.id, journalEntryId));
  });
  return true;
}
async function automate(org: number) {
  const accounts = await coa(org),
    id = (code: string) =>
      accounts.find((a: any) => a.accountCode === code)?.id;
  const {
    salesInvoicesTable,
    salesReturnsTable,
    salesReceivableAdjustmentsTable,
    purchaseInvoicesTable,
    vendorPaymentsTable,
    payrollTable,
    crewClaimsTable,
  } = await import("@workspace/db");
  for (const x of await db.select().from(salesInvoicesTable)) {
    const eligible =
      ["Approved", "Paid"].includes(x.status) && m(x.grandTotal) > 0;
    if (!eligible) {
      const staleReceivables = (
        await db
          .select()
          .from(accountsReceivableTable)
          .where(eq(accountsReceivableTable.organizationId, org))
      ).filter(
        (row: any) =>
          row.sourceType === "Sales Invoice" &&
          Number(row.sourceId) === Number(x.id),
      );
      for (const row of staleReceivables)
        await db
          .delete(accountsReceivableTable)
          .where(eq(accountsReceivableTable.id, row.id));
      const staleJournals = (
        await db
          .select()
          .from(journalEntriesTable)
          .where(eq(journalEntriesTable.organizationId, org))
      ).filter(
        (row: any) =>
          row.sourceType === "Sales Invoice" &&
          Number(row.sourceId) === Number(x.id) &&
          // A journal reversed by a deletion stays, netted by its mirror.
          !row.reversedByEntryId,
      );
      for (const journal of staleJournals)
        await reverseJournal(org, journal.id);
      if (x.journalEntryId)
        await db
          .update(salesInvoicesTable)
          .set({ journalEntryId: null })
          .where(eq(salesInvoicesTable.id, x.id));
      continue;
    }
    const lines = [
      { accountId: id("1100"), debit: m(x.grandTotal) },
      {
        accountId: id("4100"),
        credit: m(x.grandTotal),
      },
    ].filter((l: any) => l.debit || l.credit);
    const sourceJournals = (
      await db
        .select()
        .from(journalEntriesTable)
        .where(eq(journalEntriesTable.organizationId, org))
    ).filter(
      (entry: any) =>
        entry.sourceType === "Sales Invoice" &&
        Number(entry.sourceId) === Number(x.id) &&
        !entry.reversedByEntryId,
    );
    const linkedJournal = sourceJournals.find(
      (entry: any) => Number(entry.id) === Number(x.journalEntryId),
    );
    const keeper =
      linkedJournal ||
      sourceJournals.sort((a: any, b: any) => Number(b.id) - Number(a.id))[0];
    for (const duplicate of sourceJournals)
      if (keeper && Number(duplicate.id) !== Number(keeper.id))
        await reverseJournal(org, duplicate.id);
    const j =
      keeper ||
      (await post(org, {
        entryDate: x.invoiceDate,
        reference: `AUTO:SALES:${x.invoiceNumber}:${x.id}`,
        description: `Sales invoice ${x.invoiceNumber}`,
        sourceType: "Sales Invoice",
        sourceId: x.id,
        lines,
      }));
    if (Number(x.journalEntryId || 0) !== Number(j.id))
      await db
        .update(salesInvoicesTable)
        .set({ journalEntryId: j.id })
        .where(eq(salesInvoicesTable.id, x.id));
    const existingReceivable = (
      await db
        .select()
        .from(accountsReceivableTable)
        .where(
          and(
            eq(accountsReceivableTable.organizationId, org),
            eq(accountsReceivableTable.sourceType, "Sales Invoice"),
            eq(accountsReceivableTable.sourceId, x.id),
          ),
        )
    )[0];
    if (!existingReceivable)
      await db.insert(accountsReceivableTable).values({
        organizationId: org,
        clientId: x.clientId,
        clientName: x.clientName,
        invoiceNumber: x.invoiceNumber,
        invoiceDate: x.invoiceDate,
        dueDate: x.dueDate || x.invoiceDate,
        amount: m(x.grandTotal),
        receivedAmount: m(x.amountPaid),
        adjustedAmount: 0,
        status:
          m(x.amountPaid) >= m(x.grandTotal)
            ? "Received"
            : m(x.amountPaid) > 0
              ? "Partial"
              : "Pending",
        approvalStatus: "Approved",
        approvalLevel: 1,
        requiredApprovals: 1,
        approvedByUserIds: "[]",
        entryType: "Invoice",
        journalEntryId: j.id,
        sourceType: "Sales Invoice",
        sourceId: x.id,
      });
    else if (Number(existingReceivable.journalEntryId) !== Number(j.id))
      await db
        .update(accountsReceivableTable)
        .set({ journalEntryId: j.id })
        .where(eq(accountsReceivableTable.id, existingReceivable.id));
  }
  const receivables = await db
    .select()
    .from(accountsReceivableTable)
    .where(eq(accountsReceivableTable.organizationId, org));
  const creditedReturns = (await db.select().from(salesReturnsTable)).filter(
    (row: any) => row.status === "Credit Issued" && row.invoiceId,
  );
  const receivableAdjustments = await db
    .select()
    .from(salesReceivableAdjustmentsTable);
  for (const ar of receivables.filter(
    (row: any) =>
      row.entryType === "Invoice" &&
      ["Pending", "Partial", "Overdue"].includes(row.status),
  )) {
    const requestedAdjustment =
      ar.sourceType === "Sales Invoice" && ar.sourceId
        ? m(
          creditedReturns
            .filter(
              (row: any) => Number(row.invoiceId) === Number(ar.sourceId),
            )
            .reduce((sum: number, row: any) => sum + m(row.grandTotal), 0) +
          receivableAdjustments
            .filter(
              (row: any) => Number(row.invoiceId) === Number(ar.sourceId),
            )
            .reduce((sum: number, row: any) => sum + m(row.amount), 0),
        )
        : m(ar.adjustedAmount);
    const adjustedAmount = Math.min(
      Math.max(0, m(ar.amount) - m(ar.receivedAmount)),
      requestedAdjustment,
    );
    const outstanding = m(m(ar.amount) - m(ar.receivedAmount) - adjustedAmount);
    const overdue = outstanding > 0 && String(ar.dueDate).slice(0, 10) < day();
    const nextArStatus =
      outstanding <= 0
        ? adjustedAmount > 0
          ? "Settled"
          : "Received"
        : overdue
          ? "Overdue"
          : m(ar.receivedAmount) > 0 || adjustedAmount > 0
            ? "Partial"
            : "Pending";
    if (nextArStatus !== ar.status || adjustedAmount !== m(ar.adjustedAmount))
      await db
        .update(accountsReceivableTable)
        .set({ status: nextArStatus, adjustedAmount: String(adjustedAmount) })
        .where(eq(accountsReceivableTable.id, ar.id));
    if (ar.sourceType === "Sales Invoice" && ar.sourceId)
      await db
        .update(salesInvoicesTable)
        .set({
          balanceDue: String(Math.max(0, outstanding)),
          paymentStatus:
            nextArStatus === "Received"
              ? "Paid"
              : nextArStatus === "Settled"
                ? "Settled"
                : nextArStatus === "Pending"
                  ? "Unpaid"
                  : nextArStatus,
        })
        .where(eq(salesInvoicesTable.id, ar.sourceId));
  }
  for (const x of await db.select().from(purchaseInvoicesTable)) {
    await postMatchedPurchaseInvoice(org, Number(x.id));
    if (isPurchaseInvoicePostable(x)) {
      const linkedBills = await db
        .select()
        .from(accountsPayableTable)
        .where(eq(accountsPayableTable.organizationId, org));
      for (const bill of linkedBills.filter(
        (entry: any) =>
          entry.sourceType === "Purchase Invoice" &&
          Number(entry.sourceId) === Number(x.id) &&
          entry.approvalStatus !== "Approved",
      ))
        await db
          .update(accountsPayableTable)
          .set({
            approvalStatus: "Approved",
            approvalLevel: 1,
            requiredApprovals: 1,
          })
          .where(eq(accountsPayableTable.id, bill.id));
    }
  }
  for (const x of await db.select().from(vendorPaymentsTable)) {
    if (x.status !== "Completed" || Number(x.amount) <= 0) continue;
    // Only the bank/cash account the payment names: no default Cash account.
    const settlementId = accounts.find((a: any) => Number(a.id) === Number((x as any).settlementAccountId))?.id;
    if (!settlementId) continue;
    await post(org, {
      entryDate: x.paymentDate,
      reference: `AUTO:FLEX:PAY:${x.invoiceReference}:${x.paymentNumber}`,
      description: `Vendor payment ${x.paymentNumber}`,
      sourceType: "Vendor Payment",
      sourceId: x.id,
      lines: [
        { accountId: id("2100"), debit: m(x.amount) },
        { accountId: settlementId, credit: m(x.amount) },
      ],
    });
  }
  for (const x of await db.select().from(payrollTable)) {
    if (!["Processed", "Approved", "Paid"].includes(x.status)) continue;
    await post(org, {
      entryDate: x.processedAt
        ? new Date(x.processedAt).toISOString().slice(0, 10)
        : day(),
      reference: `PAY-${x.payPeriod}-${x.id}-ACCRUAL`,
      description: `Payroll accrual - ${x.employeeName}`,
      sourceType: "Payroll",
      sourceId: x.id,
      lines: [
        { accountId: id("5160"), debit: m(x.grossPay) },
        { accountId: id("2100"), credit: m(x.grossPay) },
      ],
    });
    if (x.status === "Paid")
      await post(org, {
        entryDate: x.paidAt
          ? new Date(x.paidAt).toISOString().slice(0, 10)
          : day(),
        reference: `PAY-${x.payPeriod}-${x.id}-PAYMENT`,
        description: `Payroll settlement - ${x.employeeName}`,
        sourceType: "Payroll Payment",
        sourceId: x.id,
        lines: [
          { accountId: id("2100"), debit: m(x.netPay) },
          { accountId: id("1030"), credit: m(x.netPay) },
        ],
      });
  }
  for (const x of await db.select().from(crewClaimsTable)) {
    if (
      x.status !== "Approved" ||
      x.claimType === "bonus" ||
      Number(x.amount) <= 0
    )
      continue;
    await post(org, {
      entryDate: x.approvedAt
        ? new Date(x.approvedAt).toISOString().slice(0, 10)
        : day(),
      reference: `AUTO:CREW:CLAIM:${x.id}`,
      description: `Crew claim - ${x.employeeName}`,
      sourceType: "Crew Claim",
      sourceId: x.id,
      lines: [
        { accountId: id("5140"), debit: m(x.amount) },
        { accountId: id("2100"), credit: m(x.amount) },
      ],
    });
  }
}
const pg = (xs: any[], r: any) => {
  const pagination = paginateQuery(r.query, 25),
    { skip, limit } = pagination;
  return {
    items: xs.slice(skip, skip + limit),
    total: xs.length,
    skip,
    limit,
    ...paginationMetadata(xs.length, pagination),
  };
};
// Free-text search over a row's values, as the list screens used to do in the
// browser after downloading everything.
const matchesSearch = (search: unknown) => {
  const needle = String(search ?? "").trim().toLowerCase();
  return needle ? (row: any) => JSON.stringify(row).toLowerCase().includes(needle) : () => true;
};
// List GETs: ?page=&pageSize= (or ?skip=&limit=) returns one page as
// { items, totalCount, currentPage, pageSize, totalPages }. Without any paging
// parameter the whole list comes back as an array (exports, older callers).
const listResponse = (rows: any[], r: any) => (wantsPage(r.query) ? pg(rows, r) : rows);
const flag = (value: unknown) => ["1", "true", "yes"].includes(String(value ?? "").toLowerCase());
const dateRangeFilter = (query: any, field: string) => {
  const dateFrom = String(query?.dateFrom || "").slice(0, 10);
  const dateTo = String(query?.dateTo || "").slice(0, 10);
  if (dateFrom && dateTo && dateFrom > dateTo)
    throw Object.assign(new Error("From date must be on or before To date"), {
      status: 400,
    });
  return (row: any) => {
    const value = String(row?.[field] || "").slice(0, 10);
    return (!dateFrom || value >= dateFrom) && (!dateTo || value <= dateTo);
  };
};
// A contact marked "customer and vendor" (dualRole) is listed as both.
async function contactsFor(type?: "client" | "vendor" | "other") {
  const rows = await memoized("contacts", async () => await db.select().from(contactsTable));
  return (rows as any[]).filter((row) => !type || String(row.type || "").toLowerCase() === type || (type !== "other" && row.dualRole === true));
}
async function contactMaps() {
  const contacts = await contactsFor();
  return {
    byId: new Map(contacts.map((contact: any) => [Number(contact.id), contact])),
    byNameType: new Map(
      contacts.map((contact: any) => [
        `${String(contact.type || "").toLowerCase()}:${norm(contact.name)}`,
        contact,
      ]),
    ),
  };
}
function contactLabel(contact: any, fallback = "") {
  if (!contact) return fallback;
  return contact.contactCode ? `${contact.name} - ${contact.contactCode}` : contact.name;
}
async function resolveContact(type: "client" | "vendor", id: any, name?: any) {
  const contacts = await contactsFor(type);
  const byId = contacts.find((contact: any) => Number(contact.id) === Number(id));
  if (byId) return byId;
  const matches = contacts.filter((contact: any) => norm(contact.name) === norm(name));
  return matches.length === 1 ? matches[0] : null;
}
// A manual receivable/payable's share of each live bulk receipt/payment, in
// the same shape as a single payment record.
function bulkAllocationPayments(row: any, journals: any[], accounts: any[], kind: BulkKind) {
  return journals
    .filter((journal: any) => (journal.sourceType === BULK_SOURCE[kind] || journal.sourceType === SET_OFF_SOURCE) && !journal.reversedByEntryId)
    .flatMap((journal: any) => {
      const metadata = journal.metadata || {};
      // A set-off carries both sides; take this kind's documents only.
      const side = kind === "customer" ? "receivable" : "payable";
      return (Array.isArray(metadata.allocations) ? metadata.allocations : [])
        .filter((allocation: any) => Number(allocation.itemId) === Number(row.id) && (journal.sourceType !== SET_OFF_SOURCE || allocation.side === side))
        .map((allocation: any) => {
          const from = accounts.find((account: any) => Number(account.id) === Number(metadata.fromAccountId));
          const to = accounts.find((account: any) => Number(account.id) === Number(metadata.toAccountId));
          return {
            id: `${journal.id}-${allocation.itemId}`, journalEntryId: journal.id, sourceType: journal.sourceType, bulkPaymentId: metadata.bulkPaymentId ?? null, bulkNumber: metadata.bulkNumber || "",
            paymentDate: metadata.paymentDate || journal.entryDate,
            [kind === "customer" ? "clientName" : "vendorName"]: kind === "customer" ? row.clientName : row.vendorName,
            fromAccountId: metadata.fromAccountId ?? null, toAccountId: metadata.toAccountId ?? null,
            fromAccountName: metadata.fromAccountName || from?.accountName || "", toAccountName: metadata.toAccountName || to?.accountName || "",
            accountName: (kind === "customer" ? to?.accountName || metadata.toAccountName : from?.accountName || metadata.fromAccountName) || "",
            paymentMethod: metadata.paymentMethod || "", mode: kind === "customer" ? "Credit" : "Debit", amount: m(allocation.amount),
            reference: journal.reference, notes: metadata.notes || "", period: "", bankCharges: m(allocation.charges), tdsAmount: m(allocation.tds), transactionFees: 0,
          };
        });
    });
}
// An advance applied to this manual receivable/payable (its sales/purchase
// invoice counterparts are found through their payment records instead).
const isAdvanceAdjustmentFor = (journal: any, kind: "customer" | "vendor", row: any) =>
  journal.sourceType === ADVANCE_ADJUSTMENT_SOURCE && journal.metadata?.kind === kind && Number(journal.metadata?.documentRowId) === Number(row.id);
function manualArPayments(row: any, journals: any[], accounts: any[]) {
  return [...journals.filter((journal: any) => !journal.reversedByEntryId).filter((journal: any) =>
    (journal.sourceType === "Manual AR Receipt" && Number(journal.metadata?.arId) === Number(row.id)) ||
    (journal.sourceType === "Customer Payment" && String(journal.reference).startsWith("AUTO:AR:PAYMENT:") && Number(journal.sourceId) === Number(row.id)) ||
    isAdvanceAdjustmentFor(journal, "customer", row)
  ).map((journal: any) => {
    const metadata = journal.metadata || {};
    const from = accounts.find((account: any) => Number(account.id) === Number(metadata.fromAccountId));
    const to = accounts.find((account: any) => Number(account.id) === Number(metadata.toAccountId ?? metadata.settlementAccountId));
    return {
      id: journal.id, journalEntryId: journal.id, sourceType: journal.sourceType, paymentDate: journal.entryDate, clientName: row.clientName,
      fromAccountId: metadata.fromAccountId ?? null, toAccountId: metadata.toAccountId ?? metadata.settlementAccountId ?? null,
      fromAccountName: metadata.fromAccountName || from?.accountName || "", toAccountName: metadata.toAccountName || to?.accountName || "",
      accountName: to?.accountName || metadata.toAccountName || "", paymentMethod: metadata.paymentMethod || "", mode: "Credit", amount: m(metadata.amount ?? journal.totalCredit),
      reference: metadata.documentReference ?? row.invoiceNumber, notes: metadata.notes || "", period: metadata.period || "", bankCharges: m(metadata.bankCharges), transactionFees: m(metadata.transactionFees)
    } as any;
  }), ...(row.sourceType === "Sales Invoice" ? [] : bulkAllocationPayments(row, journals, accounts, "customer"))]
    .sort((a: any, b: any) => String(b.paymentDate).localeCompare(String(a.paymentDate)) || Number(b.journalEntryId) - Number(a.journalEntryId));
}
function manualApPayments(row: any, journals: any[], accounts: any[], vendorPayments: any[], sharedBills: Set<string>) {
  return [...journals.filter((journal: any) => !journal.reversedByEntryId).filter((journal: any) =>
    (journal.sourceType === "Manual AP Payment" && Number(journal.metadata?.apId) === Number(row.id)) ||
    vendorPaymentJournalTargetsBill(journal, row, vendorPayments, sharedBills) ||
    isAdvanceAdjustmentFor(journal, "vendor", row)
  ).map((journal: any) => {
    const metadata = journal.metadata || {};
    // A Flex vendor payment keeps its bank/cash account and reference on the
    // payment, not in the journal metadata.
    const vendorPayment = vendorPaymentForJournal(journal, vendorPayments);
    const from = accounts.find((account: any) => Number(account.id) === Number(metadata.fromAccountId ?? metadata.settlementAccountId ?? vendorPayment?.settlementAccountId));
    const to = accounts.find((account: any) => Number(account.id) === Number(metadata.toAccountId));
    return {
      id: journal.id,
      journalEntryId: journal.id,
      sourceType: journal.sourceType,
      paymentDate: metadata.paymentDate || journal.entryDate,
      vendorName: row.vendorName,
      vendorPaymentId: vendorPayment?.id ?? null,
      fromAccountId: metadata.fromAccountId ?? metadata.settlementAccountId ?? vendorPayment?.settlementAccountId ?? null,
      toAccountId: metadata.toAccountId ?? null,
      fromAccountName: metadata.fromAccountName || from?.accountName || "",
      toAccountName: metadata.toAccountName || to?.accountName || "",
      accountName: from?.accountName || metadata.fromAccountName || "",
      paymentMethod: metadata.paymentMethod || vendorPayment?.paymentMode || "",
      mode: "Debit",
      amount: m(metadata.amount ?? vendorPayment?.amount ?? journal.totalDebit),
      reference: metadata.documentReference ?? (vendorPayment?.transactionReference || vendorPayment?.paymentNumber || row.billNumber),
      notes: metadata.notes || "",
      period: metadata.period || "",
      bankCharges: m(metadata.bankCharges),
      transactionFees: m(metadata.transactionFees),
    } as any;
  }), ...(row.sourceType === "Purchase Invoice" ? [] : bulkAllocationPayments(row, journals, accounts, "vendor"))]
    .sort((a: any, b: any) => String(b.paymentDate).localeCompare(String(a.paymentDate)) || Number(b.journalEntryId) - Number(a.journalEntryId));
}
async function enrichReceivables(rows: any[]) {
  const maps = await contactMaps();
  return rows.map((row: any) => {
    const contact = maps.byId.get(Number(row.clientId)) || maps.byNameType.get(`client:${norm(row.clientName)}`);
    return {
      ...row,
      clientId: contact?.id ?? row.clientId ?? null,
      clientCode: contact?.contactCode || "",
      clientName: contact?.name || row.clientName,
      customerDisplay: contactLabel(contact, row.clientName),
    };
  });
}
async function enrichPayables(rows: any[]) {
  const maps = await contactMaps();
  return rows.map((row: any) => {
    const contact = maps.byId.get(Number(row.vendorId)) || maps.byNameType.get(`vendor:${norm(row.vendorName)}`);
    return {
      ...row,
      vendorId: contact?.id ?? row.vendorId ?? null,
      vendorCode: contact?.contactCode || "",
      vendorName: contact?.name || row.vendorName,
      vendorDisplay: contactLabel(contact, row.vendorName),
    };
  });
}
function payableOutstanding(row: any) {
  return Math.max(0, m(row.amount) - m(row.paidAmount) - m(row.adjustedAmount));
}
function receivableOutstanding(row: any) {
  return Math.max(0, m(row.amount) - m(row.receivedAmount) - m(row.adjustedAmount));
}
const serializeMoneyFields = (row: any) => {
  const result = { ...row };
  for (const field of [
    "amount",
    "paidAmount",
    "receivedAmount",
    "adjustedAmount",
    "totalDebit",
    "totalCredit",
    "currentBalance",
  ])
    if (field in result) result[field] = m(result[field]);
  return result;
};
router.get("/sources", async (r: any, s): Promise<any> => {
  if (need(r, s, "accounts.finance_dashboard.view")) s.json(accountSourceRegistry);
});
router.get("/party-options", async (r: any, s): Promise<any> => {
  if (!can(r, "accounts.accounts_receivable.view") && !can(r, "accounts.accounts_payable.view") && !can(r, "accounts.customer_ledger.view") && !can(r, "accounts.vendor_ledger.view"))
    return s.status(403).json({ error: "Forbidden" });
  const type = String(r.query.type || "").toLowerCase();
  if (!["client", "vendor", "other"].includes(type))
    return s.status(400).json({ error: "Invalid contact type" });
  const rows = await contactsFor(type as any);
  s.json(
    rows
      .sort((a: any, b: any) => String(a.name).localeCompare(String(b.name)))
      .map((contact: any) => ({
        id: contact.id,
        name: contact.name,
        contactCode: contact.contactCode || "",
        displayName: contactLabel(contact),
        address: contact.address || "",
        company: contact.company || "",
      })),
  );
});
router.get("/receivable-documents", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.accounts_receivable.view")) return;
  const clientId = Number(r.query.clientId || 0);
  const mode = String(r.query.mode || "").toLowerCase();
  const [invoices, receivables] = await Promise.all([
    db.select().from(salesInvoicesTable),
    db.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.organizationId, r.acc.org)),
  ]);
  if (mode === "credit-note") {
    const rows = (receivables as any[])
      .filter((row) => row.entryType !== "Credit Note")
      .filter((row) => Number(row.clientId) === (clientId || Number(row.clientId)))
      .filter((row) => receivableOutstanding(row) > 0 || m(row.receivedAmount) >= m(row.amount) - 0.009)
      .map((row) => {
        const received = m(row.receivedAmount);
        const total = m(row.amount);
        return { id: row.id, sourceType: row.sourceType || "Accounts Receivable", clientId: row.clientId, clientName: row.clientName, invoiceNumber: row.invoiceNumber, invoiceDate: row.invoiceDate, dueDate: row.dueDate || row.invoiceDate, totalAmount: total, amountReceived: received, adjustedAmount: m(row.adjustedAmount), outstandingAmount: receivableOutstanding(row), displayName: `${row.invoiceNumber} - ${row.clientName} - ${String(row.status || "Partial")}` };
      });
    return s.json(rows);
  }
  const linkedInvoiceIds = new Set((receivables as any[]).filter((row) => row.sourceType === "Sales Invoice" && row.sourceId).map((row) => Number(row.sourceId)));
  const rows = (invoices as any[])
    .filter((invoice) => Number(invoice.clientId) === (clientId || Number(invoice.clientId)))
    .filter((invoice) => invoice.isLatestVersion !== false)
    .filter((invoice) => ["Approved", "Paid"].includes(String(invoice.status || "")))
    .filter((invoice) => !["Paid", "Settled", "Cancelled", "Rejected"].includes(String(invoice.paymentStatus || invoice.status || "")))
    .filter((invoice) => !linkedInvoiceIds.has(Number(invoice.id)))
    .map((invoice) => {
      const paid = m(invoice.amountPaid);
      const total = m(invoice.grandTotal);
      const outstanding = Math.max(0, m(invoice.balanceDue || total - paid));
      return { id: invoice.id, sourceType: "Sales Invoice", clientId: invoice.clientId, clientName: invoice.clientName, invoiceNumber: invoice.invoiceNumber, invoiceDate: invoice.invoiceDate, dueDate: invoice.dueDate || invoice.invoiceDate, totalAmount: total, amountReceived: paid, adjustedAmount: m(invoice.adjustedAmount), outstandingAmount: outstanding, displayName: `${invoice.invoiceNumber} - ${invoice.clientName} - ${outstanding} Outstanding` };
    })
    .filter((invoice) => invoice.outstandingAmount > 0);
  s.json(rows);
});
router.get("/payable-documents", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.accounts_payable.view")) return;
  const vendorId = Number(r.query.vendorId || 0);
  const mode = String(r.query.mode || "").toLowerCase();
  const [invoices, payables] = await Promise.all([
    db.select().from(purchaseInvoicesTable).where(eq(purchaseInvoicesTable.organizationId, r.acc.org)),
    db.select().from(accountsPayableTable).where(eq(accountsPayableTable.organizationId, r.acc.org)),
  ]);
  if (mode === "debit-note") {
    const rows = (payables as any[])
      .filter((row) => row.entryType !== "Debit Note")
      .filter((row) => Number(row.vendorId) === (vendorId || Number(row.vendorId)))
      .filter((row) => payableOutstanding(row) > 0 || m(row.paidAmount) >= m(row.amount) - 0.009)
      .map((row) => {
        const paid = m(row.paidAmount);
        const total = m(row.amount);
        return { id: row.id, sourceType: row.sourceType || "Accounts Payable", vendorId: Number(row.vendorId) || null, vendorName: row.vendorName, billNumber: row.billNumber, billDate: row.billDate, dueDate: row.dueDate || row.billDate, totalAmount: total, paidAmount: paid, debitNoteAmount: m(row.adjustedAmount), outstandingAmount: payableOutstanding(row), displayName: `${row.billNumber} - ${row.vendorName} - ${String(row.status || "Partial")}` };
      });
    return s.json(rows);
  }
  const linkedInvoiceIds = new Set((payables as any[]).filter((row) => row.sourceType === "Purchase Invoice" && row.sourceId).map((row) => Number(row.sourceId)));
  const rows = (invoices as any[])
    .filter((invoice) => Number(invoice.vendorId) === (vendorId || Number(invoice.vendorId)))
    .filter((invoice) => isPurchaseInvoicePostable(invoice))
    .filter((invoice) => !["Paid", "Cancelled", "Rejected"].includes(String(invoice.status || "")))
    .filter((invoice) => !linkedInvoiceIds.has(Number(invoice.id)))
    .map((invoice) => {
      const bill = (payables as any[]).find((row) => row.sourceType === "Purchase Invoice" && Number(row.sourceId) === Number(invoice.id));
      const paid = m(bill?.paidAmount);
      const adjusted = m(bill?.adjustedAmount);
      const total = m(invoice.amount);
      return { id: invoice.id, sourceType: "Purchase Invoice", vendorId: Number(invoice.vendorId) || null, vendorName: invoice.vendorName, billNumber: invoice.invoiceNumber, billDate: invoice.invoiceDate, dueDate: invoice.dueDate || invoice.invoiceDate, totalAmount: total, paidAmount: paid, debitNoteAmount: adjusted, outstandingAmount: Math.max(0, total - paid - adjusted), displayName: `${invoice.invoiceNumber} - ${invoice.vendorName} - ${Math.max(0, total - paid - adjusted)} Outstanding` };
    })
    .filter((invoice) => invoice.outstandingAmount > 0);
  s.json(rows);
});

// DISABLED: Masters module is not required for this phase
// router.get("/masters", async (r: any, s): Promise<any> => {
//   if (!need(r, s, "accounts.masters.view")) return;
//   await ensureAccountMasters(r.acc.org);
//   const { accountGroupsTable, accountCostCentersTable, accountTransactionTypesTable } = await accountTables();
//   const [groups, costCenters, transactionTypes] = await Promise.all([
//     db.select().from(accountGroupsTable).where(eq(accountGroupsTable.organizationId, r.acc.org)),
//     db.select().from(accountCostCentersTable).where(eq(accountCostCentersTable.organizationId, r.acc.org)),
//     db.select().from(accountTransactionTypesTable).where(eq(accountTransactionTypesTable.organizationId, r.acc.org)),
//   ]);
//   s.json({ groups, costCenters, transactionTypes, sourceRegistry: accountSourceRegistry });
// });

// router.post("/masters/transaction-types", async (r: any, s): Promise<any> => {
//   if (!need(r, s, "accounts.masters.create")) return;
//   const { accountTransactionTypesTable } = await accountTables();
//   const code = String(r.body.code || r.body.name || "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_");
//   const name = String(r.body.name || "").trim();
//   if (!code || !name) return s.status(400).json({ error: "Code and name are required" });
//   const [row] = await db.insert(accountTransactionTypesTable).values({
//     organizationId: r.acc.org, code, name,
//     direction: r.body.direction || "Either",
//     tallyVoucherType: r.body.tallyVoucherType || "Journal",
//     isSystem: false, isActive: r.body.isActive !== false,
//   }).returning();
//   s.status(201).json(row);
// });

// router.patch("/masters/transaction-types/:id", async (r: any, s): Promise<any> => {
//   if (!need(r, s, "accounts.masters.update")) return;
//   const { accountTransactionTypesTable } = await accountTables();
//   const updates: any = { updatedAt: new Date() };
//   for (const key of ["name", "direction", "tallyVoucherType", "isActive"])
//     if (r.body[key] !== undefined) updates[key] = r.body[key];
//   const [row] = await db.update(accountTransactionTypesTable).set(updates).where(eq(accountTransactionTypesTable.id, Number(r.params.id))).returning();
//   if (!row) return s.status(404).json({ error: "Transaction type not found" });
//   s.json(row);
// });
const ACCOUNT_IMPORT_LIMIT = 5000;
const exactDate = (value: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || "").trim());
const importRows = (body: any) => Array.isArray(body?.rows) ? body.rows : [];
const rowNo = (row: any, index: number) => Number(row?.rowNumber || row?.sNo || index + 2);
const accountLabel = (account: any) => `${account.accountCode} - ${account.accountName}`;
const contactOptionLabel = (contact: any) => contact.contactCode ? `${contact.name} - ${contact.contactCode}` : contact.name;
function importError(errors: string[], index: number, field: string, reason: string) {
  errors.push(`Row ${index}: ${field} - ${reason}`);
}
async function insertImportJournal(tx: any, org: number, b: any, userId?: number) {
  const { totalDebit: dr, totalCredit: cr, lines: ls } = assertJournalBalanced(b.lines || []);
  // Callers initialize accounts before opening the transaction. Running coa()
  // here writes through the global connection and conflicts with its snapshot.
  const accounts = await tx.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, org));
  const [entry] = await tx.insert(journalEntriesTable).values({
    organizationId: org,
    entryDate: b.entryDate || day(),
    reference: b.reference,
    description: b.description || "Journal entry",
    totalDebit: dr,
    totalCredit: cr,
    status: b.status || "Posted",
    approvalStatus: b.approvalStatus || "Approved",
    approvalLevel: b.approvalLevel ?? 1,
    requiredApprovals: b.requiredApprovals ?? 1,
    approvedByUserIds: b.approvedByUserIds || "[]",
    approvalRemarks: b.approvalRemarks || "",
    voucherType: b.voucherType || "Journal",
    tallyVoucherType: b.tallyVoucherType || b.voucherType || "Journal",
    metadata: b.metadata || {},
    sourceType: b.sourceType || "Manual",
    sourceId: b.sourceId,
    createdByUserId: userId,
  }).returning();
  for (const line of ls) {
    const account = accounts.find((item: any) => Number(item.id) === Number(line.accountId));
    if (!account) throw Error("Invalid account");
    await tx.insert(journalLinesTable).values({
      organizationId: org,
      journalEntryId: entry.id,
      accountId: account.id,
      accountCode: account.accountCode,
      accountName: account.accountName,
      debit: line.debit,
      credit: line.credit,
      memo: line.memo || "",
      metadata: line.metadata || {},
    });
    await tx.update(chartOfAccountsTable).set({ currentBalance: m(Number(account.currentBalance) + line.debit - line.credit) }).where(eq(chartOfAccountsTable.id, account.id));
    account.currentBalance = m(Number(account.currentBalance) + line.debit - line.credit);
  }
  return entry;
}
function resolveAccountOption(accounts: any[], value: any) {
  const key = norm(value);
  if (!key) return null;
  const activeAccounts = accounts.filter((account: any) => account.isActive !== false);
  return (
    activeAccounts.find((a: any) => norm(`${a.accountCode} - ${a.accountName}`) === key || norm(`${a.accountCode}-${a.accountName}`) === key) ||
    activeAccounts.find((a: any) => norm(a.accountCode) === key) ||
    activeAccounts.find((a: any) => norm(a.accountName) === key) ||
    activeAccounts.find((a: any) => norm(a.id) === key) ||
    null
  );
}
async function exportPartyRows(kind: "ap" | "ar", query: any) {
  const table = kind === "ap" ? accountsPayableTable : accountsReceivableTable;
  const dateField = kind === "ap" ? "billDate" : "invoiceDate";
  const search = norm(query.search || "");
  let rows = (await db.select().from(table).where(eq(table.organizationId, query.org)).orderBy(desc(table.createdAt))).filter(dateRangeFilter(query, dateField));
  if (search) rows = rows.filter((row: any) => [row.invoiceNumber, row.creditNoteNumber, row.linkedInvoiceNumber, row.billNumber, row.againstBillNumber, row.clientName, row.vendorName, row.notes, row.status, row.sourceType].some((value) => norm(value).includes(search)));
  const entryType = norm(query.entryType || "");
  if (entryType) rows = rows.filter((row: any) => norm(row.entryType) === entryType || (entryType === "bill" && row.entryType !== "Debit Note") || (entryType === "invoice" && row.entryType !== "Credit Note"));
  if (query.status) rows = rows.filter((row: any) => norm(row.status) === norm(query.status));
  if (query.approvalStatus) rows = rows.filter((row: any) => norm(row.approvalStatus) === norm(query.approvalStatus));
  if (query.localDateFrom) rows = rows.filter((row: any) => String(row[dateField] || "").slice(0, 10) >= String(query.localDateFrom).slice(0, 10));
  if (query.localDateTo) rows = rows.filter((row: any) => String(row[dateField] || "").slice(0, 10) <= String(query.localDateTo).slice(0, 10));
  if (query.customer) rows = rows.filter((row: any) => norm(row.clientName) === norm(query.customer));
  if (query.vendor) rows = rows.filter((row: any) => norm(row.vendorName) === norm(query.vendor));
  return kind === "ap" ? enrichPayables(rows as any[]) : enrichReceivables(rows as any[]);
}

router.get("/bank-cash-transactions/export", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.bank_cash.export")) return;
  try {
    const rows = await bankCashRows(r.acc.org, r.query);
    s.json({
      rows: rows.map(bankCashExportRow),
    });
  }
  catch (error: any) { s.status(error?.status || 500).json({ error: error?.message || "Failed to export bank and cash transactions" }); }
});
router.get("/journal-entries/export", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.journal_entries.export")) return;
  try {
    const search = norm(r.query.search || "");
    let rows = (await db.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, r.acc.org)).orderBy(desc(journalEntriesTable.entryDate))).filter(dateRangeFilter(r.query, "entryDate"));
    if (search) {
      rows = rows.filter((row: any) => [
        row.reference,
        row.description,
        row.voucherType,
        row.status,
        row.approvalStatus,
        row.metadata?.documentReference,
        row.metadata?.invoiceReference,
        row.metadata?.vendorName,
        row.metadata?.clientName,
        row.metadata?.notes,
        row.metadata?.remarks,
      ].some((value) => norm(value).includes(search)));
    }
    const enriched = rows.map((row: any) => {
      const docRef = String(row.metadata?.documentReference || "").trim();
      if (docRef && typeof row.reference === "string" && row.reference.startsWith("AUTO:") && !row.reference.includes(docRef)) {
        return { ...row, reference: `${docRef} (${row.reference})` };
      }
      return row;
    });
    s.json({ rows: enriched.map((row: any) => serializeMoneyFields(row)) });
  } catch (error: any) { s.status(error?.status || 500).json({ error: error?.message || "Failed to export journal entries" }); }
});
router.get("/ap/export", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.accounts_payable.export")) return;
  try { s.json({ rows: (await exportPartyRows("ap", { ...r.query, org: r.acc.org })).map((row: any) => serializeMoneyFields(row)) }); }
  catch (error: any) { s.status(error?.status || 500).json({ error: error?.message || "Failed to export payables" }); }
});
router.get("/ar/export", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.accounts_receivable.export")) return;
  try { s.json({ rows: (await exportPartyRows("ar", { ...r.query, org: r.acc.org })).map((row: any) => serializeMoneyFields(row)) }); }
  catch (error: any) { s.status(error?.status || 500).json({ error: error?.message || "Failed to export receivables" }); }
});
router.get("/import-options", async (r: any, s): Promise<any> => {
  if (!can(r, "accounts.bank_cash.import") && !can(r, "accounts.accounts_payable.import") && !can(r, "accounts.accounts_receivable.import") && !can(r, "accounts.journal_entries.import")) return s.status(403).json({ error: "Forbidden" });
  const accounts = (await coa(r.acc.org)).filter((account: any) => account.isActive !== false);
  const [clients, vendors] = await Promise.all([contactsFor("client"), contactsFor("vendor")]);
  s.json({
    accounts: accounts.map((account: any) => ({ id: account.id, label: accountLabel(account) })),
    clients: clients.map((contact: any) => ({ id: contact.id, label: contactOptionLabel(contact) })),
    vendors: vendors.map((contact: any) => ({ id: contact.id, label: contactOptionLabel(contact) })),
    bankCashModes: ["Credit", "Debit", "Transfer"],
    paymentMethods: paymentMethods.map((label) => ({ label })),
    payableEntryTypes: ["Bill", "Debit Note"],
    receivableEntryTypes: ["Invoice", "Credit Note"],
  });
});
router.post("/bank-cash-transactions/import", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.bank_cash.import")) return;
  const rows = importRows(r.body);
  if (!rows.length) return s.status(400).json({ error: "No import rows found" });
  if (rows.length > ACCOUNT_IMPORT_LIMIT) return s.status(400).json({ error: `Maximum ${ACCOUNT_IMPORT_LIMIT} rows can be imported at once` });
  const errors: string[] = [];
  const charged = rows.some((row: any) => hasCharges(row.bankCharges));
  const accounts = (charged ? await chartWithBankChargesLedger(r.acc.org) : await coa(r.acc.org)).filter((account: any) => account.isActive !== false);
  const { bankCashTransactionsTable } = await accountTables();
  const clients = await contactsFor();
  const groups = await transactionGroups(r.acc.org);
  const prepared = rows.map((row: any, i: number) => {
    try {
      if (!String(row.mode || row.type || "").trim()) throw new Error("Type is required");
      return {
        ...prepareBankCash(row, accounts, clients),
        groupId: resolveTransactionGroup(row.groupId ?? row.group ?? row.groupName, groups, true),
        transactionTypeName: String(row.transactionTypeName || "Bank/Cash Transaction").trim(),
      };
    } catch (error: any) {
      importError(errors, rowNo(row, i), "Payment", error.message);
      return null;
    }
  });
  if (errors.length) return s.status(400).json({ error: errors.join("\n") });
  await db.transaction(async (tx) => {
    for (const item of prepared) await tx.insert(bankCashTransactionsTable).values({
      ...item!,
      organizationId: r.acc.org,
      reference: item!.reference || await nextReference(r.acc.org, "BC"),
      createdByUserId: Number(r.acc.user.id),
    });
  });
  s.status(201).json({ created: rows.length });
});
router.post("/journal-entries/import", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.journal_entries.import")) return;
  const rows = importRows(r.body);
  if (!rows.length) return s.status(400).json({ error: "No import rows found" });
  if (rows.length > ACCOUNT_IMPORT_LIMIT) return s.status(400).json({ error: `Maximum ${ACCOUNT_IMPORT_LIMIT} rows can be imported at once` });
  const errors: string[] = [];
  const accounts = (await coa(r.acc.org)).filter((account: any) => account.isActive !== false);
  const existing = await db.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, r.acc.org));
  const seen = new Set<string>();
  const prepared = rows.map((row: any, i: number) => {
    const n = rowNo(row, i);
    const reference = String(row.reference || "").trim();
    const amount = m(row.amount);
    const debit = resolveAccountOption(accounts, row.debitAccount);
    const credit = resolveAccountOption(accounts, row.creditAccount);
    if (!exactDate(row.entryDate)) importError(errors, n, "Entry Date", "must use YYYY-MM-DD");
    if (!reference) importError(errors, n, "Reference", "is required");
    if (!String(row.description || "").trim()) importError(errors, n, "Description", "is required");
    if (!debit) importError(errors, n, "Debit Account", "choose a valid account");
    if (!credit) importError(errors, n, "Credit Account", "choose a valid account");
    if (debit && credit && Number(debit.id) === Number(credit.id)) importError(errors, n, "Credit Account", "must be different from Debit Account");
    if (!(amount > 0)) importError(errors, n, "Amount", "must be greater than zero");
    if (reference) {
      const key = norm(reference);
      if (seen.has(key)) importError(errors, n, "Reference", "duplicate in this Excel file");
      if (existing.some((entry: any) => norm(entry.reference) === key)) importError(errors, n, "Reference", "already exists");
      seen.add(key);
    }
    return { row, reference, amount, debit, credit };
  });
  if (errors.length) return s.status(400).json({ error: errors.join("\n") });
  for (const item of prepared) await post(r.acc.org, { entryDate: item.row.entryDate, reference: item.reference, description: String(item.row.description).trim(), sourceType: "Manual", metadata: { notes: item.row.notes || "" }, lines: [{ accountId: item.debit.id, debit: item.amount, credit: 0, memo: item.row.memo || "" }, { accountId: item.credit.id, debit: 0, credit: item.amount, memo: item.row.memo || "" }] }, r.acc.user.id);
  s.status(201).json({ created: rows.length });
});
router.post("/ap/import", async (r: any, s): Promise<any> => {
  const manualCreate = r.body.createOnly === true;
  if (!need(r, s, manualCreate ? "accounts.accounts_payable.create" : "accounts.accounts_payable.import")) return;
  const rows = importRows(r.body);
  if (manualCreate && rows.length !== 1) return s.status(400).json({ error: "Manual creation accepts one record at a time" });
  if (!rows.length) return s.status(400).json({ error: "No import rows found" });
  if (rows.length > ACCOUNT_IMPORT_LIMIT) return s.status(400).json({ error: `Maximum ${ACCOUNT_IMPORT_LIMIT} rows can be imported at once` });
  const errors: string[] = [];
  const vendors = await contactsFor("vendor");
  let allAccounts = await db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, r.acc.org));
  if (!allAccounts.some((account: any) => account.accountCode === "2100")) allAccounts = await coa(r.acc.org);
  const accounts = allAccounts.filter((account: any) => account.isActive !== false);
  const existing = await db.select().from(accountsPayableTable).where(eq(accountsPayableTable.organizationId, r.acc.org));
  const seen = new Set<string>();
  const prepared = rows.map((row: any, i: number) => {
    const n = rowNo(row, i);
    const entryType = String(row.entryType || "Bill").trim();
    const billNumber = String(row.billNumber || "").trim();
    const vendor = vendors.find((item: any) => norm(item.id) === norm(row.vendor) || norm(item.name) === norm(row.vendor) || norm(contactOptionLabel(item)) === norm(row.vendor));
    const amount = m(row.amount);
    const paidAmount = entryType === "Debit Note" ? amount : m(row.paidAmount);
    const adjustedAmount = entryType === "Debit Note" ? 0 : m(row.adjustedAmount);
    const account = resolveAccountOption(accounts, row.accountName);
    const paymentColumns = row.paymentFieldsPresent === true || [row.paymentDate, row.fromAccount, row.toAccount, row.fromAccountId, row.toAccountId].some((value) => value != null && String(value).trim() !== "");
    if (entryType === "Bill" && paymentColumns) {
      try {
        paymentMoney(row.amount, "Amount");
        paymentMoney(row.paidAmount, "Paid Amount", true);
        paymentDetails({ paymentDate: row.billDate });
        paymentDetails({ paymentDate: row.dueDate });
      } catch (error: any) { importError(errors, n, "Bill", error.message); }
    }
    let disbursement: ReturnType<typeof prepareApPayment> | undefined;
    if (entryType === "Bill" && paymentColumns && paidAmount > 0) {
      try {
        const from = resolveAccountOption(accounts, row.fromAccountId ?? row.fromAccount);
        const to = resolveAccountOption(accounts, row.toAccountId ?? row.toAccount);
        disbursement = prepareApPayment({ amount: row.paidAmount, paymentDate: row.paymentDate, fromAccountId: from?.id ?? "", toAccountId: to?.id ?? "", notes: row.notes, reference: billNumber, paymentId: "initial-import" }, accounts, vendors, { vendorId: vendor?.id, sourceType: "Manual" });
      } catch (error: any) { importError(errors, n, "Payment", error.message); }
    }
    if (!["Bill", "Debit Note"].includes(entryType)) importError(errors, n, "Entry Type", "must be Bill or Debit Note");
    if (!vendor) importError(errors, n, "Vendor", "choose a valid CRM Vendor");
    if (!billNumber) importError(errors, n, "Bill Number", "is required");
    if (!exactDate(row.billDate)) importError(errors, n, "Bill Date", "must use YYYY-MM-DD");
    if (!exactDate(row.dueDate)) importError(errors, n, "Due Date", "must use YYYY-MM-DD");
    if (!(amount > 0)) importError(errors, n, "Amount", "must be greater than zero");
    if (paidAmount < 0 || adjustedAmount < 0) importError(errors, n, "Paid/Adjusted Amount", "cannot be negative");
    if (paidAmount + adjustedAmount > amount + 0.009) importError(errors, n, "Paid/Adjusted Amount", "cannot exceed Amount");
    if (entryType === "Debit Note") {
      const linkedBill = existing.find((entry: any) => entry.entryType !== "Debit Note" && norm(entry.billNumber) === norm(row.againstBillNumber) && (!vendor || Number(entry.vendorId || vendor.id) === Number(vendor.id)));
      const billPaid = m(linkedBill?.paidAmount);
      if (!String(row.againstBillNumber || "").trim()) importError(errors, n, "Against Bill", "is required");
      if (!linkedBill) importError(errors, n, "Against Bill", "linked vendor bill was not found");
      else if (amount > (billPaid >= m(linkedBill.amount) - 0.009 ? m(linkedBill.amount) : payableOutstanding(linkedBill)) + 0.009) importError(errors, n, "Amount", "debit note exceeds the correctable bill amount");
      if (!account) importError(errors, n, "Account Name", "choose a valid account");
    }
    const key = norm(billNumber);
    if (seen.has(key)) importError(errors, n, "Bill Number", "duplicate in this Excel file");
    if (existing.some((entry: any) => norm(entry.billNumber) === key)) importError(errors, n, "Bill Number", "already exists");
    seen.add(key);
    return { row, entryType, billNumber, vendor, amount, paidAmount, adjustedAmount, account, disbursement };
  });
  if (errors.length) return s.status(400).json({ error: errors.join("\n") });
  await db.transaction(async (tx) => {
    for (const item of prepared) {
      const covered = m(item.paidAmount + item.adjustedAmount);
      const [created] = await tx.insert(accountsPayableTable).values({ organizationId: r.acc.org, vendorId: item.vendor.id, vendorName: item.vendor.name, billNumber: item.billNumber, againstBillNumber: item.entryType === "Debit Note" ? String(item.row.againstBillNumber || "").trim() : "", billDate: item.row.billDate, dueDate: item.row.dueDate, amount: item.amount, paidAmount: item.disbursement ? 0 : item.paidAmount, adjustedAmount: item.adjustedAmount, status: item.entryType === "Debit Note" ? "Paid" : covered >= item.amount ? "Paid" : covered > 0 ? "Partial" : "Pending", approvalStatus: "Approved", requiredApprovals: Math.max(1, Number(process.env.LEDGER_AP_REQUIRED_APPROVALS ?? 1)), entryType: item.entryType, notes: String(item.row.notes || ""), coaAccountId: item.account ? Number(item.account.id) : null, sourceType: "Manual", sourceId: null }).returning();
      if (item.disbursement) await insertApPayment(tx, r.acc.org, created.id, item.disbursement, r.acc.user.id);
      if (item.entryType === "Debit Note") {
        const payable = accounts.find((account: any) => account.accountCode === "2100");
        const linkedBill = existing.find((entry: any) => entry.entryType !== "Debit Note" && norm(entry.billNumber) === norm(item.row.againstBillNumber) && Number(entry.vendorId || item.vendor.id) === Number(item.vendor.id));
        if (!payable || !item.account || !linkedBill) throw Error("Debit note posting accounts or linked bill are missing");
        const journal = await insertImportJournal(tx, r.acc.org, { entryDate: created.billDate || day(), reference: created.billNumber, description: `Debit note ${created.billNumber}`, sourceType: "Debit Note", sourceId: created.id, lines: [{ accountId: payable.id, debit: m(created.amount), memo: created.billNumber }, { accountId: item.account.id, credit: m(created.amount), memo: created.billNumber }] }, r.acc.user.id);
        const adjustedAmount = m(m(linkedBill.adjustedAmount) + m(created.amount));
        const billStatus = m(linkedBill.paidAmount) + adjustedAmount >= m(linkedBill.amount) - 0.009 ? "Paid" : "Partial";
        await tx.update(accountsPayableTable).set({ adjustedAmount, status: billStatus }).where(eq(accountsPayableTable.id, linkedBill.id));
        await tx.update(accountsPayableTable).set({ journalEntryId: journal.id, appliedAmount: m(created.amount), availableCredit: 0 }).where(eq(accountsPayableTable.id, created.id));
      }
    }
  });
  s.status(201).json({ created: rows.length });
});
router.post("/ar/import", async (r: any, s): Promise<any> => {
  const manualCreate = r.body.createOnly === true;
  if (!need(r, s, manualCreate ? "accounts.accounts_receivable.create" : "accounts.accounts_receivable.import")) return;
  const rows = importRows(r.body);
  if (manualCreate && rows.length !== 1) return s.status(400).json({ error: "Manual creation accepts one record at a time" });
  if (!rows.length) return s.status(400).json({ error: "No import rows found" });
  if (rows.length > ACCOUNT_IMPORT_LIMIT) return s.status(400).json({ error: `Maximum ${ACCOUNT_IMPORT_LIMIT} rows can be imported at once` });
  const errors: string[] = [];
  const clients = await contactsFor("client");
  let allAccounts = await db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, r.acc.org));
  if (!allAccounts.some((account: any) => account.accountCode === "1100")) allAccounts = await coa(r.acc.org);
  const accounts = allAccounts.filter((account: any) => account.isActive !== false);
  const existing = await db.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.organizationId, r.acc.org));
  const seen = new Set<string>();
  const prepared = rows.map((row: any, i: number) => {
    const n = rowNo(row, i);
    const entryType = String(row.entryType || "Invoice").trim();
    const invoiceNumber = String(row.invoiceNumber || "").trim();
    const client = clients.find((item: any) => norm(item.id) === norm(row.customer) || norm(item.name) === norm(row.customer) || norm(contactOptionLabel(item)) === norm(row.customer));
    const amount = m(row.amount);
    const receivedAmount = entryType === "Credit Note" ? amount : m(row.receivedAmount);
    const adjustedAmount = entryType === "Credit Note" ? 0 : m(row.adjustedAmount);
    const account = resolveAccountOption(accounts, row.accountName);
    const paymentColumns = row.paymentFieldsPresent === true || [row.paymentDate, row.fromAccount, row.toAccount, row.fromAccountId, row.toAccountId].some((value) => value != null && String(value).trim() !== "");
    if (entryType === "Invoice" && paymentColumns) {
      try {
        paymentMoney(row.amount, "Amount");
        paymentMoney(row.receivedAmount, "Received Amount", true);
        paymentDetails({ paymentDate: row.invoiceDate });
        paymentDetails({ paymentDate: row.dueDate });
      } catch (error: any) { importError(errors, n, "Invoice", error.message); }
    }
    let receipt: ReturnType<typeof prepareArReceipt> | undefined;
    if (entryType === "Invoice" && paymentColumns && receivedAmount > 0) {
      try {
        const from = resolveAccountOption(accounts, row.fromAccountId ?? row.fromAccount);
        const to = resolveAccountOption(accounts, row.toAccountId ?? row.toAccount);
        receipt = prepareArReceipt({ amount: row.receivedAmount, paymentDate: row.paymentDate, fromAccountId: from?.id ?? "", toAccountId: to?.id ?? "", notes: row.notes, reference: invoiceNumber, receiptId: "initial-import" }, accounts, clients, { clientId: client?.id, sourceType: "Manual" });
      } catch (error: any) { importError(errors, n, "Payment", error.message); }
    }
    if (!["Invoice", "Credit Note"].includes(entryType)) importError(errors, n, "Entry Type", "must be Invoice or Credit Note");
    if (!client) importError(errors, n, "Customer", "choose a valid CRM Client");
    if (!invoiceNumber) importError(errors, n, "Invoice Number", "is required");
    if (!exactDate(row.invoiceDate)) importError(errors, n, "Invoice Date", "must use YYYY-MM-DD");
    if (!exactDate(row.dueDate)) importError(errors, n, "Due Date", "must use YYYY-MM-DD");
    if (!(amount > 0)) importError(errors, n, "Amount", "must be greater than zero");
    if (receivedAmount < 0 || adjustedAmount < 0) importError(errors, n, "Received/Adjusted Amount", "cannot be negative");
    if (receivedAmount + adjustedAmount > amount + 0.009) importError(errors, n, "Received/Adjusted Amount", "cannot exceed Amount");
    if (entryType === "Credit Note") {
      const linked = existing.find((entry: any) => entry.entryType !== "Credit Note" && norm(entry.invoiceNumber) === norm(row.linkedInvoiceNumber) && (!client || Number(entry.clientId || client.id) === Number(client.id)));
      const received = m(linked?.receivedAmount);
      if (!String(row.linkedInvoiceNumber || "").trim()) importError(errors, n, "Linked Invoice", "is required");
      if (!linked) importError(errors, n, "Linked Invoice", "linked customer invoice was not found");
      else if (amount > (received >= m(linked.amount) - 0.009 ? m(linked.amount) : receivableOutstanding(linked)) + 0.009) importError(errors, n, "Amount", "credit note exceeds the correctable invoice amount");
      if (!account) importError(errors, n, "Account Name", "choose a valid account");
    }
    const key = norm(invoiceNumber);
    if (seen.has(key)) importError(errors, n, "Invoice Number", "duplicate in this Excel file");
    if (existing.some((entry: any) => norm(entry.entryType === "Credit Note" ? entry.creditNoteNumber || entry.invoiceNumber : entry.invoiceNumber) === key)) importError(errors, n, "Invoice Number", "already exists");
    seen.add(key);
    return { row, entryType, invoiceNumber, client, amount, receivedAmount, adjustedAmount, account, receipt };
  });
  if (errors.length) return s.status(400).json({ error: errors.join("\n") });
  await db.transaction(async (tx) => {
    for (const item of prepared) {
      const covered = m(item.receivedAmount + item.adjustedAmount);
      const [created] = await tx.insert(accountsReceivableTable).values({ organizationId: r.acc.org, clientId: item.client.id, clientName: item.client.name, invoiceNumber: item.invoiceNumber, creditNoteNumber: item.entryType === "Credit Note" ? item.invoiceNumber : "", linkedInvoiceNumber: item.entryType === "Credit Note" ? String(item.row.linkedInvoiceNumber || "").trim() : "", invoiceDate: item.row.invoiceDate, dueDate: item.row.dueDate, amount: item.amount, receivedAmount: item.receipt ? 0 : item.receivedAmount, adjustedAmount: item.adjustedAmount, status: item.entryType === "Credit Note" ? "Received" : covered >= item.amount ? "Received" : covered > 0 ? "Partial" : "Pending", approvalStatus: "Approved", requiredApprovals: Math.max(1, Number(process.env.LEDGER_AR_REQUIRED_APPROVALS ?? 1)), entryType: item.entryType, notes: String(item.row.notes || ""), coaAccountId: item.account ? Number(item.account.id) : null, sourceType: "Manual", sourceId: null }).returning();
      if (item.receipt) await insertArReceipt(tx, r.acc.org, created.id, item.receipt, r.acc.user.id);
      if (item.entryType === "Credit Note") {
        const creditNote = accounts.find((account: any) => account.accountCode === "1200");
        const linked = existing.find((entry: any) => entry.entryType !== "Credit Note" && norm(entry.invoiceNumber) === norm(item.row.linkedInvoiceNumber) && Number(entry.clientId || item.client.id) === Number(item.client.id));
        if (!creditNote || !item.account || !linked) throw Error("Credit note posting accounts or linked invoice are missing");
        const journal = await insertImportJournal(tx, r.acc.org, { entryDate: created.invoiceDate || day(), reference: created.creditNoteNumber || created.invoiceNumber, description: `Credit note ${created.creditNoteNumber || created.invoiceNumber}`, sourceType: "Credit Note", sourceId: created.id, lines: [{ accountId: item.account.id, debit: m(created.amount), memo: created.creditNoteNumber || created.invoiceNumber }, { accountId: creditNote.id, credit: m(created.amount), memo: created.creditNoteNumber || created.invoiceNumber }] }, r.acc.user.id);
        const adjustedAmount = m(m(linked.adjustedAmount) + m(created.amount));
        const linkedStatus = m(linked.receivedAmount) + adjustedAmount >= m(linked.amount) - 0.009 ? "Received" : "Partial";
        await tx.update(accountsReceivableTable).set({ adjustedAmount, status: linkedStatus }).where(eq(accountsReceivableTable.id, linked.id));
        await tx.update(accountsReceivableTable).set({ journalEntryId: journal.id }).where(eq(accountsReceivableTable.id, created.id));
      }
    }
  });
  s.status(201).json({ created: rows.length });
});
router.get("/bank-cash-accounts", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.bank_cash.view")) return;
  const accounts = await coa(r.acc.org);
  s.json(accounts.filter((account: any) => account.isActive !== false));
});
async function transactionGroups(org: number) {
  const { accountGroupsTable } = await accountTables();
  return (await db.select().from(accountGroupsTable).where(eq(accountGroupsTable.organizationId, org))).filter(isTransactionGroup);
}
// The system ledger that takes the balancing line of grouped Bank & Cash
// entries (the user picks only the bank/cash account and a group). Created on
// first use; found by its role, so a rename keeps working.
async function groupClearingAccount(org: number, create = true) {
  const rows = await db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, org));
  const found = (rows as any[]).find((row) => row.systemRole === GROUP_CLEARING_ROLE);
  if (found || !create) return found || null;
  const used = new Set((rows as any[]).map((row) => String(row.accountCode)));
  let code = 2990;
  while (used.has(String(code))) code += 1;
  let name = GROUP_CLEARING_NAME;
  for (let n = 2; (rows as any[]).some((row) => accountNameClash(name, [row])); n++) name = `${GROUP_CLEARING_NAME} ${n}`;
  const [created] = await db.insert(chartOfAccountsTable).values({
    organizationId: org, accountCode: String(code), accountName: name, accountType: "Liability",
    normalizedAccountCode: norm(String(code)), normalizedAccountName: norm(name),
    groupName: "Liability", tallyLedgerName: name, tallyGroupName: "Suspense A/c", systemRole: GROUP_CLEARING_ROLE,
    description: "System ledger: balancing side of Bank & Cash entries. Financial Statements report it group-wise under each group's statement head.",
    currentBalance: 0, openingBalance: 0, isBankCash: false, isActive: true,
  } as any).returning();
  return created;
}
// Every new bank charge is debited to the system "Bank Charges" expense ledger
// (the built-in 5150 account until another is tagged); the user picks only
// the account the charges are paid from. Returns the chart with that ledger.
async function chartWithBankChargesLedger(org: number) {
  const accounts = await coa(org);
  if ((accounts as any[]).some((account) => account.systemRole === BANK_CHARGES_ROLE)) return accounts;
  const ledger = bankChargesLedger(accounts as any[]);
  if (!ledger) return accounts;
  await db.update(chartOfAccountsTable).set({ systemRole: BANK_CHARGES_ROLE } as any).where(eq(chartOfAccountsTable.id, ledger.id));
  return (accounts as any[]).map((account) => Number(account.id) === Number(ledger.id) ? { ...account, systemRole: BANK_CHARGES_ROLE } : account);
}
const hasCharges = (value: unknown) => Number(value) > 0;
async function bankCashRows(org: number, query: any = {}) {
  const { bankCashTransactionsTable } = await accountTables();
  const rows = (await db.select().from(bankCashTransactionsTable).where(eq(bankCashTransactionsTable.organizationId, org))).filter(dateRangeFilter(query, "transactionDate"));
  const docs = await documentsFor("bank-cash", rows.map((row: any) => Number(row.id)));
  const [accounts, clients, groups] = await Promise.all([
    db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, org)), contactsFor(), transactionGroups(org),
  ]);
  const clearingId = (accounts as any[]).find((account) => account.systemRole === GROUP_CLEARING_ROLE)?.id ?? null;
  const byId = (id: any) => accounts.find((account: any) => Number(account.id) === Number(id));
  const groupById = new Map(groups.map((group: any) => [Number(group.id), group]));
  return rows.map((row: any) => {
    const group = row.groupId ? groupById.get(Number(row.groupId)) : undefined;
    const counterId = row.transferToAccountId || entryCounterAccountId(row, clearingId);
    const account = byId(row.bankCashAccountId), counter = byId(counterId);
    const creditContact = clients.find((contact: any) => Number(contact.id) === Number(row.creditContactId));
    const debitContact = clients.find((contact: any) => Number(contact.id) === Number(row.debitContactId));
    const client = clients.find((contact: any) => Number(contact.id) === Number(row.clientId)) || creditContact || debitContact;
    return {
      ...row, paymentDate: row.transactionDate, accountName: account?.accountName || "", accountDisplay: account ? accountLabel(account) : "",
      counterAccountDisplay: counter ? accountLabel(counter) : "", // "Bank Charges Account" shows where the charges were paid from (older entries: the bank/cash account).
      bankChargesAccountDisplay: m(row.bankCharges) > 0 && byId(row.bankChargesPaidFromAccountId || row.bankCashAccountId) ? accountLabel(byId(row.bankChargesPaidFromAccountId || row.bankCashAccountId)) : "",
      bankChargesExpenseDisplay: byId(row.bankChargesAccountId) ? accountLabel(byId(row.bankChargesAccountId)) : "", clientName: client?.name || "", clientDisplay: client ? contactOptionLabel(client) : "",
      creditContactName: creditContact?.name || "", creditContactDisplay: creditContact ? contactOptionLabel(creditContact) : "",
      debitContactName: debitContact?.name || "", debitContactDisplay: debitContact ? contactOptionLabel(debitContact) : "",
      paymentMethod: row.paymentMethod || "", period: row.period || "", bankCharges: m(row.bankCharges), transactionFees: m(row.transactionFees),
      notes: row.remarks || "", documents: docs.get(Number(row.id)) || [],
      groupId: group ? Number(group.id) : null, groupName: group?.name || "", groupStatementHead: group?.statementHead || "",
    };
  }).sort((a: any, b: any) => String(b.transactionDate).localeCompare(String(a.transactionDate)) || Number(b.id) - Number(a.id));
}
router.get("/bank-cash-transactions/options", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.bank_cash.view")) return;
  const accounts = r.query.clientsOnly === "1" ? [] : (await coa(r.acc.org)).filter((account: any) => account.isActive !== false);
  const clients = await contactsFor();
  s.json({
    accounts: accounts.map((account: any) => ({ id: account.id, accountCode: account.accountCode, accountName: account.accountName, accountType: account.accountType, isActive: account.isActive, isBankCash: account.isBankCash, systemRole: account.systemRole || "" })),
    // Every contact (any type), for the optional Credit/Debit Name.
    clients: clients.filter((client: any) => client.isActive !== false).map((client: any) => ({ id: client.id, name: client.name, type: client.type || "client", dualRole: client.dualRole === true, contactCode: client.contactCode || "", displayName: contactOptionLabel(client) })), paymentMethods,
    groups: (await transactionGroups(r.acc.org))
      .filter((group: any) => group.isActive !== false)
      .map((group: any) => ({ id: group.id, name: group.name, statementHead: group.statementHead || "" }))
      .sort((a: any, b: any) => a.name.localeCompare(b.name)),
  });
});
router.get("/bank-cash-transactions", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.bank_cash.view")) return;
  try {
    await reconcileBankCashCharges(r.acc.org);
    // ?excludeOpening=true leaves out Opening Balance entries (shown elsewhere).
    const rows = (await bankCashRows(r.acc.org, r.query))
      .filter((row: any) => !flag(r.query.excludeOpening) || row.transactionTypeName !== "Opening Balance")
      .filter(matchesSearch(r.query.search));
    s.json(listResponse(rows, r));
  } catch (error: any) {
    s.status(error?.status || 500).json({ error: error?.message || "Failed to load bank and cash transactions" });
  }
});
async function createBankCash(r: any, s: any, source: "bank-cash" | "opening-balance") {
  const accounts = hasCharges(r.body?.bankCharges) ? await chartWithBankChargesLedger(r.acc.org) : await coa(r.acc.org);
  let input: ReturnType<typeof prepareBankCash>;
  const isOpening = source === "opening-balance";
  let groupId: number | null;
  try {
    input = prepareBankCash(r.body, accounts, await contactsFor(), day());
    groupId = resolveTransactionGroup(r.body.groupId, await transactionGroups(r.acc.org), !isOpening);
  }
  catch (error: any) { return s.status(400).json({ error: error.message }); }
  const { bankCashTransactionsTable } = await accountTables();
  const [row] = await db.insert(bankCashTransactionsTable).values({
    ...input,
    groupId,
    organizationId: r.acc.org,
    transactionTypeId: r.body.transactionTypeId || null,
    transactionTypeName: isOpening ? "Opening Balance" : String(r.body.transactionTypeName || r.body.typeName || "Bank/Cash Transaction"),
    mode: isOpening ? "Credit" : input.mode,
    reference: input.reference || await nextReference(r.acc.org, isOpening ? "OB" : "BC"),
    createdByUserId: Number(r.acc.user.id),
  }).returning();
  if (r.body.document) await saveAccountDocument(r.acc.org, Number(r.acc.user.id), "bank-cash", Number(row.id), r.body.document);
  s.status(201).json({ ...row, documents: (await documentsFor("bank-cash", [Number(row.id)])).get(Number(row.id)) || [] });
}
/* DISABLED: Opening Balances is handled through Bank & Cash; keep implementation available without exposing a separate submodule route.
router.post("/opening-balances", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.opening_balances.create")) return;
  return createBankCash(r, s, "opening-balance");
});
*/
router.post("/bank-cash-transactions", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.bank_cash.create")) return;
  return createBankCash(r, s, "bank-cash");
});
const noGroupMessage = "Choose a group for this entry (use Classify) before approval.";
async function approveBankCash(r: any, s: any) {
  if (!need(r, s, "accounts.bank_cash.approve")) return;
  const { bankCashTransactionsTable, accountDocumentsTable } = await accountTables();
  const [entry] = await db.select().from(bankCashTransactionsTable).where(eq(bankCashTransactionsTable.id, Number(r.params.id))).limit(1);
  if (!entry || Number(entry.organizationId) !== Number(r.acc.org)) return s.status(404).json({ error: "Bank/cash transaction not found" });
  if (entry.approvalStatus === "Rejected") return s.status(409).json({ error: "Rejected transaction cannot be approved" });
  if (entry.approvalStatus === "Approved") return s.json(entry);
  // Opening balances post no counter entry (Tally style): a bank or cash
  // account's opening is entered on the account itself in the Chart of
  // Accounts, with its Dr/Cr side. Legacy pending openings are not approved.
  if (entry.transactionTypeName === "Opening Balance")
    return s.status(409).json({ error: "Opening balances are no longer posted as Bank & Cash entries. Reject this entry and enter the opening amount with Dr/Cr on the account in the Chart of Accounts." });
  const approvers = JSON.parse(String(entry.approvedByUserIds || "[]")) as number[];
  if (approvers.includes(Number(r.acc.user.id))) return s.status(409).json({ error: "You already approved this transaction" });
  const nextApprovers = [...approvers, Number(r.acc.user.id)], nextLevel = Number(entry.approvalLevel || 0) + 1;
  if (nextLevel < Number(entry.requiredApprovals || 1)) {
    const [updated] = await db.update(bankCashTransactionsTable).set({ approvalLevel: nextLevel, approvedByUserIds: JSON.stringify(nextApprovers), approvalRemarks: String(r.body.remarks || ""), updatedAt: new Date() }).where(eq(bankCashTransactionsTable.id, entry.id)).returning();
    return s.json(updated);
  }
  const accounts = await coa(r.acc.org);
  const byId = (id: any) => accounts.find((a: any) => Number(a.id) === Number(id));
  // Balancing side: the entry's explicit counter account (older entries), else
  // the group clearing ledger; the group itself stays a label.
  const clearing = entry.groupId && !entry.counterAccountId && String(entry.mode).toLowerCase() !== "transfer" ? await groupClearingAccount(r.acc.org) : null;
  if (clearing && !accounts.some((a: any) => Number(a.id) === Number(clearing.id))) accounts.push(clearing);
  const counterId = entryCounterAccountId(entry, clearing ? Number(clearing.id) : null);
  const bank = byId(entry.bankCashAccountId), transferTo = byId(entry.transferToAccountId), counter = byId(counterId);
  const cash = accounts.find((a: any) => a.accountCode === "1030"), capital = accounts.find((a: any) => a.accountCode === "3000");
  if (counter && bank && Number(counter.id) === Number(bank.id))
    return s.status(400).json({ error: `The counter account is the same as the Account Name (${bank.accountName}).` });
  if (!bank || bank.isActive === false || (counterId && (!counter || counter.isActive === false)) || (entry.transferToAccountId && (!transferTo || transferTo.isActive === false)))
    return s.status(400).json({ error: "Choose valid active transaction accounts before approval" });
  const mode = String(entry.mode || "Credit").toLowerCase();
  const typeName = String(entry.transactionTypeName || "").toLowerCase();
  let lines: any[] = [];
  let voucherType = entry.transactionTypeName === "Opening Balance" ? "Opening Balance" : mode === "transfer" ? "Contra" : mode === "debit" ? "Payment" : "Receipt";
  if (mode === "transfer") {
    if (!transferTo) return s.status(400).json({ error: "Transfer destination account is missing" });
    lines = [{ accountId: transferTo.id, debit: m(entry.amount) }, { accountId: bank.id, credit: m(entry.amount) }];
  } else if (mode === "debit") {
    // No default Misc Expense: the entry must name its counter account.
    const debitAccount = counter;
    if (!debitAccount) return s.status(400).json({ error: noGroupMessage });
    lines = [{ accountId: debitAccount.id, debit: m(entry.amount) }, { accountId: bank.id, credit: m(entry.amount) }];
  } else {
    // Only legacy Opening Balance entries post against Capital; a receipt must
    // name its counter account.
    const creditAccount = entry.transactionTypeName === "Opening Balance" ? (bank.accountType === "Asset" || bank.accountType === "Expense" ? capital : bank) : counter;
    if (!creditAccount && entry.transactionTypeName !== "Opening Balance") return s.status(400).json({ error: noGroupMessage });
    const debitAccount = entry.transactionTypeName === "Opening Balance" && creditAccount?.id === bank.id ? cash : bank;
    if (!creditAccount || !debitAccount) return s.status(400).json({ error: "Opening balance counter account is missing" });
    lines = [{ accountId: debitAccount.id, debit: m(entry.amount) }, { accountId: creditAccount.id, credit: m(entry.amount) }];
  }
  let chargeLines: any[] = [];
  try { chargeLines = buildBankChargeJournalLines(entry, accounts); }
  catch (error: any) { return s.status(400).json({ error: error.message }); }
  const clients = await contactsFor();
  const journal = await post(r.acc.org, {
    entryDate: entry.transactionDate,
    reference: `AUTO:BANKCASH:${r.acc.org}:${entry.id}`,
    description: `${entry.transactionTypeName} - ${bank.accountName}`,
    sourceType: "Bank Cash Transaction",
    sourceId: entry.id,
    voucherType,
    tallyVoucherType: voucherType === "Opening Balance" ? "Journal" : voucherType,
    metadata: {
      bankCashTransactionId: entry.id, mode: entry.mode, documentReference: entry.reference,
      clientId: entry.clientId, creditContactId: entry.creditContactId || null, debitContactId: entry.debitContactId || null,
      creditContactName: clients.find((client: any) => Number(client.id) === Number(entry.creditContactId))?.name || "",
      debitContactName: clients.find((client: any) => Number(client.id) === Number(entry.debitContactId))?.name || "",
      paymentMethod: entry.paymentMethod || "", notes: entry.remarks || "",
      period: entry.period || "", bankCharges: m(entry.bankCharges), transactionFees: m(entry.transactionFees)
    },
    lines,
  }, Number(r.acc.user.id));
  if (chargeLines.length > 0) {
    await post(r.acc.org, {
      entryDate: entry.transactionDate,
      reference: `AUTO:BANKCASH:CHARGES:${r.acc.org}:${entry.id}`,
      description: `${[m(entry.bankCharges) > 0 ? "Bank Charges" : "", m(entry.transactionFees) > 0 ? "Transaction Fees" : ""].filter(Boolean).join(" & ")} - ${bank.accountName}`,
      sourceType: "Bank Cash Transaction Charges",
      sourceId: entry.id,
      voucherType: "Payment",
      tallyVoucherType: "Payment",
      metadata: {
        bankCashTransactionId: entry.id,
        mode: entry.mode,
        documentReference: entry.reference,
        clientId: entry.clientId,
        creditContactId: entry.creditContactId || null,
        debitContactId: entry.debitContactId || null,
        creditContactName: clients.find((client: any) => Number(client.id) === Number(entry.creditContactId))?.name || "",
        debitContactName: clients.find((client: any) => Number(client.id) === Number(entry.debitContactId))?.name || "",
        paymentMethod: entry.paymentMethod || "",
        notes: `${m(entry.bankCharges) > 0 ? "Bank charges" : "Transaction fees"} for ${entry.remarks || entry.reference}`,
        period: entry.period || "",
        bankCharges: m(entry.bankCharges),
        transactionFees: m(entry.transactionFees),
        isBankChargeEntry: true,
      },
      lines: chargeLines,
    }, Number(r.acc.user.id));
  }
  const [updated] = await db.update(bankCashTransactionsTable).set({ counterAccountId: counter ? Number(counter.id) : entry.counterAccountId ?? null, status: "Approved", approvalStatus: "Approved", approvalLevel: nextLevel, approvedByUserIds: JSON.stringify(nextApprovers), approvalRemarks: String(r.body.remarks || ""), journalEntryId: journal.id, updatedAt: new Date() }).where(eq(bankCashTransactionsTable.id, entry.id)).returning();
  await db.update(accountDocumentsTable).set({ journalEntryId: journal.id }).where(and(eq(accountDocumentsTable.sourceType, "bank-cash"), eq(accountDocumentsTable.sourceId, entry.id)));
  return s.json(updated);
}
router.post("/bank-cash-transactions/:id/approve", approveBankCash);
// Repairs legacy approved entries whose charges were never split into their
// own journal. Approval now posts the charges journal itself, so this only has
// to run once per organization per server start, not on every list read.
const reconciledChargeOrgs = new Set<number>();
async function reconcileBankCashCharges(org: number) {
  if (reconciledChargeOrgs.has(org)) return;
  reconciledChargeOrgs.add(org);
  try {
    const { bankCashTransactionsTable } = await accountTables();
    const txs = await db
      .select()
      .from(bankCashTransactionsTable)
      .where(and(eq(bankCashTransactionsTable.organizationId, org), eq(bankCashTransactionsTable.approvalStatus, "Approved")));
    const chargedTxs = (txs as any[]).filter((t) => m(t.bankCharges) > 0);
    if (chargedTxs.length === 0) return;

    const allJournals = await db
      .select()
      .from(journalEntriesTable)
      .where(eq(journalEntriesTable.organizationId, org));

    const existingChargeJournals = new Set(
      (allJournals as any[])
        .filter((j) => j.sourceType === "Bank Cash Transaction Charges" || (typeof j.reference === "string" && j.reference.includes(":CHARGES:")))
        .map((j) => Number(j.sourceId || j.metadata?.bankCashTransactionId))
    );

    const accounts = await coa(org);
    // Legacy entries posted their charges inline to 5150: those are moved out
    // to a charges journal on the same account. Otherwise only the account the
    // user chose on the entry is used; nothing is posted to a default account.
    const legacyChargeAccount = (accounts as any[]).find((a) => a.accountCode === "5150");

    for (const t of chargedTxs) {
      if (existingChargeJournals.has(Number(t.id))) continue;
      let chargeAccount: any = t.bankChargesAccountId ? (accounts as any[]).find((a) => Number(a.id) === Number(t.bankChargesAccountId)) : null;

      const bank = (accounts as any[]).find((a) => Number(a.id) === Number(t.bankCashAccountId));
      if (!bank) continue;

      const mainJournal = (allJournals as any[]).find(
        (j) => Number(j.id) === Number(t.journalEntryId) ||
          (j.sourceType === "Bank Cash Transaction" && Number(j.sourceId) === Number(t.id)) ||
          j.reference === `AUTO:BANKCASH:${org}:${t.id}`
      );

      if (mainJournal) {
        const lines = await db
          .select()
          .from(journalLinesTable)
          .where(eq(journalLinesTable.journalEntryId, mainJournal.id));
        const has5150 = Boolean(legacyChargeAccount) && (lines as any[]).some((l) => l.accountCode === "5150" || Number(l.accountId) === Number(legacyChargeAccount.id));
        if (has5150 && !chargeAccount) chargeAccount = legacyChargeAccount;

        if (has5150) {
          const line5150 = (lines as any[]).find((l) => l.accountCode === "5150" || Number(l.accountId) === Number(legacyChargeAccount.id));
          if (line5150) {
            await db.delete(journalLinesTable).where(eq(journalLinesTable.id, line5150.id));
          }
          if (String(t.mode).toLowerCase() === "credit") {
            const bankLine = (lines as any[]).find((l) => Number(l.accountId) === Number(t.bankCashAccountId) && m(l.debit) > 0);
            if (bankLine) {
              await db.update(journalLinesTable).set({ debit: m(t.amount) }).where(eq(journalLinesTable.id, bankLine.id));
            }
          } else {
            const bankLine = (lines as any[]).find((l) => Number(l.accountId) === Number(t.bankCashAccountId) && m(l.credit) > 0);
            if (bankLine) {
              await db.update(journalLinesTable).set({ credit: m(t.amount) }).where(eq(journalLinesTable.id, bankLine.id));
            }
          }
        }
      }

      if (!chargeAccount) continue;
      const bankCharges = m(t.bankCharges);
      const chargeLines = [
        { accountId: chargeAccount.id, debit: bankCharges, credit: 0 },
        { accountId: Number(t.bankChargesPaidFromAccountId || bank.id), debit: 0, credit: bankCharges },
      ];
      await post(org, {
        entryDate: t.transactionDate,
        reference: `AUTO:BANKCASH:CHARGES:${org}:${t.id}`,
        description: `Bank Charges - ${bank.accountName}`,
        sourceType: "Bank Cash Transaction Charges",
        sourceId: t.id,
        voucherType: "Payment",
        tallyVoucherType: "Payment",
        metadata: {
          bankCashTransactionId: t.id,
          mode: t.mode,
          documentReference: t.reference,
          clientId: t.clientId,
          creditContactId: t.creditContactId || null,
          debitContactId: t.debitContactId || null,
          paymentMethod: t.paymentMethod || "",
          notes: t.remarks ? `Bank charges for ${t.remarks}` : `Bank charges for ${t.reference}`,
          period: t.period || "",
          bankCharges,
          transactionFees: m(t.transactionFees),
          isBankChargeEntry: true,
        },
        lines: chargeLines,
      }, t.createdByUserId ? Number(t.createdByUserId) : 1);
    }
  } catch (err) {
    reconciledChargeOrgs.delete(org); // try again on the next read
    console.error("Failed to reconcile bank cash charges:", err);
  }
}
// DISABLED: Opening Balances approval uses Bank & Cash routes now.
async function rejectBankCash(r: any, s: any) {
  if (!need(r, s, "accounts.bank_cash.reject")) return;
  const remarks = String(r.body.remarks || "").trim();
  if (!remarks) return s.status(400).json({ error: "Rejection remarks are required" });
  const { bankCashTransactionsTable } = await accountTables();
  const filter = and(eq(bankCashTransactionsTable.organizationId, r.acc.org), eq(bankCashTransactionsTable.id, Number(r.params.id)));
  const [entry] = await db.select().from(bankCashTransactionsTable).where(filter).limit(1);
  if (!entry) return s.status(404).json({ error: "Bank/cash transaction not found" });
  if (entry.approvalStatus === "Approved") return s.status(409).json({ error: "Approved transaction cannot be rejected" });
  if (entry.approvalStatus === "Rejected") return s.json(entry);
  const [updated] = await db.update(bankCashTransactionsTable).set({ status: "Rejected", approvalStatus: "Rejected", rejectedByUserId: Number(r.acc.user.id), rejectedAt: new Date(), rejectionRemarks: remarks, updatedAt: new Date() }).where(filter).returning();
  if (!updated) return s.status(404).json({ error: "Bank/cash transaction not found" });
  s.json(updated);
}
router.post("/bank-cash-transactions/:id/reject", rejectBankCash);

// ── Groups ─────────────────────────────────────────────────────────────────
// A group is a reporting label on Bank & Cash entries; see lib/accountGroups.
const UNGROUPED = "ungrouped";
// Bank & Cash entries a group statement covers (legacy opening balances and
// rejected entries never count).
const groupableBankCash = (row: any) =>
  row.transactionTypeName !== "Opening Balance" && row.approvalStatus !== "Rejected";
async function groupUsage(org: number) {
  const { bankCashTransactionsTable } = await accountTables();
  const rows = await db.select().from(bankCashTransactionsTable).where(eq(bankCashTransactionsTable.organizationId, org));
  const usage = new Map<number, number>();
  for (const row of rows as any[])
    if (row.groupId) usage.set(Number(row.groupId), (usage.get(Number(row.groupId)) || 0) + 1);
  return { rows: rows as any[], usage };
}
router.get("/groups/statement-heads", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.groups.view")) return;
  s.json(STATEMENT_HEADS);
});
router.get("/groups/master", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.groups.view")) return;
  const [groups, { usage }] = await Promise.all([transactionGroups(r.acc.org), groupUsage(r.acc.org)]);
  s.json(groups
    .map((group: any) => ({ ...group, usageCount: usage.get(Number(group.id)) || 0 }))
    .sort((a: any, b: any) => String(a.name).localeCompare(String(b.name))));
});
router.post("/groups", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.groups.create")) return;
  const { accountGroupsTable } = await accountTables();
  let patch: Record<string, any>;
  try { patch = prepareGroupInput(r.body, await transactionGroups(r.acc.org), null, 0); }
  catch (error: any) { return s.status(400).json({ error: error.message }); }
  const [row] = await db.insert(accountGroupsTable).values({
    organizationId: r.acc.org, ...patch, groupKind: "transaction", tallyGroupName: "",
    isSystem: false, isActive: true, createdByUserId: Number(r.acc.user.id),
  }).returning();
  s.status(201).json({ ...row, usageCount: 0 });
});
router.patch("/groups/:id", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.groups.update")) return;
  const { accountGroupsTable } = await accountTables();
  const groups = await transactionGroups(r.acc.org);
  const existing = groups.find((group: any) => Number(group.id) === Number(r.params.id));
  if (!existing) return s.status(404).json({ error: "Group not found" });
  const usage = (await groupUsage(r.acc.org)).usage.get(Number(existing.id)) || 0;
  let patch: Record<string, any>;
  try { patch = prepareGroupInput(r.body, groups, existing, usage); }
  catch (error: any) { return s.status(400).json({ error: error.message }); }
  const [row] = await db.update(accountGroupsTable).set({ ...patch, updatedAt: new Date() }).where(eq(accountGroupsTable.id, existing.id)).returning();
  s.json({ ...row, usageCount: usage });
});
router.delete("/groups/:id", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.groups.delete")) return;
  const { accountGroupsTable } = await accountTables();
  const existing = (await transactionGroups(r.acc.org)).find((group: any) => Number(group.id) === Number(r.params.id));
  if (!existing) return s.status(404).json({ error: "Group not found" });
  const usage = (await groupUsage(r.acc.org)).usage.get(Number(existing.id)) || 0;
  if (usage) return s.status(409).json({ error: `"${existing.name}" is used in ${usage} transaction${usage === 1 ? "" : "s"}. Deactivate it instead of deleting.` });
  await db.delete(accountGroupsTable).where(eq(accountGroupsTable.id, existing.id));
  s.json({ deleted: true });
});
// Per-group totals for the period; amounts count approved (posted) entries,
// pending ones are only counted. Transaction lists load per group on demand.
router.get("/groups/summary", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.groups.view")) return;
  let inRange: (row: any) => boolean;
  try { inRange = dateRangeFilter(r.query, "transactionDate"); }
  catch (error: any) { return s.status(error.status || 400).json({ error: error.message }); }
  const wanted = new Set(String(r.query.groupIds || "").split(",").map((v) => v.trim()).filter(Boolean));
  const [groups, { rows }] = await Promise.all([transactionGroups(r.acc.org), groupUsage(r.acc.org)]);
  const known = new Set(groups.map((group: any) => Number(group.id)));
  const totals = new Map<string, any>();
  const bucket = (key: string) => {
    if (!totals.has(key)) totals.set(key, { count: 0, pendingCount: 0, inflow: 0, outflow: 0, transfer: 0 });
    return totals.get(key);
  };
  for (const row of rows.filter(groupableBankCash).filter(inRange)) {
    const key = row.groupId && known.has(Number(row.groupId)) ? String(row.groupId) : UNGROUPED;
    const total = bucket(key);
    if (row.approvalStatus !== "Approved") { total.pendingCount += 1; continue; }
    const move = groupMovement(row);
    total.count += 1;
    total.inflow = m(total.inflow + move.inflow);
    total.outflow = m(total.outflow + move.outflow);
    total.transfer = m(total.transfer + move.transfer);
  }
  const summary = (key: string, group: any) => {
    const total = totals.get(key) || { count: 0, pendingCount: 0, inflow: 0, outflow: 0, transfer: 0 };
    return { ...total, net: m(total.inflow - total.outflow), ...group };
  };
  const list = groups
    .filter((group: any) => !wanted.size || wanted.has(String(group.id)))
    .map((group: any) => summary(String(group.id), {
      key: String(group.id), id: group.id, name: group.name, statementHead: group.statementHead || "", isActive: group.isActive !== false,
    }))
    // Inactive groups appear only when they have activity in the period.
    .filter((group: any) => group.isActive || group.count || group.pendingCount)
    .sort((a: any, b: any) => String(a.name).localeCompare(String(b.name)));
  if (!wanted.size || wanted.has(UNGROUPED))
    list.push(summary(UNGROUPED, { key: UNGROUPED, id: null, name: "Ungrouped", statementHead: "", isActive: true }));
  s.json(list);
});
router.get("/groups/:id/transactions", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.groups.view")) return;
  const ungrouped = r.params.id === UNGROUPED;
  const groups = await transactionGroups(r.acc.org);
  const known = new Set(groups.map((group: any) => Number(group.id)));
  if (!ungrouped && !known.has(Number(r.params.id))) return s.status(404).json({ error: "Group not found" });
  let rows: any[];
  try { rows = await bankCashRows(r.acc.org, r.query); }
  catch (error: any) { return s.status(error.status || 500).json({ error: error.message }); }
  let running = 0;
  const items = rows
    .filter(groupableBankCash)
    .filter((row: any) => ungrouped
      ? !row.groupId || !known.has(Number(row.groupId))
      : Number(row.groupId) === Number(r.params.id))
    .sort((a: any, b: any) => String(a.transactionDate).localeCompare(String(b.transactionDate)) || Number(a.id) - Number(b.id))
    .map((row: any) => {
      const move = groupMovement(row);
      const posted = row.approvalStatus === "Approved";
      if (posted) running = m(running + move.inflow - move.outflow);
      return {
        id: row.id, transactionDate: row.transactionDate, reference: row.reference, mode: row.mode,
        accountName: row.accountName, accountDisplay: row.accountDisplay, counterAccountDisplay: row.counterAccountDisplay,
        partyName: row.creditContactName || row.debitContactName || row.clientName || "",
        paymentMethod: row.paymentMethod, notes: row.remarks || "", approvalStatus: row.approvalStatus,
        ...move, runningNet: posted ? running : null,
      };
    });
  s.json(items);
});
// Sets the group of an entry (allowed at any status: it is a reporting
// label) and, while the entry awaits approval, its counter account.
router.patch("/bank-cash-transactions/:id/classify", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.bank_cash.update")) return;
  const { bankCashTransactionsTable } = await accountTables();
  const [entry] = await db.select().from(bankCashTransactionsTable).where(eq(bankCashTransactionsTable.id, Number(r.params.id))).limit(1);
  if (!entry || Number(entry.organizationId) !== Number(r.acc.org)) return s.status(404).json({ error: "Bank/cash transaction not found" });
  if (entry.approvalStatus === "Rejected") return s.status(409).json({ error: "A rejected transaction cannot be changed" });
  const patch: Record<string, any> = {};
  try {
    if (r.body.groupId !== undefined) patch.groupId = resolveTransactionGroup(r.body.groupId, await transactionGroups(r.acc.org), true);
    if (r.body.counterAccountId !== undefined && r.body.counterAccountId !== null && r.body.counterAccountId !== "" && Number(r.body.counterAccountId) !== Number(entry.counterAccountId || 0)) {
      if (entry.approvalStatus !== "Pending Approval") throw new Error("The counter account of a posted transaction cannot be changed");
      if (String(entry.mode).toLowerCase() === "transfer") throw new Error("Transfers have no counter account");
      const account = (await coa(r.acc.org)).find((a: any) => Number(a.id) === Number(r.body.counterAccountId) && a.isActive !== false);
      if (!account) throw new Error("Counter Account: choose a valid active COA account");
      if (Number(account.id) === Number(entry.bankCashAccountId)) throw new Error("Counter Account must be different from Account Name");
      patch.counterAccountId = Number(account.id);
    }
  } catch (error: any) { return s.status(400).json({ error: error.message }); }
  if (!Object.keys(patch).length) return s.json(entry);
  const [updated] = await db.update(bankCashTransactionsTable).set({ ...patch, updatedAt: new Date() }).where(eq(bankCashTransactionsTable.id, entry.id)).returning();
  s.json(updated);
});
// DISABLED: Opening Balances rejection uses Bank & Cash routes now.
router.get("/files/:sourceType/:file", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.bank_cash.view")) return;
  const sourceType = path.basename(String(r.params.sourceType));
  const fileName = path.basename(String(r.params.file));
  // The document must belong to this organization (folders are shared).
  const { accountDocumentsTable } = await accountTables();
  const [doc] = await db.select().from(accountDocumentsTable)
    .where(and(eq(accountDocumentsTable.organizationId, r.acc.org), eq(accountDocumentsTable.fileName, fileName))).limit(1);
  if (!doc) return s.status(404).json({ error: "File not found" });
  const target = await firstExistingPath([
    resolveUploadPath("accounts", sourceType, fileName),
    resolveUploadPath("accounts", String(r.acc.org), sourceType, fileName), // before the shared layout
  ]);
  return s.sendFile(target, { dotfiles: "deny" }, (error: any) => {
    if (error && !s.headersSent) s.status(404).json({ error: "File not found" });
  });
});
// Tally Export reports (Dr/Cr registers with Opening and Closing rows). Without
// ?report (or with report=vouchers) this route exports the TallyPrime ledgers
// and posted vouchers as before.
router.get("/tally/options", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.tally.view")) return;
  const [accounts, groups] = await Promise.all([coa(r.acc.org), transactionGroups(r.acc.org)]);
  s.json({
    reports: Object.entries(TALLY_REPORTS).map(([key, label]) => ({ key, label })),
    accounts: (accounts as any[]).map((account) => ({ id: account.id, accountCode: account.accountCode, accountName: account.accountName, accountType: account.accountType, isBankCash: Boolean(account.isBankCash), isActive: account.isActive !== false })),
    groups: (groups as any[]).map((group) => ({ id: group.id, name: group.name, statementHead: group.statementHead || "", isActive: group.isActive !== false })),
    statementHeads: [...STATEMENT_HEADS.map((head) => head.name), "Unmapped"],
  });
});
async function tallyReport(org: number, query: any): Promise<TallyReport> {
  const report = String(query.report || "") as TallyReportKey;
  if (!(report in TALLY_REPORTS)) throw Object.assign(new Error("Choose a report"), { status: 400 });
  const filters = parseTallyFilters(query);
  if (report === "payables" || report === "receivables")
    return buildDocumentReport(report, await exportPartyRows(report === "payables" ? "ap" : "ar", { org }), filters);
  const { bankCashTransactionsTable } = await accountTables();
  const [accounts, entries, journalLines, bankCash, groups] = await Promise.all([
    coa(org),
    db.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, org)),
    db.select().from(journalLinesTable).where(eq(journalLinesTable.organizationId, org)),
    db.select().from(bankCashTransactionsTable).where(eq(bankCashTransactionsTable.organizationId, org)),
    transactionGroups(org),
  ]);
  return buildLineReport({ report, accounts: accounts as any[], entries: entries as any[], journalLines: journalLines as any[], bankCash: bankCash as any[], groups: groups as any[], filters });
}
router.get("/tally/export", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.tally.export")) return;
  const format = String(r.query.format || "xml").toLowerCase();
  if (!["xml", "csv", "json"].includes(format)) return s.status(400).json({ error: "Unsupported Tally export format" });
  if (r.query.report && r.query.report !== "vouchers") {
    try {
      const report = await tallyReport(r.acc.org, r.query);
      const fileName = `${report.report}-${report.filters.dateFrom || "start"}-${report.filters.dateTo || day()}`;
      if (format === "json") return s.json(report);
      if (format === "csv") {
        s.setHeader("Content-Type", "text/csv; charset=utf-8");
        s.setHeader("Content-Disposition", `attachment; filename="${fileName}.csv"`);
        return s.send(tallyReportCsv(report));
      }
      s.setHeader("Content-Disposition", `attachment; filename="${fileName}.xml"`);
      return s.type("application/xml").send(tallyReportXml(report));
    } catch (error: any) {
      return s.status(error?.status || 500).json({ error: error?.message || "Failed to prepare the report" });
    }
  }
  const [accounts, entries, lines] = await Promise.all([
    coa(r.acc.org),
    db.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, r.acc.org)),
    db.select().from(journalLinesTable).where(eq(journalLinesTable.organizationId, r.acc.org)),
  ]);
  const activeAccounts = (accounts as any[]).filter((a) => a.isActive !== false);
  const postedEntries = (entries as any[]).filter((e) => String(e.status || "Posted").toLowerCase() === "posted");
  const entryLines = (entryId: any) => (lines as any[]).filter((l) => Number(l.journalEntryId) === Number(entryId));
  const ledgers = activeAccounts.map((a) => ({
    accountCode: a.accountCode,
    ledgerName: a.tallyLedgerName || a.accountName,
    parentGroup: a.tallyGroupName || a.groupName || (a.accountType === "Asset" ? "Current Assets" : a.accountType),
    accountType: a.accountType,
    openingBalance: m(a.openingBalance || 0),
    openingDrCr: openingSide(a.openingBalance),
    currentBalance: m(a.currentBalance || 0),
    balanceDrCr: openingSide(a.currentBalance),
  }));
  const vouchers = postedEntries.map((e) => ({
    voucherId: e.id,
    date: String(e.entryDate || "").slice(0, 10),
    reference: e.reference,
    voucherType: e.voucherType || "Journal",
    tallyVoucherType: e.tallyVoucherType || e.voucherType || "Journal",
    description: e.description,
    status: e.status,
    approvalStatus: e.approvalStatus,
    sourceType: e.sourceType,
    sourceId: e.sourceId,
  }));
  const voucherLines = postedEntries.flatMap((e) => entryLines(e.id).map((l) => ({
    voucherId: e.id,
    date: String(e.entryDate || "").slice(0, 10),
    reference: e.reference,
    voucherType: e.voucherType || "Journal",
    tallyVoucherType: e.tallyVoucherType || e.voucherType || "Journal",
    accountName: l.accountName,
    debit: m(l.debit),
    credit: m(l.credit),
    tallyAmount: (m(l.debit) > 0 ? m(l.debit) : -m(l.credit)).toFixed(2),
    narration: l.narration || e.description,
  })));
  if (format === "json") return s.json({ ledgers, vouchers, voucherLines });
  if (format === "csv") {
    const rows = [
      ["Record Type", "Account Code", "Ledger Name", "Parent Group", "Account Type", "Opening Balance", "Current Balance", "Voucher ID", "Date", "Reference", "Voucher Type", "Tally Voucher Type", "Account Name", "Debit", "Credit", "Tally Amount", "Narration"],
      ...ledgers.map((l) => ["Ledger", l.accountCode, l.ledgerName, l.parentGroup, l.accountType, l.openingBalance, l.currentBalance, "", "", "", "", "", "", "", "", "", ""]),
      ...voucherLines.map((l) => ["Voucher Line", "", "", "", "", "", "", l.voucherId, l.date, l.reference, l.voucherType, l.tallyVoucherType, l.accountName, l.debit, l.credit, l.tallyAmount, l.narration]),
    ];
    s.setHeader("Content-Type", "text/csv; charset=utf-8");
    s.setHeader("Content-Disposition", `attachment; filename="${downloadName("csv")}"`);
    return s.send(rows.map((row) => row.map(csv).join(",")).join("\n"));
  }
  // TallyPrime XML: debit amounts are negative (ISDEEMEDPOSITIVE Yes), credits positive.
  const ledgerXml = ledgers.map((a) => `<TALLYMESSAGE xmlns:UDF="TallyUDF"><LEDGER NAME="${xml(a.ledgerName)}" RESERVEDNAME=""><PARENT>${xml(a.parentGroup)}</PARENT><OPENINGBALANCE>${(-a.openingBalance).toFixed(2)}</OPENINGBALANCE></LEDGER></TALLYMESSAGE>`).join("");
  const voucherXml = postedEntries.map((e) => {
    const linesForEntry = entryLines(e.id);
    return `<TALLYMESSAGE xmlns:UDF="TallyUDF"><VOUCHER VCHTYPE="${xml(e.tallyVoucherType || e.voucherType || "Journal")}" ACTION="Create"><DATE>${tallyDate(e.entryDate)}</DATE><VOUCHERTYPENAME>${xml(e.tallyVoucherType || e.voucherType || "Journal")}</VOUCHERTYPENAME><VOUCHERNUMBER>${xml(e.reference)}</VOUCHERNUMBER><NARRATION>${xml(e.description)}</NARRATION>${linesForEntry.map((l) => { const debit = m(l.debit) > 0; const amount = debit ? -m(l.debit) : m(l.credit); return `<LEDGERENTRIES.LIST><LEDGERNAME>${xml(l.accountName)}</LEDGERNAME><ISDEEMEDPOSITIVE>${debit ? "Yes" : "No"}</ISDEEMEDPOSITIVE><AMOUNT>${amount.toFixed(2)}</AMOUNT></LEDGERENTRIES.LIST>`; }).join("")}</VOUCHER></TALLYMESSAGE>`;
  }).join("");
  const body = `<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>All Masters</REPORTNAME></REQUESTDESC><REQUESTDATA>${ledgerXml}${voucherXml}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
  s.setHeader("Content-Disposition", `attachment; filename="${downloadName("xml")}"`);
  s.type("application/xml").send(body);
});
router.get("/coa", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.chart_of_accounts.view")) return;
  const [accounts, used] = await Promise.all([coa(r.acc.org), usedAccountIds(r.acc.org)]);
  // hasTransactions: only the name (and bank/cash flag) can still be edited.
  s.json(accounts.map((account: any) => ({ ...account, hasTransactions: used.has(Number(account.id)) })));
});
router.get("/payment-accounts", async (r: any, s): Promise<any> => {
  if (
    !can(r, "accounts.accounts_receivable.edit") &&
    !can(r, "accounts.accounts_payable.edit")
  )
    return s.status(403).json({ error: "Missing payment permission" });
  s.json((await coa(r.acc.org)).filter((account: any) => account.isActive !== false));
});
router.get("/coa/summary", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.chart_of_accounts.view")) return;
  const a = await coa(r.acc.org);
  s.json({
    accounts: a,
    groups: Object.fromEntries(
      ["Asset", "Liability", "Equity", "Revenue", "Expense"].map((t) => [
        t,
        a.filter((x: any) => x.accountType === t),
      ]),
    ),
  });
});
router.post("/coa/migrate-canonical", async (r: any, s): Promise<any> => {
  if (need(r, s, "accounts.chart_of_accounts.edit"))
    s.json(await coa(r.acc.org));
});
// Opening balances are stored debit positive: a Dr opening is positive, a Cr
// opening negative. Screens and imports send an amount with a Dr/Cr side; a
// negative amount without a side is a Cr opening.
function signedOpening(source: any, fallback: unknown = 0) {
  const raw = source?.openingBalance ?? source?.["Opening Balance"] ?? source?.balance;
  const amount = m(raw === undefined || raw === null || raw === "" ? fallback : raw);
  const side = String(source?.openingBalanceSide ?? source?.["Dr/Cr"] ?? source?.["Opening Dr/Cr"] ?? source?.drCr ?? "").trim().toLowerCase();
  if (!side) return amount;
  if (side === "cr" || side === "credit") return -Math.abs(amount);
  if (side === "dr" || side === "debit") return Math.abs(amount);
  throw Object.assign(new Error(`Opening balance side must be Dr or Cr, not "${side}"`), { status: 400 });
}
const openingSide = (value: unknown) => (m(value) < 0 ? "Cr" : m(value) > 0 ? "Dr" : "");
router.post("/coa", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.chart_of_accounts.create")) return;
  try {
    const existing = await coa(r.acc.org);
    const input = accountInput(r.body, existing);
    const openingBalance = signedOpening(r.body, r.body.currentBalance ?? 0);
    const [x] = await db
      .insert(chartOfAccountsTable)
      .values({
        organizationId: r.acc.org,
        ...input,
        currentBalance: openingBalance,
        openingBalance,
        groupName: input.accountType,
        tallyLedgerName: input.accountName,
        tallyGroupName: input.accountType,
        description: String(r.body.description || ""),
        isActive: r.body.isActive !== false,
      })
      .returning();
    s.status(201).json(x);
  } catch (e: any) {
    s.status(409).json({ error: e.message || "Unable to create account" });
  }
});
router.post("/coa/import", async (r: any, s): Promise<any> => {
  if (!can(r, "accounts.chart_of_accounts.create") && !can(r, "accounts.chart_of_accounts.import")) {
    return s.status(403).json({ error: "Missing permission: accounts.chart_of_accounts.create or import" });
  }
  const rows = Array.isArray(r.body?.rows) ? r.body.rows : Array.isArray(r.body) ? r.body : [];
  if (!rows.length) return s.status(400).json({ error: "No import rows found" });
  if (rows.length > 5000) return s.status(400).json({ error: "Maximum 5000 rows can be imported at once" });

  const errors: string[] = [];
  const existing = await coa(r.acc.org);
  const seenCodes = new Set<string>();
  const validTypes = new Set(["Asset", "Liability", "Equity", "Revenue", "Expense"]);

  const prepared = rows.map((row: any, i: number) => {
    const rowNum = Number(row.rowNumber || i + 2);
    const accountCode = String(row.accountCode || row.code || row["Account Code"] || "").trim();
    const accountName = String(row.accountName || row.name || row["Account Name"] || "").trim();
    const rawType = String(row.accountType || row.type || row["Account Type"] || "").trim();
    
    // Normalize type to Title Case (Asset, Liability, Equity, Revenue, Expense)
    const matchedType = Array.from(validTypes).find(t => t.toLowerCase() === rawType.toLowerCase());
    const accountType = matchedType || rawType;
    let openingBalance = 0;
    try { openingBalance = signedOpening(row); } catch (error: any) { errors.push(`Row ${rowNum}: ${error.message}`); }
    const description = String(row.description ?? row.notes ?? row["Description"] ?? "").trim();

    if (!accountCode) errors.push(`Row ${rowNum}: Account Code is required`);
    if (!accountName) errors.push(`Row ${rowNum}: Account Name is required`);
    if (!accountType || !validTypes.has(accountType)) {
      errors.push(`Row ${rowNum}: Account Type must be Asset, Liability, Equity, Revenue, or Expense`);
    }

    const codeNorm = accountCode.toLowerCase();
    if (seenCodes.has(codeNorm)) {
      errors.push(`Row ${rowNum}: Duplicate Account Code "${accountCode}" in import file`);
    } else {
      seenCodes.add(codeNorm);
    }

    return {
      accountCode,
      accountName,
      accountType,
      openingBalance,
      description,
    };
  });

  if (errors.length) return s.status(400).json({ error: errors.join("\n") });

  let createdCount = 0;
  let updatedCount = 0;

  for (const item of prepared) {
    const existingAcc = existing.find(
      (a: any) => String(a.accountCode).trim().toLowerCase() === item.accountCode.toLowerCase()
    );

    if (existingAcc) {
      await db
        .update(chartOfAccountsTable)
        .set({
          accountName: item.accountName,
          accountType: item.accountType as any,
          normalizedAccountCode: norm(item.accountCode),
          normalizedAccountName: norm(item.accountName),
          groupName: item.accountType,
          tallyLedgerName: item.accountName,
          tallyGroupName: item.accountType,
          description: item.description || existingAcc.description,
          openingBalance: item.openingBalance,
          currentBalance: item.openingBalance,
          isActive: true,
        })
        .where(and(eq(chartOfAccountsTable.organizationId, r.acc.org), eq(chartOfAccountsTable.id, existingAcc.id)));
      updatedCount++;
    } else {
      await db
        .insert(chartOfAccountsTable)
        .values({
          organizationId: r.acc.org,
          accountCode: item.accountCode,
          accountName: item.accountName,
          accountType: item.accountType as any,
          normalizedAccountCode: norm(item.accountCode),
          normalizedAccountName: norm(item.accountName),
          groupName: item.accountType,
          tallyLedgerName: item.accountName,
          tallyGroupName: item.accountType,
          description: item.description,
          openingBalance: item.openingBalance,
          currentBalance: item.openingBalance,
          isActive: true,
        });
      createdCount++;
    }
  }

  s.status(201).json({ created: createdCount, updated: updatedCount, total: prepared.length });
});
router.get("/coa/export", async (r: any, s): Promise<any> => {
  if (!can(r, "accounts.chart_of_accounts.view") && !can(r, "accounts.chart_of_accounts.export")) {
    return s.status(403).json({ error: "Missing permission: accounts.chart_of_accounts.view" });
  }
  const accounts = await coa(r.acc.org);
  const rows = accounts.map((a: any) => ({
    "Account Code": String(a.accountCode || ""),
    "Account Name": String(a.accountName || ""),
    "Account Type": String(a.accountType || ""),
    "Opening Balance": Math.abs(m(a.openingBalance || 0)),
    "Opening Dr/Cr": openingSide(a.openingBalance),
    "Current Balance": Math.abs(m(a.currentBalance || 0)),
    "Balance Dr/Cr": openingSide(a.currentBalance),
    "Description": String(a.description || ""),
    "Status": a.isActive !== false ? "Active" : "Inactive",
  }));
  s.json({ rows });
});
router.patch("/coa/:id", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.chart_of_accounts.edit")) return;
  try {
    const id = Number(r.params.id);
    const existing = await coa(r.acc.org);
    const current = existing.find((account: any) => Number(account.id) === id);
    if (!current) return s.status(404).json({ error: "Account not found" });
    if (await accountHasTransactions(r.acc.org, id)) {
      // Transactions reference the account by id, and every balance (closing,
      // running balance per line, TB / BS / P&L, Tally) is derived from the
      // opening plus the journal lines. So the name, code, type and opening can
      // all change: journal line copies of the code and name are refreshed and
      // nothing else needs rewriting. A system account keeps its code (postings
      // find those accounts by code) and its type.
      const newOpening = r.body.openingBalance === undefined && r.body.openingBalanceSide === undefined
        ? m(current.openingBalance)
        : signedOpening(r.body, current.openingBalance ?? 0);
      const accountCode = r.body.accountCode === undefined ? String(current.accountCode) : String(r.body.accountCode).trim();
      if (!accountCode) return s.status(400).json({ error: "Account code is required" });
      const recoded = norm(accountCode) !== norm(current.accountCode);
      if (recoded && systemAccountCodes.has(String(current.accountCode).trim()))
        return s.status(409).json({ error: `${current.accountCode} is a system account: its code cannot be changed.` });
      if (recoded) {
        const duplicateCode = existing.find((account: any) => Number(account.id) !== id && norm(account.accountCode) === norm(accountCode));
        if (duplicateCode) return s.status(409).json({ error: `Account code already exists: ${duplicateCode.accountCode}` });
      }
      const accountType = r.body.accountType === undefined ? String(current.accountType) : String(r.body.accountType).trim();
      if (!accountTypes.includes(accountType as any)) return s.status(400).json({ error: "Account type must be Asset, Liability, Equity, Revenue or Expense" });
      const retyped = accountType !== String(current.accountType);
      // coa() resets system accounts (canonical, GST, system ledgers) to their
      // built-in type on every load, so a change would silently revert.
      if (retyped && isSystemAccountRow(current))
        return s.status(409).json({ error: `${current.accountName} is a system account: its type cannot be changed.` });
      const accountName = r.body.accountName === undefined ? current.accountName : validateAccountRename(current, r.body.accountName, existing);
      const renamed = accountName !== current.accountName;
      const oldTally = String(current.tallyLedgerName || "");
      const oldTallyGroup = String(current.tallyGroupName || "");
      const updates: any = {
        accountCode,
        normalizedAccountCode: norm(accountCode),
        accountType,
        // The closing balance moves by exactly the change in opening.
        openingBalance: newOpening,
        currentBalance: m(m(current.currentBalance) + newOpening - m(current.openingBalance)),
        ...(retyped
          ? {
              groupName: accountType,
              // A Tally group set separately (e.g. "Indirect Expenses") is kept.
              tallyGroupName: !oldTallyGroup || norm(oldTallyGroup) === norm(current.accountType) ? accountType : oldTallyGroup,
            }
          : {}),
        accountName,
        normalizedAccountName: norm(accountName),
        // The Tally ledger name follows the name unless it was set separately.
        tallyLedgerName: r.body.tallyLedgerName ? String(r.body.tallyLedgerName).trim() : (!oldTally || norm(oldTally) === norm(current.accountName) ? accountName : oldTally),
        description: String(r.body.description ?? current.description ?? ""),
        isBankCash: r.body.isBankCash === undefined ? Boolean(current.isBankCash) : r.body.isBankCash === true || String(r.body.isBankCash).toLowerCase() === "true",
        isActive: r.body.isActive === undefined ? current.isActive !== false : r.body.isActive !== false,
      };
      const [x] = await db.update(chartOfAccountsTable).set(updates)
        .where(and(eq(chartOfAccountsTable.organizationId, r.acc.org), eq(chartOfAccountsTable.id, id))).returning();
      if (renamed || recoded) await db.update(journalLinesTable).set({ accountCode: x.accountCode, accountName: x.accountName }).where(eq(journalLinesTable.accountId, id));
      return s.json(x);
    }
    const input = accountInput({ ...current, ...r.body }, existing, id);
    const openingBalance = signedOpening(r.body, r.body.currentBalance ?? current.openingBalance ?? current.currentBalance ?? 0);
    const updates: any = {
      ...input,
      groupName: input.accountType,
      tallyLedgerName: String(r.body.tallyLedgerName || input.accountName),
      tallyGroupName: input.accountType,
      description: String(r.body.description ?? current.description ?? ""),
      openingBalance,
      currentBalance: openingBalance,
      isActive: r.body.isActive !== false,
    };
    const [x] = await db
      .update(chartOfAccountsTable)
      .set(updates)
      .where(and(eq(chartOfAccountsTable.organizationId, r.acc.org), eq(chartOfAccountsTable.id, id)))
      .returning();
    await db.update(journalLinesTable).set({ accountCode: x.accountCode, accountName: x.accountName }).where(eq(journalLinesTable.accountId, id));
    s.json(x);
  } catch (e: any) {
    s.status(409).json({ error: e.message || "Unable to update account" });
  }
});
router.delete("/coa/:id", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.chart_of_accounts.delete")) return;
  const id = Number(r.params.id);
  const [account] = await db.select().from(chartOfAccountsTable).where(and(eq(chartOfAccountsTable.organizationId, r.acc.org), eq(chartOfAccountsTable.id, id))).limit(1);
  if (!account) return s.status(404).json({ error: "Account not found" });
  if (isSystemAccountRow(account))
    return s.status(409).json({ error: "Required system accounts cannot be deleted" });
  if ((await db.select().from(journalLinesTable).where(eq(journalLinesTable.accountId, id))).length)
    return s.status(409).json({ error: "Referenced accounts cannot be deleted. Deactivate the account instead." });
  const { bankCashTransactionsTable } = await accountTables();
  const bankRows = await db.select().from(bankCashTransactionsTable).where(eq(bankCashTransactionsTable.organizationId, r.acc.org));
  if (bankRows.some((row: any) => [row.bankCashAccountId, row.transferToAccountId, row.counterAccountId].some((value) => Number(value) === id)))
    return s.status(409).json({ error: "Referenced accounts cannot be deleted. Deactivate the account instead." });
  await db.delete(chartOfAccountsTable).where(eq(chartOfAccountsTable.id, id));
  s.status(204).send();
});
router.get("/journal-entries", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.journal_entries.view")) return;
  try {
    await reconcileBankCashCharges(r.acc.org);
    const search = norm(r.query.search || "");
    let x = (await db
      .select()
      .from(journalEntriesTable)
      .where(eq(journalEntriesTable.organizationId, r.acc.org))
      .orderBy(desc(journalEntriesTable.entryDate))).filter(dateRangeFilter(r.query, "entryDate"));
    if (search) {
      x = x.filter((row: any) => [
        row.reference,
        row.description,
        row.voucherType,
        row.status,
        row.approvalStatus,
        row.metadata?.documentReference,
        row.metadata?.invoiceReference,
        row.metadata?.vendorName,
        row.metadata?.clientName,
        row.metadata?.notes,
        row.metadata?.remarks,
      ].some((value) => norm(value).includes(search)));
    }
    const enriched = x.map((row: any) => {
      const docRef = String(row.metadata?.documentReference || "").trim();
      if (docRef && typeof row.reference === "string" && row.reference.startsWith("AUTO:") && !row.reference.includes(docRef)) {
        return { ...row, reference: `${docRef} (${row.reference})` };
      }
      return row;
    });
    s.json(pg(enriched, r));
  } catch (error: any) {
    s.status(error?.status || 500).json({ error: error?.message || "Failed to load journal entries" });
  }
});
router.get("/journal-entries/:id/lines", async (r: any, s): Promise<any> => {
  if (need(r, s, "accounts.journal_entries.view"))
    s.json(
      await db
        .select()
        .from(journalLinesTable)
        .where(
          and(
            eq(journalLinesTable.organizationId, r.acc.org),
            eq(journalLinesTable.journalEntryId, Number(r.params.id)),
          ),
        ),
    );
});
router.post("/journal-entries", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.journal_entries.create")) return;
  try {
    s.status(201).json(await post(r.acc.org, r.body, r.acc.user.id));
  } catch (e: any) {
    s.status(400).json({ error: e.message });
  }
});
router.delete("/journal-entries/:id", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.journal_entries.delete")) return;
  // Journals are never erased: deletion posts a reversing entry after a
  // second user's approval (/deletion-requests).
  return s.status(409).json({ error: "Posted documents are deleted by reversal, which needs Delete Approve. Use the Delete button on the document." });
});
for (const c of [
  {
    p: "ap",
    t: accountsPayableTable,
    k: "accounts.accounts_payable",
    paid: "paidAmount",
    done: "Paid",
  },
  {
    p: "ar",
    t: accountsReceivableTable,
    k: "accounts.accounts_receivable",
    paid: "receivedAmount",
    done: "Received",
  },
] as const) {
  router.get(`/${c.p}`, async (r: any, s): Promise<any> => {
    if (!need(r, s, `${c.k}.view`)) return;
    try {
      const dateField = c.p === "ap" ? "billDate" : "invoiceDate";
      const search = norm(r.query.search || "");
      const allRows = await db.select().from(c.t).where(eq(c.t.organizationId, r.acc.org)).orderBy(desc(c.t.createdAt));
      let rows = allRows.filter(dateRangeFilter(r.query, dateField));
      if (search) rows = rows.filter((row: any) => [row.invoiceNumber, row.creditNoteNumber, row.linkedInvoiceNumber, row.billNumber, row.againstBillNumber, row.clientName, row.vendorName, row.notes, row.status, row.sourceType].some((value) => norm(value).includes(search)));
      const enriched = c.p === "ap" ? await enrichPayables(rows as any[]) : await enrichReceivables(rows as any[]);
      if (c.p === "ap") {
        const [journals, accounts] = await Promise.all([
          db.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, r.acc.org)),
          db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, r.acc.org)),
        ]);
        const [vendorPayments, bulks] = await Promise.all([
          db.select().from(vendorPaymentsTable).where(eq(vendorPaymentsTable.organizationId, r.acc.org)),
          db.select().from((await accountTables()).bulkPaymentsTable).where(eq((await accountTables()).bulkPaymentsTable.organizationId, r.acc.org)),
        ]);
        const bulkNumbers = new Map((bulks as any[]).map((bulk) => [Number(bulk.id), bulk.bulkNumber]));
        const sharedBills = sharedBillNumbers(allRows as any[]);
        for (const row of enriched as any[]) {
          if (row.sourceType === "Purchase Invoice") {
            // Each approved vendor payment, so it can be opened (and deleted).
            row.paymentHistory = (vendorPayments as any[])
              .filter((payment) => payment.status === "Approved" && vendorPaymentTargetsBill(payment, row, sharedBills))
              .map((payment) => {
                const from = accounts.find((account: any) => Number(account.id) === Number(payment.settlementAccountId));
                return {
                  id: `vp-${payment.id}`, vendorPaymentId: payment.id, paymentNumber: payment.paymentNumber, journalEntryId: payment.journalEntryId ?? null,
                  bulkPaymentId: payment.bulkPaymentId ?? null, bulkNumber: bulkNumbers.get(Number(payment.bulkPaymentId)) || "",
                  sourceType: "Vendor Payment", paymentDate: payment.paymentDate, vendorName: row.vendorName,
                  fromAccountName: from?.accountName || "", toAccountName: "Accounts Payable", accountName: from?.accountName || "",
                  paymentMethod: payment.paymentMode || "", mode: "Debit", amount: m(payment.amount),
                  reference: payment.transactionReference || payment.paymentNumber, notes: payment.notes || "",
                  tdsAmount: m(payment.tdsAmount), bankCharges: m(payment.bankCharges),
                };
              })
              .sort((a, b) => String(b.paymentDate).localeCompare(String(a.paymentDate)));
            continue;
          }
          row.paymentHistory = manualApPayments(row, journals, accounts, vendorPayments as any[], sharedBills);
        }
      }
      if (c.p === "ar") {
        const [journals, accounts] = await Promise.all([
          db.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, r.acc.org)),
          db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, r.acc.org)),
        ]);
        const [salesPayments, bulks] = await Promise.all([
          db.select().from(salesPaymentsTable),
          db.select().from((await accountTables()).bulkPaymentsTable).where(eq((await accountTables()).bulkPaymentsTable.organizationId, r.acc.org)),
        ]);
        const bulkNumbers = new Map((bulks as any[]).map((bulk) => [Number(bulk.id), bulk.bulkNumber]));
        for (const row of enriched as any[]) {
          if (row.sourceType === "Sales Invoice") {
            // Each receipt of the sales invoice, so it can be opened (and deleted).
            row.paymentHistory = (salesPayments as any[])
              .filter((payment) => Number(payment.invoiceId) === Number(row.sourceId))
              .map((payment) => {
                const to = accounts.find((account: any) => Number(account.id) === Number(payment.settlementAccountId));
                return {
                  id: `sp-${payment.id}`, salesPaymentId: payment.id, paymentNumber: payment.paymentNumber, journalEntryId: payment.journalEntryId ?? null,
                  bulkPaymentId: payment.bulkPaymentId ?? null, bulkNumber: bulkNumbers.get(Number(payment.bulkPaymentId)) || "",
                  sourceType: "Sales Payment", paymentDate: payment.paymentDate, clientName: row.clientName,
                  fromAccountName: "Accounts Receivable", toAccountName: to?.accountName || "", accountName: to?.accountName || "",
                  paymentMethod: payment.paymentMethod || "", mode: "Credit", amount: m(payment.amount),
                  reference: payment.reference || payment.paymentNumber, notes: payment.notes || "",
                  tdsAmount: m(payment.tdsAmount), bankCharges: m(payment.bankCharges),
                };
              })
              .sort((a, b) => String(b.paymentDate).localeCompare(String(a.paymentDate)));
            continue;
          }
          row.paymentHistory = manualArPayments(row, journals, accounts);
        }
      }
      s.json(pg(enriched.map((row: any) => serializeMoneyFields(row)), r));
    } catch (error: any) {
      s.status(error?.status || 500).json({ error: error?.message || `Failed to load ${c.p.toUpperCase()} entries` });
    }
  });
  // Suggested number for Add Invoice / Credit Note (ar) and Add Bill / Debit Note (ap).
  router.get(`/${c.p}/next-number`, async (r: any, s): Promise<any> => {
    if (!need(r, s, `${c.k}.create`)) return;
    const allowed: PartyDocumentKind[] = c.p === "ar" ? ["invoice", "credit-note"] : ["bill", "debit-note"];
    const kind = String(r.query.kind || allowed[0]) as PartyDocumentKind;
    if (!allowed.includes(kind)) return s.status(400).json({ error: `kind must be ${allowed.join(" or ")}` });
    s.json({ number: await nextDocumentNumber(r.acc.org, kind) });
  });
  // Live check while the user types a number.
  router.get(`/${c.p}/number-check`, async (r: any, s): Promise<any> => {
    if (!can(r, `${c.k}.create`) && !need(r, s, `${c.k}.edit`)) return;
    const number = String(r.query.number || "").trim();
    if (!number) return s.json({ available: false, message: "" });
    const message = await documentNumberClash(r.acc.org, c.p, number, r.query.excludeId ? Number(r.query.excludeId) : undefined);
    s.json({ available: !message, message });
  });
  router.post(`/${c.p}`, async (r: any, s): Promise<any> => {
    if (!need(r, s, `${c.k}.create`)) return;
    const amount = m(r.body.amount);
    if (amount <= 0) return s.status(400).json({ error: "Amount must be positive" });
    if (c.p === "ap") {
      if (!r.body.vendorId && !String(r.body.vendorName || "").trim()) return s.status(400).json({ error: "Vendor is required" });
      const vendor = await resolveContact("vendor", r.body.vendorId, r.body.vendorName);
      if (!vendor) return s.status(400).json({ error: "Choose a valid CRM Vendor" });
      r.body.vendorId = vendor.id;
      r.body.vendorName = vendor.name;
      if (!String(r.body.billNumber || "").trim() && r.body.sourceType !== "Purchase Invoice") r.body.billNumber = await nextReference(r.acc.org, r.body.entryType === "Debit Note" ? "DN" : "PAY");
      if (!String(r.body.billDate || "").trim() && r.body.sourceType !== "Purchase Invoice") return s.status(400).json({ error: "Bill date is required" });
      if (!String(r.body.dueDate || "").trim() && r.body.sourceType !== "Purchase Invoice") return s.status(400).json({ error: "Due date is required" });
      const existing = await db.select().from(accountsPayableTable).where(eq(accountsPayableTable.organizationId, r.acc.org));
      if (r.body.sourceType === "Purchase Invoice" && r.body.sourceId) {
        const [invoice] = await db.select().from(purchaseInvoicesTable).where(and(eq(purchaseInvoicesTable.organizationId, r.acc.org), eq(purchaseInvoicesTable.id, Number(r.body.sourceId)))).limit(1);
        if (!invoice) return s.status(400).json({ error: "Purchase invoice was not found" });
        if (Number(invoice.vendorId) !== Number(vendor.id)) return s.status(400).json({ error: "Purchase invoice does not belong to the selected vendor" });
        if (!isPurchaseInvoicePostable(invoice)) return s.status(400).json({ error: "Only matched or completed purchase invoices can be linked to Payables" });
        if (["Paid", "Cancelled", "Rejected"].includes(String(invoice.status || ""))) return s.status(400).json({ error: "Only unpaid or partially paid purchase invoices can be linked" });
        if (existing.some((entry: any) => entry.sourceType === "Purchase Invoice" && Number(entry.sourceId) === Number(invoice.id))) return s.status(409).json({ error: "This purchase invoice is already linked to Payables" });
        r.body.billNumber = invoice.invoiceNumber;
        r.body.billDate = invoice.invoiceDate;
        r.body.dueDate = invoice.dueDate || invoice.invoiceDate;
        r.body.amount = m(invoice.amount);
      }
      if (r.body.sourceType !== "Purchase Invoice") {
        const clash = await documentNumberClash(r.acc.org, "ap", r.body.billNumber);
        if (clash) return s.status(409).json({ error: clash });
      }
      if (existing.some((entry: any) => String(entry.billNumber).trim().toLowerCase() === String(r.body.billNumber).trim().toLowerCase())) return s.status(409).json({ error: "Bill or debit-note number already exists" });
      if (r.body.entryType === "Debit Note") {
        if (!Number(r.body.coaAccountId)) return s.status(400).json({ error: "Account Name is required" });
        const linkedBill = existing.find((entry: any) => entry.entryType !== "Debit Note" && String(entry.billNumber).trim().toLowerCase() === String(r.body.againstBillNumber).trim().toLowerCase() && Number(entry.vendorId || vendor.id) === Number(vendor.id));
        if (!linkedBill) return s.status(400).json({ error: "Linked vendor bill was not found" });
        const billPaid = m(linkedBill.paidAmount);
        const maximumDebitNote = billPaid >= m(linkedBill.amount) - 0.009 ? m(linkedBill.amount) : payableOutstanding(linkedBill);
        if (amount > maximumDebitNote + 0.009) return s.status(400).json({ error: `Debit note cannot exceed ${maximumDebitNote}` });
        r.body.paidAmount = amount;
        r.body.adjustedAmount = 0;
      }
    }
    if (c.p === "ar") {
      const client = await resolveContact("client", r.body.clientId, r.body.clientName);
      if (!client) return s.status(400).json({ error: "Choose a valid CRM Client" });
      r.body.clientId = client.id;
      r.body.clientName = client.name;
      const existing = await db.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.organizationId, r.acc.org));
      if (r.body.sourceType === "Sales Invoice" && r.body.sourceId) {
        const [invoice] = await db.select().from(salesInvoicesTable).where(eq(salesInvoicesTable.id, Number(r.body.sourceId))).limit(1);
        if (!invoice) return s.status(400).json({ error: "Sales invoice was not found" });
        if (Number(invoice.clientId) !== Number(client.id)) return s.status(400).json({ error: "Sales invoice does not belong to the selected client" });
        if (!["Approved", "Paid"].includes(String(invoice.status || ""))) return s.status(400).json({ error: "Only approved sales invoices can be linked to Receivables" });
        if (["Paid", "Settled", "Cancelled", "Rejected"].includes(String(invoice.paymentStatus || invoice.status || ""))) return s.status(400).json({ error: "Only unpaid or partially paid sales invoices can be linked" });
        if (existing.some((entry: any) => entry.sourceType === "Sales Invoice" && Number(entry.sourceId) === Number(invoice.id))) return s.status(409).json({ error: "This sales invoice is already linked to Receivables" });
        r.body.invoiceNumber = invoice.invoiceNumber;
        r.body.invoiceDate = invoice.invoiceDate;
        r.body.dueDate = invoice.dueDate || invoice.invoiceDate;
        r.body.amount = m(invoice.grandTotal);
        r.body.receivedAmount = m(invoice.amountPaid);
      }
      if (!String(r.body.invoiceNumber || r.body.creditNoteNumber || "").trim()) r.body.invoiceNumber = await nextDocumentNumber(r.acc.org, r.body.entryType === "Credit Note" ? "credit-note" : "invoice");
      if (r.body.entryType === "Credit Note" && !String(r.body.creditNoteNumber || "").trim()) r.body.creditNoteNumber = r.body.invoiceNumber;
      const reference = String(r.body.entryType === "Credit Note" ? r.body.creditNoteNumber || r.body.invoiceNumber : r.body.invoiceNumber).trim().toLowerCase();
      if (!reference) return s.status(400).json({ error: "Invoice or credit-note reference is required" });
      if (r.body.sourceType !== "Sales Invoice") {
        const clash = await documentNumberClash(r.acc.org, "ar", r.body.entryType === "Credit Note" ? r.body.creditNoteNumber || r.body.invoiceNumber : r.body.invoiceNumber);
        if (clash) return s.status(409).json({ error: clash });
      }
      if (existing.some((entry: any) => String(entry.entryType === "Credit Note" ? entry.creditNoteNumber || entry.invoiceNumber : entry.invoiceNumber).trim().toLowerCase() === reference)) return s.status(409).json({ error: "Invoice or credit-note reference already exists" });
      if (r.body.entryType === "Credit Note") {
        if (!Number(r.body.coaAccountId)) return s.status(400).json({ error: "Account Name is required" });
        const linked = existing.find((entry: any) => entry.entryType !== "Credit Note" && String(entry.invoiceNumber).trim().toLowerCase() === String(r.body.linkedInvoiceNumber).trim().toLowerCase() && Number(entry.clientId || client.id) === Number(client.id));
        if (!linked) return s.status(400).json({ error: "Linked customer invoice was not found" });
        const received = m(linked.receivedAmount);
        const eligible = received >= m(linked.amount) - 0.009 ? m(linked.amount) : receivableOutstanding(linked);
        if (amount > eligible + 0.009) return s.status(400).json({ error: `Credit note cannot exceed ${eligible}` });
        r.body.receivedAmount = amount;
        r.body.adjustedAmount = 0;
      } else {
        r.body.receivedAmount = m(r.body.receivedAmount);
        r.body.adjustedAmount = m(r.body.adjustedAmount);
      }
    }
    const covered = m(r.body[c.paid]) + m(r.body.adjustedAmount);
    const values = {
      ...r.body,
      organizationId: r.acc.org,
      amount: m(r.body.amount),
      approvalStatus: r.body.approvalStatus || "Approved",
      requiredApprovals: Math.max(1, Number(process.env[c.p === "ap" ? "LEDGER_AP_REQUIRED_APPROVALS" : "LEDGER_AR_REQUIRED_APPROVALS"] ?? 1)),
      status: c.p === "ap" && r.body.entryType === "Debit Note" ? "Paid" : c.p === "ar" && r.body.entryType === "Credit Note" ? "Received" : covered >= m(r.body.amount) ? c.done : covered > 0 ? "Partial" : "Pending",
    };
    if (c.p === "ap" && r.body.entryType === "Debit Note") {
      const accounts = await coa(r.acc.org);
      const payable = accounts.find((account: any) => account.accountCode === "2100");
      const selected = accounts.find((account: any) => Number(account.id) === Number(r.body.coaAccountId));
      if (!payable || !selected) return s.status(409).json({ error: "Required payable or selected COA account is not configured" });
      const updated = await db.transaction(async (tx) => {
        const [x] = await tx.insert(c.t).values(values).returning();
        const journal = await insertImportJournal(tx, r.acc.org, { entryDate: x.billDate || day(), reference: x.billNumber, description: `Debit note ${x.billNumber}`, sourceType: "Debit Note", sourceId: x.id, lines: [{ accountId: payable.id, debit: m(x.amount), memo: x.billNumber }, { accountId: selected.id, credit: m(x.amount), memo: x.billNumber }] }, r.acc.user.id);
        const [linkedBill] = await tx.select().from(accountsPayableTable).where(and(eq(accountsPayableTable.organizationId, r.acc.org), eq(accountsPayableTable.billNumber, x.againstBillNumber))).limit(1);
        if (!linkedBill) throw Error("Linked vendor bill was not found");
        const adjustedAmount = m(m(linkedBill.adjustedAmount) + m(x.amount));
        const billStatus = m(linkedBill.paidAmount) + adjustedAmount >= m(linkedBill.amount) - 0.009 ? "Paid" : "Partial";
        await tx.update(accountsPayableTable).set({ adjustedAmount, status: billStatus }).where(eq(accountsPayableTable.id, linkedBill.id));
        const [result] = await tx.update(accountsPayableTable).set({ journalEntryId: journal.id, appliedAmount: m(x.amount), availableCredit: 0 }).where(eq(accountsPayableTable.id, x.id)).returning();
        return result;
      });
      return s.status(201).json(updated);
    }
    if (c.p === "ar" && r.body.entryType === "Credit Note") {
      const accounts = await coa(r.acc.org);
      const selected = accounts.find((account: any) => Number(account.id) === Number(r.body.coaAccountId));
      const creditNote = accounts.find((account: any) => account.accountCode === "1200");
      if (!selected || !creditNote) return s.status(409).json({ error: "Required credit-note or selected COA account is not configured" });
      const updated = await db.transaction(async (tx) => {
        const [x] = await tx.insert(c.t).values(values).returning();
        const journal = await insertImportJournal(tx, r.acc.org, { entryDate: x.invoiceDate || day(), reference: x.creditNoteNumber || x.invoiceNumber, description: `Credit note ${x.creditNoteNumber || x.invoiceNumber}`, sourceType: "Credit Note", sourceId: x.id, lines: [{ accountId: selected.id, debit: m(x.amount), memo: x.creditNoteNumber || x.invoiceNumber }, { accountId: creditNote.id, credit: m(x.amount), memo: x.creditNoteNumber || x.invoiceNumber }] }, r.acc.user.id);
        const [linked] = await tx.select().from(accountsReceivableTable).where(and(eq(accountsReceivableTable.organizationId, r.acc.org), eq(accountsReceivableTable.invoiceNumber, x.linkedInvoiceNumber))).limit(1);
        if (!linked) throw Error("Linked customer invoice was not found");
        const adjustedAmount = m(m(linked.adjustedAmount) + m(x.amount));
        const linkedStatus = m(linked.receivedAmount) + adjustedAmount >= m(linked.amount) - 0.009 ? "Received" : "Partial";
        await tx.update(accountsReceivableTable).set({ adjustedAmount, status: linkedStatus }).where(eq(accountsReceivableTable.id, linked.id));
        const [result] = await tx.update(accountsReceivableTable).set({ journalEntryId: journal.id, adjustedAmount: m(x.amount) }).where(eq(accountsReceivableTable.id, x.id)).returning();
        return result;
      });
      return s.status(201).json(updated);
    }
    const [x] = await db.insert(c.t).values(values).returning();
    s.status(201).json(x);
  });
  router.patch(`/${c.p}/:id`, async (r: any, s): Promise<any> => {
    if (!need(r, s, `${c.k}.edit`)) return;
    if (c.p === "ap" && r.body.paidAmount !== undefined) return s.status(400).json({ error: "Use the approved Record Payment workflow" });
    if (c.p === "ar" && r.body.adjustedAmount !== undefined) return s.status(400).json({ error: "Use the approved credit-note workflow" });
    const [o] = await db.select().from(c.t).where(and(eq(c.t.organizationId, r.acc.org), eq(c.t.id, Number(r.params.id)))).limit(1);
    if (!o) return s.status(404).json({ error: `${c.p.toUpperCase()} entry not found` });
    if (isOpeningRow(o)) return s.status(400).json({ error: `Edit opening balances from the ${c.p === "ap" ? "Vendor" : "Customer"} Ledger` });
    if (c.p === "ar" && r.body.receivedAmount !== undefined && o.sourceType !== "Manual") return s.status(400).json({ error: "Use Sales Payment for linked sales invoices" });
    if (c.p === "ar" && r.body.receivedAmount !== undefined) r.body.receivedAmount = Math.min(m(o.amount), Math.max(0, m(r.body.receivedAmount)));
    // A changed number must not be one already in use.
    for (const field of c.p === "ar" ? ["invoiceNumber", "creditNoteNumber"] : ["billNumber"]) {
      if (r.body[field] === undefined || normalizeNumber(r.body[field]) === normalizeNumber((o as any)[field])) continue;
      if (!String(r.body[field]).trim()) return s.status(400).json({ error: "The number cannot be empty" });
      const clash = await documentNumberClash(r.acc.org, c.p, r.body[field], Number(o.id));
      if (clash) return s.status(409).json({ error: clash });
    }
    const b = { ...o, ...r.body }, covered = m(b[c.paid]) + m(b.adjustedAmount);
    const [x] = await db.update(c.t).set({ ...r.body, status: covered >= m(b.amount) ? c.done : covered > 0 ? "Partial" : "Pending" }).where(eq(c.t.id, o.id)).returning();
    if (c.p === "ap" && x.entryType !== "Debit Note") {
      const invoices = await db.select().from(purchaseInvoicesTable).where(eq(purchaseInvoicesTable.organizationId, r.acc.org));
      const linkedInvoice = invoices.find((invoice: any) => (x.sourceType === "Purchase Invoice" && Number(x.sourceId) === Number(invoice.id)) || (String(invoice.invoiceNumber).trim().toLowerCase() === String(x.billNumber).trim().toLowerCase() && String(invoice.vendorName).trim().toLowerCase() === String(x.vendorName).trim().toLowerCase()));
      if (linkedInvoice) {
        const invoiceAmount = m(linkedInvoice.amount);
        const invoiceCovered = Math.min(invoiceAmount, m(x.paidAmount) + m(x.adjustedAmount));
        const invoiceStatus = invoiceCovered >= invoiceAmount - 0.005 ? "Paid" : invoiceCovered > 0 ? "Partially Paid" : "Unpaid";
        await db.update(purchaseInvoicesTable).set({ status: invoiceStatus }).where(eq(purchaseInvoicesTable.id, linkedInvoice.id));
      }
    }
    s.json(x);
  });
  router.delete(`/${c.p}/:id`, async (r: any, s): Promise<any> => {
    if (need(r, s, `${c.k}.delete`)) {
      const [o] = await db.select().from(c.t).where(and(eq(c.t.organizationId, r.acc.org), eq(c.t.id, Number(r.params.id)))).limit(1);
      if (isOpeningRow(o)) return s.status(400).json({ error: `Clear opening balances from the ${c.p === "ap" ? "Vendor" : "Customer"} Ledger` });
      // Approved entries are posted: delete them by reversal with approval.
      if (o?.approvalStatus === "Approved") return s.status(409).json({ error: "Posted documents are deleted by reversal, which needs Delete Approve. Use the Delete button on the document." });
      await db.delete(c.t).where(eq(c.t.id, Number(r.params.id)));
      s.status(204).send();
    }
  });
}
function prepareArReceipt(body: any, accounts: any[], clients: any[], entry: any) {
  if (!clients.some((client: any) => Number(client.id) === Number(entry.clientId))) throw new Error("Choose a valid CRM Client");
  if (entry.sourceType === "Sales Invoice" || entry.entryType === "Credit Note") throw new Error("Use the existing payment workflow for this document");
  const details = paymentDetails(body);
  const amount = paymentMoney(body.amount, "Paid Amount");
  if ((body.fromAccountId !== undefined || body.toAccountId !== undefined) && !body.receiptId) throw new Error("Receipt identity is required for retry protection");
  const receiptId = String(body.receiptId || randomUUID());
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(receiptId)) throw new Error("Invalid receipt identity");
  const tds = paymentMoney(body.tdsAmount, "TDS", true);
  const charges = details.bankCharges;
  const net = m(amount - tds - charges);
  if (!(amount > 0)) throw new Error("Payment must be greater than zero");
  if (tds < 0 || charges < 0 || net < 0)
    throw new Error("TDS and bank charges must be manually entered, non-negative, and cannot exceed the payment");
  const { settlement: settlementAccount, receivable: receivableAccount } = receiptAccounts(body, accounts);
  // TDS goes to the account the user chose (no default). Bank charges go to
  // the system Bank Charges ledger, paid from the account the user chose
  // (prefilled with the To Account).
  const tdsAccount = chosenAccount(accounts, body.tdsAccountId, "TDS Account", tds);
  if (!settlementAccount)
    throw new Error("To Account: choose a valid active Chart of Accounts account");
  if (!receivableAccount)
    throw new Error("Required receivable account is not configured");
  const { expense: chargesAccount, paidFrom: chargesPaidFromAccount } = bankChargeAccounts(accounts, body.chargesPaidFromAccountId, settlementAccount.id, charges);
  // Transaction fees: Dr the Transaction Fees ledger, Cr the To Account.
  const feeLines = transactionFeeLines(accounts, details.transactionFees, settlementAccount.id);
  return { details, amount, receiptId, tds, charges, net, settlementAccount, receivableAccount, tdsAccount, chargesAccount, chargesPaidFromAccount, feeLines };
}
async function insertArReceipt(tx: any, org: number, entryId: number, prepared: ReturnType<typeof prepareArReceipt>, userId: number) {
  const { details, amount, receiptId, tds, charges, settlementAccount, receivableAccount, tdsAccount, chargesAccount, chargesPaidFromAccount, feeLines } = prepared;
  const autoRef = `AUTO:AR:RECEIPT:${org}:${entryId}:${receiptId}`;
  const docRef = String(details.reference || "").trim();
  const reference = docRef
    ? (docRef.includes(autoRef) ? docRef : `${docRef} (${autoRef})`)
    : autoRef;
  const [current] = await tx.select().from(accountsReceivableTable).where(and(eq(accountsReceivableTable.organizationId, org), eq(accountsReceivableTable.id, entryId))).limit(1);
  if (!current) throw new Error("AR entry not found");
  let [existing] = await tx.select().from(journalEntriesTable).where(and(eq(journalEntriesTable.organizationId, org), eq(journalEntriesTable.reference, reference))).limit(1);
  if (!existing && reference !== autoRef) {
    [existing] = await tx.select().from(journalEntriesTable).where(and(eq(journalEntriesTable.organizationId, org), eq(journalEntriesTable.reference, autoRef))).limit(1);
  }
  const metadata = {
    arId: current.id, clientId: current.clientId, clientName: current.clientName,
    documentReference: details.reference || current.invoiceNumber, paymentMethod: details.paymentMethod,
    paymentDate: details.transactionDate, notes: details.remarks, period: details.period,
    bankCharges: charges, transactionFees: details.transactionFees, amount, tdsAmount: tds, settlementAccountId: settlementAccount.id,
    tdsAccountId: tdsAccount?.id ?? null, chargesAccountId: chargesAccount?.id ?? null, chargesPaidFromAccountId: chargesPaidFromAccount?.id ?? null,
    fromAccountId: receivableAccount.id, toAccountId: settlementAccount.id,
    fromAccountName: receivableAccount.accountName, toAccountName: settlementAccount.accountName
  };
  if (existing) {
    const stored = existing.metadata as Record<string, unknown>;
    if (["amount", "tdsAmount", "bankCharges", "transactionFees", "settlementAccountId", "documentReference", "paymentMethod", "paymentDate", "notes", "period"].some((key) => String(stored?.[key] ?? "") !== String((metadata as Record<string, unknown>)[key] ?? "")))
      throw Object.assign(new Error("Receipt identity was already used with different payment details"), { status: 409 });
    return { receivable: current, journalEntryId: existing.id, payment: existing.metadata };
  }
  const remaining = Math.max(0, m(current.amount) - m(current.receivedAmount) - m(current.adjustedAmount));
  if (amount > remaining + 0.009) throw new Error("Payment cannot exceed the balance");
  // The customer settles amount - TDS into the To Account; the bank charges
  // are a separate pair of lines, so the account history shows them apart and
  // the receivable is untouched by them.
  const lines = [
    { accountId: settlementAccount.id, debit: m(amount - tds), credit: 0 },
    { accountId: tdsAccount?.id, debit: tds, credit: 0 },
    { accountId: receivableAccount.id, debit: 0, credit: amount },
    { accountId: chargesAccount?.id, debit: charges, credit: 0 },
    { accountId: chargesPaidFromAccount?.id, debit: 0, credit: charges },
    ...feeLines,
  ].filter((line) => line.debit > 0 || line.credit > 0);
  const { totalDebit, totalCredit } = assertJournalBalanced(lines);
  const [journal] = await tx.insert(journalEntriesTable).values({
    organizationId: org, entryDate: details.transactionDate, reference,
    description: `Customer payment for ${current.invoiceNumber}`, totalDebit, totalCredit,
    voucherType: "Receipt", tallyVoucherType: "Receipt", sourceType: "Manual AR Receipt", metadata, createdByUserId: userId,
  }).returning();
  await tx.update(journalEntriesTable).set({ sourceId: journal.id }).where(eq(journalEntriesTable.id, journal.id));
  for (const line of lines) {
    const [account] = await tx.select().from(chartOfAccountsTable).where(and(eq(chartOfAccountsTable.organizationId, org), eq(chartOfAccountsTable.id, line.accountId!))).limit(1);
    if (!account) throw new Error("Receipt account is missing");
    await tx.insert(journalLinesTable).values({
      organizationId: org, journalEntryId: journal.id,
      ...line, accountCode: account.accountCode, accountName: account.accountName, memo: metadata.documentReference
    });
    await tx.update(chartOfAccountsTable).set({ currentBalance: m(m(account.currentBalance) + line.debit - line.credit) }).where(eq(chartOfAccountsTable.id, account.id));
  }
  const receivedAmount = m(m(current.receivedAmount) + amount);
  const [updated] = await tx.update(accountsReceivableTable).set({
    receivedAmount,
    status: receivedAmount + m(current.adjustedAmount) >= m(current.amount) - 0.009 ? "Received" : "Partial",
  }).where(eq(accountsReceivableTable.id, current.id)).returning();
  return { receivable: updated, journalEntryId: journal.id, payment: metadata };
}
router.post("/ar/:id/payment", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.accounts_receivable.edit")) return;
  try {
    const [entry] = await db.select().from(accountsReceivableTable).where(and(eq(accountsReceivableTable.organizationId, r.acc.org), eq(accountsReceivableTable.id, Number(r.params.id)))).limit(1);
    if (!entry) return s.status(404).json({ error: "AR entry not found" });
    let accounts = await db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, r.acc.org));
    if (hasCharges(r.body?.bankCharges)) accounts = await chartWithBankChargesLedger(r.acc.org);
    else if (hasCharges(r.body?.transactionFees) || !accounts.some((account: any) => account.accountCode === "1100")) accounts = await coa(r.acc.org);
    const prepared = prepareArReceipt(r.body, accounts, await contactsFor("client"), entry);
    const result = await db.transaction((tx) => insertArReceipt(tx, r.acc.org, entry.id, prepared, r.acc.user.id));
    return s.status(201).json(result);
  } catch (error: any) { return s.status(error.status || 400).json({ error: error.message || "Unable to record receipt" }); }
});

function prepareApPayment(body: any, accounts: any[], vendors: any[], entry: any) {
  if (!vendors.some((vendor: any) => Number(vendor.id) === Number(entry.vendorId))) throw new Error("Choose a valid CRM Vendor");
  if (entry.sourceType === "Purchase Invoice" || entry.entryType === "Debit Note") throw new Error("Use the existing payment workflow for this document");
  if (entry.approvalStatus && entry.approvalStatus !== "Approved") throw new Error("Bill must be approved before recording payment");
  const details = paymentDetails(body);
  const amount = paymentMoney(body.amount, "Paid Amount");
  if ((body.fromAccountId !== undefined || body.toAccountId !== undefined) && !body.paymentId && !body.receiptId) throw new Error("Payment identity is required for retry protection");
  const paymentId = String(body.paymentId || body.receiptId || randomUUID());
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(paymentId)) throw new Error("Invalid payment identity");
  const tds = paymentMoney(body.tdsAmount, "TDS", true);
  const charges = details.bankCharges;
  const net = m(amount + charges - tds);
  if (!(amount > 0)) throw new Error("Payment must be greater than zero");
  if (tds < 0 || charges < 0 || net < 0)
    throw new Error("TDS and bank charges must be manually entered, non-negative, and cannot exceed the payment");
  const { settlement: settlementAccount, payable: payableAccount } = disbursementAccounts(body, accounts);
  // TDS goes to the account the user chose (no default). Bank charges go to
  // the system Bank Charges ledger, paid from the account the user chose
  // (prefilled with the From Account).
  const tdsAccount = chosenAccount(accounts, body.tdsAccountId, "TDS Account", tds);
  if (!settlementAccount)
    throw new Error("From Account: choose a valid active Chart of Accounts account");
  if (!payableAccount)
    throw new Error("Required payable account is not configured");
  const { expense: chargesAccount, paidFrom: chargesPaidFromAccount } = bankChargeAccounts(accounts, body.chargesPaidFromAccountId, settlementAccount.id, charges);
  // Transaction fees: Dr the Transaction Fees ledger, Cr the From Account.
  const feeLines = transactionFeeLines(accounts, details.transactionFees, settlementAccount.id);
  return { details, amount, paymentId, tds, charges, net, settlementAccount, payableAccount, tdsAccount, chargesAccount, chargesPaidFromAccount, feeLines };
}
async function insertApPayment(tx: any, org: number, entryId: number, prepared: ReturnType<typeof prepareApPayment>, userId: number) {
  const { details, amount, paymentId, tds, charges, settlementAccount, payableAccount, tdsAccount, chargesAccount, chargesPaidFromAccount, feeLines } = prepared;
  const autoRef = `AUTO:AP:PAYMENT:${org}:${entryId}:${paymentId}`;
  const docRef = String(details.reference || "").trim();
  const reference = docRef
    ? (docRef.includes(autoRef) ? docRef : `${docRef} (${autoRef})`)
    : autoRef;
  const [current] = await tx.select().from(accountsPayableTable).where(and(eq(accountsPayableTable.organizationId, org), eq(accountsPayableTable.id, entryId))).limit(1);
  if (!current) throw new Error("AP entry not found");
  let [existing] = await tx.select().from(journalEntriesTable).where(and(eq(journalEntriesTable.organizationId, org), eq(journalEntriesTable.reference, reference))).limit(1);
  if (!existing && reference !== autoRef) {
    [existing] = await tx.select().from(journalEntriesTable).where(and(eq(journalEntriesTable.organizationId, org), eq(journalEntriesTable.reference, autoRef))).limit(1);
  }
  const metadata = {
    apId: current.id, vendorId: current.vendorId, vendorName: current.vendorName,
    documentReference: details.reference || current.billNumber, paymentMethod: details.paymentMethod,
    paymentDate: details.transactionDate, notes: details.remarks, period: details.period,
    bankCharges: charges, transactionFees: details.transactionFees, amount, tdsAmount: tds, settlementAccountId: settlementAccount.id,
    tdsAccountId: tdsAccount?.id ?? null, chargesAccountId: chargesAccount?.id ?? null, chargesPaidFromAccountId: chargesPaidFromAccount?.id ?? null,
    fromAccountId: settlementAccount.id, toAccountId: payableAccount.id,
    fromAccountName: settlementAccount.accountName, toAccountName: payableAccount.accountName
  };
  if (existing) {
    const stored = existing.metadata as Record<string, unknown>;
    if (["amount", "tdsAmount", "bankCharges", "transactionFees", "settlementAccountId", "documentReference", "paymentMethod", "paymentDate", "notes", "period"].some((key) => String(stored?.[key] ?? "") !== String((metadata as Record<string, unknown>)[key] ?? "")))
      throw Object.assign(new Error("Payment identity was already used with different payment details"), { status: 409 });
    return { payable: current, journalEntryId: existing.id, payment: existing.metadata };
  }
  const remaining = Math.max(0, m(current.amount) - m(current.paidAmount) - m(current.adjustedAmount));
  if (amount > remaining + 0.009) throw new Error("Payment cannot exceed the balance");
  // The vendor is paid amount - TDS from the From Account; the bank charges
  // are a separate pair of lines, so the account history shows them apart and
  // the payable is untouched by them.
  const lines = [
    { accountId: payableAccount.id, debit: amount, credit: 0 },
    { accountId: tdsAccount?.id, debit: 0, credit: tds },
    { accountId: settlementAccount.id, debit: 0, credit: m(amount - tds) },
    { accountId: chargesAccount?.id, debit: charges, credit: 0 },
    { accountId: chargesPaidFromAccount?.id, debit: 0, credit: charges },
    ...feeLines,
  ].filter((line) => line.debit > 0 || line.credit > 0);
  const { totalDebit, totalCredit } = assertJournalBalanced(lines);
  const [journal] = await tx.insert(journalEntriesTable).values({
    organizationId: org, entryDate: details.transactionDate, reference,
    description: `Vendor payment for ${current.billNumber}`, totalDebit, totalCredit,
    voucherType: "Payment", tallyVoucherType: "Payment", sourceType: "Manual AP Payment", metadata, createdByUserId: userId,
  }).returning();
  await tx.update(journalEntriesTable).set({ sourceId: journal.id }).where(eq(journalEntriesTable.id, journal.id));
  for (const line of lines) {
    const [account] = await tx.select().from(chartOfAccountsTable).where(and(eq(chartOfAccountsTable.organizationId, org), eq(chartOfAccountsTable.id, line.accountId!))).limit(1);
    if (!account) throw new Error("Payment account is missing");
    await tx.insert(journalLinesTable).values({
      organizationId: org, journalEntryId: journal.id,
      ...line, accountCode: account.accountCode, accountName: account.accountName, memo: metadata.documentReference
    });
    await tx.update(chartOfAccountsTable).set({ currentBalance: m(m(account.currentBalance) + line.debit - line.credit) }).where(eq(chartOfAccountsTable.id, account.id));
  }
  const paidAmount = m(m(current.paidAmount) + amount);
  const [updated] = await tx.update(accountsPayableTable).set({
    paidAmount,
    status: paidAmount + m(current.adjustedAmount) >= m(current.amount) - 0.009 ? "Paid" : "Partial",
  }).where(eq(accountsPayableTable.id, current.id)).returning();
  return { payable: updated, journalEntryId: journal.id, payment: metadata };
}
router.post("/ap/:id/payment", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.accounts_payable.edit")) return;
  try {
    const [entry] = await db.select().from(accountsPayableTable).where(and(eq(accountsPayableTable.organizationId, r.acc.org), eq(accountsPayableTable.id, Number(r.params.id)))).limit(1);
    if (!entry) return s.status(404).json({ error: "AP entry not found" });
    let accounts = await db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, r.acc.org));
    if (hasCharges(r.body?.bankCharges)) accounts = await chartWithBankChargesLedger(r.acc.org);
    else if (hasCharges(r.body?.transactionFees) || !accounts.some((account: any) => account.accountCode === "2100")) accounts = await coa(r.acc.org);
    const prepared = prepareApPayment(r.body, accounts, await contactsFor("vendor"), entry);
    const result = await db.transaction((tx) => insertApPayment(tx, r.acc.org, entry.id, prepared, r.acc.user.id));
    return s.status(201).json(result);
  } catch (error: any) { return s.status(error.status || 400).json({ error: error.message || "Unable to record payment" }); }
});

router.post("/ap/:id/approve", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.accounts_payable.edit")) return;
  const id = Number(r.params.id);
  const [entry] = await db
    .select()
    .from(accountsPayableTable)
    .where(
      and(
        eq(accountsPayableTable.organizationId, r.acc.org),
        eq(accountsPayableTable.id, id),
      ),
    )
    .limit(1);
  if (!entry) return s.status(404).json({ error: "AP entry not found" });
  if (entry.approvalStatus === "Rejected")
    return s
      .status(409)
      .json({ error: "Rejected AP entry cannot be approved" });
  if (entry.approvalStatus === "Approved") return s.json(entry);
  const approvers = JSON.parse(
    String(entry.approvedByUserIds || "[]"),
  ) as number[];
  if (approvers.includes(Number(r.acc.user.id)))
    return s.status(409).json({ error: "You already approved this entry" });
  const nextApprovers = [...approvers, Number(r.acc.user.id)];
  const nextLevel = Number(entry.approvalLevel || 0) + 1;
  if (nextLevel < Number(entry.requiredApprovals || 1)) {
    const [updated] = await db
      .update(accountsPayableTable)
      .set({
        approvalLevel: nextLevel,
        approvedByUserIds: JSON.stringify(nextApprovers),
        approvalRemarks: String(r.body.remarks || ""),
      })
      .where(eq(accountsPayableTable.id, id))
      .returning();
    return s.json(updated);
  }
  if (entry.entryType === "Debit Note") {
    const [bill] = await db
      .select()
      .from(accountsPayableTable)
      .where(
        and(
          eq(accountsPayableTable.organizationId, r.acc.org),
          eq(accountsPayableTable.billNumber, entry.againstBillNumber),
          eq(accountsPayableTable.vendorName, entry.vendorName),
        ),
      )
      .limit(1);
    if (!bill) return s.status(400).json({ error: "Linked bill not found" });
    const eligible = Math.max(
      0,
      m(bill.amount) - m(bill.paidAmount) - m(bill.adjustedAmount),
    );
    const billIsPaid = m(bill.paidAmount) >= m(bill.amount) - 0.009;
    const maximumDebitNote = billIsPaid ? m(bill.amount) : eligible;
    if (m(entry.amount) > maximumDebitNote + 0.009)
      return s
        .status(400)
        .json({ error: "Debit note exceeds the eligible bill balance" });
    const accounts = await coa(r.acc.org);
    const payable = accounts.find(
      (account: any) => account.accountCode === "2100",
    );
    const returns = accounts.find((account: any) => account.accountCode === "2200");
    const journal = await post(
      r.acc.org,
      {
        entryDate: entry.billDate,
        reference: `AP:DN:${entry.billNumber}`,
        description: `Debit note ${entry.billNumber}`,
        sourceType: "AP Debit Note",
        sourceId: entry.id,
        lines: [
          {
            accountId: payable?.id,
            debit: m(entry.amount),
          },
          { accountId: returns?.id, credit: m(entry.amount) },
        ],
      },
      r.acc.user.id,
    );
    if (billIsPaid) {
      await db
        .update(accountsPayableTable)
        .set({
          appliedAmount: 0,
          availableCredit: m(entry.amount),
          journalEntryId: journal.id,
        })
        .where(eq(accountsPayableTable.id, entry.id));
    } else {
      const adjustedAmount = m(bill.adjustedAmount) + m(entry.amount);
      const covered = m(bill.paidAmount) + adjustedAmount;
      const billStatus =
        covered >= m(bill.amount) - 0.009
          ? "Paid"
          : covered > 0
            ? "Partial"
            : "Pending";
      await db
        .update(accountsPayableTable)
        .set({ adjustedAmount, status: billStatus })
        .where(eq(accountsPayableTable.id, bill.id));
      await db
        .update(accountsPayableTable)
        .set({
          appliedAmount: m(entry.amount),
          availableCredit: 0,
          journalEntryId: journal.id,
        })
        .where(eq(accountsPayableTable.id, entry.id));
      if (bill.sourceType === "Purchase Invoice" && bill.sourceId)
        await db
          .update(purchaseInvoicesTable)
          .set({ status: billStatus === "Paid" ? "Paid" : "Partially Paid" })
          .where(eq(purchaseInvoicesTable.id, bill.sourceId));
    }
  }
  const [updated] = await db
    .update(accountsPayableTable)
    .set({
      approvalStatus: "Approved",
      status: entry.entryType === "Debit Note" ? "Approved" : entry.status,
      approvalLevel: nextLevel,
      approvedByUserIds: JSON.stringify(nextApprovers),
      approvalRemarks: String(r.body.remarks || ""),
    })
    .where(eq(accountsPayableTable.id, id))
    .returning();
  return s.json(updated);
});

router.post("/ap/:id/reject", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.accounts_payable.edit")) return;
  const remarks = String(r.body.remarks || "").trim();
  if (!remarks)
    return s.status(400).json({ error: "Rejection remarks are required" });
  const [updated] = await db
    .update(accountsPayableTable)
    .set({
      approvalStatus: "Rejected",
      approvalRemarks: remarks,
      status: "Rejected",
    })
    .where(
      and(
        eq(accountsPayableTable.organizationId, r.acc.org),
        eq(accountsPayableTable.id, Number(r.params.id)),
        eq(accountsPayableTable.approvalStatus, "Pending Approval"),
      ),
    )
    .returning();
  if (!updated)
    return s
      .status(409)
      .json({ error: "Only pending AP entries can be rejected" });
  return s.json(updated);
});
router.post("/ar/:id/approve", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.accounts_receivable.edit")) return;
  const id = Number(r.params.id);
  const [entry] = await db
    .select()
    .from(accountsReceivableTable)
    .where(
      and(
        eq(accountsReceivableTable.organizationId, r.acc.org),
        eq(accountsReceivableTable.id, id),
      ),
    )
    .limit(1);
  if (!entry) return s.status(404).json({ error: "AR entry not found" });
  if (entry.approvalStatus === "Rejected")
    return s
      .status(409)
      .json({ error: "Rejected AR entry cannot be approved" });
  if (entry.approvalStatus === "Approved") return s.json(entry);
  let approvedBy: number[] = [];
  try {
    approvedBy = JSON.parse(String(entry.approvedByUserIds || "[]")).map(
      Number,
    );
  } catch {
    approvedBy = [];
  }
  if (approvedBy.includes(Number(r.acc.user.id)))
    return s
      .status(409)
      .json({ error: "This approver has already approved the entry" });
  const nextApprovers = [...approvedBy, Number(r.acc.user.id)];
  const nextLevel = Number(entry.approvalLevel || 0) + 1;
  const final = nextLevel >= Number(entry.requiredApprovals || 1);
  const finalUpdates: Record<string, any> = {};
  if (final && entry.entryType === "Credit Note") {
    const [linked] = (
      await db
        .select()
        .from(accountsReceivableTable)
        .where(eq(accountsReceivableTable.organizationId, r.acc.org))
    ).filter(
      (row: any) =>
        row.entryType !== "Credit Note" &&
        String(row.invoiceNumber).trim().toLowerCase() ===
        String(entry.linkedInvoiceNumber).trim().toLowerCase(),
    );
    if (!linked)
      return s
        .status(400)
        .json({ error: "Linked customer invoice was not found" });
    const eligible = m(linked.receivedAmount) >= m(linked.amount) - 0.009
      ? m(linked.amount)
      : receivableOutstanding(linked);
    if (m(entry.amount) > eligible + 0.009)
      return s
        .status(409)
        .json({ error: `Credit note cannot exceed ${eligible}` });
    const journal = await post(
      r.acc.org,
      {
        entryDate: entry.invoiceDate,
        reference: `AUTO:AR:CREDIT:${entry.creditNoteNumber || entry.invoiceNumber}`,
        description: `Customer credit note ${entry.creditNoteNumber || entry.invoiceNumber}`,
        sourceType: "AR Credit Note",
        sourceId: entry.id,
        lines: [
          {
            accountId: (await coa(r.acc.org)).find((account: any) => account.accountCode === "1200")?.id,
            debit: m(entry.amount),
          },
          {
            accountId: (await coa(r.acc.org)).find(
              (account: any) => account.accountCode === "1100",
            )?.id,
            credit: m(entry.amount),
          },
        ],
      },
      r.acc.user.id,
    );
    const adjustedAmount = m(linked.adjustedAmount) + m(entry.amount);
    const balance = Math.max(
      0,
      m(linked.amount) - m(linked.receivedAmount) - adjustedAmount,
    );
    const linkedStatus = balance <= 0 ? "Settled" : "Partial";
    await db
      .update(accountsReceivableTable)
      .set({ adjustedAmount, status: linkedStatus })
      .where(eq(accountsReceivableTable.id, linked.id));
    if (linked.sourceType === "Sales Invoice" && linked.sourceId)
      await db
        .update(salesInvoicesTable)
        .set({
          balanceDue: String(balance),
          paymentStatus: balance <= 0 ? "Settled" : "Partial",
        })
        .where(eq(salesInvoicesTable.id, linked.sourceId));
    finalUpdates.adjustedAmount = m(entry.amount);
    finalUpdates.status = "Credited";
    finalUpdates.journalEntryId = journal.id;
  }
  const [updated] = await db
    .update(accountsReceivableTable)
    .set({
      approvalStatus: final ? "Approved" : "Pending Approval",
      approvalLevel: nextLevel,
      approvedByUserIds: JSON.stringify(nextApprovers),
      approvalRemarks: String(r.body.remarks || ""),
      ...finalUpdates,
    })
    .where(eq(accountsReceivableTable.id, id))
    .returning();
  return s.json(updated);
});
router.post("/ar/:id/reject", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.accounts_receivable.edit")) return;
  const remarks = String(r.body.remarks || "").trim();
  if (!remarks)
    return s.status(400).json({ error: "Rejection remarks are required" });
  const [updated] = await db
    .update(accountsReceivableTable)
    .set({
      approvalStatus: "Rejected",
      approvalRemarks: remarks,
      status: "Rejected",
    })
    .where(
      and(
        eq(accountsReceivableTable.organizationId, r.acc.org),
        eq(accountsReceivableTable.id, Number(r.params.id)),
        eq(accountsReceivableTable.approvalStatus, "Pending Approval"),
      ),
    )
    .returning();
  if (!updated)
    return s
      .status(409)
      .json({ error: "Only pending AR entries can be rejected" });
  return s.json(updated);
});
router.get("/dashboard-summary", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.finance_dashboard.view")) return;
  const [a, ap, ar] = await Promise.all([
    coa(r.acc.org),
    db
      .select()
      .from(accountsPayableTable)
      .where(eq(accountsPayableTable.organizationId, r.acc.org)),
    db
      .select()
      .from(accountsReceivableTable)
      .where(eq(accountsReceivableTable.organizationId, r.acc.org)),
  ]),
    out = (x: any, p: string) =>
      Math.max(
        0,
        m(Number(x.amount) - Number(x[p]) - Number(x.adjustedAmount)),
      ),
    today = new Date(),
    age = (rows: any[], paidField: string, closed: string[]) => {
      const result = { days30: 0, days60: 0, days90: 0 };
      for (const row of rows) {
        if (closed.includes(String(row.status))) continue;
        const outstanding = out(row, paidField);
        if (!outstanding) continue;
        const due = new Date(`${row.dueDate}T00:00:00`);
        const days = Math.floor((today.getTime() - due.getTime()) / 86400000);
        if (days > 90) result.days90 = m(result.days90 + outstanding);
        else if (days > 60) result.days60 = m(result.days60 + outstanding);
        else if (days > 30) result.days30 = m(result.days30 + outstanding);
      }
      return result;
    };
  s.json({
    cash: m(
      a
        .filter((x: any) => x.accountType === "Asset")
        .reduce((q: number, x: any) => q + Number(x.currentBalance), 0),
    ),
    receivables: m(
      ar
        .filter((x: any) => x.entryType !== "Credit Note")
        .reduce((q: number, x: any) => q + out(x, "receivedAmount"), 0),
    ),
    payables: m(ap.reduce((q: number, x: any) => q + out(x, "paidAmount"), 0)),
    income: m(
      a
        .filter((x: any) => x.accountType === "Revenue")
        .reduce((q: number, x: any) => q - Number(x.currentBalance), 0),
    ),
    expenses: m(
      a
        .filter((x: any) => x.accountType === "Expense")
        .reduce((q: number, x: any) => q + Number(x.currentBalance), 0),
    ),
    netIncome: m(
      a
        .filter((x: any) => x.accountType === "Revenue")
        .reduce((q: number, x: any) => q - Number(x.currentBalance), 0) -
      a
        .filter((x: any) => x.accountType === "Expense")
        .reduce((q: number, x: any) => q + Number(x.currentBalance), 0),
    ),
    arAging: age(ar, "receivedAmount", ["Received", "Settled", "Cancelled"]),
    apAging: age(ap, "paidAmount", ["Paid"]),
  });
});
// Posts the mirror of a journal entry (debits become credits) dated on the
// reversal date. The original stays posted and both net to zero, so earlier
// periods are unchanged and the history shows what happened.
async function postReversalJournal(
  tx: any,
  org: number,
  entryId: number,
  options: { date?: string; reason?: string; userId?: number; description?: string } = {},
) {
  const [entry] = await tx.select().from(journalEntriesTable)
    .where(and(eq(journalEntriesTable.organizationId, org), eq(journalEntriesTable.id, Number(entryId)))).limit(1);
  if (!entry) throw Object.assign(new Error(`Journal entry ${entryId} not found`), { status: 404 });
  if (entry.reversedByEntryId) throw Object.assign(new Error(`Journal ${entry.reference} is already reversed`), { status: 409 });
  if (entry.reversalOfEntryId) throw Object.assign(new Error(`Journal ${entry.reference} is itself a reversal`), { status: 409 });
  const lines = await tx.select().from(journalLinesTable).where(eq(journalLinesTable.journalEntryId, entry.id));
  if (!lines.length) throw Object.assign(new Error(`Journal ${entry.reference} has no lines to reverse`), { status: 409 });
  const date = options.date || day();
  const existingRefs = new Set((await tx.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, org))).map((row: any) => String(row.reference)));
  let reference = `REV:${entry.reference}`;
  for (let n = 2; existingRefs.has(reference); n++) reference = `REV${n}:${entry.reference}`;
  const reversal = await insertImportJournal(tx, org, {
    entryDate: date,
    reference,
    description: options.description || `Reversal of ${entry.description}`,
    voucherType: entry.voucherType || "Journal",
    tallyVoucherType: entry.tallyVoucherType || entry.voucherType || "Journal",
    sourceType: `${entry.sourceType || "Manual"} Reversal`,
    sourceId: entry.sourceId,
    metadata: {
      ...(entry.metadata || {}),
      reversalOfEntryId: entry.id,
      originalReference: entry.reference,
      originalDate: entry.entryDate,
      reversalReason: options.reason || "",
      paymentDate: date,
      notes: `Reversal of ${entry.reference}${options.reason ? ` – ${options.reason}` : ""}`,
    },
    lines: mirrorLines(lines as any[]).map((line: any) => ({
      accountId: line.accountId, debit: line.debit, credit: line.credit, memo: line.memo || "",
      metadata: { ...(line.metadata || {}), reversal: true },
    })),
  }, options.userId);
  await tx.update(journalEntriesTable).set({ reversalOfEntryId: entry.id }).where(eq(journalEntriesTable.id, reversal.id));
  await tx.update(journalEntriesTable).set({ reversedByEntryId: reversal.id }).where(eq(journalEntriesTable.id, entry.id));
  return { ...reversal, reversalOfEntryId: entry.id };
}

// ── Bulk receipts / payments ────────────────────────────────────────────────
// One customer receipt or vendor payment settling several open documents of
// the same party in a single journal entry: one bank/cash line for the money
// that moved, one receivable/payable line per document. Per-document records
// (sales payments, vendor payments, AR/AP paid amounts) are still written so
// invoice history keeps working; all of it commits or none of it does.
const BULK_SOURCE = { customer: "Customer Bulk Receipt", vendor: "Vendor Bulk Payment" } as const;
const SET_OFF_SOURCE = "Party Set-off";
const isBulkSource = (sourceType: unknown) => sourceType === BULK_SOURCE.customer || sourceType === BULK_SOURCE.vendor;
const nextFreeCode = (taken: Set<string>, make: (n: number) => string, start: number) => {
  let n = Math.max(1, start);
  while (taken.has(make(n).toLowerCase())) n++;
  const code = make(n);
  taken.add(code.toLowerCase());
  return code;
};
const salesReceiptCode = (n: number) => `RCPT-${new Date().getFullYear()}-${String(n).padStart(5, "0")}`;
const vendorPaymentCode = (n: number) => `PAY-${String(n).padStart(6, "0")}`;

async function recordBulkPayment(r: any, s: any) {
  const body = r.body || {};
  const kind: BulkKind = body.partyType === "vendor" ? "vendor" : "customer";
  const isClient = kind === "customer";
  if (!need(r, s, isClient ? "accounts.accounts_receivable.edit" : "accounts.accounts_payable.edit")) return;
  try {
    const org = Number(r.acc.org);
    const userId = Number(r.acc.user.id);
    const contact = await resolveContact(isClient ? "client" : "vendor", body.partyId);
    if (!contact) return s.status(404).json({ error: isClient ? "CRM Client not found" : "CRM Vendor not found" });
    const details = paymentDetails(body);
    const tds = paymentMoney(body.tdsAmount, "TDS", true);
    const charges = details.bankCharges;
    const advance = paymentMoney(body.advanceAmount, "Advance", true);
    const requestId = String(body.requestId || "");
    if (!/^[a-zA-Z0-9-]{1,80}$/.test(requestId)) return s.status(400).json({ error: "Request identity is required for retry protection" });
    const { bulkPaymentsTable } = await accountTables();
    const [repeat] = await db.select().from(bulkPaymentsTable)
      .where(and(eq(bulkPaymentsTable.organizationId, org), eq(bulkPaymentsTable.requestId, requestId))).limit(1);
    if (repeat) return s.json(repeat);

    const accounts = charges > 0 ? await chartWithBankChargesLedger(org) : await coa(org);
    const control = accounts.find((account: any) => account.accountCode === (isClient ? "1100" : "2100") && account.isActive !== false);
    if (!control) return s.status(409).json({ error: `${isClient ? "Accounts Receivable (1100)" : "Accounts Payable (2100)"} is not configured` });
    if (body.controlAccountId && Number(body.controlAccountId) !== Number(control.id))
      return s.status(400).json({ error: `${isClient ? "From" : "To"} Account must be ${control.accountCode} ${control.accountName}` });
    const settlement = accounts.find((account: any) => Number(account.id) === Number(body.settlementAccountId) && account.isActive !== false);
    if (!settlement || Number(settlement.id) === Number(control.id))
      return s.status(400).json({ error: "Choose a valid active bank or cash account" });
    // TDS goes to the account the user chose (no default); bank charges go to
    // the system Bank Charges ledger, paid from the account the user chose
    // (prefilled with the settlement account).
    let tdsAccount: any, chargesAccount: any, chargesPaidFromAccount: any;
    try {
      tdsAccount = chosenAccount(accounts, body.tdsAccountId, "TDS Account", tds);
      ({ expense: chargesAccount, paidFrom: chargesPaidFromAccount } = bankChargeAccounts(accounts, body.chargesPaidFromAccountId, settlement.id, charges));
    } catch (error: any) {
      return s.status(400).json({ error: error.message });
    }

    const openItems = isClient ? await customerOpenItems(org, Number(contact.id)) : await vendorOpenItems(org, Number(contact.id));
    const allocations = resolveAllocations(openItems as any[], Array.isArray(body.allocations) ? body.allocations : [], {
      paymentDate: details.transactionDate, tds, charges, advance, docLabel: isClient ? "invoice" : "bill",
    });
    const { lines, totals } = buildBulkJournalLines(kind, {
      settlementAccountId: Number(settlement.id), controlAccountId: Number(control.id),
      tdsAccountId: tdsAccount?.id ?? null, chargesAccountId: chargesAccount?.id ?? null,
      chargesPaidFromAccountId: chargesPaidFromAccount?.id ?? null,
    }, allocations, advance);

    const typedReference = String(details.reference || "").trim();
    if (typedReference) {
      const [bulks, salesPayments, vendorPayments] = await Promise.all([
        db.select().from(bulkPaymentsTable).where(eq(bulkPaymentsTable.organizationId, org)),
        isClient ? db.select().from(salesPaymentsTable) : Promise.resolve([]),
        isClient ? Promise.resolve([]) : db.select().from(vendorPaymentsTable).where(eq(vendorPaymentsTable.organizationId, org)),
      ]);
      const used = [
        ...(bulks as any[]).filter((row) => row.status !== "Reversed").map((row) => row.userReference),
        ...(salesPayments as any[]).map((row) => row.reference),
        ...(vendorPayments as any[]).map((row) => row.transactionReference),
      ];
      if (used.some((value) => norm(value) === norm(typedReference)))
        return s.status(409).json({ error: `Reference "${typedReference}" is already used by another payment` });
    }

    const bulk = await db.transaction(async (tx: any) => {
      // Re-read every document inside the transaction: the outstanding the
      // user allocated against must still be current.
      const current = isClient ? await customerOpenItems(org, Number(contact.id), tx) : await vendorOpenItems(org, Number(contact.id), tx);
      for (const allocation of allocations) {
        const item = (current as any[]).find((row) => Number(row.id) === allocation.itemId);
        if (!item || Math.abs(m(item.outstanding) - allocation.outstandingBefore) > 0.009)
          throw Object.assign(new Error(`${allocation.documentNumber} changed while posting. Reload and try again.`), { status: 409 });
      }
      const existingBulks = await tx.select().from(bulkPaymentsTable).where(eq(bulkPaymentsTable.organizationId, org));
      const bulkNumber = nextSequence((existingBulks as any[]).map((row) => row.bulkNumber), isClient ? "BR" : "BP");
      const texts = bulkTexts(kind, {
        bulkNumber, partyName: contact.name, documents: allocations.map((row) => row.documentNumber),
        advance: totals.advance, typedReference, notes: details.remarks,
      });
      const [created] = await tx.insert(bulkPaymentsTable).values({
        organizationId: org, bulkNumber, partyType: kind, partyId: Number(contact.id), partyName: contact.name,
        paymentDate: details.transactionDate, paymentMethod: details.paymentMethod || "",
        settlementAccountId: Number(settlement.id), controlAccountId: Number(control.id),
        allocatedAmount: totals.allocated, advanceAmount: totals.advance, totalAmount: totals.total,
        tdsAmount: totals.tds, bankCharges: totals.charges, netAmount: totals.net,
        tdsAccountId: tdsAccount?.id ?? null, chargesAccountId: chargesAccount?.id ?? null,
        chargesPaidFromAccountId: chargesPaidFromAccount?.id ?? null,
        reference: texts.reference, userReference: typedReference, notes: texts.notes,
        allocations, status: "Posted", source: String(body.source || "ledger").slice(0, 30), requestId,
        createdByUserId: userId,
      }).returning();
      const journalRefs = new Set((await tx.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, org))).map((row: any) => norm(row.reference)));
      if (journalRefs.has(norm(texts.reference)))
        throw Object.assign(new Error(`Reference "${texts.reference}" is already used by another journal`), { status: 409 });
      const journal = await insertImportJournal(tx, org, {
        entryDate: details.transactionDate,
        reference: texts.reference,
        description: texts.description,
        voucherType: isClient ? "Receipt" : "Payment",
        sourceType: BULK_SOURCE[kind],
        sourceId: created.id,
        metadata: {
          bulkPaymentId: created.id, bulkNumber,
          [isClient ? "clientId" : "vendorId"]: contact.id, [isClient ? "clientName" : "vendorName"]: contact.name,
          documentReference: allocations.map((row) => row.documentNumber).concat(totals.advance > 0 ? ["Advance"] : []).join(", "),
          paymentMethod: details.paymentMethod || "", paymentDate: details.transactionDate, notes: texts.notes,
          amount: totals.total, tdsAmount: totals.tds, bankCharges: totals.charges, netAmount: totals.net, advanceAmount: totals.advance,
          settlementAccountId: settlement.id,
          fromAccountId: isClient ? control.id : settlement.id, toAccountId: isClient ? settlement.id : control.id,
          fromAccountName: isClient ? control.accountName : settlement.accountName, toAccountName: isClient ? settlement.accountName : control.accountName,
          allocations: allocations.map((row) => ({ itemId: row.itemId, documentNumber: row.documentNumber, sourceType: row.sourceType, sourceId: row.sourceId, amount: row.amount, tds: row.tds, charges: row.charges })),
        },
        lines,
      }, userId);
      await tx.update(bulkPaymentsTable).set({ journalEntryId: journal.id }).where(eq(bulkPaymentsTable.id, created.id));

      const head = typedReference || bulkNumber;
      if (isClient) {
        const salesPayments = await tx.select().from(salesPaymentsTable);
        const taken = new Set<string>((salesPayments as any[]).map((row) => String(row.paymentNumber).toLowerCase()));
        let sequence = salesPayments.length + 1;
        for (const allocation of allocations) {
          const [ar] = await tx.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.id, allocation.itemId)).limit(1);
          if (allocation.sourceType === "Sales Invoice" && allocation.sourceId) {
            await tx.insert(salesPaymentsTable).values({
              invoiceId: Number(allocation.sourceId), paymentNumber: nextFreeCode(taken, salesReceiptCode, sequence++),
              paymentDate: details.transactionDate, amount: String(allocation.amount), tdsAmount: String(allocation.tds),
              bankCharges: String(allocation.charges), netReceived: String(m(allocation.amount - allocation.tds - allocation.charges)),
              settlementAccountId: Number(settlement.id), paymentMethod: details.paymentMethod || "Bank Transfer",
              reference: `${head} / ${allocation.documentNumber}`, notes: texts.notes,
              journalEntryId: journal.id, bulkPaymentId: created.id, createdByUserId: userId,
            });
            // Loaded on use: salesAccounting imports this module, and a static
            // import both ways deadlocks the bundled server at startup.
            const { recalculateInvoiceAccounting } = await import("../lib/salesAccounting");
            await recalculateInvoiceAccounting(Number(allocation.sourceId), org, tx);
          } else {
            const receivedAmount = m(m(ar.receivedAmount) + allocation.amount);
            await tx.update(accountsReceivableTable).set({ receivedAmount, status: receivableStatus(ar, receivedAmount) }).where(eq(accountsReceivableTable.id, ar.id));
          }
        }
      } else {
        const vendorPayments = await tx.select().from(vendorPaymentsTable).where(eq(vendorPaymentsTable.organizationId, org));
        const taken = new Set<string>((vendorPayments as any[]).map((row) => String(row.paymentNumber).toLowerCase()));
        let sequence = vendorPayments.length + 1;
        for (const allocation of allocations) {
          const [bill] = await tx.select().from(accountsPayableTable).where(eq(accountsPayableTable.id, allocation.itemId)).limit(1);
          const paidAmount = m(m(bill.paidAmount) + allocation.amount);
          const statuses = payableStatuses(bill, paidAmount, day());
          await tx.update(accountsPayableTable).set({ paidAmount, status: statuses.billStatus }).where(eq(accountsPayableTable.id, bill.id));
          if (allocation.sourceType === "Purchase Invoice" && allocation.sourceId) {
            const [invoice] = await tx.select().from(purchaseInvoicesTable).where(eq(purchaseInvoicesTable.id, Number(allocation.sourceId))).limit(1);
            if (invoice) await tx.update(purchaseInvoicesTable).set({ status: statuses.invoiceStatus }).where(eq(purchaseInvoicesTable.id, invoice.id));
            await tx.insert(vendorPaymentsTable).values({
              organizationId: org, paymentNumber: nextFreeCode(taken, vendorPaymentCode, sequence++),
              vendorName: invoice?.vendorName || bill.vendorName, invoiceReference: bill.billNumber, payableId: Number(bill.id),
              amount: allocation.amount, settlementAccountId: Number(settlement.id),
              paymentMode: details.paymentMethod || "Bank Transfer", transactionReference: `${head} / ${allocation.documentNumber}`,
              notes: texts.notes, paymentDate: details.transactionDate, status: "Approved", requiredApprovals: 1, approvalLevel: 1,
              approvalRemarks: `Bulk payment ${bulkNumber}`, approvedByUserIds: [userId], approvedByUserId: userId, approvedAt: new Date(),
              journalEntryId: journal.id, bulkPaymentId: created.id, tdsAmount: allocation.tds, bankCharges: allocation.charges,
              createdByUserId: userId,
            });
          }
        }
      }
      if (totals.advance > 0) {
        const idField = isClient ? "clientId" : "vendorId";
        await tx.insert(partyLedgerEntriesTable).values({
          organizationId: org, partyType: kind, [idField]: contact.id,
          [isClient ? "clientName" : "vendorName"]: contact.name,
          entryType: LEDGER_ADVANCE[isClient ? "client" : "vendor"], amount: totals.advance,
          drCr: isClient ? "Credit" : "Debit", entryDate: details.transactionDate,
          reference: `${head} / Advance`, notes: texts.notes, journalEntryId: journal.id, bulkPaymentId: created.id,
        });
      }
      return { ...created, journalEntryId: journal.id };
    });
    r.res.locals.auditDescription = `posted ${isClient ? "bulk receipt" : "bulk payment"} ${bulk.bulkNumber} of ${totals.total} ${isClient ? "from" : "to"} ${contact.name} settling ${allocations.map((row) => row.documentNumber).join(", ") || "advance only"}`;
    r.res.locals.auditAction = "create";
    return s.status(201).json(bulk);
  } catch (error: any) {
    return s.status(error?.status || 400).json({ error: error?.message || "Unable to record bulk payment" });
  }
}
router.post("/bulk-payments", recordBulkPayment);

// Set-off (contra) for a contact who is both customer and vendor: what we owe
// them on bills is set against what they owe us on invoices. One journal
// (Dr Payable per bill / Cr Receivable per invoice, no bank line), stored as a
// bulk record (partyType "setoff") so the delete flow reverses it as one.
async function recordSetOff(r: any, s: any) {
  if (!need(r, s, "accounts.accounts_receivable.edit") || !need(r, s, "accounts.accounts_payable.edit")) return;
  const body = r.body || {};
  try {
    const org = Number(r.acc.org);
    const userId = Number(r.acc.user.id);
    const contactId = Number(body.contactId);
    const [asCustomer, asVendor] = await Promise.all([resolveContact("client", contactId), resolveContact("vendor", contactId)]);
    if (!asCustomer || !asVendor || Number(asCustomer.id) !== contactId || Number(asVendor.id) !== contactId)
      return s.status(400).json({ error: "Set-off needs a CRM contact marked as both customer and vendor" });
    const contact = asCustomer;
    const requestId = String(body.requestId || "");
    if (!/^[a-zA-Z0-9-]{1,80}$/.test(requestId)) return s.status(400).json({ error: "Request identity is required for retry protection" });
    const details = paymentDetails({ ...body, paymentDate: body.entryDate || body.paymentDate });
    const { bulkPaymentsTable } = await accountTables();
    const [repeat] = await db.select().from(bulkPaymentsTable)
      .where(and(eq(bulkPaymentsTable.organizationId, org), eq(bulkPaymentsTable.requestId, requestId))).limit(1);
    if (repeat) return s.json(repeat);
    const accounts = await coa(org);
    const receivable = accounts.find((account: any) => account.accountCode === "1100" && account.isActive !== false);
    const payable = accounts.find((account: any) => account.accountCode === "2100" && account.isActive !== false);
    if (!receivable || !payable) return s.status(409).json({ error: "Accounts Receivable (1100) and Accounts Payable (2100) must both be configured" });
    const input = {
      receivables: Array.isArray(body.receivables) ? body.receivables : [],
      payables: Array.isArray(body.payables) ? body.payables : [],
      entryDate: details.transactionDate,
    };
    const ids = { receivableAccountId: Number(receivable.id), payableAccountId: Number(payable.id) };
    const plan = buildSetOff(await customerOpenItems(org, contactId) as any[], await vendorOpenItems(org, contactId) as any[], input, ids);
    const typedReference = String(details.reference || "").trim();

    const record = await db.transaction(async (tx: any) => {
      // Recheck every document inside the transaction.
      buildSetOff(await customerOpenItems(org, contactId, tx) as any[], await vendorOpenItems(org, contactId, tx) as any[], input, ids);
      const existing = await tx.select().from(bulkPaymentsTable).where(eq(bulkPaymentsTable.organizationId, org));
      const number = nextSequence((existing as any[]).map((row) => row.bulkNumber), "SO");
      const documents = plan.allocations.map((row) => row.documentNumber);
      const reference = `${number} – ${contact.name} – ${documents.join(", ")}`.slice(0, 250);
      const notes = [typedReference && `Ref: ${typedReference}`, details.remarks].filter(Boolean).join(" · ");
      const [created] = await tx.insert(bulkPaymentsTable).values({
        organizationId: org, bulkNumber: number, partyType: "setoff", partyId: contactId, partyName: contact.name,
        paymentDate: details.transactionDate, paymentMethod: "Set-off",
        settlementAccountId: Number(payable.id), controlAccountId: Number(receivable.id),
        allocatedAmount: plan.amount, advanceAmount: 0, totalAmount: plan.amount, tdsAmount: 0, bankCharges: 0, netAmount: plan.amount,
        reference, userReference: typedReference, notes, allocations: plan.allocations, status: "Posted",
        source: "party-ledger", requestId, createdByUserId: userId,
      }).returning();
      const journalRefs = new Set((await tx.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, org))).map((row: any) => norm(row.reference)));
      if (journalRefs.has(norm(reference))) throw Object.assign(new Error(`Reference "${reference}" is already used by another journal`), { status: 409 });
      const journal = await insertImportJournal(tx, org, {
        entryDate: details.transactionDate, reference,
        description: `Set-off ${number}: ${contact.name}'s bills against their invoices`,
        voucherType: "Journal", sourceType: SET_OFF_SOURCE, sourceId: created.id,
        metadata: {
          bulkPaymentId: created.id, bulkNumber: number, clientId: contactId, vendorId: contactId, clientName: contact.name, vendorName: contact.name,
          documentReference: documents.join(", "), paymentMethod: "Set-off", paymentDate: details.transactionDate, notes, amount: plan.amount,
          // Each side reads as "from Receivable, to Payable" in its history.
          fromAccountId: receivable.id, toAccountId: payable.id, fromAccountName: receivable.accountName, toAccountName: payable.accountName,
          allocations: plan.allocations.map((row) => ({ side: row.side, itemId: row.itemId, documentNumber: row.documentNumber, sourceType: row.sourceType, sourceId: row.sourceId, amount: row.amount, tds: 0, charges: 0 })),
        },
        lines: plan.lines,
      }, userId);
      await tx.update(bulkPaymentsTable).set({ journalEntryId: journal.id }).where(eq(bulkPaymentsTable.id, created.id));

      const salesPayments = await tx.select().from(salesPaymentsTable);
      const takenReceipts = new Set<string>((salesPayments as any[]).map((row) => String(row.paymentNumber).toLowerCase()));
      let receiptSequence = salesPayments.length + 1;
      const vendorPayments = await tx.select().from(vendorPaymentsTable).where(eq(vendorPaymentsTable.organizationId, org));
      const takenPayments = new Set<string>((vendorPayments as any[]).map((row) => String(row.paymentNumber).toLowerCase()));
      let paymentSequence = vendorPayments.length + 1;
      for (const allocation of plan.allocations) {
        const memo = `${number} / ${allocation.documentNumber}`;
        if (allocation.side === "receivable") {
          if (allocation.sourceType === "Sales Invoice" && allocation.sourceId) {
            await tx.insert(salesPaymentsTable).values({
              invoiceId: Number(allocation.sourceId), paymentNumber: nextFreeCode(takenReceipts, salesReceiptCode, receiptSequence++),
              paymentDate: details.transactionDate, amount: String(allocation.amount), tdsAmount: "0", bankCharges: "0",
              netReceived: String(allocation.amount), settlementAccountId: Number(payable.id), paymentMethod: "Set-off",
              reference: memo, notes, journalEntryId: journal.id, bulkPaymentId: created.id, createdByUserId: userId,
            });
            // Loaded on use (see recordBulkPayment): a static import deadlocks the bundle.
            const { recalculateInvoiceAccounting } = await import("../lib/salesAccounting");
            await recalculateInvoiceAccounting(Number(allocation.sourceId), org, tx);
          } else {
            const [ar] = await tx.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.id, allocation.itemId)).limit(1);
            const receivedAmount = m(m(ar.receivedAmount) + allocation.amount);
            await tx.update(accountsReceivableTable).set({ receivedAmount, status: receivableStatus(ar, receivedAmount) }).where(eq(accountsReceivableTable.id, ar.id));
          }
        } else {
          const [bill] = await tx.select().from(accountsPayableTable).where(eq(accountsPayableTable.id, allocation.itemId)).limit(1);
          const paidAmount = m(m(bill.paidAmount) + allocation.amount);
          const statuses = payableStatuses(bill, paidAmount, day());
          await tx.update(accountsPayableTable).set({ paidAmount, status: statuses.billStatus }).where(eq(accountsPayableTable.id, bill.id));
          if (allocation.sourceType === "Purchase Invoice" && allocation.sourceId) {
            const [invoice] = await tx.select().from(purchaseInvoicesTable).where(eq(purchaseInvoicesTable.id, Number(allocation.sourceId))).limit(1);
            if (invoice) await tx.update(purchaseInvoicesTable).set({ status: statuses.invoiceStatus }).where(eq(purchaseInvoicesTable.id, invoice.id));
            await tx.insert(vendorPaymentsTable).values({
              organizationId: org, paymentNumber: nextFreeCode(takenPayments, vendorPaymentCode, paymentSequence++),
              vendorName: invoice?.vendorName || bill.vendorName, invoiceReference: bill.billNumber, payableId: Number(bill.id),
              amount: allocation.amount, settlementAccountId: Number(receivable.id), paymentMode: "Set-off", transactionReference: memo,
              notes, paymentDate: details.transactionDate, status: "Approved", requiredApprovals: 1, approvalLevel: 1,
              approvalRemarks: `Set-off ${number}`, approvedByUserIds: [userId], approvedByUserId: userId, approvedAt: new Date(),
              journalEntryId: journal.id, bulkPaymentId: created.id, tdsAmount: 0, bankCharges: 0, createdByUserId: userId,
            });
          }
        }
      }
      return { ...created, journalEntryId: journal.id };
    });
    r.res.locals.auditDescription = `posted set-off ${record.bulkNumber} of ${plan.amount} for ${contact.name}: ${plan.allocations.map((row) => row.documentNumber).join(", ")}`;
    r.res.locals.auditAction = "create";
    return s.status(201).json(record);
  } catch (error: any) {
    return s.status(error?.status || 400).json({ error: error?.message || "Unable to record the set-off" });
  }
}
router.post("/set-offs", recordSetOff);

// Combined ledger per party: the customer-ledger and vendor-ledger rows side
// by side with the net position (positive = the party owes us, negative = we
// owe the party).
//   ?role=both (default)  contacts marked "Customer and vendor"
//   ?role=customer        every contact acting as a customer (incl. both)
//   ?role=vendor          every contact acting as a vendor (incl. both)
//   ?role=all             every customer and vendor
//   ?search=  ?dateFrom=  ?dateTo=  ?page=  ?pageSize=  (see listResponse)
const PARTY_ROLES = ["both", "customer", "vendor", "all"] as const;
// accounts.party_ledger.<action>; until roles are migrated
// (scripts: party-ledger:grant), holding the action on both old ledgers counts.
const canPartyLedger = (r: any, action: "view" | "update") =>
  can(r, `accounts.party_ledger.${action}`) ||
  (can(r, `accounts.customer_ledger.${action}`) && can(r, `accounts.vendor_ledger.${action}`));
router.get("/party-ledger", async (r: any, s): Promise<any> => {
  if (!canPartyLedger(r, "view")) return s.status(403).json({ error: "Missing permission: accounts.party_ledger.view" });
  try {
    const role = (PARTY_ROLES as readonly string[]).includes(String(r.query.role)) ? String(r.query.role) : "both";
    const [customers, vendors, contacts] = await Promise.all([customerLedgerData(r), vendorLedgerData(r), contactsFor()]);
    const roleOf = (contact: any) => {
      const type = String(contact.type || "").toLowerCase();
      const dual = contact.dualRole === true && (type === "client" || type === "vendor");
      return { dual, isCustomer: type === "client" || dual, isVendor: type === "vendor" || dual };
    };
    const customerById = new Map((customers as any[]).filter((row) => row.clientId).map((row) => [Number(row.clientId), row]));
    const vendorById = new Map((vendors as any[]).filter((row) => row.vendorId).map((row) => [Number(row.vendorId), row]));
    const parties = (contacts as any[]).filter((contact) => {
      const { dual, isCustomer, isVendor } = roleOf(contact);
      return role === "both" ? dual : role === "customer" ? isCustomer : role === "vendor" ? isVendor : isCustomer || isVendor;
    });
    const { bulkPaymentsTable } = await accountTables();
    const setOffs = (await db.select().from(bulkPaymentsTable).where(eq(bulkPaymentsTable.organizationId, Number(r.acc.org))))
      .filter((row: any) => row.partyType === "setoff");
    const rows = parties.map((contact) => {
      const { dual, isCustomer, isVendor } = roleOf(contact);
      const customer = customerById.get(Number(contact.id)) || null;
      const vendor = vendorById.get(Number(contact.id)) || null;
      const receivable = m(customer?.closingBalance || 0);
      const payable = m(vendor?.closingBalance || 0);
      return {
        contactId: contact.id, contactCode: contact.contactCode || "", name: contact.name, display: contactLabel(contact),
        dualRole: dual, isCustomer, isVendor,
        receivableOpening: m(customer?.periodOpening || 0), payableOpening: m(vendor?.periodOpening || 0),
        receivable, payable, net: m(receivable - payable), customer, vendor,
        setOffs: setOffs.filter((row: any) => Number(row.partyId) === Number(contact.id)).map((row: any) => serializeMoneyFields(row)),
      };
    }).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    // Totals cover every matching party, not just the page shown.
    const filtered = rows.filter(matchesSearch(r.query.search));
    const totals = filtered.reduce((sum, row) => ({ receivable: m(sum.receivable + row.receivable), payable: m(sum.payable + row.payable), net: m(sum.net + row.net) }), { receivable: 0, payable: 0, net: 0 });
    s.json(wantsPage(r.query) ? { ...pg(filtered, r), totals, role } : filtered);
  } catch (error: any) {
    s.status(error?.status || 500).json({ error: error?.message || "Failed to load the party ledger" });
  }
});
// Parties with approved open documents, for starting a bulk receipt/payment
// from the Accounts Receivable / Payable control account.
router.get("/bulk-payments/parties", async (r: any, s): Promise<any> => {
  const isClient = r.query.partyType !== "vendor";
  if (!need(r, s, isClient ? "accounts.accounts_receivable.view" : "accounts.accounts_payable.view")) return;
  const org = Number(r.acc.org);
  const rows = isClient
    ? await enrichReceivables(await db.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.organizationId, org)))
    : await enrichPayables(await db.select().from(accountsPayableTable).where(eq(accountsPayableTable.organizationId, org)));
  const parties = new Map<number, { id: number; name: string; openCount: number; outstanding: number }>();
  for (const row of rows as any[]) {
    const partyId = Number(isClient ? row.clientId : row.vendorId);
    if (!partyId || row.approvalStatus !== "Approved" || row.entryType === (isClient ? "Credit Note" : "Debit Note")) continue;
    const due = isClient ? receivableOutstanding(row) : payableOutstanding(row);
    if (due <= 0.009) continue;
    const party = parties.get(partyId) || { id: partyId, name: String(isClient ? row.customerDisplay || row.clientName : row.vendorDisplay || row.vendorName), openCount: 0, outstanding: 0 };
    party.openCount += 1;
    party.outstanding = m(party.outstanding + due);
    parties.set(partyId, party);
  }
  s.json([...parties.values()].sort((a, b) => a.name.localeCompare(b.name)));
});
router.get("/bulk-payments", async (r: any, s): Promise<any> => {
  const partyType = ["vendor", "customer", "setoff"].includes(String(r.query.partyType)) ? String(r.query.partyType) : "";
  // Set-offs touch both ledgers: either view permission shows them.
  if (partyType === "setoff" && !can(r, "accounts.accounts_receivable.view") && !can(r, "accounts.accounts_payable.view"))
    return s.status(403).json({ error: "Missing permission: accounts.accounts_payable.view" });
  if (partyType && partyType !== "setoff" && !need(r, s, partyType === "customer" ? "accounts.accounts_receivable.view" : "accounts.accounts_payable.view")) return;
  if (!partyType && !can(r, "accounts.accounts_receivable.view") && !can(r, "accounts.accounts_payable.view"))
    return s.status(403).json({ error: "Missing permission: accounts.accounts_receivable.view" });
  const { bulkPaymentsTable } = await accountTables();
  let rows = await db.select().from(bulkPaymentsTable).where(eq(bulkPaymentsTable.organizationId, Number(r.acc.org))).orderBy(desc(bulkPaymentsTable.createdAt));
  if (partyType) rows = rows.filter((row: any) => row.partyType === partyType);
  if (!partyType) rows = rows.filter((row: any) => row.partyType === "setoff" || can(r, row.partyType === "customer" ? "accounts.accounts_receivable.view" : "accounts.accounts_payable.view"));
  if (r.query.partyId) rows = rows.filter((row: any) => Number(row.partyId) === Number(r.query.partyId));
  if (r.query.status) rows = rows.filter((row: any) => norm(row.status) === norm(r.query.status));
  rows = rows.filter(dateRangeFilter(r.query, "paymentDate"));
  const accounts = await db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, Number(r.acc.org)));
  const accountName = (id: any) => { const a = (accounts as any[]).find((row) => Number(row.id) === Number(id)); return a ? `${a.accountCode} - ${a.accountName}` : ""; };
  s.json(rows.map((row: any) => ({
    ...serializeMoneyFields(row),
    settlementAccountName: accountName(row.settlementAccountId),
    controlAccountName: accountName(row.controlAccountId),
  })));
});
router.get("/business-dashboard", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.finance_dashboard.view")) return;
  try {
    const pad = (value: number) => String(value).padStart(2, "0");
    const dateKey = (value: Date) => `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
    const now = new Date();
    const today = dateKey(now);
    const requested = String(r.query.range || "month");
    let from = today;
    let to = today;
    if (requested === "week") {
      const start = new Date(now);
      start.setDate(start.getDate() - 6);
      from = dateKey(start);
    } else if (requested === "month") {
      from = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`;
    } else if (requested === "custom" && r.query.dateFrom && r.query.dateTo) {
      from = String(r.query.dateFrom);
      to = String(r.query.dateTo);
    } else if (requested === "custom") {
      from = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`;
    }

    const [sales, purchases, payments, ap, ar, inventory] = await Promise.all([
      db.select().from(salesInvoicesTable),
      db.select().from(purchaseInvoicesTable),
      db.select().from(salesPaymentsTable),
      db.select().from(accountsPayableTable).where(eq(accountsPayableTable.organizationId, r.acc.org)),
      db.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.organizationId, r.acc.org)),
      db.select().from(inventoryTable),
    ]);
    const inRange = (value: any, start = from, end = to) => {
      const key = String(value || "").slice(0, 10);
      return key >= start && key <= end;
    };
    const outstanding = (row: any, paidField: string) => {
      const total = Math.max(0, m(row.amount));
      const covered = Math.min(total, Math.max(0, m(row[paidField])) + Math.max(0, m(row.adjustedAmount)));
      return m(Math.max(0, total - covered));
    };
    const periodSales = sales.filter((row: any) => inRange(row.invoiceDate));
    const periodPurchases = purchases.filter((row: any) => inRange(row.invoiceDate));
    const manualArSales = ar.filter((row: any) => row.entryType === "Invoice" && !row.sourceId && inRange(row.invoiceDate));
    const manualApPurchases = ap.filter((row: any) => row.entryType === "Bill" && !row.sourceId && inRange(row.billDate));
    const totalSales = m(
      periodSales.reduce((sum: number, row: any) => sum + m(row.grandTotal), 0) +
      manualArSales.reduce((sum: number, row: any) => sum + m(row.amount), 0)
    );
    const totalPurchase = m(
      periodPurchases.reduce((sum: number, row: any) => sum + m(row.amount), 0) +
      manualApPurchases.reduce((sum: number, row: any) => sum + m(row.amount), 0)
    );
    const receivables = m(ar.filter((row: any) => row.entryType === "Invoice").reduce((sum: number, row: any) => sum + outstanding(row, "receivedAmount"), 0));
    const payables = m(ap.filter((row: any) => row.entryType === "Bill").reduce((sum: number, row: any) => sum + outstanding(row, "paidAmount"), 0));
    const inventoryValue = m(inventory.reduce((sum: number, row: any) => sum + m(row.quantityOnHand) * m(row.costBasis), 0));
    const cashIncome = m(payments.filter((row: any) => inRange(row.paymentDate)).reduce((sum: number, row: any) => sum + m(row.amount), 0));
    const cashExpenses = m(ap.filter((row: any) => row.entryType === "Bill" && m(row.paidAmount) > 0 && inRange(row.updatedAt)).reduce((sum: number, row: any) => sum + m(row.paidAmount), 0));

    const groupPending = (rows: any[], nameField: string, paidField: string, entryType: string) => {
      const grouped = new Map<string, number>();
      for (const row of rows.filter((item: any) => item.entryType === entryType)) {
        const name = String(row[nameField] || "").trim();
        if (!name) continue;
        grouped.set(name, m((grouped.get(name) || 0) + outstanding(row, paidField)));
      }
      return [...grouped.entries()].filter(([, value]) => value > 0).sort((left, right) => right[1] - left[1]).slice(0, 5).map(([name, value]) => ({ name, outstanding: value }));
    };
    const endMonth = new Date(`${to}T12:00:00`);
    const trendStart = new Date(endMonth.getFullYear(), endMonth.getMonth() - 5, 1);
    const trend = Array.from({ length: 6 }, (_, index) => {
      const month = new Date(trendStart.getFullYear(), trendStart.getMonth() + index, 1);
      const key = `${month.getFullYear()}-${pad(month.getMonth() + 1)}`;
      const sSales = sales.filter((row: any) => String(row.invoiceDate || "").startsWith(key)).reduce((sum: number, row: any) => sum + m(row.grandTotal), 0);
      const arSales = ar.filter((row: any) => row.entryType === "Invoice" && !row.sourceId && String(row.invoiceDate || "").startsWith(key)).reduce((sum: number, row: any) => sum + m(row.amount), 0);
      const pPurchases = purchases.filter((row: any) => String(row.invoiceDate || "").startsWith(key)).reduce((sum: number, row: any) => sum + m(row.amount), 0);
      const apPurchases = ap.filter((row: any) => row.entryType === "Bill" && !row.sourceId && String(row.billDate || "").startsWith(key)).reduce((sum: number, row: any) => sum + m(row.amount), 0);
      return {
        key,
        month: month.toLocaleDateString("en-IN", { month: "short" }),
        sales: m(sSales + arSales),
        purchase: m(pPurchases + apPurchases),
      };
    });
    return s.json({
      range: { from, to, selected: requested },
      totalSales,
      totalPurchase,
      grossProfit: m(totalSales - totalPurchase),
      receivables,
      payables,
      inventoryValue,
      cashFlow: { income: cashIncome, expenses: cashExpenses, net: m(cashIncome - cashExpenses) },
      trend,
      topCustomers: groupPending(ar, "clientName", "receivedAmount", "Invoice"),
      topVendors: groupPending(ap, "vendorName", "paidAmount", "Bill"),
    });
  } catch (error) {
    console.error("Failed to load business dashboard", error);
    return s.status(500).json({ error: "Failed to load business dashboard" });
  }
});
router.post("/reconcile", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.finance_dashboard.view")) return;
  // Every account's stored balance is recalculated from opening + all journal
  // lines (coa(), again after automate() has posted); report what changed.
  const before = new Map((await db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, r.acc.org)))
    .map((account: any) => [Number(account.id), m(account.currentBalance)]));
  await automate(r.acc.org);
  const after = await coa(r.acc.org);
  const corrected = (after as any[]).filter((account) => before.has(Number(account.id)) && m(account.currentBalance) !== before.get(Number(account.id)));
  return s.json({
    success: true, reconciledAt: new Date().toISOString(), balancesRecalculated: corrected.length,
    corrected: corrected.map((account) => ({ id: account.id, accountCode: account.accountCode, accountName: account.accountName, from: before.get(Number(account.id)), to: m(account.currentBalance) })),
  });
});
async function financialStatementData(org: number, query: any) {
  const dateFrom = String(query?.dateFrom || "").trim();
  const dateTo = String(query?.dateTo || "").trim();
  if (dateFrom && dateTo && dateFrom > dateTo)
    throw Object.assign(new Error("From date must be on or before To date"), {
      status: 400,
    });
  const { bankCashTransactionsTable } = await accountTables();
  const [accounts, entries, bankCash, groups] = await Promise.all([
    coa(org),
    db.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, org)),
    db.select().from(bankCashTransactionsTable).where(eq(bankCashTransactionsTable.organizationId, org)),
    transactionGroups(org),
  ]);
  return buildFinancialStatements({
    accounts: accounts as any[],
    entries: entries as any[],
    bankCash: bankCash as any[],
    groups: groups as any[],
    dateFrom,
    dateTo,
    detail: String(query?.detail || "") === "1",
  });
}
router.get("/financial-statements", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.financial_statements.view")) return;
  try {
    return s.json(await financialStatementData(r.acc.org, r.query));
  } catch (error: any) {
    return s.status(error?.status || 500).json({ error: error?.message || "Failed to prepare financial statements" });
  }
});
router.get("/financial-statements/export", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.financial_statements.export")) return;
  try {
    return s.json(await financialStatementData(r.acc.org, r.query));
  } catch (error: any) {
    return s.status(error?.status || 500).json({ error: error?.message || "Failed to export financial statements" });
  }
});
router.get("/financial-statements/download", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.financial_statements.download")) return;
  try {
    return s.json(await financialStatementData(r.acc.org, r.query));
  } catch (error: any) {
    return s.status(error?.status || 500).json({ error: error?.message || "Failed to download financial statements" });
  }
});
// Party opening balances capture dues that existed before the ERP went live.
// A normal opening due is an AR/AP row (settled through the usual Receive/Pay
// workflow); an opening advance is a party ledger entry so it never inflates
// receivable/payable totals. Both post against Capital (3000), mirroring the
// Bank & Cash opening balance. Every ledger transaction is treated as posted
// after the opening balance, whatever its date.
const OPENING_BALANCE = "Opening Balance";
const OPENING_ADVANCE = "Opening Advance";
function isOpeningRow(row: any) {
  return row?.sourceType === OPENING_BALANCE;
}
function isOpeningAdvance(row: any) {
  return row?.entryType === OPENING_ADVANCE;
}
async function saveOpeningBalance(r: any, s: any, kind: "client" | "vendor") {
  const isClient = kind === "client";
  if (!can(r, "accounts.party_ledger.update") && !need(r, s, isClient ? "accounts.customer_ledger.update" : "accounts.vendor_ledger.update")) return;
  try {
    const org = Number(r.acc.org);
    const amount = m(r.body?.amount);
    const date = String(r.body?.date || "").slice(0, 10);
    const advance = String(r.body?.direction || "").toLowerCase() === "advance";
    const notes = String(r.body?.notes || "").trim();
    if (!(amount >= 0)) return s.status(400).json({ error: "Opening balance cannot be negative" });
    if (amount > 0 && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return s.status(400).json({ error: "Opening balance date is required" });
    const contact = await resolveContact(kind, r.params.id);
    if (!contact) return s.status(404).json({ error: isClient ? "CRM Client not found" : "CRM Vendor not found" });
    const accounts = await coa(org);
    const control = accounts.find((account: any) => account.accountCode === (isClient ? "1100" : "2100"));
    if (!control) return s.status(409).json({ error: "Receivable/Payable account is not configured" });

    const dueTable: any = isClient ? accountsReceivableTable : accountsPayableTable;
    const settledField = isClient ? "receivedAmount" : "paidAmount";
    const partyType = isClient ? "customer" : "vendor";
    const idField = isClient ? "clientId" : "vendorId";
    const [dueRows, partyRows] = await Promise.all([
      db.select().from(dueTable).where(eq(dueTable.organizationId, org)),
      db.select().from(partyLedgerEntriesTable).where(eq(partyLedgerEntriesTable.organizationId, org)),
    ]);
    const existingDue = (dueRows as any[]).find((row) => isOpeningRow(row) && Number(row.sourceId) === Number(contact.id));
    const existingAdvance = (partyRows as any[]).find((row) => isOpeningAdvance(row) && String(row.partyType || "").toLowerCase() === partyType && Number(row[idField]) === Number(contact.id));
    // Like a Chart of Accounts ledger, the opening balance is locked once the
    // party has any transaction: invoices/bills, credit/debit notes, receipts
    // or payments (including against the opening due) and advances. Editing it
    // afterwards would leave those transactions settling the wrong figure.
    const nameField = isClient ? "clientName" : "vendorName";
    const isParty = (row: any) =>
      Number(row?.[idField]) === Number(contact.id) || (!row?.[idField] && norm(row?.[nameField]) === norm(contact.name));
    const hasTransactions =
      (dueRows as any[]).some((row) => isParty(row) && !isOpeningRow(row)) ||
      m(m(existingDue?.[settledField]) + m(existingDue?.adjustedAmount)) > 0 ||
      (partyRows as any[]).some((row) => String(row.partyType || "").toLowerCase() === partyType && isParty(row) && !isOpeningAdvance(row));
    if (hasTransactions)
      return s.status(409).json({ error: "This ledger account already has transactions and cannot be edited." });

    // Opening balances post no journal (Tally style): the opening due row /
    // opening advance itself is the receivable/payable account's opening, and
    // nothing is posted to Capital or any other account the user didn't pick.
    // Openings saved before this rule had a Capital journal: reverse it.
    for (const journalId of [existingDue?.journalEntryId, existingAdvance?.journalEntryId])
      if (journalId) await reverseJournal(org, Number(journalId));

    const dueAmount = amount > 0 && !advance ? amount : 0;
    const advanceAmount = amount > 0 && advance ? amount : 0;
    const reference = existingDue?.[isClient ? "invoiceNumber" : "billNumber"] || existingAdvance?.reference || await nextReference(org, "OB");
    const result = await db.transaction(async (tx) => {
      const journal: any = null;

      // Opening due row. Rows that already carry receipts/payments are kept at
      // zero rather than deleted so the settlement history stays in the ledger.
      if (existingDue || dueAmount > 0) {
        const settled = m(existingDue?.[settledField]) + m(existingDue?.adjustedAmount);
        if (!dueAmount && existingDue && settled <= 0) {
          await tx.delete(dueTable).where(eq(dueTable.id, existingDue.id));
        } else {
          const values: any = {
            organizationId: org,
            [idField]: contact.id,
            [isClient ? "clientName" : "vendorName"]: contact.name,
            [isClient ? "invoiceNumber" : "billNumber"]: reference,
            [isClient ? "invoiceDate" : "billDate"]: date || existingDue?.[isClient ? "invoiceDate" : "billDate"] || day(),
            dueDate: date || existingDue?.dueDate || day(),
            amount: dueAmount,
            status: settled >= dueAmount - 0.009 ? (isClient ? "Received" : "Paid") : settled > 0 ? "Partial" : "Pending",
            approvalStatus: "Approved",
            approvalLevel: 1,
            requiredApprovals: 1,
            entryType: OPENING_BALANCE,
            sourceType: OPENING_BALANCE,
            sourceId: Number(contact.id),
            journalEntryId: dueAmount > 0 ? journal?.id ?? null : null,
            notes,
          };
          if (existingDue) await tx.update(dueTable).set(values).where(eq(dueTable.id, existingDue.id));
          else await tx.insert(dueTable).values({ ...values, [settledField]: 0, adjustedAmount: 0 });
        }
      }

      if (existingAdvance && !advanceAmount)
        await tx.delete(partyLedgerEntriesTable).where(eq(partyLedgerEntriesTable.id, existingAdvance.id));
      else if (advanceAmount) {
        const values: any = {
          organizationId: org,
          partyType,
          [idField]: contact.id,
          [isClient ? "clientName" : "vendorName"]: contact.name,
          entryType: OPENING_ADVANCE,
          amount: advanceAmount,
          drCr: isClient ? "Credit" : "Debit",
          entryDate: date,
          reference,
          notes,
          journalEntryId: journal?.id ?? null,
          updatedAt: new Date(),
        };
        if (existingAdvance) await tx.update(partyLedgerEntriesTable).set(values).where(eq(partyLedgerEntriesTable.id, existingAdvance.id));
        else await tx.insert(partyLedgerEntriesTable).values(values);
      }
      return { [idField]: contact.id, amount, date: amount > 0 ? date : "", direction: advance ? "advance" : isClient ? "receivable" : "payable", journalEntryId: journal?.id ?? null };
    });
    return s.json(result);
  } catch (error: any) {
    return s.status(error?.status || 500).json({ error: error?.message || "Failed to save opening balance" });
  }
}
// Not "/opening-balance": permissionAction() treats any "/open" path as a download.
router.put("/customer-ledger/:id/initial-balance", (r: any, s) => saveOpeningBalance(r, s, "client"));
router.put("/vendor-ledger/:id/initial-balance", (r: any, s) => saveOpeningBalance(r, s, "vendor"));
// Splits ledger rows around the requested period: rows before dateFrom are
// carried into the period's opening, rows after dateTo are ignored.
function ledgerPeriod(query: any) {
  const dateFrom = String(query?.dateFrom || "").slice(0, 10);
  const dateTo = String(query?.dateTo || "").slice(0, 10);
  if (dateFrom && dateTo && dateFrom > dateTo)
    throw Object.assign(new Error("From date must be on or before To date"), { status: 400 });
  return (value: any) => {
    const dateKey = String(value || "").slice(0, 10);
    if (dateFrom && dateKey < dateFrom) return "before";
    if (dateTo && dateKey > dateTo) return "after";
    return "in";
  };
}
// Advances the user applied to documents (lib/advanceApplications). The ledger
// counts an advance once, when it was paid/received, so these stay listed on
// their own date and the document's settled amount leaves them out. Older
// automatic customer applications (no applied journal) keep their old form.
function appliedAdvanceTotals(partyEntries: any[], kind: "customer" | "vendor") {
  const field = kind === "customer" ? "linkedArId" : "linkedApId";
  const totals = new Map<number, number>();
  for (const row of partyEntries)
    if (String(row.partyType || "").toLowerCase() === kind && row.appliedJournalEntryId && row[field])
      totals.set(Number(row[field]), m((totals.get(Number(row[field])) || 0) + m(row.amount)));
  return totals;
}
// Whether a sales/vendor payment record is one of those applications (its
// journal is an "Advance Adjustment"), as opposed to money received/paid.
function advanceAdjustmentJournalIds(journals: any[]) {
  return new Set((journals as any[]).filter((row) => row.sourceType === ADVANCE_ADJUSTMENT_SOURCE).map((row) => Number(row.id)));
}
function finishLedgerGroups(groups: Map<string, any>, contacts: any[], keyPrefix: string, blank: (contact: any) => any, dateField: string) {
  for (const contact of [...contacts].sort((a: any, b: any) => String(a.name || "").localeCompare(String(b.name || ""))))
    if (!groups.has(`${keyPrefix}:${contact.id}`)) groups.set(`${keyPrefix}:${contact.id}`, blank(contact));
  return [...groups.values()].map((row) => {
    const isClient = keyPrefix === "client";
    const raised = isClient ? row.invoiced : row.billed;
    const settled = isClient ? row.received : row.paid;
    const periodOpening = m(row.openingBalance + row.broughtForward);
    return {
      ...row,
      openingBalance: m(row.openingBalance),
      broughtForward: m(row.broughtForward),
      periodOpening,
      closingBalance: m(periodOpening + raised - settled - row.credited),
      sources: [...row.sources],
      records: row.records.sort((a: any, b: any) => (b.isOpening ? 1 : 0) - (a.isOpening ? 1 : 0) || String(b[dateField]).localeCompare(String(a[dateField]))),
    };
  });
}
router.get("/customer-ledger", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.customer_ledger.view")) return;
  try {
    s.json(listResponse((await customerLedgerData(r)).filter(matchesSearch(r.query.search)), r));
  } catch (error: any) {
    s.status(error?.status || 500).json({ error: error?.message || "Failed to load customer ledger" });
  }
});
async function customerLedgerData(r: any): Promise<any[]> {
  {
    const period = ledgerPeriod(r.query);
    const [receivableRows, partyEntries, payments, journals, accounts, clients] = await Promise.all([
      db.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.organizationId, r.acc.org)),
      db.select().from(partyLedgerEntriesTable).where(eq(partyLedgerEntriesTable.organizationId, r.acc.org)),
      db.select().from(salesPaymentsTable),
      db.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, r.acc.org)),
      db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, r.acc.org)),
      contactsFor("client"),
    ]);
    const enriched = await enrichReceivables(receivableRows as any[]);
    const receivableAccountName = (accounts as any[]).find((account) => account.accountCode === "1100")?.accountName || "Accounts Receivable";
    const appliedToInvoice = appliedAdvanceTotals(partyEntries as any[], "customer");
    const adjustmentJournals = advanceAdjustmentJournalIds(journals as any[]);
    const invoiceNumbers = new Map((receivableRows as any[]).map((row) => [Number(row.id), row.invoiceNumber]));
    const openingRows = enriched.filter(isOpeningRow);
    const receivables = enriched.filter((row: any) => !isOpeningRow(row) && period(row.invoiceDate) === "in");
    const priorReceivables = enriched.filter((row: any) => !isOpeningRow(row) && period(row.invoiceDate) === "before");
    const groups = new Map<string, any>();
    const ensureGroup = (row: any) => {
      const key = row.clientId ? `client:${row.clientId}` : `legacy:${norm(row.clientName)}`;
      const group = groups.get(key) || {
        clientId: row.clientId || null,
        clientCode: row.clientCode || "",
        clientName: row.clientName || "Unassigned Customer",
        customerDisplay: row.customerDisplay || row.clientName || "Unassigned Customer",
        openingBalance: 0,
        openingDate: "",
        openingDirection: "",
        openingNotes: "",
        broughtForward: 0,
        invoiced: 0,
        received: 0,
        credited: 0,
        outstanding: 0,
        records: [],
        sources: new Set<string>(),
      };
      groups.set(key, group);
      return group;
    };
    for (const row of openingRows) {
      const group = ensureGroup(row);
      const amount = m(row.amount);
      const received = m(row.receivedAmount);
      const credited = m(row.adjustedAmount);
      const outstanding = receivableOutstanding(row);
      const receipts = manualArPayments(row, journals, accounts);
      group.sources.add("accounts_receivable");
      group.openingBalance += amount;
      if (amount > 0) {
        group.openingDate = String(row.invoiceDate || "").slice(0, 10);
        group.openingDirection = "receivable";
        group.openingNotes = row.notes || "";
      }
      group.received += m(received - (appliedToInvoice.get(Number(row.id)) || 0));
      group.credited += credited;
      group.outstanding += outstanding;
      group.records.push({
        id: row.id,
        isOpening: true,
        invoiceNumber: row.invoiceNumber,
        invoiceDate: row.invoiceDate,
        invoicedAmount: amount,
        receivedAmount: received,
        credits: credited,
        outstanding,
        paidDate: outstanding <= 0 ? receipts.map((payment) => String(payment.paymentDate || "").slice(0, 10)).filter(Boolean).sort().pop() || "" : received > 0 ? "Partial" : "",
        status: OPENING_BALANCE,
        sourceType: row.sourceType,
        sourceId: row.sourceId,
        payments: receipts.map((payment) => ({
          id: payment.id, paymentDate: payment.paymentDate,
          fromAccountId: payment.fromAccountId, toAccountId: payment.toAccountId,
          fromAccountName: payment.fromAccountName || receivableAccountName, toAccountName: payment.toAccountName,
          paymentMethod: payment.paymentMethod || "",
          advanceAdjustment: adjustmentJournals.has(Number(payment.journalEntryId)),
          amount: m(payment.amount), reference: payment.reference || "",
        })),
        creditNotes: [],
      });
    }
    for (const row of (partyEntries as any[]).filter((x) => String(x.partyType || "").toLowerCase() === "customer" && isOpeningAdvance(x))) {
      const contact = clients.find((client: any) => Number(client.id) === Number(row.clientId));
      const group = ensureGroup({ clientId: row.clientId, clientCode: contact?.contactCode, clientName: contact?.name || row.clientName, customerDisplay: contactLabel(contact, row.clientName) });
      const amount = m(row.amount);
      group.sources.add("party_ledger_entries");
      group.openingBalance -= amount;
      group.openingDate = String(row.entryDate || "").slice(0, 10);
      group.openingDirection = "advance";
      group.openingNotes = row.notes || "";
      group.records.push({
        id: row.id, isOpening: true, invoiceNumber: row.reference, invoiceDate: row.entryDate,
        invoicedAmount: -amount, receivedAmount: 0, credits: 0, outstanding: 0, paidDate: "",
        status: OPENING_ADVANCE, sourceType: OPENING_ADVANCE, sourceId: row.id, payments: [], creditNotes: [],
      });
    }
    // Activity before the period rolls into that period's opening balance.
    for (const row of priorReceivables) {
      const group = ensureGroup(row);
      group.broughtForward += row.entryType === "Credit Note"
        ? (priorReceivables.some((invoice: any) => invoice.entryType !== "Credit Note" && norm(invoice.invoiceNumber) === norm(row.linkedInvoiceNumber)) ? 0 : -m(row.amount))
        : m(row.amount) - m(row.receivedAmount) - m(row.adjustedAmount) + (appliedToInvoice.get(Number(row.id)) || 0);
    }
    for (const row of (partyEntries as any[]).filter((x) => String(x.partyType || "").toLowerCase() === "customer" && (!x.linkedArId || isAppliedAdvance(x)) && !isOpeningAdvance(x) && period(x.entryDate) === "before")) {
      const group = ensureGroup({ clientId: row.clientId, clientName: row.clientName || "Unassigned Customer" });
      group.broughtForward += String(row.drCr || "").toLowerCase() === "debit" ? m(row.amount) : -m(row.amount);
    }
    const creditNotes = receivables.filter((row: any) => row.entryType === "Credit Note");
    for (const row of receivables.filter((entry: any) => entry.entryType !== "Credit Note")) {
      const group = ensureGroup(row);
      const invoicePayments = row.sourceType === "Sales Invoice" ? (payments as any[]).filter((payment) => Number(payment.invoiceId) === Number(row.sourceId)) : manualArPayments(row, journals, accounts);
      const credits = creditNotes.filter((credit: any) => norm(credit.linkedInvoiceNumber) === norm(row.invoiceNumber));
      const received = m(row.receivedAmount);
      const credited = m(row.adjustedAmount || credits.reduce((sum: number, credit: any) => sum + m(credit.amount), 0));
      const outstanding = receivableOutstanding(row);
      const latestPaymentDate = invoicePayments.map((payment) => String(payment.paymentDate || "").slice(0, 10)).filter(Boolean).sort().pop() || "";
      group.sources.add("accounts_receivable");
      group.invoiced += m(row.amount);
      group.received += m(received - (appliedToInvoice.get(Number(row.id)) || 0));
      group.credited += credited;
      group.outstanding += outstanding;
      group.records.push({
        id: row.id,
        invoiceNumber: row.invoiceNumber,
        invoiceDate: row.invoiceDate,
        invoicedAmount: m(row.amount),
        receivedAmount: received,
        credits: credited,
        outstanding,
        paidDate: outstanding <= 0 ? latestPaymentDate : received > 0 ? "Partial" : "",
        status: row.status,
        sourceType: row.sourceType,
        sourceId: row.sourceId,
        payments: invoicePayments.map((payment) => ({
          id: payment.id,
          paymentDate: payment.paymentDate,
          fromAccountId: payment.fromAccountId ?? null, toAccountId: payment.toAccountId ?? payment.settlementAccountId ?? null,
          // Sales-module payments don't store a "from" account; they always credit Receivable.
          fromAccountName: payment.fromAccountName || receivableAccountName,
          toAccountName: payment.toAccountName || accounts.find((account: any) => Number(account.id) === Number(payment.settlementAccountId))?.accountName || "",
          paymentMethod: payment.paymentMethod || "",
          advanceAdjustment: adjustmentJournals.has(Number(payment.journalEntryId)),
          amount: m(payment.amount),
          reference: payment.reference || payment.paymentNumber || "",
        })),
        creditNotes: credits.map((credit) => ({
          id: credit.id,
          creditNoteNumber: credit.creditNoteNumber || credit.invoiceNumber,
          date: credit.invoiceDate,
          amount: m(credit.amount),
        })),
      });
    }
    for (const credit of creditNotes) {
      const hasInvoice = [...receivables, ...openingRows].some((row: any) => row.entryType !== "Credit Note" && norm(row.invoiceNumber) === norm(credit.linkedInvoiceNumber));
      if (hasInvoice) continue;
      const group = ensureGroup(credit);
      group.sources.add("accounts_receivable");
      group.credited += m(credit.amount);
      group.records.push({
        id: credit.id,
        invoiceNumber: credit.creditNoteNumber || credit.invoiceNumber,
        invoiceDate: credit.invoiceDate,
        invoicedAmount: 0,
        receivedAmount: 0,
        credits: m(credit.amount),
        outstanding: 0,
        paidDate: "",
        status: credit.status,
        sourceType: credit.sourceType,
        sourceId: credit.sourceId,
        creditNotes: [{ id: credit.id, creditNoteNumber: credit.creditNoteNumber || credit.invoiceNumber, date: credit.invoiceDate, amount: m(credit.amount) }],
        payments: [],
      });
    }
    for (const row of (partyEntries as any[]).filter((x) => String(x.partyType || "").toLowerCase() === "customer" && (!x.linkedArId || isAppliedAdvance(x)) && !isOpeningAdvance(x) && period(x.entryDate) === "in")) {
      const group = ensureGroup({ clientId: row.clientId, clientName: row.clientName || "Unassigned Customer" });
      const value = m(row.amount);
      const drCr = String(row.drCr || "").toLowerCase();
      const entryType = String(row.entryType || "").toLowerCase();
      group.sources.add("party_ledger_entries");
      if (drCr === "debit") group.invoiced += value;
      else if (entryType.includes("credit")) group.credited += value;
      else group.received += value;
      group.outstanding = Math.max(0, group.invoiced - group.received - group.credited);
      if (row.entryType === LEDGER_ADVANCE.client) {
        const appliedTo = isAppliedAdvance(row) ? invoiceNumbers.get(Number(row.linkedArId)) || "an invoice" : "";
        group.records.push({
          id: `advance-${row.id}`, invoiceNumber: row.reference, invoiceDate: row.entryDate,
          invoicedAmount: 0, receivedAmount: value, credits: 0, outstanding: 0,
          paidDate: String(row.entryDate || "").slice(0, 10), status: appliedTo ? `Advance applied to ${appliedTo}` : LEDGER_ADVANCE.client,
          sourceType: appliedTo ? APPLIED_ADVANCE : LEDGER_ADVANCE.client, sourceId: row.id, appliedTo: appliedTo || null,
          bulkPaymentId: row.bulkPaymentId ?? null, payments: [], creditNotes: [],
        });
      }
    }
    return finishLedgerGroups(groups, clients, "client", (contact) => ensureGroup({ clientId: contact.id, clientCode: contact.contactCode, clientName: contact.name, customerDisplay: contactLabel(contact) }), "invoiceDate");
  }
}
router.get("/vendor-ledger", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.vendor_ledger.view")) return;
  try {
    s.json(listResponse((await vendorLedgerData(r)).filter(matchesSearch(r.query.search)), r));
  } catch (error: any) {
    s.status(error?.status || 500).json({ error: error?.message || "Failed to load vendor ledger" });
  }
});
async function vendorLedgerData(r: any): Promise<any[]> {
  {
    const period = ledgerPeriod(r.query);
    const [payableRows, partyEntries, payments, journals, accounts, vendors] = await Promise.all([
      db.select().from(accountsPayableTable).where(eq(accountsPayableTable.organizationId, r.acc.org)),
      db.select().from(partyLedgerEntriesTable).where(eq(partyLedgerEntriesTable.organizationId, r.acc.org)),
      db.select().from(vendorPaymentsTable).where(eq(vendorPaymentsTable.organizationId, r.acc.org)),
      db.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, r.acc.org)),
      db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, r.acc.org)),
      contactsFor("vendor"),
    ]);
    const enriched = await enrichPayables(payableRows as any[]);
    const sharedBills = sharedBillNumbers(payableRows as any[]);
    const payableAccountName = (accounts as any[]).find((account) => account.accountCode === "2100")?.accountName || "Accounts Payable";
    const appliedToBill = appliedAdvanceTotals(partyEntries as any[], "vendor");
    const adjustmentJournals = advanceAdjustmentJournalIds(journals as any[]);
    const billNumbers = new Map((payableRows as any[]).map((row) => [Number(row.id), row.billNumber]));
    const openingRows = enriched.filter(isOpeningRow);
    const payables = enriched.filter((row: any) => !isOpeningRow(row) && period(row.billDate) === "in");
    const priorPayables = enriched.filter((row: any) => !isOpeningRow(row) && period(row.billDate) === "before");
    const groups = new Map<string, any>();
    const ensureGroup = (row: any) => {
      const key = row.vendorId ? `vendor:${row.vendorId}` : `legacy:${norm(row.vendorName)}`;
      const group = groups.get(key) || {
        vendorId: row.vendorId || null,
        vendorCode: row.vendorCode || "",
        vendorName: row.vendorName || "Unassigned Vendor",
        vendorDisplay: row.vendorDisplay || row.vendorName || "Unassigned Vendor",
        openingBalance: 0,
        openingDate: "",
        openingDirection: "",
        openingNotes: "",
        broughtForward: 0,
        billed: 0,
        paid: 0,
        credited: 0,
        outstanding: 0,
        records: [],
        sources: new Set<string>(),
      };
      groups.set(key, group);
      return group;
    };
    for (const row of openingRows) {
      const group = ensureGroup(row);
      const amount = m(row.amount);
      const paid = m(row.paidAmount);
      const credited = m(row.adjustedAmount);
      const outstanding = payableOutstanding(row);
      const billPayments = manualApPayments(row, journals, accounts, payments as any[], sharedBills);
      group.sources.add("accounts_payable");
      group.openingBalance += amount;
      if (amount > 0) {
        group.openingDate = String(row.billDate || "").slice(0, 10);
        group.openingDirection = "payable";
        group.openingNotes = row.notes || "";
      }
      group.paid += m(paid - (appliedToBill.get(Number(row.id)) || 0));
      group.credited += credited;
      group.outstanding += outstanding;
      group.records.push({
        id: row.id,
        isOpening: true,
        billNumber: row.billNumber,
        billedDate: row.billDate,
        billedAmount: amount,
        paidAmount: paid,
        debitNote: credited,
        outstanding,
        paidDate: outstanding <= 0 ? billPayments.map((payment) => String(payment.paymentDate || "").slice(0, 10)).filter(Boolean).sort().pop() || "" : paid > 0 ? "Partial" : "",
        status: OPENING_BALANCE,
        sourceType: row.sourceType,
        sourceId: row.sourceId,
        payments: billPayments.map((payment) => ({
          id: payment.id, paymentDate: payment.paymentDate,
          // What the Payment Events popup needs to offer Delete.
          sourceType: payment.sourceType, journalEntryId: payment.journalEntryId ?? null,
          vendorPaymentId: payment.vendorPaymentId ?? null, bulkPaymentId: payment.bulkPaymentId ?? null, bulkNumber: payment.bulkNumber || "",
          advanceAdjustment: adjustmentJournals.has(Number(payment.journalEntryId)),
          fromAccountId: payment.fromAccountId, toAccountId: payment.toAccountId,
          fromAccountName: payment.fromAccountName, toAccountName: payment.toAccountName || payableAccountName,
          paymentMethod: payment.paymentMethod || "",
          amount: m(payment.amount), reference: payment.reference || "",
        })),
        debitNotes: [],
      });
    }
    for (const row of (partyEntries as any[]).filter((x) => String(x.partyType || "").toLowerCase() === "vendor" && isOpeningAdvance(x))) {
      const contact = vendors.find((vendor: any) => Number(vendor.id) === Number(row.vendorId));
      const group = ensureGroup({ vendorId: row.vendorId, vendorCode: contact?.contactCode, vendorName: contact?.name || row.vendorName, vendorDisplay: contactLabel(contact, row.vendorName) });
      const amount = m(row.amount);
      group.sources.add("party_ledger_entries");
      group.openingBalance -= amount;
      group.openingDate = String(row.entryDate || "").slice(0, 10);
      group.openingDirection = "advance";
      group.openingNotes = row.notes || "";
      group.records.push({
        id: row.id, isOpening: true, billNumber: row.reference, billedDate: row.entryDate,
        billedAmount: -amount, paidAmount: 0, debitNote: 0, outstanding: 0, paidDate: "",
        status: OPENING_ADVANCE, sourceType: OPENING_ADVANCE, sourceId: row.id, payments: [], debitNotes: [],
      });
    }
    // Activity before the period rolls into that period's opening balance.
    for (const row of priorPayables) {
      const group = ensureGroup(row);
      group.broughtForward += row.entryType === "Debit Note"
        ? (priorPayables.some((bill: any) => bill.entryType !== "Debit Note" && norm(bill.billNumber) === norm(row.againstBillNumber)) ? 0 : -m(row.amount))
        : m(row.amount) - m(row.paidAmount) - m(row.adjustedAmount) + (appliedToBill.get(Number(row.id)) || 0);
    }
    for (const row of (partyEntries as any[]).filter((x) => String(x.partyType || "").toLowerCase() === "vendor" && (!x.linkedApId || isAppliedAdvance(x)) && !isOpeningAdvance(x) && period(x.entryDate) === "before")) {
      const group = ensureGroup({ vendorId: row.vendorId, vendorName: row.vendorName || "Unassigned Vendor" });
      group.broughtForward += String(row.drCr || "").toLowerCase() === "credit" ? m(row.amount) : -m(row.amount);
    }
    const debitNotes = payables.filter((row: any) => row.entryType === "Debit Note");
    for (const row of payables.filter((entry: any) => entry.entryType !== "Debit Note")) {
      const group = ensureGroup(row);
      const billPayments = row.sourceType === "Purchase Invoice" ? (payments as any[]).filter((payment) => vendorPaymentTargetsBill(payment, row, sharedBills)) : manualApPayments(row, journals, accounts, payments as any[], sharedBills);
      const debits = debitNotes.filter((debit: any) => norm(debit.againstBillNumber) === norm(row.billNumber));
      const paid = m(row.paidAmount);
      const credited = m(row.adjustedAmount || debits.reduce((sum: number, debit: any) => sum + m(debit.amount), 0));
      const outstanding = payableOutstanding(row);
      const latestPaymentDate = billPayments.map((payment) => String(payment.paymentDate || "").slice(0, 10)).filter(Boolean).sort().pop() || "";
      group.sources.add("accounts_payable");
      group.billed += m(row.amount);
      group.paid += m(paid - (appliedToBill.get(Number(row.id)) || 0));
      group.credited += credited;
      group.outstanding += outstanding;
      group.records.push({
        id: row.id,
        billNumber: row.billNumber,
        billedDate: row.billDate,
        billedAmount: m(row.amount),
        paidAmount: paid,
        debitNote: credited,
        outstanding,
        paidDate: outstanding <= 0 ? latestPaymentDate : paid > 0 ? "Partial" : "",
        status: row.status,
        sourceType: row.sourceType,
        sourceId: row.sourceId,
        payments: billPayments.map((payment) => ({
          id: payment.id,
          paymentDate: payment.paymentDate,
          fromAccountId: payment.fromAccountId ?? payment.settlementAccountId ?? null,
          toAccountId: payment.toAccountId ?? null,
          fromAccountName: payment.fromAccountName || accounts.find((account: any) => Number(account.id) === Number(payment.settlementAccountId))?.accountName || "",
          // Procurement vendor payments don't store a "to" account; they always debit Payable.
          toAccountName: payment.toAccountName || payableAccountName,
          paymentMethod: payment.paymentMethod || payment.paymentMode || "",
          advanceAdjustment: adjustmentJournals.has(Number(payment.journalEntryId)),
          amount: m(payment.amount),
          reference: payment.reference || payment.transactionReference || payment.paymentNumber || "",
        })),
        debitNotes: debits.map((debit) => ({
          id: debit.id,
          debitNoteNumber: debit.billNumber,
          date: debit.billDate,
          amount: m(debit.amount),
        })),
      });
    }
    for (const debit of debitNotes) {
      const hasBill = [...payables, ...openingRows].some((row: any) => row.entryType !== "Debit Note" && norm(row.billNumber) === norm(debit.againstBillNumber));
      if (hasBill) continue;
      const group = ensureGroup(debit);
      group.sources.add("accounts_payable");
      group.credited += m(debit.amount);
      group.records.push({
        id: debit.id,
        billNumber: debit.billNumber,
        billedDate: debit.billDate,
        billedAmount: 0,
        paidAmount: 0,
        debitNote: m(debit.amount),
        outstanding: 0,
        paidDate: "",
        status: debit.status,
        sourceType: debit.sourceType,
        sourceId: debit.sourceId,
        debitNotes: [{ id: debit.id, debitNoteNumber: debit.billNumber, date: debit.billDate, amount: m(debit.amount) }],
        payments: [],
      });
    }
    for (const row of (partyEntries as any[]).filter((x) => String(x.partyType || "").toLowerCase() === "vendor" && (!x.linkedApId || isAppliedAdvance(x)) && !isOpeningAdvance(x) && period(x.entryDate) === "in")) {
      const group = ensureGroup({ vendorId: row.vendorId, vendorName: row.vendorName || "Unassigned Vendor" });
      const value = m(row.amount);
      const drCr = String(row.drCr || "").toLowerCase();
      const entryType = String(row.entryType || "").toLowerCase();
      group.sources.add("party_ledger_entries");
      if (drCr === "credit") group.billed += value;
      else if (entryType.includes("debit") || entryType.includes("credit")) group.credited += value;
      else group.paid += value;
      group.outstanding = Math.max(0, group.billed - group.paid - group.credited);
      if (row.entryType === LEDGER_ADVANCE.vendor) {
        const appliedTo = isAppliedAdvance(row) ? billNumbers.get(Number(row.linkedApId)) || "a bill" : "";
        group.records.push({
          id: `advance-${row.id}`, billNumber: row.reference, billedDate: row.entryDate,
          billedAmount: 0, paidAmount: value, debitNote: 0, outstanding: 0,
          paidDate: String(row.entryDate || "").slice(0, 10), status: appliedTo ? `Advance applied to ${appliedTo}` : LEDGER_ADVANCE.vendor,
          sourceType: appliedTo ? APPLIED_ADVANCE : LEDGER_ADVANCE.vendor, sourceId: row.id, appliedTo: appliedTo || null,
          bulkPaymentId: row.bulkPaymentId ?? null, payments: [], debitNotes: [],
        });
      }
    }
    return finishLedgerGroups(groups, vendors, "vendor", (contact) => ensureGroup({ vendorId: contact.id, vendorCode: contact.contactCode, vendorName: contact.name, vendorDisplay: contactLabel(contact) }), "billedDate");
  }
}

// Open items a ledger receipt/payment can be allocated against, oldest first
// (FIFO by document date, then document number). Only approved, unsettled
// documents are returned; each one is still paid through its existing
// workflow (sales payment, AR receipt, vendor payment or AP payment).
const fifoOrder = (a: any, b: any) =>
  String(a.documentDate).localeCompare(String(b.documentDate)) ||
  String(a.documentNumber).localeCompare(String(b.documentNumber), undefined, { numeric: true }) ||
  Number(a.id) - Number(b.id);
async function customerOpenItems(org: number, clientId: number, database: any = db) {
  const [rows, invoices] = await Promise.all([
    database.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.organizationId, org)),
    database.select().from(salesInvoicesTable),
  ]);
  const invoicesById = new Map((invoices as any[]).map((invoice) => [Number(invoice.id), invoice]));
  return (await enrichReceivables(rows as any[]))
    .filter((row: any) => Number(row.clientId) === clientId)
    .filter((row: any) => row.entryType !== "Credit Note" && row.approvalStatus === "Approved")
    .map((row: any) => {
      let outstanding = receivableOutstanding(row);
      if (row.sourceType === "Sales Invoice") {
        const invoice = invoicesById.get(Number(row.sourceId));
        if (!invoice || !["Approved", "Paid"].includes(String(invoice.status))) return null;
        outstanding = Math.min(outstanding, Math.max(0, m(invoice.balanceDue ?? invoice.grandTotal)));
      }
      return {
        id: row.id, sourceType: row.sourceType || "Manual", sourceId: row.sourceId ?? null,
        isOpening: isOpeningRow(row), documentNumber: row.invoiceNumber, documentDate: String(row.invoiceDate || "").slice(0, 10),
        amount: m(row.amount), settledAmount: m(row.receivedAmount), adjustedAmount: m(row.adjustedAmount), outstanding: m(outstanding),
      };
    })
    .filter((item: any) => item && item.outstanding > 0.009)
    .sort(fifoOrder);
}
async function vendorOpenItems(org: number, vendorId: number, database: any = db) {
  const [rows, invoices] = await Promise.all([
    database.select().from(accountsPayableTable).where(eq(accountsPayableTable.organizationId, org)),
    database.select().from(purchaseInvoicesTable).where(eq(purchaseInvoicesTable.organizationId, org)),
  ]);
  // The vendor-payment workflow matches the vendor name exactly as stored on
  // the purchase invoice / bill, so keep that rather than the CRM display name.
  const rawNames = new Map((rows as any[]).map((row) => [Number(row.id), row.vendorName]));
  const invoiceVendor = new Map((invoices as any[]).map((invoice) => [String(invoice.invoiceNumber), invoice.vendorName]));
  return (await enrichPayables(rows as any[]))
    .filter((row: any) => Number(row.vendorId) === vendorId)
    .filter((row: any) => row.entryType !== "Debit Note" && row.approvalStatus === "Approved")
    .map((row: any) => ({
      id: row.id, sourceType: row.sourceType || "Manual", sourceId: row.sourceId ?? null,
      vendorName: invoiceVendor.get(String(row.billNumber)) || rawNames.get(Number(row.id)),
      isOpening: isOpeningRow(row), documentNumber: row.billNumber, documentDate: String(row.billDate || "").slice(0, 10),
      amount: m(row.amount), settledAmount: m(row.paidAmount), adjustedAmount: m(row.adjustedAmount), outstanding: m(payableOutstanding(row)),
    }))
    .filter((item: any) => item.outstanding > 0.009)
    .sort(fifoOrder);
}
router.get("/customer-ledger/:id/open-items", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.accounts_receivable.view")) return;
  s.json(await customerOpenItems(Number(r.acc.org), Number(r.params.id)));
});
router.get("/vendor-ledger/:id/open-items", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.accounts_payable.view")) return;
  s.json(await vendorOpenItems(Number(r.acc.org), Number(r.params.id)));
});
// Excess of a ledger receipt/payment over the party's open documents. Stored
// as a party ledger entry (the ledger counts it as received/paid, so closing
// goes negative = advance) and posted Dr Bank / Cr Receivable for customers,
// Dr Payable / Cr Bank for vendors — the same control-account side as an
// opening advance.
const LEDGER_ADVANCE = { client: "Advance Receipt", vendor: "Advance Payment" } as const;
async function recordLedgerAdvance(r: any, s: any, kind: "client" | "vendor") {
  const isClient = kind === "client";
  if (!need(r, s, isClient ? "accounts.accounts_receivable.edit" : "accounts.accounts_payable.edit")) return;
  try {
    const org = Number(r.acc.org);
    const amount = m(r.body?.amount);
    const date = String(r.body?.paymentDate || "").slice(0, 10);
    const advanceId = String(r.body?.advanceId || "");
    if (!(amount > 0)) return s.status(400).json({ error: "Advance amount must be greater than zero" });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return s.status(400).json({ error: "Payment date is required" });
    if (!/^[a-zA-Z0-9-]{1,80}$/.test(advanceId)) return s.status(400).json({ error: "Advance identity is required for retry protection" });
    const contact = await resolveContact(kind, r.params.id);
    if (!contact) return s.status(404).json({ error: isClient ? "CRM Client not found" : "CRM Vendor not found" });
    const accounts = await coa(org);
    const control = accounts.find((account: any) => account.accountCode === (isClient ? "1100" : "2100"));
    const settlement = accounts.find((account: any) => Number(account.id) === Number(r.body?.settlementAccountId) && account.isActive !== false);
    if (!control) return s.status(409).json({ error: "Receivable/Payable account is not configured" });
    if (!settlement || Number(settlement.id) === Number(control.id))
      return s.status(400).json({ error: "Choose a valid active bank or cash account" });
    const journalRef = `AUTO:${isClient ? "AR" : "AP"}:ADVANCE:${org}:${contact.id}:${advanceId}`;
    const [existing] = await db.select().from(journalEntriesTable)
      .where(and(eq(journalEntriesTable.organizationId, org), eq(journalEntriesTable.reference, journalRef))).limit(1);
    if (existing) {
      if (m((existing.metadata as any)?.amount) !== amount)
        return s.status(409).json({ error: "Advance identity was already used with a different amount" });
      return s.json({ journalEntryId: existing.id, amount });
    }
    const reference = String(r.body?.reference || "").trim() || `ADV-${advanceId.slice(0, 8).toUpperCase()}`;
    const notes = String(r.body?.notes || "").trim();
    const idField = isClient ? "clientId" : "vendorId";
    const result = await db.transaction(async (tx) => {
      const journal = await insertImportJournal(tx, org, {
        entryDate: date,
        reference: journalRef,
        description: `${LEDGER_ADVANCE[kind]} - ${contact.name}`,
        voucherType: isClient ? "Receipt" : "Payment",
        sourceType: isClient ? "Customer Advance" : "Vendor Advance",
        sourceId: Number(contact.id),
        metadata: {
          [idField]: contact.id, direction: "advance", amount, notes, paymentDate: date,
          paymentMethod: String(r.body?.paymentMethod || ""), advanceReference: reference,
          settlementAccountId: settlement.id,
          fromAccountId: isClient ? control.id : settlement.id, toAccountId: isClient ? settlement.id : control.id,
          fromAccountName: isClient ? control.accountName : settlement.accountName, toAccountName: isClient ? settlement.accountName : control.accountName,
        },
        lines: isClient
          ? [{ accountId: settlement.id, debit: amount, credit: 0, memo: reference }, { accountId: control.id, debit: 0, credit: amount, memo: reference }]
          : [{ accountId: control.id, debit: amount, credit: 0, memo: reference }, { accountId: settlement.id, debit: 0, credit: amount, memo: reference }],
      }, r.acc.user.id);
      const [entry] = await tx.insert(partyLedgerEntriesTable).values({
        organizationId: org,
        partyType: isClient ? "customer" : "vendor",
        [idField]: contact.id,
        [isClient ? "clientName" : "vendorName"]: contact.name,
        entryType: LEDGER_ADVANCE[kind],
        amount,
        drCr: isClient ? "Credit" : "Debit",
        entryDate: date,
        reference,
        notes,
        journalEntryId: journal.id,
      }).returning();
      return { journalEntryId: journal.id, partyLedgerEntryId: entry.id, amount, reference };
    });
    return s.status(201).json(result);
  } catch (error: any) {
    return s.status(error?.status || 500).json({ error: error?.message || "Unable to record advance" });
  }
}
router.post("/customer-ledger/:id/advance", (r: any, s) => recordLedgerAdvance(r, s, "client"));
router.post("/vendor-ledger/:id/advance", (r: any, s) => recordLedgerAdvance(r, s, "vendor"));

// ── Applying advances to invoices / bills ───────────────────────────────────
// The user picks the document and how much of each of the party's advances to
// apply. Each application posts an "Advance Adjustment" journal (see
// lib/advanceApplications), settles that much of the document like a part
// payment, and links that much of the advance to it. Opening advances are not
// applied here: they live in the party's opening balance.
const advanceEntryType = (kind: AdvanceKind) => LEDGER_ADVANCE[kind === "customer" ? "client" : "vendor"];
const APPLIED_ADVANCE = "Advance Applied";
const isAppliedAdvance = (row: any) => Boolean(row?.appliedJournalEntryId) && Boolean(row?.linkedArId || row?.linkedApId);
async function openAdvances(org: number, kind: AdvanceKind, partyId: number, database: any = db): Promise<OpenAdvance[]> {
  const idField = kind === "customer" ? "clientId" : "vendorId";
  const rows = await database.select().from(partyLedgerEntriesTable).where(eq(partyLedgerEntriesTable.organizationId, org));
  return (rows as any[])
    .filter((row) => String(row.partyType || "").toLowerCase() === kind && Number(row[idField]) === partyId
      && row.entryType === advanceEntryType(kind) && !row.linkedArId && !row.linkedApId && m(row.amount) > 0.009)
    .map((row) => ({ id: Number(row.id), entryDate: String(row.entryDate || "").slice(0, 10), reference: String(row.reference || ""), amount: m(row.amount), journalEntryId: row.journalEntryId ? Number(row.journalEntryId) : null }))
    .sort((a, b) => a.entryDate.localeCompare(b.entryDate) || a.id - b.id);
}
router.get("/customer-ledger/:id/advances", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.accounts_receivable.view")) return;
  s.json(await openAdvances(Number(r.acc.org), "customer", Number(r.params.id)));
});
router.get("/vendor-ledger/:id/advances", async (r: any, s): Promise<any> => {
  if (!need(r, s, "accounts.accounts_payable.view")) return;
  s.json(await openAdvances(Number(r.acc.org), "vendor", Number(r.params.id)));
});

router.post("/advance-applications", async (r: any, s): Promise<any> => {
  const body = r.body || {};
  const kind: AdvanceKind = body.partyType === "vendor" ? "vendor" : "customer";
  const isClient = kind === "customer";
  if (!need(r, s, isClient ? "accounts.accounts_receivable.edit" : "accounts.accounts_payable.edit")) return;
  try {
    const org = Number(r.acc.org);
    const userId = Number(r.acc.user.id);
    const requestId = String(body.requestId || "");
    if (!/^[a-zA-Z0-9-]{1,80}$/.test(requestId)) return s.status(400).json({ error: "Request identity is required for retry protection" });
    const requestRef = `AUTO:ADVADJ:${org}:${requestId}`;
    const earlier = (await db.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, org)) as any[])
      .filter((row) => row.sourceType === ADVANCE_ADJUSTMENT_SOURCE && row.metadata?.requestRef === requestRef);
    if (earlier.length)
      return s.json({ applied: m(earlier.reduce((sum, row) => sum + m(row.metadata?.amount), 0)), journalEntryIds: earlier.map((row) => row.id), repeated: true });
    const contact = await resolveContact(isClient ? "client" : "vendor", body.partyId);
    if (!contact) return s.status(404).json({ error: isClient ? "CRM Client not found" : "CRM Vendor not found" });
    const accounts = await coa(org);
    const control = accounts.find((account: any) => account.accountCode === (isClient ? "1100" : "2100") && account.isActive !== false);
    if (!control) return s.status(409).json({ error: `${isClient ? "Accounts Receivable (1100)" : "Accounts Payable (2100)"} is not configured` });
    const documentId = Number(body.documentId);
    const expected = body.expectedOutstanding === undefined || body.expectedOutstanding === null ? undefined : Number(body.expectedOutstanding);

    const result = await db.transaction(async (tx: any) => {
      // Everything is re-read inside the transaction: the advance and the
      // document must still be open for exactly what the user saw.
      const openItems = isClient ? await customerOpenItems(org, Number(contact.id), tx) : await vendorOpenItems(org, Number(contact.id), tx);
      const document = (openItems as any[]).find((item) => Number(item.id) === documentId);
      const plan = planAdvanceApplication(kind, Number(control.id), document, await openAdvances(org, kind, Number(contact.id), tx), body.applications, expected);
      const journals = await tx.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, org));
      const taken = (journals as any[]).filter((row) => row.sourceType === ADVANCE_ADJUSTMENT_SOURCE).map((row) => row.reference);
      const created: any[] = [];
      for (const item of plan.items) {
        const number = nextSequence(taken, "AA");
        taken.push(number);
        const journal = await insertImportJournal(tx, org, {
          entryDate: item.entryDate,
          reference: number,
          description: `Advance ${item.advance.reference} adjusted against ${document.documentNumber} – ${contact.name}`,
          voucherType: "Journal",
          sourceType: ADVANCE_ADJUSTMENT_SOURCE,
          sourceId: item.advance.id,
          // Document ids stay on the document line only: entry metadata is
          // shared by every line of the journal in the account history.
          metadata: {
            applicationNumber: number, requestRef, amount: item.amount, kind,
            [isClient ? "clientId" : "vendorId"]: contact.id, [isClient ? "clientName" : "vendorName"]: contact.name,
            documentNumber: document.documentNumber, documentRowId: document.id, documentSourceType: document.sourceType, documentSourceId: document.sourceId,
            advanceEntryId: item.advance.id, advanceReference: item.advance.reference, advanceDate: item.advance.entryDate, advanceJournalEntryId: item.advance.journalEntryId,
            paymentDate: item.entryDate, paymentMethod: ADVANCE_ADJUSTMENT_SOURCE,
          },
          lines: item.lines,
        }, userId);
        await settleDocumentWithAdvance(tx, org, userId, kind, document, item.amount, item.entryDate, journal, number, Number(control.id));
        // The applied part of the advance is linked to the document; any rest
        // stays open on the original entry.
        const [piece] = await tx.select().from(partyLedgerEntriesTable).where(eq(partyLedgerEntriesTable.id, item.advance.id)).limit(1);
        const link = { [isClient ? "linkedArId" : "linkedApId"]: document.id, appliedJournalEntryId: journal.id, updatedAt: new Date() };
        if (item.remaining <= 0.009) {
          await tx.update(partyLedgerEntriesTable).set(link).where(eq(partyLedgerEntriesTable.id, piece.id));
        } else {
          await tx.update(partyLedgerEntriesTable).set({ amount: String(item.remaining), updatedAt: new Date() }).where(eq(partyLedgerEntriesTable.id, piece.id));
          const { id: _id, createdAt: _created, updatedAt: _updated, ...copy } = piece;
          await tx.insert(partyLedgerEntriesTable).values({ ...copy, ...link, amount: String(item.amount) });
        }
        document.outstanding = m(document.outstanding - item.amount);
        created.push({ journalEntryId: journal.id, applicationNumber: number, advanceReference: item.advance.reference, amount: item.amount, entryDate: item.entryDate });
      }
      return { applied: plan.total, documentNumber: document.documentNumber, outstanding: document.outstanding, applications: created };
    });
    r.res.locals.auditDescription = `applied ${isClient ? "customer" : "vendor"} advance ${result.applications.map((row: any) => `${row.advanceReference} (${row.amount})`).join(", ")} to ${result.documentNumber} for ${contact.name}`;
    r.res.locals.auditAction = "create";
    return s.status(201).json(result);
  } catch (error: any) {
    return s.status(error?.status || 400).json({ error: error?.message || "Unable to apply the advance" });
  }
});

// Settles `amount` of the document through the same records a payment uses,
// so the invoice/bill shows it as received/paid: a sales payment for a sales
// invoice (its balance is recalculated from those), a vendor payment for a
// purchase invoice bill, or the received/paid amount of a manual entry. These
// records point at the adjustment journal and carry no bank/cash account.
async function settleDocumentWithAdvance(tx: any, org: number, userId: number, kind: AdvanceKind, document: any, amount: number, entryDate: string, journal: any, number: string, controlAccountId: number) {
  const memo = `${number} / Advance`;
  const notes = `Advance applied to ${document.documentNumber}`;
  if (kind === "customer") {
    if (document.sourceType === "Sales Invoice" && document.sourceId) {
      const salesPayments = await tx.select().from(salesPaymentsTable);
      const taken = new Set<string>((salesPayments as any[]).map((row) => String(row.paymentNumber).toLowerCase()));
      await tx.insert(salesPaymentsTable).values({
        invoiceId: Number(document.sourceId), paymentNumber: nextFreeCode(taken, salesReceiptCode, salesPayments.length + 1),
        paymentDate: entryDate, amount: String(amount), tdsAmount: "0", bankCharges: "0", netReceived: String(amount),
        settlementAccountId: controlAccountId, paymentMethod: ADVANCE_ADJUSTMENT_SOURCE, reference: memo, notes,
        journalEntryId: journal.id, createdByUserId: userId,
      });
      // Loaded on use (see recordBulkPayment): a static import deadlocks the bundle.
      const { recalculateInvoiceAccounting } = await import("../lib/salesAccounting");
      await recalculateInvoiceAccounting(Number(document.sourceId), org, tx);
    } else {
      const [ar] = await tx.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.id, document.id)).limit(1);
      const receivedAmount = m(m(ar.receivedAmount) + amount);
      await tx.update(accountsReceivableTable).set({ receivedAmount, status: receivableStatus(ar, receivedAmount) }).where(eq(accountsReceivableTable.id, ar.id));
    }
    return;
  }
  const [bill] = await tx.select().from(accountsPayableTable).where(eq(accountsPayableTable.id, document.id)).limit(1);
  const paidAmount = m(m(bill.paidAmount) + amount);
  const statuses = payableStatuses(bill, paidAmount, day());
  await tx.update(accountsPayableTable).set({ paidAmount, status: statuses.billStatus }).where(eq(accountsPayableTable.id, bill.id));
  if (document.sourceType === "Purchase Invoice" && document.sourceId) {
    const [invoice] = await tx.select().from(purchaseInvoicesTable).where(eq(purchaseInvoicesTable.id, Number(document.sourceId))).limit(1);
    if (invoice) await tx.update(purchaseInvoicesTable).set({ status: statuses.invoiceStatus }).where(eq(purchaseInvoicesTable.id, invoice.id));
    const vendorPayments = await tx.select().from(vendorPaymentsTable).where(eq(vendorPaymentsTable.organizationId, org));
    const taken = new Set<string>((vendorPayments as any[]).map((row) => String(row.paymentNumber).toLowerCase()));
    await tx.insert(vendorPaymentsTable).values({
      organizationId: org, paymentNumber: nextFreeCode(taken, vendorPaymentCode, vendorPayments.length + 1),
      vendorName: invoice?.vendorName || bill.vendorName, invoiceReference: bill.billNumber, payableId: Number(bill.id),
      amount, settlementAccountId: controlAccountId, paymentMode: ADVANCE_ADJUSTMENT_SOURCE, transactionReference: memo,
      notes, paymentDate: entryDate, status: "Approved", requiredApprovals: 1, approvalLevel: 1,
      approvalRemarks: `Advance adjustment ${number}`, approvedByUserIds: [userId], approvedByUserId: userId, approvedAt: new Date(),
      journalEntryId: journal.id, tdsAmount: 0, bankCharges: 0, createdByUserId: userId,
    });
  }
}
router.get("/business-dashboard", async (r: any, s): Promise<any> => {
  if (need(r, s, "accounts.finance_dashboard.view"))
    s.redirect(307, "./dashboard-summary");
});
export { post as postJournal, coa as ensureCanonicalAccounts, reverseJournal, assertJournalBalanced, postReversalJournal, insertImportJournal, BULK_SOURCE, isBulkSource };
export default router;






