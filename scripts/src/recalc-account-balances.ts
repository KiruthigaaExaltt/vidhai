/**
 * Recalculates the stored Chart of Accounts balances from the journal lines
 * (opening balance + debits - credits), as the API does when it loads the
 * Chart of Accounts. Use it after editing journal lines in the Mongo shell.
 *
 *   pnpm --filter @workspace/scripts run production:balances:recalc               # dry run: list differences
 *   pnpm --filter @workspace/scripts run production:balances:recalc -- --apply    # back up, then write
 *   pnpm --filter @workspace/scripts run production:balances:recalc -- --rollback --run=<run id>
 *   ... -- --org=2
 *
 * Receivable/payable (1100, 2100), 4100, 5100 and GST accounts are derived
 * from documents by the API and are only reported.
 */
import { BACKUP_COLLECTION, RUNS_COLLECTION, backupDocuments, finishRun, newRunId, rawDb, restoreRun, startRun } from "./lib/migrationBackup";
import { recalculateBalances } from "./lib/accountBalances";

const apply = process.argv.includes("--apply");
const option = (name: string) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) || "";
const org = Number(option("org") || 1);
if (!Number.isInteger(org) || org < 1) throw new Error("--org must be a positive whole number");

if (process.argv.includes("--rollback")) {
  const runId = option("run");
  const run = runId ? await rawDb().collection(RUNS_COLLECTION).findOne({ runId }) : null;
  if (!run || run.script !== "recalc-account-balances") throw new Error("Pass a balance recalculation run: --run=<run id>");
  const count = await rawDb().collection(BACKUP_COLLECTION).countDocuments({ runId });
  console.log(`Restoring ${count} account(s) from run ${runId}.`);
  const result = await restoreRun(runId, []);
  await finishRun(runId, "rolled_back", { rolledBackAt: new Date(), ...result });
  process.exit(0);
}

const { rows, changes } = await recalculateBalances(org, false);
console.log(`${apply ? "APPLYING" : "DRY RUN (add --apply to write)"} · org ${org} · ${rows.length} account(s)`);
for (const row of rows.filter((item) => item.differs))
  console.log(`  ${row.code} ${row.name}: stored ${row.stored}, from lines ${row.expected}${row.derived ? "  (derived from documents: left to the API)" : ""}`);
if (!changes.length) console.log("Every non-derived balance already matches its journal lines.");
if (!apply || !changes.length) process.exit(0);
const runId = newRunId("balances");
await startRun(runId, "recalc-account-balances", { org, accounts: changes.length });
await backupDocuments(runId, "chart_of_accounts", { organizationId: org, id: { $in: changes.map((row) => row.id) } }, "balance recalculated");
await recalculateBalances(org, true);
await finishRun(runId, "completed");
console.log(`Updated ${changes.length} account(s). Run id ${runId} (undo: --rollback --run=${runId}).`);
process.exit(0);
