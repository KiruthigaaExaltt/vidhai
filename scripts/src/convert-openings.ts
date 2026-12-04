/**
 * Converts opening balances saved before the "no counter entry" rule:
 * customer/vendor openings and approved Bank & Cash "Opening Balance" entries
 * were posted against Capital (3000) (or Cash 1030). Openings now post no
 * counter entry (Tally style); what they leave unbalanced shows as the
 * "Difference in Opening Balances" in the Trial Balance and Balance Sheet.
 *
 *   pnpm --filter @workspace/scripts run production:openings:convert              # dry run
 *   pnpm --filter @workspace/scripts run production:openings:convert -- --apply   # back up, convert, verify
 *   pnpm --filter @workspace/scripts run production:openings:convert -- --rollback --run=<run id>
 *   ... -- --org=2
 *
 * Each old opening journal is reversed on its own date (the original stays,
 * marked reversed). Customer/vendor openings stay on the receivable/payable
 * as opening lines; a Bank & Cash opening's amount moves into the bank/cash
 * account's own Chart of Accounts opening (with its Dr/Cr side). The script
 * verifies that every account moved by exactly the planned amount (Capital
 * and Cash lose the openings; receivables, payables and bank accounts are
 * unchanged) and restores the backup on any difference.
 *
 * Run in a quiet window; changes here are not in the in-app audit log.
 */
import { writeFileSync } from "node:fs";
import {
  accountsPayableTable,
  accountsReceivableTable,
  bankCashTransactionsTable,
  chartOfAccountsTable,
  db,
  eq,
  journalEntriesTable,
  journalLinesTable,
  partyLedgerEntriesTable,
} from "@workspace/db";
import {
  accountPositions,
  planOpeningConversion,
  verifyOpeningConversion,
  type OpeningData,
} from "../../artifacts/api-server/src/lib/openingConversion";
import { BACKUP_COLLECTION, RUNS_COLLECTION, backupDocuments, finishRun, newRunId, rawDb, restoreRun, startRun } from "./lib/migrationBackup";
import { recalculateBalances } from "./lib/accountBalances";

const apply = process.argv.includes("--apply");
const option = (name: string) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) || "";
const org = Number(option("org") || 1);
if (!Number.isInteger(org) || org < 1) throw new Error("--org must be a positive whole number");
const created = (runId: string) => [
  { collection: "journal_entries", filter: { "metadata.migrationRunId": runId } },
  { collection: "journal_lines", filter: { "metadata.migrationRunId": runId } },
];

if (process.argv.includes("--rollback")) {
  const runId = option("run");
  const run = runId ? await rawDb().collection(RUNS_COLLECTION).findOne({ runId }) : null;
  if (!run || run.script !== "convert-openings") throw new Error("Pass an opening conversion run: --run=<run id>");
  const count = await rawDb().collection(BACKUP_COLLECTION).countDocuments({ runId });
  console.log(`${apply ? "APPLYING" : "DRY RUN (add --apply to restore)"} · run ${runId} (${run.status}) · ${count} document(s) to restore; the reversal journals it posted are removed.`);
  if (!apply) process.exit(0);
  const result = await restoreRun(runId, created(runId));
  await recalculateBalances(Number(run.org || org), true);
  await finishRun(runId, "rolled_back", { rolledBackAt: new Date(), ...result });
  console.log(`Restored ${result.restored} document(s); removed ${result.removed} reversal document(s).`);
  process.exit(0);
}

async function load(): Promise<OpeningData> {
  const [accounts, entries, lines, receivables, payables, partyEntries, bankCash] = await Promise.all([
    db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, org)),
    db.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, org)),
    db.select().from(journalLinesTable).where(eq(journalLinesTable.organizationId, org)),
    db.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.organizationId, org)),
    db.select().from(accountsPayableTable).where(eq(accountsPayableTable.organizationId, org)),
    db.select().from(partyLedgerEntriesTable).where(eq(partyLedgerEntriesTable.organizationId, org)),
    db.select().from(bankCashTransactionsTable).where(eq(bankCashTransactionsTable.organizationId, org)),
  ]);
  return { accounts, entries, lines, receivables, payables, partyEntries, bankCash } as OpeningData;
}

const data = await load();
const plan = planOpeningConversion(data);
const planFile = `openings-plan-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}.json`;
writeFileSync(planFile, JSON.stringify(plan, null, 2));
console.log(`${apply ? "APPLYING" : "DRY RUN (add --apply to convert)"} · org ${org} · plan written to ${planFile}`);
for (const warning of plan.warnings) console.log(`  warning: ${warning}`);
console.log(`\nOpening journals to reverse (on their own date): ${plan.conversions.length}`);
for (const item of plan.conversions)
  console.log(`  ${item.date}  ${item.reference}  (${item.kind === "party" ? "customer/vendor opening" : "bank & cash opening"})${item.coaOpening ? `  → ${item.coaOpening.accountCode} opening ${item.coaOpening.delta > 0 ? "Dr" : "Cr"} ${Math.abs(item.coaOpening.delta)}` : ""}`);
if (plan.coaChanges.length) {
  console.log("\nChart of Accounts openings (debit positive) before → after:");
  for (const row of plan.coaChanges) console.log(`  ${row.accountCode} ${row.accountName}: ${row.before} → ${row.after}`);
}
console.log("\nJournal-line movement expected (debit positive). Receivable 1100 / payable 2100 keep the");
console.log("customer/vendor openings as opening lines derived from the opening dues/advances, so their");
console.log("balances and the customer/vendor ledgers don't change; Capital (and Cash) lose the openings:");
const nameOf = (id: string) => data.accounts.find((account: any) => String(account.id) === id);
for (const [id, change] of Object.entries(plan.expectedChange)) if (change) console.log(`  ${nameOf(id)?.accountCode} ${nameOf(id)?.accountName}: ${change > 0 ? "+" : ""}${change}`);
if (!apply || !plan.conversions.length) process.exit(0);

const runId = newRunId("openings");
await startRun(runId, "convert-openings", { org, planFile, conversions: plan.conversions.length });
console.log(`\nRun id: ${runId}`);
const before = accountPositions(data.accounts, data.lines);
try {
  const journalIds = plan.conversions.map((item) => item.journalId);
  await backupDocuments(runId, "journal_entries", { organizationId: org, id: { $in: journalIds } }, "opening journal reversed");
  await backupDocuments(runId, "chart_of_accounts", { organizationId: org }, "openings / balances");
  for (const collection of ["accounts_receivable", "accounts_payable", "party_ledger_entries", "bank_cash_transactions"] as const) {
    const ids = plan.conversions.flatMap((item) => item.unlink.filter((row) => row.collection === collection).map((row) => row.id));
    if (ids.length) await backupDocuments(runId, collection, { organizationId: org, id: { $in: ids } }, "opening unlinked from its journal");
  }
  const tables = { accounts_receivable: accountsReceivableTable, accounts_payable: accountsPayableTable, party_ledger_entries: partyLedgerEntriesTable, bank_cash_transactions: bankCashTransactionsTable } as const;
  await db.transaction(async (tx: any) => {
    const accounts = await tx.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, org));
    for (const item of plan.conversions) {
      const total = item.lines.reduce((sum, line) => sum + line.debit, 0);
      const [reversal] = await tx.insert(journalEntriesTable).values({
        organizationId: org, entryDate: item.date, reference: `REV:${item.reference}`, description: item.description,
        totalDebit: total, totalCredit: total, status: "Posted", approvalStatus: "Approved", approvalLevel: 1, requiredApprovals: 1,
        approvedByUserIds: "[]", approvalRemarks: "", voucherType: "Journal", tallyVoucherType: "Journal",
        sourceType: item.kind === "party" ? "Opening Balance Reversal" : "Bank Cash Transaction Reversal",
        sourceId: data.entries.find((entry: any) => Number(entry.id) === item.journalId)?.sourceId,
        metadata: { migrationRunId: runId, reversalOfEntryId: item.journalId, originalReference: item.reference, originalDate: item.date, reversalReason: "Openings post no counter entry", paymentDate: item.date },
        reversalOfEntryId: item.journalId,
      }).returning();
      for (const line of item.lines) {
        const account = accounts.find((row: any) => Number(row.id) === line.accountId);
        await tx.insert(journalLinesTable).values({
          organizationId: org, journalEntryId: reversal.id, accountId: line.accountId, accountCode: account?.accountCode, accountName: account?.accountName,
          debit: line.debit, credit: line.credit, memo: line.memo, metadata: { ...line.metadata, migrationRunId: runId },
        });
      }
      await tx.update(journalEntriesTable).set({ reversedByEntryId: reversal.id } as any).where(eq(journalEntriesTable.id, item.journalId));
      // Party openings are unlinked from the reversed journal; a Bank & Cash
      // opening keeps its link (the reversal records the conversion).
      for (const row of item.unlink) {
        if (row.collection === "bank_cash_transactions") continue;
        const table: any = tables[row.collection];
        await tx.update(table).set({ journalEntryId: null }).where(eq(table.id, row.id));
      }
      if (item.coaOpening) {
        const account = accounts.find((row: any) => Number(row.id) === item.coaOpening!.accountId);
        const next = Math.round((Number(account.openingBalance || 0) + item.coaOpening.delta) * 100) / 100;
        account.openingBalance = next;
        await tx.update(chartOfAccountsTable).set({ openingBalance: next } as any).where(eq(chartOfAccountsTable.id, account.id));
      }
    }
  });
  await recalculateBalances(org, true);
  const after = await load();
  const problems = verifyOpeningConversion(before, accountPositions(after.accounts, after.lines), plan);
  if (problems.length) throw Object.assign(new Error("Verification failed"), { problems });
  await finishRun(runId, "completed", { verified: true });
  console.log(`Converted ${plan.conversions.length} opening(s); verification passed. Undo with: --rollback --run=${runId} --apply`);
} catch (error: any) {
  console.error(`\n${error.message}`);
  for (const problem of error.problems || []) console.error(`  - ${problem}`);
  const restored = await restoreRun(runId, created(runId));
  await finishRun(runId, "rolled_back", { reason: error.message, problems: error.problems || [], ...restored });
  console.error(`Restored ${restored.restored} document(s) from the backup.`);
  process.exit(1);
}
process.exit(0);
