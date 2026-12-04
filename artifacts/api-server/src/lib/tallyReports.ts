// Tally Export reports: Dr/Cr registers of posted entries, filtered by
// custom group, COA account, date range, statement head and side, ending
// with Opening and Closing rows. The TallyPrime voucher XML ("Tally
// Vouchers") is separate and unchanged.
//
// Line reports (COA, Customer Ledger, Vendor Ledger, Bank & Cash, Journal
// Entries) list account lines. Document reports (Receivables, Payables) list
// one row per approved document: its amount on one side, what settled it on
// the other.
import { lineHeadResolver } from "./financialStatements";

export const TALLY_REPORTS = {
  coa: "Chart of Accounts",
  customer_ledger: "Customer Ledger",
  vendor_ledger: "Vendor Ledger",
  bank_cash: "Bank & Cash",
  journal: "Journal Entries",
  payables: "Payables",
  receivables: "Receivables",
} as const;
export type TallyReportKey = keyof typeof TALLY_REPORTS;

const m = (value: unknown) => {
  const parsed = Number((value as any)?.$numberDecimal ?? value ?? 0);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : 0;
};
const list = (value: unknown) =>
  String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

export type TallyFilters = {
  dateFrom: string;
  dateTo: string;
  accountIds: Set<string>;
  groupIds: Set<string>; // custom groups; "ungrouped" for entries without one
  heads: Set<string>;
  side: "" | "debit" | "credit";
};
export function parseTallyFilters(query: any): TallyFilters {
  const side = String(query?.side || "").toLowerCase();
  const dateFrom = String(query?.dateFrom || "").slice(0, 10);
  const dateTo = String(query?.dateTo || "").slice(0, 10);
  if (dateFrom && dateTo && dateFrom > dateTo)
    throw Object.assign(new Error("From date must be on or before To date"), { status: 400 });
  return {
    dateFrom,
    dateTo,
    accountIds: new Set(list(query?.accountIds)),
    groupIds: new Set(list(query?.groupIds)),
    heads: new Set(list(query?.heads)),
    side: side === "debit" || side === "credit" ? side : "",
  };
}

export type TallyRow = {
  kind: "line" | "total" | "opening" | "closing";
  date: string;
  voucherType: string;
  reference: string;
  accountCode: string;
  accountName: string;
  party: string;
  particulars: string;
  groupName: string;
  statementHead: string;
  debit: number;
  credit: number;
};
export type TallyReport = {
  report: TallyReportKey;
  title: string;
  filters: TallyFilters;
  rows: TallyRow[];
  notes: string[];
};

const row = (values: Partial<TallyRow>): TallyRow => ({
  kind: "line", date: "", voucherType: "", reference: "", accountCode: "", accountName: "", party: "",
  particulars: "", groupName: "", statementHead: "", debit: 0, credit: 0, ...values,
});
const balanceRow = (kind: "opening" | "closing", net: number, date: string): TallyRow =>
  row({ kind, date, particulars: kind === "opening" ? "Opening Balance" : "Closing Balance", debit: net > 0 ? m(net) : 0, credit: net < 0 ? m(-net) : 0 });

function finish(report: TallyReportKey, filters: TallyFilters, lines: TallyRow[], opening: number, closing: number, notes: string[]): TallyReport {
  lines.sort((a, b) => a.date.localeCompare(b.date) || a.reference.localeCompare(b.reference));
  const debit = m(lines.reduce((sum, line) => sum + line.debit, 0));
  const credit = m(lines.reduce((sum, line) => sum + line.credit, 0));
  return {
    report,
    title: TALLY_REPORTS[report],
    filters,
    rows: [
      ...lines,
      row({ kind: "total", particulars: "Total", debit, credit }),
      balanceRow("opening", opening, filters.dateFrom),
      balanceRow("closing", closing, filters.dateTo),
    ],
    notes,
  };
}

const partyOf = (line: any, entry: any) => {
  const meta = { ...(entry?.metadata || {}), ...(line?.metadata || {}) };
  return String(meta.clientName || meta.vendorName || meta.partyName || meta.customerName || "");
};

export type LineReportInput = {
  report: Exclude<TallyReportKey, "payables" | "receivables">;
  accounts: any[]; // coa() rows with .lines (journal + derived)
  journalLines: any[]; // raw journal lines (Journal Entries report)
  entries: any[];
  bankCash: any[];
  groups: any[];
  filters: TallyFilters;
};

export function buildLineReport(input: LineReportInput): TallyReport {
  const { filters } = input;
  const entryById = new Map(input.entries.map((entry: any) => [String(entry.id), entry]));
  const headOf = lineHeadResolver(input.bankCash, input.groups);
  const control = (code: string) => input.accounts.filter((account) => String(account.accountCode) === code);
  let scope: any[];
  if (input.report === "customer_ledger") scope = control("1100");
  else if (input.report === "vendor_ledger") scope = control("2100");
  else if (input.report === "bank_cash") scope = input.accounts.filter((account) => account.isBankCash);
  else scope = input.accounts;
  if (filters.accountIds.size) scope = scope.filter((account) => filters.accountIds.has(String(account.id)));
  const inScope = new Set(scope.map((account) => String(account.id)));
  const accountById = new Map(input.accounts.map((account) => [String(account.id), account]));

  // The Journal Entries report lists the journal lines as posted; the other
  // reports use each account's ledger lines (receivable/payable/GST lines are
  // derived from their documents, as in the Chart of Accounts).
  const sourceLines: { account: any; line: any }[] =
    input.report === "journal"
      ? input.journalLines
          .filter((line) => inScope.has(String(line.accountId)))
          .map((line) => ({ account: accountById.get(String(line.accountId)), line }))
      : scope.flatMap((account) => (Array.isArray(account.lines) ? account.lines : []).map((line: any) => ({ account, line })));

  const groupMatches = (groupId: number | null) =>
    !filters.groupIds.size || filters.groupIds.has(groupId === null ? "ungrouped" : String(groupId));
  const headMatches = (head: string) => !filters.heads.size || filters.heads.has(head);

  // Opening balances belong to the account's own head and to no group.
  let opening = 0;
  if (input.report !== "journal" && !filters.groupIds.size)
    for (const account of scope) {
      const own = headOf(account, null).head;
      if (!headMatches(own)) continue;
      opening += m(account.openingBalance); // debit positive
    }
  let movement = 0;
  const lines: TallyRow[] = [];
  for (const { account, line } of sourceLines) {
    if (!account) continue;
    const entry = line.journalEntryId ? entryById.get(String(line.journalEntryId)) : null;
    if (line.journalEntryId && (!entry || String(entry.status || "Posted").toLowerCase() !== "posted")) continue;
    const date = String(line.metadata?.paymentDate || line.paymentDate || line.entryDate || entry?.entryDate || "").slice(0, 10);
    const debit = m(line.debit);
    const credit = m(line.credit);
    if (!debit && !credit) continue;
    const resolved = headOf(account, entry);
    if (!groupMatches(resolved.groupId) || !headMatches(resolved.head)) continue;
    // Opening lines (party opening dues/advances) are part of the opening.
    if (line.opening) {
      if (!filters.groupIds.size) opening = m(opening + debit - credit);
      continue;
    }
    if (filters.dateTo && date > filters.dateTo) continue;
    if (filters.dateFrom && date < filters.dateFrom) {
      opening = m(opening + debit - credit);
      continue;
    }
    movement = m(movement + debit - credit);
    // The side filter narrows the listed lines; balances stay complete.
    if (filters.side === "debit" && !debit) continue;
    if (filters.side === "credit" && !credit) continue;
    const reference = String(line.metadata?.documentReference || entry?.metadata?.documentReference || line.reference || entry?.reference || "");
    lines.push(row({
      date,
      voucherType: String(entry?.tallyVoucherType || entry?.voucherType || line.sourceType || "Journal"),
      reference,
      accountCode: String(account.accountCode || ""),
      accountName: String(account.accountName || ""),
      party: partyOf(line, entry),
      particulars: String(line.memo || line.narration || entry?.description || line.description || line.notes || ""),
      groupName: resolved.groupName,
      statementHead: resolved.head,
      debit,
      credit,
    }));
  }
  const notes = ["Posted entries only."];
  if (filters.side) notes.push(`Only ${filters.side} lines are listed; Opening and Closing include every line.`);
  if (filters.groupIds.size) notes.push("Opening balances of accounts are left out when filtering by group.");
  return finish(input.report, filters, lines, m(opening), m(opening + movement), notes);
}

// Receivables / Payables: one row per approved document.
export function buildDocumentReport(report: "payables" | "receivables", documents: any[], filters: TallyFilters): TallyReport {
  const receivable = report === "receivables";
  const head = receivable ? "Sundry Debtors" : "Sundry Creditors";
  const accountCode = receivable ? "1100" : "2100";
  const noteType = receivable ? "Credit Note" : "Debit Note";
  let opening = 0;
  let movement = 0;
  const lines: TallyRow[] = [];
  const headMatches = !filters.heads.size || filters.heads.has(head);
  const key = (value: unknown) => String(value ?? "").trim().toLowerCase();
  const posted = documents.filter((doc) => String(doc.approvalStatus || "Approved") === "Approved");
  const documentNumbers = new Set(posted.filter((doc) => doc.entryType !== noteType).map((doc) => key(receivable ? doc.invoiceNumber : doc.billNumber)));
  // A note against a listed document is already in that document's
  // adjustment; only notes standing alone get their own row.
  const standalone = (doc: any) => {
    const against = key(receivable ? doc.linkedInvoiceNumber : doc.againstBillNumber || doc.linkedBillNumber);
    return !against || !documentNumbers.has(against);
  };
  for (const doc of headMatches && !filters.groupIds.size ? posted : []) {
    if (doc.entryType === noteType && !standalone(doc)) continue;
    const date = String((receivable ? doc.invoiceDate : doc.billDate) || "").slice(0, 10);
    if (filters.dateTo && date > filters.dateTo) continue;
    const isNote = doc.entryType === noteType;
    const amount = m(doc.amount);
    const settled = isNote ? 0 : m(m(receivable ? doc.receivedAmount : doc.paidAmount) + m(doc.adjustedAmount));
    // Receivable documents are debits settled by credits; payables the reverse.
    // A credit/debit note is on the settling side (its own settlement is the
    // adjustment shown on the document it reduces).
    const raise = isNote ? 0 : amount;
    const reduce = isNote ? amount : settled;
    const debit = receivable ? raise : reduce;
    const credit = receivable ? reduce : raise;
    if (filters.dateFrom && date < filters.dateFrom) {
      opening = m(opening + debit - credit);
      continue;
    }
    movement = m(movement + debit - credit);
    if (filters.side === "debit" && !debit) continue;
    if (filters.side === "credit" && !credit) continue;
    lines.push(row({
      date,
      voucherType: isNote ? noteType : receivable ? "Sales" : "Purchase",
      reference: String((receivable ? doc.creditNoteNumber || doc.invoiceNumber : doc.debitNoteNumber || doc.billNumber) || ""),
      accountCode,
      accountName: receivable ? "Accounts Receivable" : "Accounts Payable",
      party: String((receivable ? doc.clientName : doc.vendorName) || ""),
      particulars: [doc.entryType || doc.sourceType || "", doc.status ? `(${doc.status})` : "", settled && !isNote ? `settled ${settled.toFixed(2)}` : ""].filter(Boolean).join(" "),
      statementHead: head,
      debit,
      credit,
    }));
  }
  const notes = ["Approved documents only. Settlements (receipts/payments and adjustments) are shown on the document's row, not by date."];
  if (filters.groupIds.size) notes.push("Documents have no custom group: a group filter leaves this report empty.");
  if (filters.side) notes.push(`Only ${filters.side} amounts are listed; Opening and Closing include every document.`);
  return finish(report, filters, lines, m(opening), m(opening + movement), notes);
}

// ---- File formats -----------------------------------------------------------
const COLUMNS: [keyof TallyRow, string][] = [
  ["date", "Date"], ["voucherType", "Voucher Type"], ["reference", "Reference"], ["accountCode", "Account Code"],
  ["accountName", "Account"], ["party", "Party"], ["particulars", "Particulars"], ["groupName", "Group"],
  ["statementHead", "Statement Head"], ["debit", "Debit"], ["credit", "Credit"],
];
const csvCell = (value: unknown) => {
  const text = String(value ?? "");
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};
export function tallyReportCsv(report: TallyReport) {
  const lines = [
    csvCell(`${report.title} - ${report.filters.dateFrom || "start"} to ${report.filters.dateTo || "today"}`),
    COLUMNS.map(([, label]) => csvCell(label)).join(","),
    ...report.rows.map((item) => COLUMNS.map(([key]) => csvCell(key === "debit" || key === "credit" ? (item[key] ? Number(item[key]).toFixed(2) : "") : item[key])).join(",")),
  ];
  return lines.join("\n");
}
const xmlText = (value: unknown) =>
  String(value ?? "").replace(/[<>&'"]/g, (char) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[char] as string);
export function tallyReportXml(report: TallyReport) {
  const f = report.filters;
  const filters = `<FILTERS><FROMDATE>${xmlText(f.dateFrom)}</FROMDATE><TODATE>${xmlText(f.dateTo)}</TODATE><ACCOUNTS>${xmlText([...f.accountIds].join(","))}</ACCOUNTS><GROUPS>${xmlText([...f.groupIds].join(","))}</GROUPS><STATEMENTHEADS>${xmlText([...f.heads].join(","))}</STATEMENTHEADS><SIDE>${xmlText(f.side)}</SIDE></FILTERS>`;
  const rows = report.rows
    .map((item) => {
      const tag = item.kind === "line" ? "LINE" : item.kind.toUpperCase();
      const fields = COLUMNS.filter(([key]) => key !== "debit" && key !== "credit")
        .map(([key]) => `<${String(key).toUpperCase()}>${xmlText(item[key])}</${String(key).toUpperCase()}>`)
        .join("");
      return `<${tag}>${fields}<DEBIT>${item.debit.toFixed(2)}</DEBIT><CREDIT>${item.credit.toFixed(2)}</CREDIT></${tag}>`;
    })
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><ENVELOPE><REPORT NAME="${xmlText(report.title)}">${filters}${rows}</REPORT></ENVELOPE>`;
}
