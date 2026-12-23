import { Router } from "express";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  db,
  batchesTable,
  locationsTable,
  usersTable,
  batchMaterialsTable,
  stageLogsTable,
  materialsTable,
  chambersTable,
  inventoryTable,
  inventoryLocationsTable,
  inventoryAdjustmentsTable,
  labSpawnOutputTable,
  annurDispatchInventoryPostingsTable,
  growBagInventorySourcesTable,
  spawnEntriesTable,
  spawnVaultTransactionsTable,
  annurSpawnUsagesTable,
  chamberReadingsTable,
} from "@workspace/db";
import { eq, and, desc, ilike, gte, inArray, isNull, modelFor } from "@workspace/db";
import { paginateQuery, paginatedResponse, wantsPage } from "../lib/pagination";
import { annurBatchPlacementAt, annurStageIntervals, intervalAt } from "../lib/annurReadings";
import {
  annurDispatchPostingKey,
  isAvailableChamber,
  validateProducedBags,
} from "../lib/annurProduction";
import { growBagProducedSourceKey } from "../lib/growBagVault";
import { resolveUploadPath } from "../lib/uploadStorage";
import { chronologyError, resolveProductionDateTime } from "../lib/productionDateTime";
import { consumeAnnurBatchMaterials, consumeAnnurMaterialIncreases } from "../lib/annurInventoryConsumption";

const router = Router();
const ANNUR_STAGES = [
  "PRE_WETTING",
  "T1",
  "T2",
  "T3",
  "T4",
  "BULK_CHAMBER",
  "QUALITY_CHECK",
  "SPAWN_MIXING",
  "DISPATCH",
  "COMPLETED",
];
const REQUIRED_CHAMBER_TYPE: Record<string, string> = {
  T1: "bunker_1",
  T2: "bunker_2",
  T3: "bunker_3",
  T4: "bunker_4",
  BULK_CHAMBER: "bulk",
};

const ANNUR_VERIFICATION_FOLDER = [
  "production",
  "annur",
  "stage-verification",
] as const;

async function saveAnnurVerificationImage(value: unknown): Promise<string> {
  if (typeof value !== "string")
    throw new Error("Verification photo is invalid");
  if (value.startsWith("/api/batches/files/verification/")) return value;
  const match = value.match(
    /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\r\n]+)$/s,
  );
  if (!match) throw new Error("Verification photo must be JPG, PNG or WEBP");
  const buffer = Buffer.from(match[2].replace(/\s/g, ""), "base64");
  if (!buffer.length) throw new Error("Verification photo data is malformed");
  if (buffer.length > 5 * 1024 * 1024)
    throw new Error("Each verification photo must not exceed 5 MB");
  const extension =
    match[1] === "png" ? "png" : match[1] === "webp" ? "webp" : "jpg";
  const directory = resolveUploadPath(...ANNUR_VERIFICATION_FOLDER);
  await mkdir(directory, { recursive: true });
  const fileName = `${Date.now()}-${randomUUID()}.${extension}`;
  await writeFile(path.join(directory, fileName), buffer);
  return `/api/batches/files/verification/${fileName}`;
}

function requireAuth(req: any, res: any, next: any) {
  if (!(req.session as any)?.userId)
    return res.status(401).json({ error: "Not authenticated" });
  next();
}

function formatBatch(b: any, locationCode: string, createdByName: string) {
  const codeDate = String(b.batchCode).match(/^[^-]+-(\d{2})(\d{2})(\d{2})-/);
  const fallbackStartedAt = codeDate
    ? `20${codeDate[1]}-${codeDate[2]}-${codeDate[3]}`
    : b.createdAt;
  return {
    id: b.id,
    batchCode: b.batchCode,
    locationId: b.locationId,
    locationCode,
    currentStage: b.currentStage,
    status: b.status,
    nitrogenContent:
      b.nitrogenContent != null ? Number(b.nitrogenContent) : null,
    targetBags: b.targetBags,
    actualBags: b.actualBags,
    preWettingChamberId: b.preWettingChamberId,
    turnChamberId: b.turnChamberId,
    currentChamberId: b.currentChamberId,
    bulkChamberId: b.bulkChamberId,
    spawnEntryId: b.spawnEntryId,
    spawnBatchRef: b.spawnBatchRef,
    spawnBatchType: b.spawnBatchType,
    dispatchLocationId: b.dispatchLocationId,
    notes: b.notes,
    createdAt: b.createdAt,
    createdByName,
    stageEnteredAt: b.stageEnteredAt,
    // Set while the batch waits for the next stage to be started manually.
    stageCompletedAt: b.stageCompletedAt ?? null,
    waitingForStage:
      b.status === "active" && b.stageCompletedAt
        ? nextAnnurStage(b.currentStage)
        : null,
    qcCompletedAt: b.qcCompletedAt ?? null,
    qcDue:
      b.status === "active" &&
      b.currentStage === "BULK_CHAMBER" &&
      !!b.stageCompletedAt &&
      !b.qcCompletedAt,
    startedAt: b.initializedAt ?? fallbackStartedAt,
    completedAt: b.status === "dispatched" ? b.stageEnteredAt : null,
    alertLevel: b.alertLevel,
  };
}

// ── Batch list ────────────────────────────────────────────────────────────────
router.get("/", async (req, res) => {
  const { locationId, stage, status, search, from, to, progress } =
    req.query as Record<string, string | undefined>;

  // Filter, sort and page in MongoDB rather than loading every batch.
  const filter: Record<string, any> = {};
  if (locationId) filter.locationId = Number(locationId);
  if (stage) filter.currentStage = stage;
  if (status) filter.status = status;
  if (search?.trim())
    filter.batchCode = { $regex: escapeRegex(search.trim().slice(0, 100)), $options: "i" };
  const createdAt: Record<string, Date> = {};
  if (from && !Number.isNaN(new Date(from).getTime())) createdAt.$gte = new Date(from);
  if (to && !Number.isNaN(new Date(`${to}T23:59:59.999`).getTime()))
    createdAt.$lte = new Date(`${to}T23:59:59.999`);
  if (Object.keys(createdAt).length) filter.createdAt = createdAt;
  // progress=waiting: stage completed, next stage not started yet.
  // progress=qc_due: Bulk Chamber completed and Quality Check not recorded.
  // progress=in_stage: a stage is running.
  if (progress === "waiting") Object.assign(filter, { status: "active", stageCompletedAt: { $ne: null } });
  if (progress === "qc_due")
    Object.assign(filter, {
      status: "active",
      currentStage: "BULK_CHAMBER",
      stageCompletedAt: { $ne: null },
      qcCompletedAt: null,
    });
  if (progress === "in_stage")
    Object.assign(filter, { status: "active", stageCompletedAt: null, currentStage: { $ne: "COMPLETED" } });

  const Model = modelFor(batchesTable);
  const paged = wantsPage(req.query);
  const pagination = paginateQuery(req.query);
  let query = Model.find(filter).sort({ createdAt: -1, id: -1 });
  if (paged) query = query.skip(pagination.skip).limit(pagination.limit);
  const [totalCount, docs] = await Promise.all([
    paged ? Model.countDocuments(filter) : Promise.resolve(0),
    query.lean({ getters: true }),
  ]);
  const batches = (docs as any[]).map(({ _id, __v, ...batch }) => batch);

  const locationIds = [...new Set(batches.map((b) => Number(b.locationId)))];
  const userIds = [
    ...new Set(batches.map((b) => Number(b.createdByUserId)).filter(Boolean)),
  ];
  const [locations, users] = await Promise.all([
    locationIds.length
      ? db.select().from(locationsTable).where(inArray(locationsTable.id, locationIds))
      : Promise.resolve([]),
    userIds.length
      ? db.select().from(usersTable).where(inArray(usersTable.id, userIds))
      : Promise.resolve([]),
  ]);
  const locationCodes = new Map(locations.map((l: any) => [Number(l.id), l.code]));
  const userNames = new Map(users.map((u: any) => [Number(u.id), u.displayName]));
  const formatted = batches
    // Matches the former inner join: a batch without a location is not listed.
    .filter((b) => locationCodes.has(Number(b.locationId)))
    .map((b) =>
      formatBatch(
        b,
        locationCodes.get(Number(b.locationId)) ?? "",
        userNames.get(Number(b.createdByUserId)) ?? "System",
      ),
    );
  // Keep the unpaginated contract for small lookup consumers that do not request paging.
  if (!paged) return res.json(formatted);
  return res.json(paginatedResponse(formatted, totalCount, pagination));
});

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ── Create batch ──────────────────────────────────────────────────────────────
router.post("/", async (req, res) => {
  const { locationId, preWettingChamberId, targetBags, notes, formulation } =
    req.body as {
      locationId: number;
      preWettingChamberId: number;
      targetBags?: number | null;
      notes?: string | null;
      batchDate?: string;
      formulation?: Array<{
        materialId?: number;
        name: string;
        wetWeightKg: number;
        moisturePercent: number;
        nitrogenPercent: number;
      }>;
    };
  const userId = (req.session as any)?.userId ?? null;

  if (!Array.isArray(formulation) || formulation.length === 0) {
    return res.status(400).json({ error: "Initial formulation is required" });
  }
  const [loc] = await db
    .select()
    .from(locationsTable)
    .where(eq(locationsTable.id, locationId))
    .limit(1);
  if (!loc) return res.status(400).json({ error: "Location not found" });
  const [preWettingChamber] = await db
    .select()
    .from(chambersTable)
    .where(eq(chambersTable.id, Number(preWettingChamberId)))
    .limit(1);
  if (
    !preWettingChamber ||
    preWettingChamber.chamberType !== "pre_wetting" ||
    preWettingChamber.locationId !== locationId
  )
    return res.status(400).json({
      error: "Select a valid Pre-Wetting chamber for the Annur location",
    });
  if (
    preWettingChamber.status !== "idle" ||
    preWettingChamber.currentBatchId != null
  )
    return res.status(409).json({
      error: "The selected Pre-Wetting chamber is no longer available",
    });

  const selectedDate = String((req.body as any).batchDate || new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date()));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(selectedDate))
    return res.status(400).json({ error: "Batch date is required" });
  const stageStartedAt = resolveProductionDateTime((req.body as any).batchStartedAt);
  if (!stageStartedAt)
    return res.status(400).json({ error: "Batch initialization date and time is invalid" });
  if (Number.isNaN(stageStartedAt.getTime()))
    return res.status(400).json({ error: "Invalid batch date" });
  const codePrefix = `${loc.code}-`;
  const existingBatches = await db.select().from(batchesTable);
  const highestSequence = existingBatches.reduce((highest, existingBatch) => {
    const existingCode = String(existingBatch.batchCode ?? "");
    if (!existingCode.startsWith(codePrefix)) return highest;
    const sequence = Number(existingCode.slice(codePrefix.length));
    return Number.isInteger(sequence) && sequence > highest
      ? sequence
      : highest;
  }, 0);
  const seq = String(highestSequence + 1).padStart(3, "0");
  const batchCode = `${codePrefix}${seq}`;

  try {
    const batch = await db.transaction(async (tx) => {
      const [createdBatch] = await tx
        .insert(batchesTable)
        .values({
          batchCode,
          locationId,
          currentStage: "PRE_WETTING",
          status: "active",
          targetBags: targetBags ?? null,
          preWettingChamberId: preWettingChamber.id,
          currentChamberId: preWettingChamber.id,
          notes: notes ?? null,
          createdByUserId: userId,
          stageEnteredAt: stageStartedAt,
          initializedAt: stageStartedAt,
          createdAt: stageStartedAt,
        })
        .returning();

      const [reservedChamber] = await tx
        .update(chambersTable)
        .set({ currentBatchId: createdBatch.id, status: "active" })
        .where(
          and(
            eq(chambersTable.id, preWettingChamber.id),
            eq(chambersTable.status, "idle"),
          ),
        )
        .returning();
      if (
        !reservedChamber ||
        reservedChamber.currentBatchId !== createdBatch.id
      )
        throw new Error(
          "The selected Pre-Wetting chamber is no longer available",
        );

      for (const row of formulation) {
        if (
          !row.name?.trim() ||
          !Number.isFinite(Number(row.wetWeightKg)) ||
          Number(row.wetWeightKg) <= 0
        ) {
          throw new Error(
            `Invalid formulation row: ${row.name || "Unnamed material"}`,
          );
        }
        let [material] = await tx
          .select()
          .from(materialsTable)
          .where(ilike(materialsTable.name, row.name.trim()))
          .limit(1);
        if (!material) {
          [material] = await tx
            .insert(materialsTable)
            .values({
              name: row.name.trim(),
              unit: "kg",
              category: "raw_material",
              itemType: "Raw Material",
              itemIdentifier: `VLT-RM-ANNUR-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
              defaultMoisturePercent: String(row.moisturePercent ?? 0),
              defaultNitrogenPercent: String(row.nitrogenPercent ?? 0),
            })
            .returning();
        }
        await tx.insert(batchMaterialsTable).values({
          batchId: createdBatch.id,
          materialId: material.id,
          wetWeightKg: String(row.wetWeightKg),
          moisturePercent: String(row.moisturePercent ?? 0),
          nitrogenPercent: String(row.nitrogenPercent ?? 0),
        });
      }

      await consumeAnnurBatchMaterials(tx, {
        batchType: "ANNUR",
        batchId: createdBatch.id,
        batchReference: createdBatch.batchCode,
        materials: formulation.map((row) => ({ name: row.name, materialId: row.materialId, quantity: Number(row.wetWeightKg) })),
        userId,
      });

      await tx.insert(stageLogsTable).values({
        batchId: createdBatch.id,
        stage: "PRE_WETTING",
        enteredAt: stageStartedAt,
        enteredByUserId: userId,
        notes: "Batch created",
        chamberId: preWettingChamber.id,
        chamberNameSnapshot: preWettingChamber.name,
        chamberTypeSnapshot: preWettingChamber.chamberType,
      });
      return createdBatch;
    });

    await recalcBatchNitrogen(batch.id);
    const [user] = userId
      ? await db
          .select()
          .from(usersTable)
          .where(eq(usersTable.id, userId))
          .limit(1)
      : [null];
    return res
      .status(201)
      .json(formatBatch(batch, loc.code, user?.displayName ?? "System"));
  } catch (error: any) {
    return res.status(400).json({
      error: error?.message || "Failed to create batch and formulation",
    });
  }
});
router.get("/files/verification/:file", requireAuth, (req, res) => {
  const fileName = path.basename(req.params.file);
  const target = resolveUploadPath(...ANNUR_VERIFICATION_FOLDER, fileName);
  return res.sendFile(target, { dotfiles: "deny" });
});
// ── Get batch detail ──────────────────────────────────────────────────────────
router.get("/:id", async (req, res) => {
  const batchId = Number(req.params.id);

  const [row] = await db
    .select({
      batch: batchesTable,
      locationCode: locationsTable.code,
      createdByName: usersTable.displayName,
    })
    .from(batchesTable)
    .innerJoin(locationsTable, eq(batchesTable.locationId, locationsTable.id))
    .leftJoin(usersTable, eq(batchesTable.createdByUserId, usersTable.id))
    .where(eq(batchesTable.id, batchId))
    .limit(1);

  if (!row) return res.status(404).json({ error: "Batch not found" });

  const materials = await db
    .select({
      bm: batchMaterialsTable,
      materialName: materialsTable.name,
      unit: materialsTable.unit,
    })
    .from(batchMaterialsTable)
    .innerJoin(
      materialsTable,
      eq(batchMaterialsTable.materialId, materialsTable.id),
    )
    .where(eq(batchMaterialsTable.batchId, batchId));

  const stageLogs = await db
    .select({ sl: stageLogsTable, enteredByName: usersTable.displayName })
    .from(stageLogsTable)
    .leftJoin(usersTable, eq(stageLogsTable.enteredByUserId, usersTable.id))
    .where(eq(stageLogsTable.batchId, batchId))
    .orderBy(stageLogsTable.enteredAt);
  const [spawnUsage] = await db
    .select()
    .from(annurSpawnUsagesTable)
    .where(eq(annurSpawnUsagesTable.batchId, batchId))
    .limit(1);

  const environmentalReadings = await db
    .select({
      reading: chamberReadingsTable,
      chamberName: chambersTable.name,
      recordedByName: usersTable.displayName,
    })
    .from(chamberReadingsTable)
    .leftJoin(chambersTable, eq(chamberReadingsTable.chamberId, chambersTable.id))
    .leftJoin(usersTable, eq(chamberReadingsTable.recordedByUserId, usersTable.id))
    .where(eq(chamberReadingsTable.batchId, batchId))
    .orderBy(chamberReadingsTable.recordedAt);

  const formattedMaterials = materials.map(({ bm, materialName, unit }) => {
    const wet = Number(bm.wetWeightKg);
    const moisture = Number(bm.moisturePercent);
    const nitrogen = Number(bm.nitrogenPercent);
    const dry = wet * (1 - moisture / 100);
    return {
      id: bm.id,
      batchId: bm.batchId,
      materialId: bm.materialId,
      materialName,
      unit,
      wetWeightKg: wet,
      moisturePercent: moisture,
      nitrogenPercent: nitrogen,
      dryWeightKg: dry,
      n2Kg: dry * (nitrogen / 100),
    };
  });

  const formattedLogs = stageLogs.map(({ sl, enteredByName }) => ({
    id: sl.id,
    batchId: sl.batchId,
    stage: sl.stage,
    enteredAt: sl.enteredAt,
    exitedAt: sl.exitedAt,
    enteredByName: enteredByName ?? "System",
    notes: sl.notes,
    chamberId: sl.chamberId,
    chamberName: sl.chamberNameSnapshot,
    chamberType: sl.chamberTypeSnapshot,
    ...formatStageLogReadings(sl),
    verificationImages: sl.verificationImages
      ? JSON.parse(sl.verificationImages)
      : [],
  }));

  const stageIntervals = annurStageIntervals(
    row.batch,
    stageLogs.map(({ sl }) => sl),
  );
  return res.json({
    ...formatBatch(row.batch, row.locationCode, row.createdByName ?? "System"),
    materials: formattedMaterials,
    stageLogs: formattedLogs,
    environmentReadings: environmentalReadings.map(({ reading, chamberName, recordedByName }) => {
      const recordedAt = new Date(reading.recordedAt);
      // A reading belongs to the stage running at its time, including the
      // wait after that stage is completed (the same rule used when it was
      // filed). QC is a quick step, not a stage.
      const interval = intervalAt(stageIntervals, recordedAt);
      const stageLog = interval
        ? stageLogs.find(({ sl }) => sl.stage === interval.stage)?.sl
        : undefined;
      return {
        id: reading.id,
        chamberId: reading.chamberId ?? null,
        chamberName: chamberName ?? null,
        stage: interval?.stage ?? null,
        // Logged after the stage was completed, before the next one started.
        duringWait:
          !!stageLog?.exitedAt && recordedAt >= new Date(stageLog.exitedAt),
        temperatureCelsius: reading.temperatureCelsius != null ? Number(reading.temperatureCelsius) : null,
        nh3Ppm: reading.nh3Ppm != null ? Number(reading.nh3Ppm) : null,
        co2Percent: reading.co2Percent != null ? Number(reading.co2Percent) : null,
        moisturePercent: reading.humidity != null ? Number(reading.humidity) : null,
        notes: reading.notes,
        recordedAt: reading.recordedAt,
        recordedByName: recordedByName ?? "System",
      };
    }),
    spawnUsage: spawnUsage
      ? {
          ...spawnUsage,
          quantityUsedKg: Number(spawnUsage.quantityUsedKg),
          sources: [
            {
              spawnEntryId: spawnUsage.spawnEntryId,
              quantityUsedKg: Number(spawnUsage.quantityUsedKg),
              sourceTypeSnapshot: spawnUsage.sourceTypeSnapshot,
              sourceReferenceSnapshot: spawnUsage.sourceReferenceSnapshot,
              strainNameSnapshot: spawnUsage.strainNameSnapshot,
              supplierNameSnapshot: spawnUsage.supplierNameSnapshot,
              supplierLotSnapshot: spawnUsage.supplierLotSnapshot,
            },
            ...(spawnUsage.additionalSourcesJson
              ? JSON.parse(spawnUsage.additionalSourcesJson)
              : []),
          ],
        }
      : null,
  });
});

// ── Update batch metadata ─────────────────────────────────────────────────────
// Only descriptive fields can be edited here. Status, produced bags and spawn
// details change only through the stage actions, which post stock correctly.
const EDITABLE_BATCH_FIELDS = new Set(["notes", "targetBags"]);
router.patch("/:id", requireAuth, async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const rejected = Object.keys(body).filter((key) => !EDITABLE_BATCH_FIELDS.has(key));
  if (rejected.length)
    return res.status(400).json({
      error: `These fields cannot be edited directly: ${rejected.join(", ")}. Use the batch stage actions instead.`,
    });
  const updates: Record<string, unknown> = {};
  if (body.notes !== undefined)
    updates.notes = typeof body.notes === "string" && body.notes.trim() ? body.notes.trim() : null;
  if (body.targetBags !== undefined) {
    const target = body.targetBags === null || body.targetBags === "" ? null : Number(body.targetBags);
    if (target !== null && !(Number.isInteger(target) && target > 0))
      return res.status(400).json({ error: "Target bags must be a positive whole number" });
    updates.targetBags = target;
  }
  if (!Object.keys(updates).length)
    return res.status(400).json({ error: "Nothing to update" });

  const [batch] = await db
    .update(batchesTable)
    .set(updates)
    .where(eq(batchesTable.id, Number(req.params.id)))
    .returning();
  if (!batch) return res.status(404).json({ error: "Not found" });

  const [loc] = await db
    .select()
    .from(locationsTable)
    .where(eq(locationsTable.id, batch.locationId))
    .limit(1);
  const [user] = batch.createdByUserId
    ? await db
        .select()
        .from(usersTable)
        .where(eq(usersTable.id, batch.createdByUserId))
        .limit(1)
    : [null];

  return res.json(
    formatBatch(batch, loc?.code ?? "", user?.displayName ?? "System"),
  );
});

// ── Delete batch ──────────────────────────────────────────────────────────────
// Consumed stock is never given back: once consumed, always consumed. Spawn
// Vault transactions, material consumption and produced grow bags stay on
// record; only the batch and its own history are removed. When anything was
// consumed or produced, the caller must confirm with ?confirm=consumed.
async function batchDeletionImpact(batch: typeof batchesTable.$inferSelect) {
  const batchId = Number(batch.id);
  const [materials, [spawnUsage]] = await Promise.all([
    db
      .select({ bm: batchMaterialsTable, materialName: materialsTable.name, unit: materialsTable.unit })
      .from(batchMaterialsTable)
      .innerJoin(materialsTable, eq(batchMaterialsTable.materialId, materialsTable.id))
      .where(eq(batchMaterialsTable.batchId, batchId)),
    db
      .select()
      .from(annurSpawnUsagesTable)
      .where(eq(annurSpawnUsagesTable.batchId, batchId))
      .limit(1),
  ]);
  const spawnSources = spawnUsage
    ? [
        {
          sourceType: spawnUsage.sourceTypeSnapshot,
          reference:
            spawnUsage.sourceReferenceSnapshot || spawnUsage.supplierLotSnapshot || spawnUsage.strainNameSnapshot,
          quantityKg: Number(spawnUsage.quantityUsedKg),
        },
        ...(spawnUsage.additionalSourcesJson ? JSON.parse(spawnUsage.additionalSourcesJson) : []).map(
          (source: any) => ({
            sourceType: source.sourceTypeSnapshot,
            reference: source.sourceReferenceSnapshot || source.supplierLotSnapshot || source.strainNameSnapshot,
            quantityKg: Number(source.quantityUsedKg),
          }),
        ),
      ]
    : [];
  const consumedMaterials = materials.map(({ bm, materialName, unit }) => ({
    materialName,
    unit: unit ?? "kg",
    quantity: Number(bm.wetWeightKg),
  }));
  const producedBags = batch.status === "dispatched" ? Number(batch.actualBags ?? 0) : 0;
  return {
    batchCode: batch.batchCode,
    status: batch.status,
    spawnSources,
    spawnTotalKg: spawnSources.reduce((sum, source) => sum + source.quantityKg, 0),
    consumedMaterials,
    producedBags,
    requiresConfirmation:
      spawnSources.length > 0 || consumedMaterials.length > 0 || producedBags > 0,
  };
}

router.get("/:id/deletion-impact", requireAuth, async (req, res) => {
  const [batch] = await db
    .select()
    .from(batchesTable)
    .where(eq(batchesTable.id, Number(req.params.id)))
    .limit(1);
  if (!batch) return res.status(404).json({ error: "Batch not found" });
  return res.json(await batchDeletionImpact(batch));
});

router.delete("/:id", requireAuth, async (req, res) => {
  const batchId = Number(req.params.id);
  const [batch] = await db
    .select()
    .from(batchesTable)
    .where(eq(batchesTable.id, batchId))
    .limit(1);
  if (!batch) return res.status(404).json({ error: "Batch not found" });
  const impact = await batchDeletionImpact(batch);
  if (impact.requiresConfirmation && req.query.confirm !== "consumed")
    return res.status(409).json({
      error:
        "This batch has consumed stock. Confirm the deletion: consumed quantities are not returned to stock.",
      impact,
    });
  await db.transaction(async (tx) => {
    await tx
      .update(chambersTable)
      .set({ currentBatchId: null, status: "idle" })
      .where(eq(chambersTable.currentBatchId, batchId));
    // Materials, stage logs and readings cascade with the batch. Spawn usage,
    // vault transactions and inventory movements are kept as consumed.
    await tx.delete(batchMaterialsTable).where(eq(batchMaterialsTable.batchId, batchId));
    await tx.delete(stageLogsTable).where(eq(stageLogsTable.batchId, batchId));
    await tx.delete(batchesTable).where(eq(batchesTable.id, batchId));
  });
  return res.status(204).send();
});

// ── Assign an available Bulk chamber to a batch already in that stage ─────────
router.post("/:id/assign-chamber", requireAuth, async (req, res) => {
  const batchId = Number(req.params.id);
  const chamberId = Number(req.body.chamberId);
  const [batch] = await db
    .select()
    .from(batchesTable)
    .where(eq(batchesTable.id, batchId))
    .limit(1);
  if (!batch) return res.status(404).json({ error: "Batch not found" });
  if (batch.currentStage !== "BULK_CHAMBER")
    return res
      .status(400)
      .json({ error: "Batch is not in the Bulk Chamber stage" });
  const [chamber] = await db
    .select()
    .from(chambersTable)
    .where(eq(chambersTable.id, chamberId))
    .limit(1);
  if (
    !chamber ||
    chamber.chamberType !== "bulk" ||
    chamber.locationId !== batch.locationId
  )
    return res
      .status(400)
      .json({ error: "Select a valid Bulk chamber for this location" });
  if (chamber.status !== "idle" || chamber.currentBatchId !== null)
    return res
      .status(409)
      .json({ error: "The selected Bulk chamber is no longer available" });
  const existing = await db
    .select()
    .from(chambersTable)
    .where(eq(chambersTable.currentBatchId, batchId))
    .limit(1);
  if (existing.length)
    return res
      .status(409)
      .json({ error: "This batch already has a chamber assigned" });
  const [updated] = await db
    .update(chambersTable)
    .set({ currentBatchId: batchId, status: "active" })
    .where(
      and(eq(chambersTable.id, chamberId), eq(chambersTable.status, "idle")),
    )
    .returning();
  if (!updated)
    return res
      .status(409)
      .json({ error: "The selected Bulk chamber is no longer available" });
  await db
    .update(batchesTable)
    .set({ bulkChamberId: updated.id, currentChamberId: updated.id })
    .where(eq(batchesTable.id, batchId));
  // Record the chamber on the stage too, so readings logged in this chamber
  // are matched to this batch by date.
  await db
    .update(stageLogsTable)
    .set({
      chamberId: updated.id,
      chamberNameSnapshot: updated.name,
      chamberTypeSnapshot: updated.chamberType,
    })
    .where(
      and(
        eq(stageLogsTable.batchId, batchId),
        eq(stageLogsTable.stage, "BULK_CHAMBER"),
      ),
    );
  return res.json(updated);
});
// ── Stage flow ────────────────────────────────────────────────────────────────
// A stage is completed and the next one is started as two separate actions.
// Between them the batch is "waiting" (stageCompletedAt is set): it keeps its
// chamber so temperature readings can still be logged against it. Quality
// Check is a quick step recorded while waiting after Bulk Chamber; it has no
// start/completion dates of its own. The Spawn Vault source is chosen when
// Spawn Mixing is started, which is when the vendor delivers the spawn.

/** The stage a batch moves to after its current stage. QC is not a stage. */
function nextAnnurStage(currentStage: string): string | null {
  if (currentStage === "BULK_CHAMBER" || currentStage === "QUALITY_CHECK")
    return "SPAWN_MIXING";
  const index = ANNUR_STAGES.indexOf(currentStage);
  return index >= 0 ? (ANNUR_STAGES[index + 1] ?? null) : null;
}

const STALE_BATCH_ERROR =
  "This batch was just updated by someone else. Refresh the page and try again.";
// Allowance for clock differences between the device and the server.
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

function formatIstDateTime(value: Date | string) {
  return new Date(value).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
}

async function storeVerificationImages(value: unknown): Promise<string[]> {
  // Verification photos are optional. Preserve any supplied photos in history.
  const submitted = Array.isArray(value) ? value.filter(Boolean).slice(0, 2) : [];
  return Promise.all(submitted.map(saveAnnurVerificationImage));
}

async function respondWithBatch(
  res: any,
  batch: typeof batchesTable.$inferSelect,
  userId: number,
  extra: Record<string, unknown> = {},
) {
  const [loc] = await db
    .select()
    .from(locationsTable)
    .where(eq(locationsTable.id, batch.locationId))
    .limit(1);
  const [user] = await db
    .select()
    .from(usersTable)
    .where(eq(usersTable.id, userId))
    .limit(1);
  return res.json({
    ...formatBatch(batch, loc?.code ?? "", user?.displayName ?? "System"),
    ...extra,
  });
}

async function findQualityCheckLog(batchId: number) {
  const logs = await db
    .select()
    .from(stageLogsTable)
    .where(
      and(
        eq(stageLogsTable.batchId, batchId),
        eq(stageLogsTable.stage, "QUALITY_CHECK"),
      ),
    );
  return logs.find((log) => log.exitedAt != null) ?? logs[0] ?? null;
}

/**
 * The optional readings recorded with the Quality Check. Each value may be
 * left blank; an entered value must be a number inside its range.
 */
function parseQualityCheckReadings(body: Record<string, unknown>) {
  const values: Record<
    | "temperatureCelsius"
    | "nh3Ppm"
    | "co2Percent"
    | "moisturePercent"
    | "h2oPercent"
    | "ph"
    | "n2Percent"
    | "ashPercent",
    number | null
  > = {
    temperatureCelsius: null,
    nh3Ppm: null,
    co2Percent: null,
    moisturePercent: null,
    h2oPercent: null,
    ph: null,
    n2Percent: null,
    ashPercent: null,
  };
  for (const [field, label, min, max] of [
    ["temperatureCelsius", "Temperature", -50, 150],
    ["nh3Ppm", "NH3", 0, 100000],
    ["co2Percent", "CO2", 0, 100],
    ["moisturePercent", "Moisture", 0, 100],
  ] as const) {
    const value = body[field];
    if (value === "" || value === null || value === undefined) continue;
    const number = Number(value);
    if (!Number.isFinite(number))
      return { error: `${label} must be a valid number when entered` } as const;
    if (number < min || number > max)
      return { error: `${label} must be between ${min} and ${max}` } as const;
    values[field] = number;
  }
  // Compost analysis values: optional, any number (no range limits).
  for (const [field, label] of [
    ["h2oPercent", "H2O"],
    ["ph", "pH"],
    ["n2Percent", "N2"],
    ["ashPercent", "Ash"],
  ] as const) {
    const value = body[field];
    if (value === "" || value === null || value === undefined) continue;
    const number = Number(value);
    if (!Number.isFinite(number))
      return { error: `${label} must be a valid number when entered` } as const;
    values[field] = number;
  }
  return { values } as const;
}

const formatStageLogReadings = (sl: typeof stageLogsTable.$inferSelect) => ({
  nh3Ppm: sl.nh3Ppm != null ? Number(sl.nh3Ppm) : null,
  temperatureCelsius: sl.temperatureCelsius != null ? Number(sl.temperatureCelsius) : null,
  co2Percent: sl.co2Percent != null ? Number(sl.co2Percent) : null,
  moisturePercent: sl.moisturePercent != null ? Number(sl.moisturePercent) : null,
  h2oPercent: sl.h2oPercent != null ? Number(sl.h2oPercent) : null,
  ph: sl.ph != null ? Number(sl.ph) : null,
  n2Percent: sl.n2Percent != null ? Number(sl.n2Percent) : null,
  ashPercent: sl.ashPercent != null ? Number(sl.ashPercent) : null,
});

// ── Complete the current stage ────────────────────────────────────────────────
router.post("/:id/advance/complete", requireAuth, async (req, res) => {
  const batchId = Number(req.params.id);
  const { notes, verificationImages, producedBags, completedAt } = req.body;
  const userId = (req.session as any).userId;

  const [batch] = await db
    .select()
    .from(batchesTable)
    .where(eq(batchesTable.id, batchId))
    .limit(1);
  if (!batch) return res.status(404).json({ error: "Batch not found" });
  if (batch.status !== "active" || batch.currentStage === "COMPLETED")
    return res.status(409).json({ error: "This batch is no longer in production" });
  if (batch.stageCompletedAt)
    return res.status(409).json({
      error: "This stage is already completed. Start the next stage to continue.",
    });

  const exitedAt = resolveProductionDateTime(completedAt);
  if (!exitedAt)
    return res.status(400).json({ error: "Stage completion date and time is invalid" });
  // Any past or future date is allowed; it only has to follow the stage start.
  const dateError = chronologyError(
    exitedAt,
    batch.stageEnteredAt ?? batch.initializedAt,
    "Stage completion date and time",
  );
  if (dateError) return res.status(400).json({ error: dateError });

  const isDispatchCompletion = batch.currentStage === "DISPATCH";
  // Dispatch adds grow bags to stock, so it cannot be dated in the future.
  if (isDispatchCompletion && exitedAt.getTime() > Date.now() + FUTURE_TOLERANCE_MS)
    return res.status(400).json({
      error: "Dispatch cannot be recorded with a future date and time, because it adds grow bags to stock.",
    });
  const produced = isDispatchCompletion ? validateProducedBags(producedBags) : null;
  if (produced && !produced.ok)
    return res.status(400).json({ error: produced.error });
  // Batches created before QC became a step complete it as a stage; it takes
  // the same readings as the QC step.
  const qcReadings =
    batch.currentStage === "QUALITY_CHECK" ? parseQualityCheckReadings(req.body ?? {}) : null;
  if (qcReadings && "error" in qcReadings)
    return res.status(400).json({ error: qcReadings.error });

  let storedVerificationImages: string[];
  try {
    storedVerificationImages = await storeVerificationImages(verificationImages);
  } catch (error: any) {
    return res.status(400).json({
      error: error?.message || "Failed to store verification photos",
    });
  }

  let updated: typeof batchesTable.$inferSelect;
  try {
    updated = await db.transaction(async (tx) => {
      // Claim the batch first: only one request can complete this stage. A
      // concurrent request conflicts here and then finds nothing to claim.
      const [claimed] = await tx
        .update(batchesTable)
        .set({ stageCompletedAt: exitedAt })
        .where(
          and(
            eq(batchesTable.id, batchId),
            eq(batchesTable.status, "active"),
            eq(batchesTable.currentStage, batch.currentStage),
            isNull(batchesTable.stageCompletedAt),
          ),
        )
        .returning();
      if (!claimed) throw new Error(STALE_BATCH_ERROR);
      await tx
        .update(stageLogsTable)
        .set({
          exitedAt,
          completedByUserId: userId,
          notes: notes ?? null,
          ...(qcReadings?.values ?? {}),
          verificationImages: JSON.stringify(storedVerificationImages),
        })
        .where(
          and(
            eq(stageLogsTable.batchId, batchId),
            eq(stageLogsTable.stage, batch.currentStage),
          ),
        );

      if (!(isDispatchCompletion && produced?.ok)) return claimed;
      const batchUpdates: Record<string, unknown> = {};
      {
        // Dispatch is the last stage: the batch is finished, not waiting.
        await postAnnurDispatchInventory(tx, batch, produced.producedBags, exitedAt, userId);
        await tx
          .update(chambersTable)
          .set({ currentBatchId: null, status: "idle" })
          .where(eq(chambersTable.currentBatchId, batchId));
        await tx.insert(stageLogsTable).values({
          batchId,
          stage: "COMPLETED",
          enteredAt: exitedAt,
          enteredByUserId: userId,
        });
        Object.assign(batchUpdates, {
          currentStage: "COMPLETED",
          stageEnteredAt: exitedAt,
          stageCompletedAt: null,
          currentChamberId: null,
          status: "dispatched",
          actualBags: produced.producedBags,
        });
      }
      const [row] = await tx
        .update(batchesTable)
        .set(batchUpdates)
        .where(eq(batchesTable.id, batchId))
        .returning();
      return row;
    });
  } catch (error: any) {
    return res.status(409).json({ error: error?.message || "Unable to complete stage" });
  }
  return respondWithBatch(res, updated, userId, { completedStage: batch.currentStage });
});

// ── Quality Check: a quick step after Bulk Chamber (note, readings, photos) ───
router.post("/:id/advance/qc", requireAuth, async (req, res) => {
  const batchId = Number(req.params.id);
  const { notes, verificationImages } = req.body;
  const userId = (req.session as any).userId;
  const qcReadings = parseQualityCheckReadings(req.body ?? {});
  if ("error" in qcReadings) return res.status(400).json({ error: qcReadings.error });

  const [batch] = await db
    .select()
    .from(batchesTable)
    .where(eq(batchesTable.id, batchId))
    .limit(1);
  if (!batch) return res.status(404).json({ error: "Batch not found" });
  if (batch.currentStage !== "BULK_CHAMBER" || !batch.stageCompletedAt)
    return res.status(409).json({
      error: "Complete the Bulk Chamber stage before recording Quality Check",
    });
  if (await findQualityCheckLog(batchId))
    return res.status(409).json({ error: "Quality Check is already recorded for this batch" });

  let storedVerificationImages: string[];
  try {
    storedVerificationImages = await storeVerificationImages(verificationImages);
  } catch (error: any) {
    return res.status(400).json({
      error: error?.message || "Failed to store verification photos",
    });
  }
  // QC has no date of its own. It is placed inside the wait after Bulk
  // Chamber: now, or the Bulk Chamber completion if that is dated later.
  // Starting Spawn Mixing with an earlier date pulls it back (see /start).
  const bulkCompletedAt = new Date(batch.stageCompletedAt);
  const checkedAt = new Date(Math.max(Date.now(), bulkCompletedAt.getTime()));
  let updated: typeof batchesTable.$inferSelect;
  try {
    updated = await db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(batchesTable)
        .set({ qcCompletedAt: checkedAt })
        .where(
          and(
            eq(batchesTable.id, batchId),
            eq(batchesTable.currentStage, "BULK_CHAMBER"),
            eq(batchesTable.stageCompletedAt, bulkCompletedAt),
            isNull(batchesTable.qcCompletedAt),
          ),
        )
        .returning();
      if (!claimed) throw new Error(STALE_BATCH_ERROR);
      await tx.insert(stageLogsTable).values({
        batchId,
        stage: "QUALITY_CHECK",
        enteredAt: checkedAt,
        exitedAt: checkedAt,
        enteredByUserId: userId,
        completedByUserId: userId,
        notes: typeof notes === "string" && notes.trim() ? notes.trim() : null,
        ...qcReadings.values,
        verificationImages: JSON.stringify(storedVerificationImages),
      });
      return claimed;
    });
  } catch (error: any) {
    return res.status(409).json({ error: error?.message || "Unable to record Quality Check" });
  }
  return respondWithBatch(res, updated, userId, { completedStage: "QUALITY_CHECK" });
});

// ── Start the next stage (manual) ─────────────────────────────────────────────
router.post("/:id/advance/start", requireAuth, async (req, res) => {
  const batchId = Number(req.params.id);
  const {
    nextStage,
    chamberId,
    spawnBatchType,
    spawnEntryId,
    spawnQuantityUsed,
    spawnUsages,
    startedAt,
  } = req.body;
  const userId = (req.session as any).userId;

  const [batch] = await db
    .select()
    .from(batchesTable)
    .where(eq(batchesTable.id, batchId))
    .limit(1);
  if (!batch) return res.status(404).json({ error: "Batch not found" });
  if (batch.status !== "active")
    return res.status(409).json({ error: "This batch is no longer in production" });
  if (!batch.stageCompletedAt)
    return res.status(409).json({
      error: "Complete the current stage before starting the next one",
    });
  const expectedStage = nextAnnurStage(batch.currentStage);
  if (!expectedStage || expectedStage === "COMPLETED" || expectedStage !== nextStage)
    return res.status(409).json({
      error: `Expected next stage ${expectedStage ?? "none"}`,
    });

  const enteredAt = resolveProductionDateTime(startedAt);
  if (!enteredAt)
    return res.status(400).json({ error: "Stage start date and time is invalid" });
  if (enteredAt < new Date(batch.stageCompletedAt))
    return res.status(400).json({
      error: `Stage start date and time cannot be earlier than the previous stage completion (${formatIstDateTime(batch.stageCompletedAt)}).`,
    });

  const isSpawnMixing = nextStage === "SPAWN_MIXING";
  if (isSpawnMixing && !batch.qcCompletedAt && !(await findQualityCheckLog(batchId))?.exitedAt)
    return res.status(409).json({
      error: "Record the Quality Check before starting Spawn Mixing",
    });
  const requestedSpawnUsages: Array<{ spawnEntryId: number; quantityUsedKg: number }> =
    Array.isArray(spawnUsages)
      ? spawnUsages.map((usage: any) => ({
          spawnEntryId: Number(usage.spawnEntryId),
          quantityUsedKg: Number(usage.quantityUsedKg),
        }))
      : [{ spawnEntryId: Number(spawnEntryId), quantityUsedKg: Number(spawnQuantityUsed) }];
  if (
    isSpawnMixing &&
    (requestedSpawnUsages.length < 1 ||
      requestedSpawnUsages.length > 2 ||
      requestedSpawnUsages.some((usage) => !usage.spawnEntryId || !(usage.quantityUsedKg > 0)) ||
      new Set(requestedSpawnUsages.map((usage) => usage.spawnEntryId)).size !==
        requestedSpawnUsages.length)
  )
    return res.status(400).json({
      error: "Select valid, distinct Spawn Vault entries and enter a quantity for each",
    });

  let selectedChamber: typeof chambersTable.$inferSelect | undefined;
  const requiredChamberType = REQUIRED_CHAMBER_TYPE[nextStage];
  if (requiredChamberType) {
    const requestedChamberId = Number(chamberId);
    if (!requestedChamberId)
      return res.status(400).json({
        error: `A ${requiredChamberType.replace("_", " ")} chamber is required`,
      });
    [selectedChamber] = await db
      .select()
      .from(chambersTable)
      .where(eq(chambersTable.id, requestedChamberId))
      .limit(1);
    if (
      !selectedChamber ||
      selectedChamber.chamberType !== requiredChamberType ||
      selectedChamber.locationId !== batch.locationId
    )
      return res.status(400).json({
        error: `Select a valid ${requiredChamberType.replace("_", " ")} chamber for Annur`,
      });
    // Mongo records created before currentBatchId was populated may omit the field; null and undefined both mean unassigned.
    if (selectedChamber.status !== "idle" || selectedChamber.currentBatchId != null)
      return res.status(409).json({ error: "The selected chamber is no longer available" });
  }

  let updated: typeof batchesTable.$inferSelect;
  try {
    updated = await db.transaction(async (tx) => {
      // Claim the waiting batch first: only one request can start this stage.
      const [claimed] = await tx
        .update(batchesTable)
        .set({ stageCompletedAt: null })
        .where(
          and(
            eq(batchesTable.id, batchId),
            eq(batchesTable.status, "active"),
            eq(batchesTable.currentStage, batch.currentStage),
            eq(batchesTable.stageCompletedAt, new Date(batch.stageCompletedAt!)),
          ),
        )
        .returning();
      if (!claimed) throw new Error(STALE_BATCH_ERROR);
      if (isSpawnMixing) {
        await consumeSpawnForBatch(tx, batch, requestedSpawnUsages, userId);
        // Keep QC inside the wait: never after the Spawn Mixing start.
        await tx
          .update(stageLogsTable)
          .set({ enteredAt, exitedAt: enteredAt })
          .where(
            and(
              eq(stageLogsTable.batchId, batchId),
              eq(stageLogsTable.stage, "QUALITY_CHECK"),
              gte(stageLogsTable.enteredAt, enteredAt),
            ),
          );
      }
      // The batch leaves its previous chamber only when the next stage starts.
      await tx
        .update(chambersTable)
        .set({ currentBatchId: null, status: "idle" })
        .where(eq(chambersTable.currentBatchId, batchId));
      if (selectedChamber) {
        const [locked] = await tx
          .update(chambersTable)
          .set({ currentBatchId: batchId, status: "active" })
          .where(
            and(
              eq(chambersTable.id, selectedChamber.id),
              eq(chambersTable.status, "idle"),
            ),
          )
          .returning();
        if (!locked || locked.currentBatchId !== batchId)
          throw new Error("The selected chamber is no longer available");
      }
      await tx.insert(stageLogsTable).values({
        batchId,
        stage: nextStage,
        enteredAt,
        enteredByUserId: userId,
        chamberId: selectedChamber?.id ?? null,
        chamberNameSnapshot: selectedChamber?.name ?? null,
        chamberTypeSnapshot: selectedChamber?.chamberType ?? null,
      });
      const batchUpdates: Record<string, unknown> = {
        currentStage: nextStage,
        stageEnteredAt: enteredAt,
        stageCompletedAt: null,
        currentChamberId: selectedChamber?.id ?? null,
      };
      if (selectedChamber?.chamberType === "bulk")
        batchUpdates.bulkChamberId = selectedChamber.id;
      if (isSpawnMixing) {
        batchUpdates.spawnEntryId = requestedSpawnUsages[0].spawnEntryId;
        if (spawnBatchType) batchUpdates.spawnBatchType = String(spawnBatchType);
      }
      const [row] = await tx
        .update(batchesTable)
        .set(batchUpdates)
        .where(eq(batchesTable.id, batchId))
        .returning();
      return row;
    });
  } catch (error: any) {
    return res.status(409).json({ error: error?.message || "Unable to start stage" });
  }
  return respondWithBatch(res, updated, userId, { startedStage: nextStage });
});

// ── Log a reading against the batch ───────────────────────────────────────────
// Works with or without a chamber (e.g. while waiting between Spawn Mixing and
// Dispatch). The date may be any past or future time inside the batch's life;
// the reading is filed under the stage and chamber the batch had at that time.
router.post("/:id/readings", requireAuth, async (req, res) => {
  const batchId = Number(req.params.id);
  const userId = (req.session as any).userId;
  const { temperatureCelsius, nh3Ppm, co2Percent, humidity, notes, recordedAt } = req.body ?? {};

  const values: Record<string, number | null> = {};
  for (const [field, label, value] of [
    ["temperatureCelsius", "Temperature", temperatureCelsius],
    ["nh3Ppm", "NH3", nh3Ppm],
    ["co2Percent", "CO2", co2Percent],
    ["humidity", "Moisture", humidity],
  ] as const) {
    if (value === "" || value === null || value === undefined) {
      values[field] = null;
      continue;
    }
    if (!Number.isFinite(Number(value)))
      return res.status(400).json({ error: `${label} must be a valid number when entered` });
    values[field] = Number(value);
  }
  if (Object.values(values).every((value) => value === null))
    return res.status(400).json({ error: "Enter at least one reading value" });

  const readingTime = resolveProductionDateTime(recordedAt);
  if (!readingTime)
    return res.status(400).json({ error: "Reading date and time is invalid" });
  const [batch] = await db
    .select()
    .from(batchesTable)
    .where(eq(batchesTable.id, batchId))
    .limit(1);
  if (!batch) return res.status(404).json({ error: "Batch not found" });
  const logs = await db
    .select()
    .from(stageLogsTable)
    .where(eq(stageLogsTable.batchId, batchId));
  const placement = annurBatchPlacementAt(batch, logs, readingTime);
  if ("error" in placement) return res.status(400).json({ error: placement.error });
  const chamberId = placement.interval.chamberId;
  const [chamber] = chamberId
    ? await db.select().from(chambersTable).where(eq(chambersTable.id, chamberId)).limit(1)
    : [undefined];

  const [reading] = await db
    .insert(chamberReadingsTable)
    .values({
      organizationId: chamber?.organizationId ?? 1,
      chamberId: chamber?.id ?? null,
      batchId,
      ...values,
      notes: typeof notes === "string" && notes.trim() ? notes.trim() : null,
      recordedAt: readingTime,
      recordedByUserId: userId,
    })
    .returning();
  // Keep the chamber's "last reading" current, unless this one is back-dated.
  if (chamber && (!chamber.lastReadingAt || readingTime >= new Date(chamber.lastReadingAt))) {
    const updates: Record<string, unknown> = { lastReadingAt: readingTime };
    if (values.temperatureCelsius !== null) updates.lastTemperature = values.temperatureCelsius;
    if (values.nh3Ppm !== null) updates.lastNh3 = values.nh3Ppm;
    if (values.co2Percent !== null) updates.lastCo2 = values.co2Percent;
    if (values.humidity !== null) updates.lastMoisture = values.humidity;
    await db.update(chambersTable).set(updates).where(eq(chambersTable.id, chamber.id));
  }
  return res.status(201).json({
    ...reading,
    stage: placement.interval.stage,
    chamberName: chamber?.name ?? null,
  });
});

async function consumeSpawnForBatch(
  tx: any,
  batch: typeof batchesTable.$inferSelect,
  requestedSpawnUsages: Array<{ spawnEntryId: number; quantityUsedKg: number }>,
  userId: number,
) {
  const batchId = Number(batch.id);
  const [existingUsage] = await tx
    .select()
    .from(annurSpawnUsagesTable)
    .where(eq(annurSpawnUsagesTable.batchId, batchId))
    .limit(1);
  if (existingUsage) throw new Error("This batch has already recorded spawn usage");
  const consumedSources: any[] = [];
  for (const requestedUsage of requestedSpawnUsages) {
    const qty = requestedUsage.quantityUsedKg;
    const [entry] = await tx
      .update(spawnEntriesTable)
      .set({ status: "reserved" })
      .where(
        and(
          eq(spawnEntriesTable.id, requestedUsage.spawnEntryId),
          eq(spawnEntriesTable.status, "available"),
          gte(spawnEntriesTable.quantityKg, String(qty)),
        ),
      )
      .returning();
    if (!entry) throw new Error("Selected spawn stock is unavailable or has insufficient quantity");
    const available = Number(entry.quantityKg);
    const reserved = Number(entry.reservedQuantityKg || 0);
    if (available - reserved < qty)
      throw new Error(`Selected spawn stock has only ${Math.max(0, available - reserved)} kg free after Sales reservations`);
    const balance = available - qty;
    await tx
      .update(spawnEntriesTable)
      .set({ quantityKg: String(balance), status: balance === 0 ? "depleted" : "available" })
      .where(eq(spawnEntriesTable.id, entry.id));
    consumedSources.push({
      spawnEntryId: entry.id,
      quantityUsedKg: qty,
      sourceTypeSnapshot: entry.sourceType,
      sourceReferenceSnapshot: entry.sourceReference,
      strainNameSnapshot: entry.strainName,
      supplierNameSnapshot: entry.supplierName,
      supplierLotSnapshot: entry.supplierLot,
    });
    await tx.insert(spawnVaultTransactionsTable).values({
      transactionKey: `annur-consumption:${batchId}:initial:${entry.id}`,
      spawnEntryId: entry.id,
      transactionType: "ANNUR_CONSUMPTION",
      quantityInKg: "0",
      quantityOutKg: String(qty),
      balanceAfterKg: String(balance),
      referenceType: "ANNUR_BATCH",
      referenceId: batchId,
      reference: batch.batchCode,
      recordedByUserId: userId,
    });
  }
  if (consumedSources.length === 2) {
    const externalCount = consumedSources.filter(
      (source) => String(source.sourceTypeSnapshot).toUpperCase() === "EXTERNAL",
    ).length;
    if (externalCount !== 1)
      throw new Error("Both requires one Internal Lab source and one External Vendor source");
  }
  const primary = consumedSources[0];
  await tx.insert(annurSpawnUsagesTable).values({
    batchId,
    spawnEntryId: primary.spawnEntryId,
    quantityUsedKg: String(primary.quantityUsedKg),
    sourceTypeSnapshot: primary.sourceTypeSnapshot,
    sourceReferenceSnapshot: primary.sourceReferenceSnapshot,
    strainNameSnapshot: primary.strainNameSnapshot,
    supplierNameSnapshot: primary.supplierNameSnapshot,
    supplierLotSnapshot: primary.supplierLotSnapshot,
    additionalSourcesJson: JSON.stringify(consumedSources.slice(1)),
    recordedByUserId: userId,
    updatedByUserId: userId,
  });
}

async function postAnnurDispatchInventory(
  tx: any,
  batch: typeof batchesTable.$inferSelect,
  producedBags: number,
  exitedAt: Date,
  userId: number,
) {
  const batchId = Number(batch.id);
  const postingKey = annurDispatchPostingKey(batchId);
  const [existingPosting] = await tx
    .select()
    .from(annurDispatchInventoryPostingsTable)
    .where(eq(annurDispatchInventoryPostingsTable.postingKey, postingKey))
    .limit(1);
  if (existingPosting) throw new Error("Dispatch inventory was already posted");
  const [material] = await tx
    .select()
    .from(materialsTable)
    .where(eq(materialsTable.sku, "VLT-RM-GROW-BAG"))
    .limit(1);
  const [warehouse] = await tx
    .select()
    .from(inventoryLocationsTable)
    .where(eq(inventoryLocationsTable.systemCode, "ANNUR"))
    .limit(1);
  const [annurLocation] = await tx
    .select()
    .from(locationsTable)
    .where(eq(locationsTable.code, "A"))
    .limit(1);
  if (!material || !warehouse || !annurLocation)
    throw new Error("Annur Grow Bag inventory configuration is missing");
  let [stock] = await tx
    .select()
    .from(inventoryTable)
    .where(
      and(
        eq(inventoryTable.materialId, material.id),
        eq(inventoryTable.locationId, warehouse.id),
      ),
    )
    .limit(1);
  if (stock)
    [stock] = await tx
      .update(inventoryTable)
      .set({
        quantityOnHand: String(Number(stock.quantityOnHand) + producedBags),
        lastUpdated: exitedAt,
      })
      .where(eq(inventoryTable.id, stock.id))
      .returning();
  else
    [stock] = await tx
      .insert(inventoryTable)
      .values({
        materialId: material.id,
        locationId: warehouse.id,
        quantityOnHand: String(producedBags),
      })
      .returning();
  const [adjustment] = await tx
    .insert(inventoryAdjustmentsTable)
    .values({
      materialId: material.id,
      locationId: annurLocation.id,
      quantityDelta: String(producedBags),
      reason: "production",
      notes: `Annur Dispatch | Batch: ${batch.batchCode} (#${batchId}) | Produced Bags: ${producedBags}`,
      adjustedByUserId: userId,
    })
    .returning();
  await tx.insert(annurDispatchInventoryPostingsTable).values({
    postingKey,
    batchId,
    inventoryId: stock.id,
    inventoryAdjustmentId: adjustment.id,
    warehouseId: warehouse.id,
    producedBags,
  });
  const vaultSourceKey = growBagProducedSourceKey(batchId);
  const [existingVaultLot] = await tx
    .select()
    .from(growBagInventorySourcesTable)
    .where(eq(growBagInventorySourcesTable.sourceKey, vaultSourceKey))
    .limit(1);
  if (!existingVaultLot) {
    await tx.insert(growBagInventorySourcesTable).values({
      sourceKey: vaultSourceKey,
      sourceType: "produced",
      origin: "internal",
      annurBatchId: batchId,
      reference: batch.batchCode,
      materialId: material.id,
      warehouseId: warehouse.id,
      inventoryId: stock.id,
      inventoryAdjustmentId: adjustment.id,
      originalBags: producedBags,
      allocatedBags: 0,
      availableBags: producedBags,
      reservedBags: 0,
      stockDate: exitedAt.toISOString().slice(0, 10),
      notes: `Annur Dispatch | Batch: ${batch.batchCode}`,
      status: "available",
      createdByUserId: userId,
    });
  }
}

router.patch("/:id/spawn-usage", requireAuth, async (req, res) => {
  const batchId = Number(req.params.id);
  const userId = (req.session as any).userId;
  const newQuantity = Number(req.body.quantityUsedKg);
  // Which source to correct. Optional when the batch used a single source.
  const requestedEntryId =
    req.body.spawnEntryId != null && req.body.spawnEntryId !== ""
      ? Number(req.body.spawnEntryId)
      : null;
  if (!(newQuantity > 0))
    return res
      .status(400)
      .json({ error: "Quantity used must be greater than zero" });
  const [batch] = await db
    .select()
    .from(batchesTable)
    .where(eq(batchesTable.id, batchId))
    .limit(1);
  if (!batch) return res.status(404).json({ error: "Batch not found" });
  if (batch.status !== "active")
    return res.status(409).json({
      error: "Spawn usage cannot be corrected after the batch is dispatched",
    });
  try {
    const result = await db.transaction(async (tx) => {
      const [usage] = await tx
        .select()
        .from(annurSpawnUsagesTable)
        .where(eq(annurSpawnUsagesTable.batchId, batchId))
        .limit(1);
      if (!usage) throw new Error("This batch has no recorded spawn usage");
      const additionalSources: any[] = usage.additionalSourcesJson
        ? JSON.parse(usage.additionalSourcesJson)
        : [];
      if (requestedEntryId == null && additionalSources.length)
        throw new Error("Choose which spawn source to correct");
      const targetEntryId = requestedEntryId ?? Number(usage.spawnEntryId);
      const isPrimary = targetEntryId === Number(usage.spawnEntryId);
      const additionalIndex = additionalSources.findIndex(
        (source) => Number(source.spawnEntryId) === targetEntryId,
      );
      if (!isPrimary && additionalIndex < 0)
        throw new Error("That spawn source is not used by this batch");
      const oldQuantity = isPrimary
        ? Number(usage.quantityUsedKg)
        : Number(additionalSources[additionalIndex].quantityUsedKg);
      const difference = newQuantity - oldQuantity;
      if (difference === 0) return { ...usage, quantityUsedKg: Number(usage.quantityUsedKg) };
      const [currentEntry] = await tx
        .select()
        .from(spawnEntriesTable)
        .where(eq(spawnEntriesTable.id, targetEntryId))
        .limit(1);
      if (!currentEntry)
        throw new Error("The locked Spawn Vault source no longer exists");
      const [entry] = await tx
        .update(spawnEntriesTable)
        .set({ status: "reserved" })
        .where(
          and(
            eq(spawnEntriesTable.id, targetEntryId),
            eq(spawnEntriesTable.status, currentEntry.status),
            gte(spawnEntriesTable.quantityKg, String(Math.max(0, difference))),
          ),
        )
        .returning();
      if (!entry)
        throw new Error(
          `Available spawn quantity is only ${Number(currentEntry.quantityKg)} kg`,
        );
      const available = Number(entry.quantityKg);
      const reserved = Number(entry.reservedQuantityKg || 0);
      if (available - reserved < difference)
        throw new Error(
          `Available unreserved spawn quantity is only ${Math.max(0, available - reserved)} kg`,
        );
      const balance = available - difference;
      await tx
        .update(spawnEntriesTable)
        .set({
          quantityKg: String(balance),
          status: balance === 0 ? "depleted" : "available",
        })
        .where(eq(spawnEntriesTable.id, entry.id));
      if (!isPrimary) additionalSources[additionalIndex].quantityUsedKg = newQuantity;
      await tx
        .update(annurSpawnUsagesTable)
        .set({
          ...(isPrimary
            ? { quantityUsedKg: String(newQuantity) }
            : { additionalSourcesJson: JSON.stringify(additionalSources) }),
          updatedByUserId: userId,
          updatedAt: new Date(),
        })
        .where(eq(annurSpawnUsagesTable.id, usage.id));
      await tx.insert(spawnVaultTransactionsTable).values({
        transactionKey: `annur-consumption:${batchId}:adjust:${Date.now()}`,
        spawnEntryId: entry.id,
        transactionType: "ANNUR_CONSUMPTION_ADJUSTMENT",
        quantityInKg: String(difference < 0 ? -difference : 0),
        quantityOutKg: String(difference > 0 ? difference : 0),
        balanceAfterKg: String(balance),
        referenceType: "ANNUR_BATCH",
        referenceId: batchId,
        reference: batch.batchCode,
        recordedByUserId: userId,
        notes: `Spawn usage adjusted from ${oldQuantity} kg to ${newQuantity} kg`,
      });
      return {
        ...usage,
        spawnEntryId: targetEntryId,
        quantityUsedKg: newQuantity,
        availableQuantityKg: balance,
      };
    });
    return res.json(result);
  } catch (error: any) {
    return res
      .status(409)
      .json({ error: error?.message || "Unable to adjust spawn usage" });
  }
});

// ── Replace all materials (formulation save) ──────────────────────────────────
router.put("/:id/materials", requireAuth, async (req, res) => {
  const batchId = Number(req.params.id);
  const { rows } = req.body as {
    rows: Array<{
      materialId: number;
      wetWeightKg: number;
      moisturePercent: number;
      nitrogenPercent: number;
    }>;
  };

  if (!Array.isArray(rows))
    return res.status(400).json({ error: "rows array required" });

  await db.transaction(async (tx) => {
    const [batch] = await tx.select().from(batchesTable).where(eq(batchesTable.id, batchId)).limit(1);
    if (!batch) throw new Error("Batch not found");
    const masterRows = await tx.select().from(materialsTable);
    await consumeAnnurMaterialIncreases(tx, {
      batchType: "ANNUR",
      batchId,
      batchReference: batch.batchCode,
      materials: rows.map((row) => ({ name: masterRows.find((material) => Number(material.id) === Number(row.materialId))?.name || String(row.materialId), materialId: row.materialId, quantity: Number(row.wetWeightKg) })),
      userId: (req.session as any)?.userId ?? null,
      operationKey: `FORMULATION-UPDATE-${Date.now()}`,
    });
    await tx
      .delete(batchMaterialsTable)
      .where(eq(batchMaterialsTable.batchId, batchId));
    if (rows.length > 0) {
      await tx.insert(batchMaterialsTable).values(
        rows.map((r) => ({
          batchId,
          materialId: r.materialId,
          wetWeightKg: String(r.wetWeightKg),
          moisturePercent: String(r.moisturePercent),
          nitrogenPercent: String(r.nitrogenPercent),
        })),
      );
    }
  });

  await recalcBatchNitrogen(batchId);

  const saved = await db
    .select({
      bm: batchMaterialsTable,
      materialName: materialsTable.name,
      unit: materialsTable.unit,
    })
    .from(batchMaterialsTable)
    .innerJoin(
      materialsTable,
      eq(batchMaterialsTable.materialId, materialsTable.id),
    )
    .where(eq(batchMaterialsTable.batchId, batchId));

  return res.json(
    saved.map(({ bm, materialName, unit }) => {
      const wet = Number(bm.wetWeightKg);
      const moisture = Number(bm.moisturePercent);
      const nitrogen = Number(bm.nitrogenPercent);
      const dry = wet * (1 - moisture / 100);
      return {
        id: bm.id,
        batchId: bm.batchId,
        materialId: bm.materialId,
        materialName,
        unit,
        wetWeightKg: wet,
        moisturePercent: moisture,
        nitrogenPercent: nitrogen,
        dryWeightKg: dry,
        n2Kg: dry * (nitrogen / 100),
      };
    }),
  );
});
// ── Individual material routes ────────────────────────────────────────────────
router.get("/:id/materials", async (req, res) => {
  const batchId = Number(req.params.id);
  const materials = await db
    .select({
      bm: batchMaterialsTable,
      materialName: materialsTable.name,
      unit: materialsTable.unit,
    })
    .from(batchMaterialsTable)
    .innerJoin(
      materialsTable,
      eq(batchMaterialsTable.materialId, materialsTable.id),
    )
    .where(eq(batchMaterialsTable.batchId, batchId));

  res.json(
    materials.map(({ bm, materialName, unit }) => {
      const wet = Number(bm.wetWeightKg);
      const moisture = Number(bm.moisturePercent);
      const nitrogen = Number(bm.nitrogenPercent);
      const dry = wet * (1 - moisture / 100);
      return {
        id: bm.id,
        batchId: bm.batchId,
        materialId: bm.materialId,
        materialName,
        unit,
        wetWeightKg: wet,
        moisturePercent: moisture,
        nitrogenPercent: nitrogen,
        dryWeightKg: dry,
        n2Kg: dry * (nitrogen / 100),
      };
    }),
  );
});

router.post("/:id/materials", async (req, res) => {
  const batchId = Number(req.params.id);
  const { materialId, wetWeightKg, moisturePercent, nitrogenPercent } =
    req.body;

  let bm: any, mat: any;
  try {
    ({ bm, mat } = await db.transaction(async (tx) => {
      const [batch] = await tx.select().from(batchesTable).where(eq(batchesTable.id, batchId)).limit(1);
      const [material] = await tx.select().from(materialsTable).where(eq(materialsTable.id, materialId)).limit(1);
      if (!batch || !material) throw new Error("Batch or material not found");
      const [created] = await tx.insert(batchMaterialsTable).values({ batchId, materialId, wetWeightKg: String(wetWeightKg), moisturePercent: String(moisturePercent), nitrogenPercent: String(nitrogenPercent) }).returning();
      await consumeAnnurBatchMaterials(tx, { batchType: "ANNUR", batchId, batchReference: batch.batchCode, materials: [{ name: material.name, materialId: material.id, quantity: Number(wetWeightKg) }], userId: (req.session as any)?.userId ?? null, operationKey: `ADDED-${created.id}` });
      return { bm: created, mat: material };
    }));
  } catch (error: any) {
    return res.status(409).json({ error: error?.message || "Unable to add and consume material" });
  }
  await recalcBatchNitrogen(batchId);

  const wet = Number(bm.wetWeightKg);
  const moisture = Number(bm.moisturePercent);
  const nitrogen = Number(bm.nitrogenPercent);
  const dry = wet * (1 - moisture / 100);
  return res.status(201).json({
    id: bm.id,
    batchId: bm.batchId,
    materialId: bm.materialId,
    materialName: mat?.name ?? "",
    unit: mat?.unit ?? "kg",
    wetWeightKg: wet,
    moisturePercent: moisture,
    nitrogenPercent: nitrogen,
    dryWeightKg: dry,
    n2Kg: dry * (nitrogen / 100),
  });
});

router.patch("/:id/materials/:materialRowId", async (req, res) => {
  const batchId = Number(req.params.id);
  const materialRowId = Number(req.params.materialRowId);
  const { wetWeightKg, moisturePercent, nitrogenPercent } = req.body;

  const updates: Record<string, unknown> = {};
  if (wetWeightKg !== undefined) updates.wetWeightKg = String(wetWeightKg);
  if (moisturePercent !== undefined)
    updates.moisturePercent = String(moisturePercent);
  if (nitrogenPercent !== undefined)
    updates.nitrogenPercent = String(nitrogenPercent);

  const [bm] = await db
    .update(batchMaterialsTable)
    .set(updates)
    .where(eq(batchMaterialsTable.id, materialRowId))
    .returning();
  if (!bm) return res.status(404).json({ error: "Not found" });

  const [mat] = await db
    .select()
    .from(materialsTable)
    .where(eq(materialsTable.id, bm.materialId))
    .limit(1);
  await recalcBatchNitrogen(batchId);

  const wet = Number(bm.wetWeightKg);
  const moisture = Number(bm.moisturePercent);
  const nitrogen = Number(bm.nitrogenPercent);
  const dry = wet * (1 - moisture / 100);
  return res.json({
    id: bm.id,
    batchId: bm.batchId,
    materialId: bm.materialId,
    materialName: mat?.name ?? "",
    unit: mat?.unit ?? "kg",
    wetWeightKg: wet,
    moisturePercent: moisture,
    nitrogenPercent: nitrogen,
    dryWeightKg: dry,
    n2Kg: dry * (nitrogen / 100),
  });
});

router.delete("/:id/materials/:materialRowId", async (req, res) => {
  const batchId = Number(req.params.id);
  await db
    .delete(batchMaterialsTable)
    .where(eq(batchMaterialsTable.id, Number(req.params.materialRowId)));
  await recalcBatchNitrogen(batchId);
  res.status(204).send();
});

router.get("/:id/stage-logs", async (req, res) => {
  const batchId = Number(req.params.id);
  const logs = await db
    .select({ sl: stageLogsTable, enteredByName: usersTable.displayName })
    .from(stageLogsTable)
    .leftJoin(usersTable, eq(stageLogsTable.enteredByUserId, usersTable.id))
    .where(eq(stageLogsTable.batchId, batchId))
    .orderBy(stageLogsTable.enteredAt);

  res.json(
    logs.map(({ sl, enteredByName }) => ({
      id: sl.id,
      batchId: sl.batchId,
      stage: sl.stage,
      enteredAt: sl.enteredAt,
      exitedAt: sl.exitedAt,
      enteredByName: enteredByName ?? "System",
      notes: sl.notes,
      ...formatStageLogReadings(sl),
      verificationImages: sl.verificationImages
        ? JSON.parse(sl.verificationImages)
        : [],
    })),
  );
});

// ── Helpers ───────────────────────────────────────────────────────────────────
async function recalcBatchNitrogen(batchId: number) {
  const mats = await db
    .select()
    .from(batchMaterialsTable)
    .where(eq(batchMaterialsTable.batchId, batchId));
  if (mats.length === 0) {
    await db
      .update(batchesTable)
      .set({ nitrogenContent: null })
      .where(eq(batchesTable.id, batchId));
    return;
  }
  let totalDry = 0,
    totalN2 = 0;
  for (const m of mats) {
    const wet = Number(m.wetWeightKg);
    const moisture = Number(m.moisturePercent);
    const nitrogen = Number(m.nitrogenPercent);
    const dry = wet * (1 - moisture / 100);
    totalDry += dry;
    totalN2 += dry * (nitrogen / 100);
  }
  const nitrogenContent = totalDry > 0 ? (totalN2 / totalDry) * 100 : 0;
  await db
    .update(batchesTable)
    .set({ nitrogenContent: String(nitrogenContent) })
    .where(eq(batchesTable.id, batchId));
}

export default router;
