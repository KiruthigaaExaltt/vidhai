/**
 * Undoes a bulk-payment migration run: restores every journal, journal line
 * and payment record exactly as it was before the run, and deletes the bulk
 * payment records the run created.
 *
 *   pnpm --filter @workspace/scripts run production:bulk:rollback -- --run=<run id>           # dry run
 *   pnpm --filter @workspace/scripts run production:bulk:rollback -- --run=<run id> --apply   # restore
 *
 * Refuses when a bulk payment from the run has since been deleted/reversed
 * in the app (restoring would undo that later work); --force overrides.
 */
import { BACKUP_COLLECTION, RUNS_COLLECTION, finishRun, rawDb, restoreRun } from "./lib/migrationBackup";

const apply = process.argv.includes("--apply");
const force = process.argv.includes("--force");
const runId = process.argv.find((arg) => arg.startsWith("--run="))?.slice(6) || "";
if (!runId) throw new Error("Pass the run id: --run=<run id> (printed by the migration and stored in migration_runs)");

const database = rawDb();
const run = await database.collection(RUNS_COLLECTION).findOne({ runId });
if (!run) throw new Error(`Run ${runId} not found in ${RUNS_COLLECTION}`);
const backups = await database.collection(BACKUP_COLLECTION).countDocuments({ runId });
const bulks = await database.collection("bulk_payments").find({ migrationRunId: runId }).toArray();
const changedSince = bulks.filter((row: any) => row.status !== "Posted" || row.reversalJournalEntryId);
console.log(`${apply ? "APPLYING" : "DRY RUN (add --apply to restore)"} · run ${runId} (${run.status}, started ${run.startedAt?.toISOString?.() || run.startedAt})`);
console.log(`Backed-up documents to restore: ${backups}`);
console.log(`Bulk payment records to remove: ${bulks.length}${bulks.length ? ` (${bulks.map((row: any) => row.bulkNumber).join(", ")})` : ""}`);
if (changedSince.length) {
  console.log(`\nWARNING: deleted/reversed in the app since the run: ${changedSince.map((row: any) => row.bulkNumber).join(", ")}`);
  if (!force) {
    console.log("Rolling back would undo that later work. Reverse it differently, or pass --force.");
    process.exit(1);
  }
}
if (run.status === "rolled_back") console.log("Note: this run was already rolled back; restoring again is harmless.");
if (!apply) process.exit(0);
const result = await restoreRun(runId, [{ collection: "bulk_payments", filter: { migrationRunId: runId } }]);
await finishRun(runId, "rolled_back", { reason: "manual rollback", rolledBackAt: new Date(), ...result });
console.log(`Restored ${result.restored} document(s); removed ${result.removed} bulk payment record(s).`);
process.exit(0);
