// Backup / rollback helpers shared by the data-migration scripts.
// Every document a run changes or deletes is copied, exactly as stored, into
// `migration_backups` tagged with the run id before it is touched; rolling a
// run back puts those copies back and removes what the run created.
import { journalEntriesTable, modelFor } from "@workspace/db";

export const BACKUP_COLLECTION = "migration_backups";
export const RUNS_COLLECTION = "migration_runs";

// The native database handle of the connection @workspace/db opened (the
// scripts package may resolve its own copy of mongoose, so never use that).
export function rawDb() {
  const database = (modelFor(journalEntriesTable) as any).db?.db;
  if (!database) throw new Error("MongoDB is not connected");
  return database as { collection(name: string): any };
}

export function newRunId(prefix: string) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `${prefix}-${stamp}-${Math.random().toString(36).slice(2, 6)}`;
}

// Copies the current documents matching `filter` in `collection` into the
// backup collection (once per document per run).
export async function backupDocuments(runId: string, collection: string, filter: Record<string, unknown>, note = "") {
  const database = rawDb();
  const docs = await database.collection(collection).find(filter).toArray();
  let saved = 0;
  for (const doc of docs) {
    const exists = await database.collection(BACKUP_COLLECTION).findOne({ runId, collection, docId: doc._id });
    if (exists) continue;
    await database.collection(BACKUP_COLLECTION).insertOne({ runId, collection, docId: doc._id, doc, note, savedAt: new Date() });
    saved++;
  }
  return saved;
}

export async function startRun(runId: string, script: string, details: Record<string, unknown>) {
  await rawDb().collection(RUNS_COLLECTION).insertOne({ runId, script, status: "running", startedAt: new Date(), ...details });
}
export async function finishRun(runId: string, status: string, details: Record<string, unknown> = {}) {
  await rawDb().collection(RUNS_COLLECTION).updateOne({ runId }, { $set: { status, finishedAt: new Date(), ...details } });
}

// Restores every backed-up document of the run and deletes documents the run
// created (identified by `created` filters per collection).
export async function restoreRun(runId: string, created: { collection: string; filter: Record<string, unknown> }[]) {
  const database = rawDb();
  let removed = 0;
  for (const item of created) removed += (await database.collection(item.collection).deleteMany(item.filter)).deletedCount;
  const backups = await database.collection(BACKUP_COLLECTION).find({ runId }).toArray();
  for (const backup of backups)
    await database.collection(String(backup.collection)).replaceOne({ _id: backup.docId }, backup.doc, { upsert: true });
  return { restored: backups.length, removed };
}

export const num = (value: any) => {
  const parsed = Number(value?.$numberDecimal ?? value?.toString?.() ?? value ?? 0);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : 0;
};
