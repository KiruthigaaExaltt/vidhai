// Document numbers for receivables, payables and sales invoices.
//
// Customer invoices share one series with Sales: INV-<YYMM>-<NNNN>, where
// NNNN keeps counting across months (INV-2611-1319 is followed by
// INV-2612-1320). A manual receivable invoice takes the next number of that
// series, so Sales and Receivables never hand out the same number twice.

export const normalizeNumber = (value: unknown) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();

const INVOICE_SERIES = /^INV-\d{4}-(\d+)$/i;

export function invoiceNumberFor(sequence: number, now = new Date()): string {
  const yymm = `${String(now.getFullYear()).slice(2)}${String(now.getMonth() + 1).padStart(2, "0")}`;
  return `INV-${yymm}-${String(sequence).padStart(4, "0")}`;
}

/**
 * Next free invoice sequence. `minimum` is the sequence the caller would use
 * on its own (Sales: invoice count + 1); the result is never below it and
 * never reuses a number already in `used`.
 */
export function nextInvoiceSequence(used: Iterable<unknown>, minimum = 1): number {
  const sequences = new Set<number>();
  for (const value of used) {
    const match = String(value ?? "").trim().match(INVOICE_SERIES);
    if (match) sequences.add(Number(match[1]));
  }
  const sequence = Math.max(minimum, 1);
  // The NNNN part is unique across months, so a taken NNNN in any month
  // means jumping past the highest one.
  return sequences.has(sequence) ? Math.max(...sequences) + 1 : sequence;
}

/** The first entry whose number equals `number` (case and spacing ignored). */
export function findNumberClash<T extends { number: unknown }>(number: unknown, entries: Iterable<T>): T | undefined {
  const wanted = normalizeNumber(number);
  if (!wanted) return undefined;
  for (const entry of entries) if (normalizeNumber(entry.number) === wanted) return entry;
  return undefined;
}
