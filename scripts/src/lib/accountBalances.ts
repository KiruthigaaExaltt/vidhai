// Stored Chart of Accounts balances. The API recalculates `currentBalance` on
// every Chart of Accounts load as opening balance + (debits - credits) of the
// account's journal lines; the receivable/payable (1100, 2100), 4100, 5100
// and GST accounts are instead derived from their documents, so they are
// reported but left to the API.
import { chartOfAccountsTable, db, eq, journalLinesTable } from "@workspace/db";
import { num } from "./migrationBackup";

export const DERIVED_CODES = new Set(["1100", "2100", "4100", "5100"]);
export const DERIVED_NAMES = new Set(["input cgst", "input sgst", "input igst", "output cgst", "output sgst", "output igst"]);
export const isDerived = (account: any) =>
  DERIVED_CODES.has(String(account.accountCode)) || DERIVED_NAMES.has(String(account.accountName || "").trim().toLowerCase());

export async function balanceDifferences(org: number) {
  const [accounts, lines] = await Promise.all([
    db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, org)),
    db.select().from(journalLinesTable).where(eq(journalLinesTable.organizationId, org)),
  ]);
  const net = new Map<string, number>();
  for (const line of lines as any[]) net.set(String(line.accountId), num((net.get(String(line.accountId)) || 0) + num(line.debit) - num(line.credit)));
  return (accounts as any[]).map((account) => {
    const stored = num(account.currentBalance);
    const expected = num(num(account.openingBalance) + (net.get(String(account.id)) || 0));
    return { id: Number(account.id), code: String(account.accountCode), name: String(account.accountName), stored, expected, derived: isDerived(account), differs: stored !== expected };
  });
}

// Writes the expected balance of every non-derived account that differs.
export async function recalculateBalances(org: number, write: boolean) {
  const rows = await balanceDifferences(org);
  const changes = rows.filter((row) => row.differs && !row.derived);
  if (write)
    for (const row of changes)
      await db.update(chartOfAccountsTable).set({ currentBalance: row.expected } as any).where(eq(chartOfAccountsTable.id, row.id));
  return { rows, changes };
}
