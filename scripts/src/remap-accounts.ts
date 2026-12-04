/**
 * Re-maps posted journal lines to other Chart of Accounts accounts, in two
 * steps, using a CSV.
 *
 * Step 1: export the transactions (every journal line) with an empty
 * "New Account" column:
 *   pnpm --filter @workspace/scripts run production:remap -- export --out=remap.csv
 *     [--from=2026-04-01] [--to=2027-03-31] [--accounts=5200,5300] [--org=1]
 *
 * Fill "New Account" (an account code, or its exact name) only on the lines
 * to move; leave it empty elsewhere. Do not edit the other columns.
 *
 * Step 2: dry run (prints the diff and writes remap-plan-<time>.json):
 *   pnpm --filter @workspace/scripts run production:remap -- apply --in=remap.csv
 * then apply:
 *   pnpm --filter @workspace/scripts run production:remap -- apply --in=remap.csv --apply
 *
 * Applying backs up every journal line, Bank & Cash entry and account it
 * touches to `migration_backups` under a run id, moves the lines (and a
 * Bank & Cash entry's bank/counter account with its line), recalculates the
 * stored account balances, then verifies that the trial-balance totals, every
 * journal's totals and every line amount are unchanged and that each account
 * moved by exactly the planned amount. Any difference or error restores the
 * backup automatically.
 *
 * Undo a completed run:
 *   pnpm --filter @workspace/scripts run production:remap -- rollback --run=<run id> [--apply]
 *
 * See scripts/docs/account-remapping.md (rules, Mongo shell checks). Run in
 * a quiet window; changes made here are not in the in-app audit log (the
 * backup collection, migration_runs and the JSON plan are the record).
 */
import { readFileSync, writeFileSync } from "node:fs";
import {
  bankCashTransactionsTable,
  chartOfAccountsTable,
  db,
  eq,
  journalEntriesTable,
  journalLinesTable,
} from "@workspace/db";
import {
  parseCsv,
  planRemap,
  REMAP_COLUMNS,
  remapExportRows,
  remapSnapshot,
  toCsv,
  verifyRemap,
  type RemapData,
} from "../../artifacts/api-server/src/lib/accountRemap";
import { BACKUP_COLLECTION, RUNS_COLLECTION, backupDocuments, finishRun, newRunId, rawDb, restoreRun, startRun } from "./lib/migrationBackup";
import { recalculateBalances } from "./lib/accountBalances";

const args = process.argv.slice(2);
const command = args.find((arg) => !arg.startsWith("--")) || "";
const option = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) || "";
const apply = args.includes("--apply");
const org = Number(option("org") || 1);
if (!Number.isInteger(org) || org < 1) throw new Error("--org must be a positive whole number");

async function load(): Promise<RemapData> {
  const [accounts, entries, lines, bankCash] = await Promise.all([
    db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, org)),
    db.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, org)),
    db.select().from(journalLinesTable).where(eq(journalLinesTable.organizationId, org)),
    db.select().from(bankCashTransactionsTable).where(eq(bankCashTransactionsTable.organizationId, org)),
  ]);
  return { accounts, entries, lines, bankCash } as RemapData;
}

async function exportCsv() {
  const out = option("out") || `remap-${new Date().toISOString().slice(0, 10)}.csv`;
  const rows = remapExportRows(await load(), {
    dateFrom: option("from"),
    dateTo: option("to"),
    accountCodes: option("accounts").split(",").map((code) => code.trim()).filter(Boolean),
  });
  writeFileSync(out, "﻿" + toCsv(REMAP_COLUMNS, rows));
  console.log(`Wrote ${rows.length} line(s) to ${out}. Fill "New Account" on the lines to move, then run: apply --in=${out}`);
}

async function applyCsv() {
  const input = option("in");
  if (!input) throw new Error("Pass the filled CSV: --in=<file>");
  const data = await load();
  const plan = planRemap(parseCsv(readFileSync(input, "utf8")), data);
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const planFile = `remap-plan-${stamp}.json`;
  writeFileSync(planFile, JSON.stringify(plan, null, 2));
  console.log(`${apply ? "APPLYING" : "DRY RUN (add --apply to move the lines)"} · org ${org} · plan written to ${planFile}`);
  for (const warning of plan.warnings) console.log(`  warning: ${warning}`);
  if (plan.errors.length) {
    console.log(`\n${plan.errors.length} error(s); nothing will be moved:`);
    for (const error of plan.errors) console.log(`  - ${error}`);
    process.exit(1);
  }
  console.log(`\nLines to move: ${plan.moves.length}`);
  for (const move of plan.moves)
    console.log(`  line ${move.lineId}  ${move.date}  ${move.reference}  Dr ${move.debit} Cr ${move.credit}  ${move.from.code} ${move.from.name} → ${move.to.code} ${move.to.name}${move.bankCash ? `  (bank & cash #${move.bankCash.id} ${move.bankCash.field})` : ""}`);
  console.log("\nAccount movement (debit positive) before → after:");
  for (const row of plan.accountChanges) console.log(`  ${row.code} ${row.name}: ${row.before} → ${row.after} (${row.change > 0 ? "+" : ""}${row.change})`);
  if (!apply || !plan.moves.length) process.exit(0);

  const runId = newRunId("remap");
  await startRun(runId, "remap-accounts", { org, input, planFile, moves: plan.moves.length });
  console.log(`\nRun id: ${runId}`);
  const before = remapSnapshot(data.lines);
  try {
    const lineIds = plan.moves.map((move) => move.lineId);
    const bankIds = [...new Set(plan.moves.filter((move) => move.bankCash).map((move) => move.bankCash!.id))];
    await backupDocuments(runId, "journal_lines", { id: { $in: lineIds } }, "re-mapped line");
    if (bankIds.length) await backupDocuments(runId, "bank_cash_transactions", { organizationId: org, id: { $in: bankIds } }, "bank & cash account follows its line");
    await backupDocuments(runId, "chart_of_accounts", { organizationId: org }, "balances recalculated");
    await db.transaction(async (tx: any) => {
      for (const move of plan.moves) {
        await tx.update(journalLinesTable).set({ accountId: move.to.id, accountCode: move.to.code, accountName: move.to.name } as any).where(eq(journalLinesTable.id, move.lineId));
        if (move.bankCash) await tx.update(bankCashTransactionsTable).set({ [move.bankCash.field]: move.to.id } as any).where(eq(bankCashTransactionsTable.id, move.bankCash.id));
      }
    });
    await recalculateBalances(org, true);
    const linesAfter = await db.select().from(journalLinesTable).where(eq(journalLinesTable.organizationId, org));
    const problems = verifyRemap(before, remapSnapshot(linesAfter), plan, linesAfter as any[]);
    if (problems.length) throw Object.assign(new Error("Verification failed"), { problems });
    await finishRun(runId, "completed", { verified: true });
    console.log(`Moved ${plan.moves.length} line(s); verification passed. Undo with: rollback --run=${runId} --apply`);
  } catch (error: any) {
    console.error(`\n${error.message}`);
    for (const problem of error.problems || []) console.error(`  - ${problem}`);
    const restored = await restoreRun(runId, []);
    await finishRun(runId, "rolled_back", { reason: error.message, problems: error.problems || [], ...restored });
    console.error(`Restored ${restored.restored} document(s) from the backup.`);
    process.exit(1);
  }
}

async function rollback() {
  const runId = option("run");
  if (!runId) throw new Error("Pass the run id: --run=<run id>");
  const database = rawDb();
  const run = await database.collection(RUNS_COLLECTION).findOne({ runId });
  if (!run || run.script !== "remap-accounts") throw new Error(`Re-map run ${runId} not found in ${RUNS_COLLECTION}`);
  const backups = await database.collection(BACKUP_COLLECTION).countDocuments({ runId });
  console.log(`${apply ? "APPLYING" : "DRY RUN (add --apply to restore)"} · run ${runId} (${run.status}) · ${backups} document(s) to restore`);
  console.log("Restoring puts the lines back on their old accounts and restores the stored balances; balances are recalculated afterwards.");
  if (!apply) process.exit(0);
  const result = await restoreRun(runId, []);
  await recalculateBalances(Number(run.org || org), true);
  await finishRun(runId, "rolled_back", { reason: "manual rollback", rolledBackAt: new Date(), ...result });
  console.log(`Restored ${result.restored} document(s).`);
}

if (command === "export") await exportCsv();
else if (command === "apply") await applyCsv();
else if (command === "rollback") await rollback();
else {
  console.log("Usage: remap-accounts export --out=<file> | apply --in=<file> [--apply] | rollback --run=<id> [--apply]   (all take --org=<id>)");
  process.exit(1);
}
process.exit(0);
