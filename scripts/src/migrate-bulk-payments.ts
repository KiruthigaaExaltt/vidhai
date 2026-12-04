/**
 * Merges historical Customer/Vendor Ledger payments (posted one journal per
 * invoice) into bulk payments: one journal with a single bank/cash line per
 * submission, linked to every invoice it settled.
 *
 *   pnpm --filter @workspace/scripts run production:bulk:migrate              # dry run: plan + report only
 *   pnpm --filter @workspace/scripts run production:bulk:migrate -- --apply   # backup, merge, verify (auto-rollback)
 *   ... -- --org=2                                                            # another organization (default 1)
 *
 * Grouping (agreed):
 *   - Entries sharing the same "LP-…" batch tag are one bulk payment.
 *   - Entries with a typed reference ("<typed> / <invoice>") are grouped only
 *     when party, date, bank/cash account, payment method and the typed
 *     prefix all match.
 *   - Anything else that looks related is written to the report only.
 *
 * With --apply, every document the run changes or deletes is first copied to
 * `migration_backups` under the run id. After merging, the script verifies
 * that every account balance, invoice/bill paid amount and status, and
 * customer/vendor ledger total is identical to before; on any difference (or
 * error) it restores the backups automatically. Undo a completed run later
 * with:  pnpm --filter @workspace/scripts run production:bulk:rollback -- --run=<run id> --apply
 *
 * Stop the API (or run in a quiet window) while applying. Changes made by
 * this script are not written to the in-app audit log; the backup collection
 * and the JSON report are the record.
 */
import { writeFileSync } from "node:fs";
import {
  accountsPayableTable,
  accountsReceivableTable,
  bulkPaymentsTable,
  chartOfAccountsTable,
  contactsTable,
  db,
  eq,
  journalEntriesTable,
  journalLinesTable,
  listMongoTables,
  partyLedgerEntriesTable,
  purchaseInvoicesTable,
  salesInvoicesTable,
  salesPaymentsTable,
  vendorPaymentsTable,
} from "@workspace/db";
import {
  compareSnapshots,
  planBulkGroups,
  planLineMerge,
  type MigrationCandidate,
  type PlannedGroup,
  type Snapshot,
} from "../../artifacts/api-server/src/lib/bulkPaymentMigration";
import { bulkTexts, nextSequence } from "../../artifacts/api-server/src/lib/bulkPayments";
import { backupDocuments, finishRun, newRunId, num, restoreRun, startRun } from "./lib/migrationBackup";

const apply = process.argv.includes("--apply");
const orgArg = process.argv.find((arg) => arg.startsWith("--org="));
const org = orgArg ? Number(orgArg.slice(6)) : 1;
if (!Number.isInteger(org) || org < 1) throw new Error("--org must be a positive whole number");
const norm = (value: unknown) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
const BULK_SOURCE = { customer: "Customer Bulk Receipt", vendor: "Vendor Bulk Payment" } as const;

async function load() {
  const [accounts, journals, lines, ar, ap, salesInvoices, salesPayments, purchaseInvoices, vendorPayments, partyEntries, contacts] = await Promise.all([
    db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, org)),
    db.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, org)),
    db.select().from(journalLinesTable).where(eq(journalLinesTable.organizationId, org)),
    db.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.organizationId, org)),
    db.select().from(accountsPayableTable).where(eq(accountsPayableTable.organizationId, org)),
    db.select().from(salesInvoicesTable),
    db.select().from(salesPaymentsTable),
    db.select().from(purchaseInvoicesTable).where(eq(purchaseInvoicesTable.organizationId, org)),
    db.select().from(vendorPaymentsTable).where(eq(vendorPaymentsTable.organizationId, org)),
    db.select().from(partyLedgerEntriesTable).where(eq(partyLedgerEntriesTable.organizationId, org)),
    db.select().from(contactsTable),
  ]);
  return { accounts, journals, lines, ar, ap, salesInvoices, salesPayments, purchaseInvoices, vendorPayments, partyEntries, contacts } as Record<string, any[]>;
}
type Data = Awaited<ReturnType<typeof load>>;

// Everything that must be unchanged by the merge.
function snapshot(data: Data): Snapshot {
  const accountNet: Record<string, number> = {};
  for (const line of data.lines) accountNet[line.accountId] = num((accountNet[line.accountId] || 0) + num(line.debit) - num(line.credit));
  const journalIds = new Set(data.journals.map((row) => Number(row.id)));
  const invoiceIds = new Set(data.ar.filter((row) => row.sourceType === "Sales Invoice").map((row) => Number(row.sourceId)));
  const paidByInvoice: Record<string, number> = {};
  for (const payment of data.salesPayments) if (invoiceIds.has(Number(payment.invoiceId)))
    paidByInvoice[payment.invoiceId] = num((paidByInvoice[payment.invoiceId] || 0) + num(payment.amount));
  const paidByBill: Record<string, number> = {};
  for (const payment of data.vendorPayments)
    paidByBill[`${payment.payableId || norm(payment.invoiceReference)}:${payment.status}`] = num((paidByBill[`${payment.payableId || norm(payment.invoiceReference)}:${payment.status}`] || 0) + num(payment.amount));
  const ledger: Record<string, number> = {};
  for (const row of data.ar) if (row.entryType !== "Credit Note") {
    const key = `customer:${row.clientId || norm(row.clientName)}`;
    ledger[key] = num((ledger[key] || 0) + num(row.amount) - num(row.receivedAmount) - num(row.adjustedAmount));
  }
  for (const row of data.ap) if (row.entryType !== "Debit Note") {
    const key = `vendor:${row.vendorId || norm(row.vendorName)}`;
    ledger[key] = num((ledger[key] || 0) + num(row.amount) - num(row.paidAmount) - num(row.adjustedAmount));
  }
  for (const row of data.partyEntries) {
    const isCustomer = norm(row.partyType) === "customer";
    const key = isCustomer ? `customer:${row.clientId || norm(row.clientName)}` : `vendor:${row.vendorId || norm(row.vendorName)}`;
    const signed = norm(row.drCr) === "debit" ? num(row.amount) : -num(row.amount);
    ledger[key] = num((ledger[key] || 0) + signed);
  }
  // Journal references held by other records must still resolve.
  const dangling: Record<string, string> = {};
  for (const [name, rows] of [["sales_payments", data.salesPayments], ["vendor_payments", data.vendorPayments], ["party_ledger_entries", data.partyEntries]] as const)
    for (const row of rows) if (row.journalEntryId && !journalIds.has(Number(row.journalEntryId)) && data.journals.length)
      dangling[`${name}:${row.id}`] = "missing journal";
  const unbalanced: Record<string, number> = {};
  const byJournal = new Map<number, number>();
  for (const line of data.lines) byJournal.set(Number(line.journalEntryId), num((byJournal.get(Number(line.journalEntryId)) || 0) + num(line.debit) - num(line.credit)));
  for (const [id, diff] of byJournal) if (Math.abs(diff) > 0.009) unbalanced[id] = diff;
  return {
    accountNet,
    coaStoredBalance: Object.fromEntries(data.accounts.map((row) => [row.id, num(row.currentBalance)])),
    receivables: Object.fromEntries(data.ar.map((row) => [row.id, { received: num(row.receivedAmount), adjusted: num(row.adjustedAmount), status: row.status }])),
    payables: Object.fromEntries(data.ap.map((row) => [row.id, { paid: num(row.paidAmount), adjusted: num(row.adjustedAmount), status: row.status }])),
    salesInvoices: Object.fromEntries(data.salesInvoices.filter((row) => invoiceIds.has(Number(row.id))).map((row) => [row.id, { paid: num(row.amountPaid), balance: num(row.balanceDue), status: row.status, paymentStatus: row.paymentStatus }])),
    purchaseInvoices: Object.fromEntries(data.purchaseInvoices.map((row) => [row.id, row.status])),
    paidByInvoice,
    paidByBill,
    ledger,
    unbalancedJournalCount: { count: Object.keys(unbalanced).length },
    danglingJournalRefs: { count: Object.keys(dangling).length },
  };
}

function candidates(data: Data): MigrationCandidate[] {
  const journalById = new Map(data.journals.map((row) => [Number(row.id), row]));
  const refCount = new Map<number, number>();
  for (const rows of [data.salesPayments, data.vendorPayments, data.partyEntries])
    for (const row of rows) if (row.journalEntryId) refCount.set(Number(row.journalEntryId), (refCount.get(Number(row.journalEntryId)) || 0) + 1);
  const contactsByName = (type: string) => new Map(data.contacts.filter((row) => norm(row.type) === type).map((row) => [norm(row.name), row]));
  const clients = contactsByName("client");
  const vendors = contactsByName("vendor");
  const contactName = (id: unknown, fallback: unknown) => data.contacts.find((row) => Number(row.id) === Number(id))?.name || String(fallback || "");
  const arById = new Map(data.ar.map((row) => [Number(row.id), row]));
  const apById = new Map(data.ap.map((row) => [Number(row.id), row]));
  const flags = (journalId: number, recordBacked: boolean) => {
    const journal = journalById.get(journalId);
    return {
      journalMissing: !journal,
      journalReversed: Boolean(journal?.reversedByEntryId || journal?.reversalOfEntryId),
      journalShared: (refCount.get(journalId) || 0) > (recordBacked ? 1 : 0),
    };
  };
  const out: MigrationCandidate[] = [];
  const orgJournal = (id: unknown) => journalById.has(Number(id));

  for (const payment of data.salesPayments) {
    if (!payment.journalEntryId || !orgJournal(payment.journalEntryId) || payment.paymentMethod === "Advance Adjustment") continue;
    const invoice = data.salesInvoices.find((row) => Number(row.id) === Number(payment.invoiceId));
    if (!invoice) continue;
    const ar = data.ar.find((row) => row.sourceType === "Sales Invoice" && Number(row.sourceId) === Number(invoice.id));
    const partyId = Number(invoice.clientId || ar?.clientId || clients.get(norm(invoice.clientName))?.id || 0) || null;
    out.push({
      key: `sales_payment:${payment.id}`, kind: "customer", type: "sales_payment", recordId: Number(payment.id),
      journalEntryId: Number(payment.journalEntryId), partyId, partyName: contactName(partyId, invoice.clientName),
      date: String(payment.paymentDate).slice(0, 10), settlementAccountId: Number(payment.settlementAccountId) || null,
      method: String(payment.paymentMethod || ""), reference: String(payment.reference || ""), documentNumber: String(invoice.invoiceNumber),
      itemId: ar ? Number(ar.id) : null, sourceType: "Sales Invoice", sourceId: Number(invoice.id),
      amount: num(payment.amount), tds: num(payment.tdsAmount), charges: num(payment.bankCharges),
      alreadyBulk: Boolean(payment.bulkPaymentId), ...flags(Number(payment.journalEntryId), true),
    });
  }
  for (const payment of data.vendorPayments) {
    if (!payment.journalEntryId || payment.status !== "Approved") continue;
    const bill = payment.payableId ? apById.get(Number(payment.payableId)) : data.ap.find((row) => norm(row.billNumber) === norm(payment.invoiceReference));
    const partyId = Number(bill?.vendorId || vendors.get(norm(payment.vendorName))?.id || 0) || null;
    out.push({
      key: `vendor_payment:${payment.id}`, kind: "vendor", type: "vendor_payment", recordId: Number(payment.id),
      journalEntryId: Number(payment.journalEntryId), partyId, partyName: contactName(partyId, payment.vendorName),
      date: String(payment.paymentDate).slice(0, 10), settlementAccountId: Number(payment.settlementAccountId) || null,
      method: String(payment.paymentMode || ""), reference: String(payment.transactionReference || ""), documentNumber: String(bill?.billNumber || payment.invoiceReference),
      itemId: bill ? Number(bill.id) : null, sourceType: bill?.sourceType || "Purchase Invoice", sourceId: bill?.sourceId ?? null,
      amount: num(payment.amount), tds: num(payment.tdsAmount), charges: num(payment.bankCharges),
      alreadyBulk: Boolean(payment.bulkPaymentId), ...flags(Number(payment.journalEntryId), true),
    });
  }
  for (const journal of data.journals) {
    const meta = (journal.metadata || {}) as Record<string, any>;
    const base = {
      journalEntryId: Number(journal.id), date: String(meta.paymentDate || journal.entryDate).slice(0, 10),
      settlementAccountId: Number(meta.settlementAccountId) || null, method: String(meta.paymentMethod || ""),
    };
    if (journal.sourceType === "Manual AR Receipt" || journal.sourceType === "Manual AP Payment") {
      const isCustomer = journal.sourceType === "Manual AR Receipt";
      const row = isCustomer ? arById.get(Number(meta.arId)) : apById.get(Number(meta.apId));
      const partyId = Number(isCustomer ? meta.clientId || row?.clientId : meta.vendorId || row?.vendorId) || null;
      out.push({
        ...base, key: `${isCustomer ? "manual_ar" : "manual_ap"}:${journal.id}`, kind: isCustomer ? "customer" : "vendor",
        type: isCustomer ? "manual_ar" : "manual_ap", recordId: null, partyId,
        partyName: contactName(partyId, isCustomer ? meta.clientName || row?.clientName : meta.vendorName || row?.vendorName),
        reference: String(meta.documentReference || journal.reference || ""),
        documentNumber: String(isCustomer ? row?.invoiceNumber || "" : row?.billNumber || ""),
        itemId: row ? Number(row.id) : null, sourceType: row?.sourceType || "Manual", sourceId: row?.sourceId ?? null,
        amount: num(meta.amount), tds: num(meta.tdsAmount), charges: num(meta.bankCharges),
        alreadyBulk: false, ...flags(Number(journal.id), false),
      });
    }
    if (journal.sourceType === "Customer Advance" || journal.sourceType === "Vendor Advance") {
      const isCustomer = journal.sourceType === "Customer Advance";
      const entry = data.partyEntries.find((row) => Number(row.journalEntryId) === Number(journal.id));
      const partyId = Number(isCustomer ? meta.clientId : meta.vendorId) || null;
      out.push({
        ...base, key: `${isCustomer ? "customer_advance" : "vendor_advance"}:${journal.id}`, kind: isCustomer ? "customer" : "vendor",
        type: isCustomer ? "customer_advance" : "vendor_advance", recordId: entry ? Number(entry.id) : null, partyId,
        partyName: contactName(partyId, ""), reference: String(meta.advanceReference || entry?.reference || ""),
        documentNumber: "Advance", itemId: null, sourceType: "Advance", sourceId: null,
        amount: num(meta.amount), tds: 0, charges: 0,
        alreadyBulk: Boolean(entry?.bulkPaymentId), ...flags(Number(journal.id), Boolean(entry)),
        // An advance already applied to invoices is linked to them.
        ...(entry?.linkedArId || entry?.linkedApId ? { journalShared: true } : {}),
      });
    }
  }
  return out;
}

function describe(group: PlannedGroup) {
  const docs = group.members.map((row) => `${row.documentNumber} ${row.amount.toFixed(2)}`).join(", ");
  return `${group.label} · ${group.kind} ${group.partyName} · ${group.date} · account ${group.settlementAccountId} · ${group.method || "-"} · ${group.members.length} entries · allocated ${group.allocated.toFixed(2)}${group.advance ? ` + advance ${group.advance.toFixed(2)}` : ""}${group.tds ? ` · TDS ${group.tds.toFixed(2)}` : ""}${group.charges ? ` · charges ${group.charges.toFixed(2)}` : ""}\n      ${docs}`;
}

// Tables whose rows point at a journal entry (other than lines and bulk
// records, which the merge handles itself).
const journalRefTables = listMongoTables().filter((table: any) => table.journalEntryId && !["journal_lines", "bulk_payments", "journal_entries"].includes(table.$name));

async function applyGroup(runId: string, group: PlannedGroup, data: Data, bulkNumber: string, controlAccountId: number) {
  const journalIds = group.members.map((row) => row.journalEntryId);
  const memberLines = data.lines.filter((line) => journalIds.includes(Number(line.journalEntryId)))
    .map((line) => ({ id: Number(line.id), journalEntryId: Number(line.journalEntryId), accountId: Number(line.accountId), debit: num(line.debit), credit: num(line.credit), memo: line.memo || "" }));
  const plan = planLineMerge(group, memberLines, controlAccountId);
  if (Math.abs(plan.totalDebit - plan.totalCredit) > 0.009) throw new Error(`${group.label}: merged journal would not balance`);

  // Backups first: journals, their lines, member records and anything that
  // points at a journal being removed.
  await backupDocuments(runId, "journal_entries", { organizationId: org, id: { $in: journalIds } }, group.id);
  await backupDocuments(runId, "journal_lines", { journalEntryId: { $in: journalIds } }, group.id);
  for (const table of journalRefTables)
    await backupDocuments(runId, table.$name, { journalEntryId: { $in: journalIds } }, group.id);

  const documents = group.members.filter((row) => !row.type.endsWith("advance"));
  const texts = bulkTexts(group.kind, {
    bulkNumber, partyName: group.partyName, documents: documents.map((row) => row.documentNumber),
    advance: group.advance, typedReference: group.typedReference,
    notes: group.rule === "batch-tag" ? `Merged from ledger batch ${group.label}` : "Merged from ledger payments",
  });
  const settlement = data.accounts.find((row) => Number(row.id) === group.settlementAccountId);
  const control = data.accounts.find((row) => Number(row.id) === controlAccountId);
  const isCustomer = group.kind === "customer";
  const net = num(isCustomer ? group.allocated + group.advance - group.tds - group.charges : group.allocated + group.advance + group.charges - group.tds);
  const allocations = documents.map((row) => ({
    itemId: row.itemId, sourceType: row.sourceType, sourceId: row.sourceId, documentNumber: row.documentNumber,
    documentDate: "", amount: row.amount, tds: row.tds, charges: row.charges, outstandingBefore: 0,
  }));

  await db.transaction(async (tx: any) => {
    const [bulk] = await tx.insert(bulkPaymentsTable).values({
      organizationId: org, bulkNumber, partyType: group.kind, partyId: group.partyId, partyName: group.partyName,
      paymentDate: group.date, paymentMethod: group.method, settlementAccountId: group.settlementAccountId, controlAccountId,
      allocatedAmount: group.allocated, advanceAmount: group.advance, totalAmount: num(group.allocated + group.advance),
      tdsAmount: group.tds, bankCharges: group.charges, netAmount: net, reference: texts.reference, userReference: group.typedReference,
      notes: texts.notes, allocations, journalEntryId: plan.survivorJournalId, status: "Posted", source: "migration",
      requestId: `migration:${runId}:${group.id}`.slice(0, 200), migrationRunId: runId,
    }).returning();
    for (const update of plan.updates)
      await tx.update(journalLinesTable).set({ journalEntryId: update.journalEntryId, debit: update.debit, credit: update.credit, memo: update.memo, metadata: update.metadata }).where(eq(journalLinesTable.id, update.id));
    for (const id of plan.deletes) await tx.delete(journalLinesTable).where(eq(journalLinesTable.id, id));
    await tx.update(journalEntriesTable).set({
      reference: texts.reference, description: texts.description, sourceType: BULK_SOURCE[group.kind], sourceId: bulk.id,
      voucherType: isCustomer ? "Receipt" : "Payment", tallyVoucherType: isCustomer ? "Receipt" : "Payment",
      totalDebit: plan.totalDebit, totalCredit: plan.totalCredit, entryDate: group.date,
      metadata: {
        bulkPaymentId: bulk.id, bulkNumber, migratedFrom: journalIds,
        [isCustomer ? "clientId" : "vendorId"]: group.partyId, [isCustomer ? "clientName" : "vendorName"]: group.partyName,
        documentReference: [...documents.map((row) => row.documentNumber), ...(group.advance ? ["Advance"] : [])].join(", "),
        paymentMethod: group.method, paymentDate: group.date, notes: texts.notes,
        amount: num(group.allocated + group.advance), tdsAmount: group.tds, bankCharges: group.charges, netAmount: net, advanceAmount: group.advance,
        settlementAccountId: group.settlementAccountId,
        fromAccountId: isCustomer ? controlAccountId : group.settlementAccountId, toAccountId: isCustomer ? group.settlementAccountId : controlAccountId,
        fromAccountName: (isCustomer ? control : settlement)?.accountName || "", toAccountName: (isCustomer ? settlement : control)?.accountName || "",
        allocations: allocations.map(({ itemId, documentNumber, sourceType, sourceId, amount, tds, charges }) => ({ itemId, documentNumber, sourceType, sourceId, amount, tds, charges })),
      },
    }).where(eq(journalEntriesTable.id, plan.survivorJournalId));
    for (const removed of plan.removedJournalIds) {
      for (const table of journalRefTables)
        await tx.update(table).set({ journalEntryId: plan.survivorJournalId }).where(eq((table as any).journalEntryId, removed));
      await tx.delete(journalEntriesTable).where(eq(journalEntriesTable.id, removed));
    }
    for (const member of group.members) {
      if (!member.recordId) continue;
      const table = member.type === "sales_payment" ? salesPaymentsTable : member.type === "vendor_payment" ? vendorPaymentsTable : partyLedgerEntriesTable;
      await tx.update(table).set({ bulkPaymentId: bulk.id }).where(eq((table as any).id, member.recordId));
    }
  });
}

const runId = newRunId("bulkpay");
const data = await load();
const all = candidates(data);
const { groups, ambiguous } = planBulkGroups(all);
const controlIds = {
  customer: Number(data.accounts.find((row) => row.accountCode === "1100")?.id || 0),
  vendor: Number(data.accounts.find((row) => row.accountCode === "2100")?.id || 0),
};
console.log(`${apply ? "APPLYING" : "DRY RUN (add --apply to write)"} · organization ${org} · run ${runId}\n`);
console.log(`Scanned ${all.length} ledger payment entries.`);
console.log(`\nPlanned merges: ${groups.length}`);
for (const group of groups) console.log(`  [${group.rule}] ${describe(group)}`);
console.log(`\nReported only (not touched): ${ambiguous.length}`);
for (const item of ambiguous)
  console.log(`  ${item.label}: ${item.reason}\n      ${item.members.map((row) => `${row.key} ${row.documentNumber} ${row.amount.toFixed(2)} ${row.date}`).join(", ")}`);
const reportFile = `bulk-payment-migration-${runId}.json`;
writeFileSync(reportFile, JSON.stringify({ runId, org, apply, groups, ambiguous }, null, 2));
console.log(`\nReport written to ${reportFile}`);

if (!apply || !groups.length) {
  if (!groups.length) console.log("Nothing to merge.");
  process.exit(0);
}
if (!controlIds.customer || !controlIds.vendor) throw new Error("Accounts Receivable (1100) / Accounts Payable (2100) not found");

const before = snapshot(data);
await startRun(runId, "migrate-bulk-payments", { org, groups: groups.length, report: reportFile });
const existingBulk = (await db.select().from(bulkPaymentsTable).where(eq(bulkPaymentsTable.organizationId, org))).map((row: any) => row.bulkNumber);
const created = [{ collection: "bulk_payments", filter: { migrationRunId: runId } }];
try {
  let done = 0;
  for (const group of groups) {
    const bulkNumber = nextSequence(existingBulk, group.kind === "customer" ? "BR" : "BP");
    existingBulk.push(bulkNumber);
    await applyGroup(runId, group, data, bulkNumber, controlIds[group.kind]);
    console.log(`  merged ${group.label} -> ${bulkNumber}`);
    done++;
  }
  const after = snapshot(await load());
  const diffs = compareSnapshots(before, after);
  if (diffs.length) {
    console.error(`\nVERIFICATION FAILED (${diffs.length} difference(s)); rolling back:`);
    for (const diff of diffs) console.error(`  ${diff}`);
    const result = await restoreRun(runId, created);
    await finishRun(runId, "rolled_back", { reason: "verification failed", diffs, ...result });
    console.error(`Rolled back: restored ${result.restored} document(s), removed ${result.removed} created record(s).`);
    process.exit(1);
  }
  await finishRun(runId, "completed", { merged: done });
  console.log(`\nVerified: account balances, invoice/bill paid amounts and statuses, and ledger totals are unchanged.`);
  console.log(`Done: ${done} bulk payment(s) created. Run id: ${runId}`);
  console.log(`Undo with: production:bulk:rollback -- --run=${runId} --apply`);
  process.exit(0);
} catch (error: any) {
  console.error(`\nERROR: ${error?.message || error}; rolling back.`);
  const result = await restoreRun(runId, created);
  await finishRun(runId, "rolled_back", { reason: String(error?.message || error), ...result });
  console.error(`Rolled back: restored ${result.restored} document(s), removed ${result.removed} created record(s).`);
  process.exit(1);
}
