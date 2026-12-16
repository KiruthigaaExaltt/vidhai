import { db, batchesTable, stageLogsTable, eq, inArray, or } from "@workspace/db";

// The Mongo table types infer some columns loosely; read them as plain rows.
type Batch = Record<string, any>;
type StageLog = Record<string, any>;

export type AnnurStageInterval = {
  batchId: number;
  stage: string;
  start: Date;
  /** Start of the next stage; null while this is the batch's latest stage. */
  end: Date | null;
  chamberId: number | null;
};

const timeOf = (value: unknown) => new Date(value as any).getTime();

/** Older stage logs did not record the chamber; the batch still knows it. */
function fallbackChamberId(batch: Batch, stage: string): number | null {
  const id =
    stage === "PRE_WETTING"
      ? batch.preWettingChamberId
      : stage === "BULK_CHAMBER"
        ? batch.bulkChamberId
        : null;
  return id != null ? Number(id) : null;
}

/**
 * The time span of each stage of a batch. A stage lasts from its start until
 * the next stage starts, so the wait after completing a stage belongs to that
 * stage (the batch keeps its chamber while it waits). Quality Check is a quick
 * step, not a stage, and the COMPLETED marker ends the batch.
 */
export function annurStageIntervals(batch: Batch, logs: StageLog[]): AnnurStageInterval[] {
  const stages = logs
    .filter((log) => log.stage !== "QUALITY_CHECK")
    .sort((a, b) => timeOf(a.enteredAt) - timeOf(b.enteredAt));
  return stages.map((log, index) => ({
    batchId: Number(batch.id),
    stage: String(log.stage),
    start: new Date(log.enteredAt),
    end: stages[index + 1] ? new Date(stages[index + 1].enteredAt) : null,
    chamberId:
      log.chamberId != null ? Number(log.chamberId) : fallbackChamberId(batch, String(log.stage)),
  }));
}

export function intervalAt(intervals: AnnurStageInterval[], at: Date) {
  const t = at.getTime();
  return (
    intervals.find(
      (interval) =>
        interval.start.getTime() <= t && (interval.end == null || t < interval.end.getTime()),
    ) ?? null
  );
}

/**
 * Where a batch was at a given time, for a reading logged against the batch.
 * Returns an error when the time is before the batch started or after it was
 * dispatched, so a reading is never filed under the wrong period.
 */
export function annurBatchPlacementAt(batch: Batch, logs: StageLog[], at: Date) {
  const intervals = annurStageIntervals(batch, logs);
  const first = intervals[0];
  const fmt = (d: Date) => d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
  if (!first || at < first.start)
    return {
      error: `Reading date and time is before this batch started${first ? ` (${fmt(first.start)})` : ""}.`,
    } as const;
  const interval = intervalAt(intervals, at);
  if (!interval || interval.stage === "COMPLETED")
    return {
      error: `Reading date and time is after this batch was dispatched${interval ? ` (${fmt(interval.start)})` : ""}.`,
    } as const;
  return { interval } as const;
}

/**
 * The Annur batch that occupied a chamber at the given time, judged from the
 * batches' stage history rather than the chamber's current occupant.
 */
export async function annurBatchInChamberAt(chamberId: number, at: Date) {
  const chamberLogs = await db
    .select()
    .from(stageLogsTable)
    .where(eq(stageLogsTable.chamberId, chamberId));
  const legacyBatches = await db
    .select()
    .from(batchesTable)
    .where(
      or(
        eq(batchesTable.bulkChamberId, chamberId),
        eq(batchesTable.preWettingChamberId, chamberId),
      ),
    );
  const batchIds = [
    ...new Set([
      ...chamberLogs.map((log) => Number(log.batchId)),
      ...legacyBatches.map((batch) => Number(batch.id)),
    ]),
  ];
  if (!batchIds.length) return null;
  const [batches, logs] = await Promise.all([
    db.select().from(batchesTable).where(inArray(batchesTable.id, batchIds)),
    db.select().from(stageLogsTable).where(inArray(stageLogsTable.batchId, batchIds)),
  ]);
  for (const batch of batches) {
    const interval = intervalAt(
      annurStageIntervals(batch, logs.filter((log) => Number(log.batchId) === Number(batch.id))),
      at,
    );
    if (interval && interval.chamberId === chamberId && interval.stage !== "COMPLETED")
      return interval;
  }
  return null;
}
