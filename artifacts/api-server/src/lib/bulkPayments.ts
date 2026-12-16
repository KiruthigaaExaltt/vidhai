// Pure rules for bulk customer receipts / vendor payments: one party, many
// open documents, one journal entry with a single bank/cash line. Kept free of
// database access so the posting rules can be unit-tested.

export type BulkKind = "customer" | "vendor";
export type BulkOpenItem = {
  id: number; // accounts_receivable / accounts_payable row id
  sourceType: string; // "Sales Invoice" | "Purchase Invoice" | "Manual" | ...
  sourceId: number | null;
  documentNumber: string;
  documentDate: string;
  outstanding: number;
};
export type BulkAllocationInput = { itemId: number; amount: number; expectedOutstanding?: number };
export type BulkAllocation = {
  itemId: number;
  sourceType: string;
  sourceId: number | null;
  documentNumber: string;
  documentDate: string;
  amount: number;
  tds: number;
  charges: number;
  outstandingBefore: number;
};
export type BulkAccounts = {
  settlementAccountId: number;
  controlAccountId: number;
  tdsAccountId?: number | null;
  chargesAccountId?: number | null;
  // Where the bank charges are paid from; the settlement account when empty.
  chargesPaidFromAccountId?: number | null;
};
export type BulkLine = { accountId: number; debit: number; credit: number; memo: string; metadata?: Record<string, unknown> };

export const round2 = (value: unknown) => {
  const parsed = Number((value as any)?.$numberDecimal ?? value ?? 0);
  return Number.isFinite(parsed) ? Math.round((parsed + Number.EPSILON) * 100) / 100 : 0;
};

const httpError = (message: string, status = 400) => Object.assign(new Error(message), { status });

// TDS and bank charges are entered once for the whole receipt/payment and
// shared across documents in proportion to each allocation; the last
// document absorbs the rounding difference.
export function splitProportionally<T extends { amount: number }>(rows: T[], tds: number, charges: number) {
  const total = rows.reduce((sum, row) => sum + row.amount, 0);
  let tdsLeft = round2(tds);
  let chargesLeft = round2(charges);
  return rows.map((row, index) => {
    const last = index === rows.length - 1;
    const rowTds = last ? tdsLeft : total > 0 ? round2((tds * row.amount) / total) : 0;
    const rowCharges = last ? chargesLeft : total > 0 ? round2((charges * row.amount) / total) : 0;
    tdsLeft = round2(tdsLeft - rowTds);
    chargesLeft = round2(chargesLeft - rowCharges);
    return { ...row, tds: rowTds, charges: rowCharges };
  });
}

// Checks every requested allocation against the party's current open items.
// `expectedOutstanding` (what the user saw) must still be current, so a
// document paid elsewhere in the meantime is not settled twice.
export function resolveAllocations(
  openItems: BulkOpenItem[],
  requested: BulkAllocationInput[],
  options: { paymentDate: string; tds: number; charges: number; advance: number; docLabel?: string },
): BulkAllocation[] {
  const label = options.docLabel || "document";
  const byId = new Map(openItems.map((item) => [Number(item.id), item]));
  const seen = new Set<number>();
  const rows: { item: BulkOpenItem; amount: number }[] = [];
  for (const input of requested || []) {
    const itemId = Number(input?.itemId);
    const amount = round2(input?.amount);
    if (!(amount > 0)) continue;
    if (seen.has(itemId)) throw httpError(`The same ${label} is allocated twice`);
    seen.add(itemId);
    const item = byId.get(itemId);
    if (!item) throw httpError(`A selected ${label} is no longer open for this party. Reload and try again.`, 409);
    if (input.expectedOutstanding !== undefined && Math.abs(round2(input.expectedOutstanding) - round2(item.outstanding)) > 0.009)
      throw httpError(`${item.documentNumber}: outstanding changed from ${round2(input.expectedOutstanding)} to ${round2(item.outstanding)}. Reload and try again.`, 409);
    if (amount > round2(item.outstanding) + 0.009)
      throw httpError(`${item.documentNumber}: allocation cannot exceed its outstanding ${round2(item.outstanding)}`);
    if (item.documentDate && options.paymentDate < String(item.documentDate).slice(0, 10))
      throw httpError(`Payment date cannot be earlier than ${item.documentNumber} (${item.documentDate})`);
    rows.push({ item, amount });
  }
  const allocated = round2(rows.reduce((sum, row) => sum + row.amount, 0));
  const tds = round2(options.tds);
  const charges = round2(options.charges);
  const advance = round2(options.advance);
  if (tds < 0 || charges < 0 || advance < 0) throw httpError("TDS, bank charges and advance cannot be negative");
  if (!rows.length && !(advance > 0)) throw httpError(`Allocate the amount to at least one ${label}`);
  if (tds + charges > allocated + 0.009)
    throw httpError(`TDS and bank charges cannot exceed the amount allocated to ${label}s (${allocated})`);
  return splitProportionally(rows.map((row) => ({ ...row, amount: row.amount })), tds, charges).map((row) => ({
    itemId: Number(row.item.id),
    sourceType: row.item.sourceType || "Manual",
    sourceId: row.item.sourceId ?? null,
    documentNumber: row.item.documentNumber,
    documentDate: String(row.item.documentDate || "").slice(0, 10),
    amount: row.amount,
    tds: row.tds,
    charges: row.charges,
    outstandingBefore: round2(row.item.outstanding),
  }));
}

export function bulkTotals(allocations: BulkAllocation[], advance: number) {
  const allocated = round2(allocations.reduce((sum, row) => sum + row.amount, 0));
  const tds = round2(allocations.reduce((sum, row) => sum + row.tds, 0));
  const charges = round2(allocations.reduce((sum, row) => sum + row.charges, 0));
  return { allocated, tds, charges, advance: round2(advance), total: round2(allocated + advance) };
}

// Customer: Dr Bank (net), Dr TDS, Dr Bank Charges / Cr Receivable per invoice
//           (+ Cr Receivable for the advance).
// Vendor:   Dr Payable per bill (+ Dr Payable for the advance), Dr Bank Charges
//           / Cr TDS, Cr Bank (net).
// The bank/cash account gets exactly one line: the money that moved.
export function buildBulkJournalLines(kind: BulkKind, accounts: BulkAccounts, allocations: BulkAllocation[], advance: number) {
  const totals = bulkTotals(allocations, advance);
  const lines: BulkLine[] = [];
  const idKey = kind === "customer" ? "arId" : "apId";
  const controlLines = allocations.map((row) => ({
    accountId: accounts.controlAccountId,
    debit: kind === "vendor" ? row.amount : 0,
    credit: kind === "customer" ? row.amount : 0,
    memo: row.documentNumber,
    metadata: { [idKey]: row.itemId, documentReference: row.documentNumber, sourceType: row.sourceType, sourceId: row.sourceId },
  }));
  const advanceLine = totals.advance > 0
    ? [{
      accountId: accounts.controlAccountId,
      debit: kind === "vendor" ? totals.advance : 0,
      credit: kind === "customer" ? totals.advance : 0,
      memo: "Advance",
      metadata: { documentReference: "Advance", advance: true },
    }]
    : [];
  if (totals.tds > 0 && !accounts.tdsAccountId) throw httpError("The TDS account is not configured");
  if (totals.charges > 0 && !accounts.chargesAccountId) throw httpError("The bank-charge account is not configured");
  // Bank charges are their own pair of lines (Dr charges ledger, Cr the account
  // they were paid from), so the account history shows them apart from the
  // party's amount and the control account is untouched by them.
  const chargeLines: BulkLine[] = totals.charges > 0
    ? [
      { accountId: accounts.chargesAccountId!, debit: totals.charges, credit: 0, memo: "Bank charges" },
      { accountId: accounts.chargesPaidFromAccountId || accounts.settlementAccountId, debit: 0, credit: totals.charges, memo: "Bank charges" },
    ]
    : [];
  if (kind === "customer") {
    const net = round2(totals.total - totals.tds - totals.charges);
    if (net < 0) throw httpError("TDS and bank charges cannot exceed the receipt");
    const received = round2(totals.total - totals.tds);
    if (received > 0) lines.push({ accountId: accounts.settlementAccountId, debit: received, credit: 0, memo: "Bulk receipt" });
    if (totals.tds > 0) lines.push({ accountId: accounts.tdsAccountId!, debit: totals.tds, credit: 0, memo: "TDS" });
    lines.push(...controlLines, ...advanceLine, ...chargeLines);
  } else {
    const net = round2(totals.total + totals.charges - totals.tds);
    if (net < 0) throw httpError("TDS cannot exceed the payment");
    lines.push(...controlLines, ...advanceLine);
    if (totals.tds > 0) lines.push({ accountId: accounts.tdsAccountId!, debit: 0, credit: totals.tds, memo: "TDS" });
    const paid = round2(totals.total - totals.tds);
    if (paid > 0) lines.push({ accountId: accounts.settlementAccountId, debit: 0, credit: paid, memo: "Bulk payment" });
    lines.push(...chargeLines);
  }
  const debit = round2(lines.reduce((sum, line) => sum + line.debit, 0));
  const credit = round2(lines.reduce((sum, line) => sum + line.credit, 0));
  if (Math.abs(debit - credit) > 0.009) throw httpError("Bulk journal does not balance");
  const net = kind === "customer" ? round2(totals.total - totals.tds - totals.charges) : round2(totals.total + totals.charges - totals.tds);
  return { lines, totals: { ...totals, net, debit, credit } };
}

// Reference and notes name the party and every document settled, as agreed
// with the accounts team, e.g. "BP-000004 – Acme Traders – PI-001, PI-004".
export function bulkTexts(kind: BulkKind, input: { bulkNumber: string; partyName: string; documents: string[]; advance: number; typedReference?: string; notes?: string }) {
  const docs = [...input.documents];
  if (round2(input.advance) > 0) docs.push("Advance");
  const docList = docs.join(", ");
  const head = String(input.typedReference || "").trim() || input.bulkNumber;
  const reference = `${head} – ${input.partyName} – ${docList}`;
  const label = kind === "customer" ? "Bulk receipt" : "Bulk payment";
  const userNotes = String(input.notes || "").trim();
  const notes = `${label} – ${input.partyName} – ${docList}${userNotes ? ` | ${userNotes}` : ""}`;
  return { reference, notes, description: `${label} ${input.bulkNumber} – ${input.partyName}` };
}

export function nextSequence(existing: string[], prefix: string) {
  const pattern = new RegExp(`^${prefix}-(\\d+)$`, "i");
  const max = existing.reduce((highest, value) => {
    const match = String(value || "").match(pattern);
    return match ? Math.max(highest, Number(match[1])) : highest;
  }, 0);
  return `${prefix}-${String(max + 1).padStart(6, "0")}`;
}

// Status of an AP bill / purchase invoice after its paid amount changes;
// mirrors the vendor-payment workflow.
export function payableStatuses(bill: { amount: unknown; adjustedAmount?: unknown; dueDate?: unknown }, paidAmount: number, today: string) {
  const covered = round2(paidAmount + round2(bill.adjustedAmount));
  const balance = round2(Math.max(0, round2(bill.amount) - covered));
  const overdue = balance > 0 && String(bill.dueDate || "").slice(0, 10) < today && Boolean(bill.dueDate);
  const billStatus = balance <= 0 ? "Paid" : overdue ? "Overdue" : paidAmount > 0 ? "Partial" : "Pending";
  const invoiceStatus = balance <= 0 ? "Paid" : paidAmount > 0 ? "Partially Paid" : overdue ? "Overdue" : "Unpaid";
  return { balance, billStatus, invoiceStatus };
}

// Status of a manual AR entry after its received amount changes; mirrors
// the AR receipt workflow.
export function receivableStatus(row: { amount: unknown; adjustedAmount?: unknown }, receivedAmount: number) {
  const covered = round2(receivedAmount + round2(row.adjustedAmount));
  if (covered >= round2(row.amount) - 0.009) return round2(row.adjustedAmount) > 0 && receivedAmount < round2(row.amount) - 0.009 ? "Settled" : "Received";
  return receivedAmount > 0 || round2(row.adjustedAmount) > 0 ? "Partial" : "Pending";
}

// Mirror of a journal's lines (debits become credits), for reversals.
export function mirrorLines<T extends { debit: unknown; credit: unknown }>(lines: T[]) {
  return lines.map((line) => ({ ...line, debit: round2(line.credit), credit: round2(line.debit) }));
}

// ── Set-off (contra) for a contact who is both customer and vendor ─────────
// What we owe the party (their bills) is set against what they owe us (our
// invoices): Dr Payable per bill / Cr Receivable per invoice, no bank line.
// Both sides must total the same amount.
export type SetOffAllocation = BulkAllocation & { side: "receivable" | "payable" };
export function buildSetOff(
  receivableItems: BulkOpenItem[],
  payableItems: BulkOpenItem[],
  input: { receivables: BulkAllocationInput[]; payables: BulkAllocationInput[]; entryDate: string },
  accounts: { receivableAccountId: number; payableAccountId: number },
) {
  const options = { paymentDate: input.entryDate, tds: 0, charges: 0, advance: 0 };
  const receivables = resolveAllocations(receivableItems, input.receivables, { ...options, docLabel: "invoice" });
  const payables = resolveAllocations(payableItems, input.payables, { ...options, docLabel: "bill" });
  const receivableTotal = round2(receivables.reduce((sum, row) => sum + row.amount, 0));
  const payableTotal = round2(payables.reduce((sum, row) => sum + row.amount, 0));
  if (Math.abs(receivableTotal - payableTotal) > 0.009)
    throw httpError(`The invoices set off (${receivableTotal}) and the bills set off (${payableTotal}) must be the same amount`);
  const lines: BulkLine[] = [
    ...payables.map((row) => ({
      accountId: accounts.payableAccountId, debit: row.amount, credit: 0, memo: row.documentNumber,
      metadata: { apId: row.itemId, documentReference: row.documentNumber, sourceType: row.sourceType, sourceId: row.sourceId, setOff: true },
    })),
    ...receivables.map((row) => ({
      accountId: accounts.receivableAccountId, debit: 0, credit: row.amount, memo: row.documentNumber,
      metadata: { arId: row.itemId, documentReference: row.documentNumber, sourceType: row.sourceType, sourceId: row.sourceId, setOff: true },
    })),
  ];
  const allocations: SetOffAllocation[] = [
    ...receivables.map((row) => ({ ...row, side: "receivable" as const })),
    ...payables.map((row) => ({ ...row, side: "payable" as const })),
  ];
  return { amount: receivableTotal, lines, allocations };
}
