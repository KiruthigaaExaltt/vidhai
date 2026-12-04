// Converts opening balances saved before the "no counter entry" rule
// (scripts/src/convert-openings.ts). Pure planning; the script backs up,
// applies and verifies.
//
//   - Customer / vendor openings had a journal Dr/Cr Receivable/Payable
//     against Capital (3000). The journal is reversed on its own date and
//     unlinked from the opening due row / opening advance; the receivable /
//     payable keeps the opening as a derived opening line, Capital loses it.
//   - An approved Bank & Cash "Opening Balance" entry had a journal against
//     Capital (or Cash 1030 for a credit-side account). Its bank/cash line's
//     amount moves into that account's Chart of Accounts opening balance (debit
//     positive) and the journal is reversed on its own date.
//
// Openings now show, unbalanced, as the "Difference in Opening Balances".

const m = (value: unknown) => {
  const parsed = Number((value as any)?.$numberDecimal ?? value ?? 0);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : 0;
};
export const PARTY_OPENING_SOURCES = new Set(["Customer Opening Balance", "Vendor Opening Balance"]);

export type OpeningData = {
  accounts: any[];
  entries: any[];
  lines: any[];
  receivables: any[];
  payables: any[];
  partyEntries: any[];
  bankCash: any[];
};
export type OpeningConversion = {
  journalId: number;
  reference: string;
  date: string;
  kind: "party" | "bank_cash";
  description: string;
  lines: { accountId: number; debit: number; credit: number; memo: string; metadata: any }[];
  unlink: { collection: "accounts_receivable" | "accounts_payable" | "party_ledger_entries" | "bank_cash_transactions"; id: number }[];
  coaOpening?: { accountId: number; accountCode: string; delta: number };
};
export type OpeningPlan = {
  conversions: OpeningConversion[];
  coaChanges: { accountId: number; accountCode: string; accountName: string; before: number; after: number }[];
  warnings: string[];
  // Net (debit - credit, opening included) each account should change by.
  expectedChange: Record<string, number>;
};

export function planOpeningConversion(data: OpeningData): OpeningPlan {
  const warnings: string[] = [];
  const conversions: OpeningConversion[] = [];
  const live = (entry: any) => entry && String(entry.status || "Posted").toLowerCase() === "posted" && !entry.reversedByEntryId && !entry.reversalOfEntryId;
  const entryById = new Map(data.entries.map((entry) => [Number(entry.id), entry]));
  const linesOf = (id: number) => data.lines.filter((line) => Number(line.journalEntryId) === id);
  const accountById = new Map(data.accounts.map((account) => [Number(account.id), account]));

  for (const entry of data.entries) {
    if (!PARTY_OPENING_SOURCES.has(String(entry.sourceType || "")) || !live(entry)) continue;
    const id = Number(entry.id);
    const unlink: OpeningConversion["unlink"] = [
      ...data.receivables.filter((row) => Number(row.journalEntryId) === id).map((row) => ({ collection: "accounts_receivable" as const, id: Number(row.id) })),
      ...data.payables.filter((row) => Number(row.journalEntryId) === id).map((row) => ({ collection: "accounts_payable" as const, id: Number(row.id) })),
      ...data.partyEntries.filter((row) => Number(row.journalEntryId) === id).map((row) => ({ collection: "party_ledger_entries" as const, id: Number(row.id) })),
    ];
    if (!unlink.length) warnings.push(`Opening journal ${entry.reference} (#${id}) has no opening due or advance linked to it; it is reversed anyway.`);
    conversions.push(conversion(entry, linesOf(id), "party", unlink));
  }

  const coaDelta = new Map<number, number>();
  for (const row of data.bankCash) {
    if (row.transactionTypeName !== "Opening Balance" || row.approvalStatus !== "Approved") continue;
    const entry = entryById.get(Number(row.journalEntryId));
    if (!live(entry)) continue;
    const lines = linesOf(Number(entry.id));
    const bankLines = lines.filter((line) => Number(line.accountId) === Number(row.bankCashAccountId));
    if (!bankLines.length) {
      warnings.push(`Bank & Cash opening #${row.id} (${entry.reference}): its journal has no line on the bank/cash account; skipped.`);
      continue;
    }
    const delta = m(bankLines.reduce((sum, line) => sum + m(line.debit) - m(line.credit), 0));
    const account = accountById.get(Number(row.bankCashAccountId));
    coaDelta.set(Number(row.bankCashAccountId), m((coaDelta.get(Number(row.bankCashAccountId)) || 0) + delta));
    conversions.push({
      ...conversion(entry, lines, "bank_cash", [{ collection: "bank_cash_transactions", id: Number(row.id) }]),
      coaOpening: { accountId: Number(row.bankCashAccountId), accountCode: String(account?.accountCode || ""), delta },
    });
  }

  const expectedChange: Record<string, number> = {};
  for (const item of conversions)
    for (const line of item.lines) {
      // The reversal takes the original line out...
      const key = String(line.accountId);
      expectedChange[key] = m((expectedChange[key] || 0) - (m(line.credit) - m(line.debit)));
    }
  // ...and a bank/cash opening comes back as the account's own opening.
  for (const [accountId, delta] of coaDelta) expectedChange[String(accountId)] = m((expectedChange[String(accountId)] || 0) + delta);
  const coaChanges = [...coaDelta].map(([accountId, delta]) => {
    const account = accountById.get(accountId);
    return { accountId, accountCode: String(account?.accountCode || ""), accountName: String(account?.accountName || ""), before: m(account?.openingBalance), after: m(m(account?.openingBalance) + delta) };
  });
  return { conversions, coaChanges, warnings, expectedChange };
}

// The reversal mirrors every line (debit <-> credit), dated as the original.
function conversion(entry: any, lines: any[], kind: OpeningConversion["kind"], unlink: OpeningConversion["unlink"]): OpeningConversion {
  return {
    journalId: Number(entry.id),
    reference: String(entry.reference || ""),
    date: String(entry.entryDate || "").slice(0, 10),
    kind,
    description: `Reversal of ${entry.description || entry.reference} (openings post no counter entry)`,
    lines: lines.map((line) => ({
      accountId: Number(line.accountId),
      debit: m(line.credit),
      credit: m(line.debit),
      memo: String(line.memo || ""),
      metadata: { ...(line.metadata || {}), reversal: true },
    })),
    unlink,
  };
}

// Net debit - credit per account including the opening balance.
export function accountPositions(accounts: any[], lines: any[]) {
  const net: Record<string, number> = {};
  for (const account of accounts) net[String(account.id)] = m(account.openingBalance);
  for (const line of lines) net[String(line.accountId)] = m((net[String(line.accountId)] || 0) + m(line.debit) - m(line.credit));
  return net;
}
export function verifyOpeningConversion(before: Record<string, number>, after: Record<string, number>, plan: OpeningPlan) {
  const problems: string[] = [];
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const change = m((after[id] || 0) - (before[id] || 0));
    const expected = m(plan.expectedChange[id] || 0);
    if (change !== expected) problems.push(`Account ${id} changed by ${change}, expected ${expected}`);
  }
  return problems;
}
