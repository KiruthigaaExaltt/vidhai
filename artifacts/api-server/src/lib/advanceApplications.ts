// Pure rules for applying a party's advance to one of its open invoices/bills.
// Kept free of database access so the posting rules can be unit-tested.
//
// An advance is posted when the money moves (Dr Bank / Cr Receivable for a
// customer, Dr Payable / Cr Bank for a vendor), so the bank/cash account shows
// it on the payment date. Applying it later moves no money: one "Advance
// Adjustment" journal per advance moves the amount on the control account from
// the advance onto the document (vendor: Dr Payable [bill] / Cr Payable
// [advance]; customer: Dr Receivable [advance] / Cr Receivable [invoice]). The
// control account nets to zero, and the document line carries its arId/apId so
// the account history counts it as that document's settlement exactly once.

import { round2 } from "./bulkPayments";

export type AdvanceKind = "customer" | "vendor";
export const ADVANCE_ADJUSTMENT_SOURCE = "Advance Adjustment";

export type OpenAdvance = {
  id: number; // party_ledger_entries id (an unapplied advance, or what is left of one)
  entryDate: string;
  reference: string;
  amount: number;
  journalEntryId: number | null;
};
export type ApplicationDocument = {
  id: number; // accounts_receivable / accounts_payable row id
  sourceType: string;
  sourceId: number | null;
  documentNumber: string;
  documentDate: string;
  outstanding: number;
};
export type ApplicationInput = { advanceEntryId: number; amount: number };
export type ApplicationLine = { accountId: number; debit: number; credit: number; memo: string; metadata: Record<string, unknown> };
export type PlannedApplication = {
  advance: OpenAdvance;
  amount: number;
  entryDate: string;
  remaining: number; // left on the advance after this application
  lines: ApplicationLine[];
};

const httpError = (message: string, status = 400) => Object.assign(new Error(message), { status });
const day = (value: unknown) => String(value ?? "").slice(0, 10);

// The later of the advance date and the document date: an advance paid before
// the bill is adjusted on the bill date, one paid after it on its own date.
export const applicationDate = (advanceDate: string, documentDate: string) =>
  [day(advanceDate), day(documentDate)].filter(Boolean).sort().pop() || "";

export function applicationLines(kind: AdvanceKind, controlAccountId: number, document: ApplicationDocument, advance: OpenAdvance, amount: number): ApplicationLine[] {
  const documentLine: ApplicationLine = {
    accountId: controlAccountId,
    debit: kind === "vendor" ? amount : 0,
    credit: kind === "customer" ? amount : 0,
    memo: document.documentNumber,
    metadata: {
      [kind === "customer" ? "arId" : "apId"]: document.id,
      documentReference: document.documentNumber, sourceType: document.sourceType, sourceId: document.sourceId,
    },
  };
  const advanceLine: ApplicationLine = {
    accountId: controlAccountId,
    debit: kind === "customer" ? amount : 0,
    credit: kind === "vendor" ? amount : 0,
    memo: "Advance",
    metadata: { documentReference: "Advance", advance: true, advanceEntryId: advance.id, advanceReference: advance.reference },
  };
  return kind === "vendor" ? [documentLine, advanceLine] : [advanceLine, documentLine];
}

// Checks the requested applications against the party's open advances and the
// document's current outstanding. `expectedOutstanding` (what the user saw)
// must still be current, so a document settled elsewhere meanwhile is not
// over-settled.
export function planAdvanceApplication(
  kind: AdvanceKind,
  controlAccountId: number,
  document: ApplicationDocument | null | undefined,
  advances: OpenAdvance[],
  requested: ApplicationInput[],
  expectedOutstanding?: number,
): { total: number; items: PlannedApplication[] } {
  const docLabel = kind === "customer" ? "invoice" : "bill";
  if (!document) throw httpError(`The selected ${docLabel} is no longer open for this party. Reload and try again.`, 409);
  const outstanding = round2(document.outstanding);
  if (expectedOutstanding !== undefined && Math.abs(round2(expectedOutstanding) - outstanding) > 0.009)
    throw httpError(`${document.documentNumber}: outstanding changed from ${round2(expectedOutstanding)} to ${outstanding}. Reload and try again.`, 409);
  const byId = new Map(advances.map((advance) => [Number(advance.id), advance]));
  const seen = new Set<number>();
  const items: PlannedApplication[] = [];
  for (const input of Array.isArray(requested) ? requested : []) {
    const amount = round2(input?.amount);
    if (!(amount > 0)) continue;
    const id = Number(input?.advanceEntryId);
    if (seen.has(id)) throw httpError("The same advance is selected twice");
    seen.add(id);
    const advance = byId.get(id);
    if (!advance) throw httpError("A selected advance is no longer available for this party. Reload and try again.", 409);
    if (!advance.journalEntryId) throw httpError(`Advance ${advance.reference} has no posted journal and cannot be applied`);
    if (amount > round2(advance.amount) + 0.009)
      throw httpError(`Advance ${advance.reference}: cannot apply more than its available ${round2(advance.amount)}`);
    items.push({
      advance,
      amount,
      entryDate: applicationDate(advance.entryDate, document.documentDate),
      remaining: round2(round2(advance.amount) - amount),
      lines: applicationLines(kind, controlAccountId, document, advance, amount),
    });
  }
  if (!items.length) throw httpError("Enter the amount to apply from at least one advance");
  const total = round2(items.reduce((sum, item) => sum + item.amount, 0));
  if (total > outstanding + 0.009)
    throw httpError(`${document.documentNumber}: advances applied (${total}) cannot exceed its outstanding ${outstanding}`);
  return { total, items };
}
