import { useState, useMemo, useRef, useEffect } from "react";
import { useLocation, useParams } from "wouter";
import {
  useGetBatch,
  getGetBatchQueryKey,
  useListSpawnEntries,
  getListSpawnEntriesQueryKey,
  useListChambers,
  getListChambersQueryKey,
} from "@workspace/api-client-react";
import { Shell } from "@/components/layout/Shell";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  ArrowLeft,
  Camera,
  CheckCircle2,
  Clock,
  Circle,
  Lock,
  AlertTriangle,
  Plus,
  Play,
  ShieldCheck,
  Thermometer,
} from "lucide-react";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { useQueryClient } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "sonner";
import { apiAssetUrl } from "@/lib/apiAssetUrl";
import { ImageLightbox } from "@/components/ImageLightbox";

// ── Stage sequence with lead-time durations ───────────────────────────────────
// Quality Check is not a timed stage: it is a quick step (note + photos)
// recorded after Bulk Chamber is completed and before Spawn Mixing starts.
const STAGE_SEQ = [
  { key: "PRE_WETTING", label: "Pre-Wetting", dayStart: 0, duration: 1 },
  { key: "T1", label: "T1", dayStart: 1, duration: 2 },
  { key: "T2", label: "T2", dayStart: 3, duration: 2 },
  { key: "T3", label: "T3", dayStart: 5, duration: 2 },
  { key: "T4", label: "T4", dayStart: 7, duration: 2 },
  { key: "BULK_CHAMBER", label: "Bulk Chamber", dayStart: 9, duration: 7 },
  { key: "SPAWN_MIXING", label: "Spawn Mixing", dayStart: 16, duration: 1 },
  { key: "DISPATCH", label: "Dispatch", dayStart: 17, duration: 0 },
];

const stageLabel = (key: string) =>
  key === "QUALITY_CHECK"
    ? "Quality Check"
    : (STAGE_SEQ.find((stage) => stage.key === key)?.label ?? key);

/** The stage started after `key` is completed. Older batches may still be in QUALITY_CHECK. */
function nextStageOf(key: string): string | null {
  if (key === "QUALITY_CHECK") return "SPAWN_MIXING";
  const index = STAGE_SEQ.findIndex((stage) => stage.key === key);
  if (index < 0) return null;
  return STAGE_SEQ[index + 1]?.key ?? "COMPLETED";
}

const NEXT_CHAMBER_TYPE: Record<string, string> = {
  T1: "bunker_1",
  T2: "bunker_2",
  T3: "bunker_3",
  T4: "bunker_4",
  BULK_CHAMBER: "bulk",
};

/** Readings recorded with the Quality Check; each is optional. */
const QC_READING_FIELDS = [
  ["temperatureCelsius", "Temperature (°C)", "0.1"],
  ["nh3Ppm", "NH3 (ppm)", "0.01"],
  ["co2Percent", "CO2 (%)", "0.01"],
  ["moisturePercent", "Moisture (%)", "0.1"],
] as const;
/** Optional compost analysis, also recorded with the Quality Check. */
const QC_ANALYSIS_FIELDS = [
  ["h2oPercent", "H2O (%)", "any"],
  ["ph", "pH", "any"],
  ["n2Percent", "N2 (%)", "any"],
  ["ashPercent", "Ash (%)", "any"],
] as const;
/** Dialog order: the analysis fields sit above the existing readings. */
const QC_INPUT_FIELDS = [...QC_ANALYSIS_FIELDS, ...QC_READING_FIELDS] as const;
/** Display order (QC card): the existing readings, then the analysis. */
const QC_DISPLAY_FIELDS = [...QC_READING_FIELDS, ...QC_ANALYSIS_FIELDS] as const;
type QcReadingField = (typeof QC_INPUT_FIELDS)[number][0];
const EMPTY_QC_READINGS: Record<QcReadingField, string> = {
  temperatureCelsius: "",
  nh3Ppm: "",
  co2Percent: "",
  moisturePercent: "",
  h2oPercent: "",
  ph: "",
  n2Percent: "",
  ashPercent: "",
};

const EMPTY_START_DIALOG = {
  open: false,
  stageKey: "",
  startedAt: "",
  chamberId: "",
  spawnType: "internal",
  spawnRef: "",
  spawnQty: "",
  internalSpawnRef: "",
  internalSpawnQty: "",
  externalSpawnRef: "",
  externalSpawnQty: "",
};

// Any past or future date is allowed, but a date more than a day ahead is
// usually a typo, so ask before saving it.
const FAR_FUTURE_MS = 24 * 60 * 60 * 1000;
function confirmFarFuture(value: string, what: string) {
  if (!value) return true;
  const time = new Date(value).getTime();
  if (Number.isNaN(time) || time <= Date.now() + FAR_FUTURE_MS) return true;
  return window.confirm(
    `The ${what} date ${new Date(value).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })} is more than a day in the future. Save it anyway?`,
  );
}
// Dispatch adds grow bags to stock, so it cannot be dated in the future
// (a few minutes are allowed for clock differences).
const isFutureDate = (value: string) =>
  !!value && new Date(value).getTime() > Date.now() + 5 * 60 * 1000;

async function postStageAction(batchId: number, action: string, body: unknown) {
  const response = await fetch(`/api/batches/${batchId}/advance/${action}`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "Unable to save stage action");
  return result;
}

function addDays(d: Date, n: number) {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
}
function fmtDate(d: Date) {
  return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short" });
}

export default function BatchDetail() {
  const params = useParams();
  const batchId = Number(params.id);
  const [, setLocation] = useLocation();
  const queryClient = useQueryClient();

  const { data: batch, isLoading } = useGetBatch(batchId, {
    query: { enabled: !!batchId, queryKey: getGetBatchQueryKey(batchId) },
  });
  const { data: spawnEntries = [] } = useListSpawnEntries();
  const availableSpawnEntries = (spawnEntries as any[]).filter(
    (entry) => entry.status === "available" && Number(entry.quantityKg) > 0,
  );
  const internalSpawnEntries = availableSpawnEntries.filter(
    (entry) => String(entry.sourceType).toUpperCase() !== "EXTERNAL",
  );
  const externalSpawnEntries = availableSpawnEntries.filter(
    (entry) => String(entry.sourceType).toUpperCase() === "EXTERNAL",
  );
  const { data: chambers } = useListChambers(
    { locationId: batch?.locationId },
    { query: { enabled: !!batch?.locationId } } as any,
  );
  const assignedTurnChamber = chambers?.find(
    (chamber: any) =>
      chamber.chamberType === "turn" &&
      chamber.id === (batch as any)?.turnChamberId,
  );
  const assignedPreWettingChamber = chambers?.find(
    (chamber: any) =>
      chamber.chamberType === "pre_wetting" &&
      (chamber.id === batch?.preWettingChamberId ||
        chamber.currentBatchId === batchId),
  );
  const availableBulkChambers =
    chambers?.filter(
      (chamber: any) =>
        chamber.chamberType === "bulk" &&
        chamber.status === "idle" &&
        !chamber.currentBatchId,
    ) ?? [];
  const assignedBulkChamber = chambers?.find(
    (chamber: any) =>
      chamber.chamberType === "bulk" &&
      (chamber.id === batch?.bulkChamberId ||
        chamber.currentBatchId === batchId),
  );
  const activeChamber = chambers?.find(
    (chamber: any) =>
      chamber.id === (batch as any)?.currentChamberId ||
      chamber.currentBatchId === batchId,
  );
  const [chamberPromptOpen, setChamberPromptOpen] = useState(false);
  const [promptChamberId, setPromptChamberId] = useState("");
  const [assigningChamber, setAssigningChamber] = useState(false);
  const [readingDialog, setReadingDialog] = useState({
    open: false,
    temperatureCelsius: "",
    nh3Ppm: "",
    co2Percent: "",
    humidity: "",
    recordedAt: "",
    notes: "",
  });
  const [readingSaving, setReadingSaving] = useState(false);

  const openReadingDialog = () =>
    setReadingDialog({
      open: true,
      temperatureCelsius: "",
      nh3Ppm: "",
      co2Percent: "",
      humidity: "",
      recordedAt: "",
      notes: "",
    });

  // Readings are logged against the batch: the server files them under the
  // stage and chamber the batch had at the reading's date, with or without a
  // chamber (e.g. while waiting between Spawn Mixing and Dispatch).
  const submitReading = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!confirmFarFuture(readingDialog.recordedAt, "reading")) return;
    setReadingSaving(true);
    try {
      const optionalNumber = (value: string) =>
        value.trim() === "" ? null : Number(value);
      const response = await fetch(`/api/batches/${batchId}/readings`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          temperatureCelsius: optionalNumber(readingDialog.temperatureCelsius),
          nh3Ppm: optionalNumber(readingDialog.nh3Ppm),
          co2Percent: optionalNumber(readingDialog.co2Percent),
          humidity: optionalNumber(readingDialog.humidity),
          recordedAt: readingDialog.recordedAt ? new Date(readingDialog.recordedAt).toISOString() : undefined,
          notes: readingDialog.notes.trim() || null,
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || "Unable to log reading");
      setReadingDialog((current) => ({ ...current, open: false }));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: getGetBatchQueryKey(batchId) }),
        queryClient.invalidateQueries({ queryKey: getListChambersQueryKey() }),
      ]);
      toast.success(
        `Reading saved under ${stageLabel(body.stage ?? currentStageKey)}${body.chamberName ? ` · ${body.chamberName}` : ""}`,
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to log reading");
    } finally {
      setReadingSaving(false);
    }
  };

  useEffect(() => {
    if (batch?.currentStage !== "BULK_CHAMBER" || !chambers) {
      setChamberPromptOpen(false);
      return;
    }
    // Batch and chamber queries refresh independently after T4. Keep the fallback prompt
    // synchronized so a transient stale chamber response cannot leave it open.
    setChamberPromptOpen(!assignedBulkChamber);
  }, [batch?.currentStage, chambers, assignedBulkChamber]);

  const assignCurrentBulkChamber = async () => {
    if (!promptChamberId) return;
    setAssigningChamber(true);
    try {
      const response = await fetch(`/api/batches/${batchId}/assign-chamber`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chamberId: Number(promptChamberId) }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok)
        throw new Error(body.error || "Failed to assign chamber");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: getListChambersQueryKey() }),
        queryClient.invalidateQueries({ queryKey: getGetBatchQueryKey(batchId) }),
      ]);
      setChamberPromptOpen(false);
      toast.success("Bulk chamber assigned");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to assign chamber",
      );
    } finally {
      setAssigningChamber(false);
    }
  };

  const [stageActionPending, setStageActionPending] = useState(false);
  const runStageAction = async (
    action: "complete" | "qc" | "start",
    body: unknown,
    successMessage: string,
  ) => {
    setStageActionPending(true);
    try {
      await postStageAction(batchId, action, body);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: getGetBatchQueryKey(batchId) }),
        queryClient.invalidateQueries({ queryKey: getListChambersQueryKey() }),
        queryClient.invalidateQueries({ queryKey: getListSpawnEntriesQueryKey() }),
      ]);
      toast.success(successMessage);
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to save stage action");
      return false;
    } finally {
      setStageActionPending(false);
    }
  };

  // ── Lightbox ──────────────────────────────────────────────────────────────
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  // Correction quantity per spawn source, keyed by Spawn Vault entry id.
  const [spawnEditQuantities, setSpawnEditQuantities] = useState<Record<string, string>>({});
  const [savingSpawnEdit, setSavingSpawnEdit] = useState<number | null>(null);
  const saveSpawnQuantity = async (spawnEntryId: number) => {
    setSavingSpawnEdit(spawnEntryId);
    try {
      const response = await fetch(`/api/batches/${batchId}/spawn-usage`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          spawnEntryId,
          quantityUsedKg: Number(spawnEditQuantities[spawnEntryId]),
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok)
        throw new Error(body.error || "Unable to adjust spawn usage");
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: getGetBatchQueryKey(batchId),
        }),
        queryClient.invalidateQueries({
          queryKey: getListSpawnEntriesQueryKey(),
        }),
      ]);
      setSpawnEditQuantities((current) => ({ ...current, [spawnEntryId]: "" }));
      toast.success("Spawn usage adjusted");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Unable to adjust spawn usage",
      );
    } finally {
      setSavingSpawnEdit(null);
    }
  };

  // ── Stage tracker state ───────────────────────────────────────────────────
  const imgRef0 = useRef<HTMLInputElement>(null);
  const imgRef1 = useRef<HTMLInputElement>(null);
  const imgRef = [imgRef0, imgRef1] as const;

  const [stageImages, setStageImages] = useState<(string | null)[]>([
    null,
    null,
  ]);
  // One dialog serves "Complete stage" and the Quality Check step ("qc").
  const [completeDialog, setCompleteDialog] = useState({
    open: false,
    mode: "complete" as "complete" | "qc",
    stageKey: "",
    notes: "",
    producedBags: "",
    completedAt: "",
    qcReadings: EMPTY_QC_READINGS,
  });
  const [startDialog, setStartDialog] = useState(EMPTY_START_DIALOG);

  const openCompleteDialog = (stageKey: string, mode: "complete" | "qc" = "complete") => {
    setStageImages([null, null]);
    setCompleteDialog({
      open: true,
      mode,
      stageKey,
      notes: "",
      producedBags: "",
      completedAt: "",
      qcReadings: EMPTY_QC_READINGS,
    });
  };
  const closeCompleteDialog = () => {
    setCompleteDialog((current) => ({ ...current, open: false }));
    setStageImages([null, null]);
  };
  const openStartDialog = (stageKey: string) =>
    setStartDialog({ ...EMPTY_START_DIALOG, open: true, stageKey });

  const handleImageFile = (slot: 0 | 1, file: File) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      setStageImages((prev) => {
        const next = [...prev];
        next[slot] = e.target?.result as string;
        return next;
      });
    };
    reader.readAsDataURL(file);
  };

  // ── Complete stage / Quality Check ─────────────────────────────────────────
  const isQcStep =
    completeDialog.mode === "qc" || completeDialog.stageKey === "QUALITY_CHECK";
  const isCompletingDispatch =
    completeDialog.mode === "complete" && completeDialog.stageKey === "DISPATCH";
  const imagesReady = stageImages[0] !== null && stageImages[1] !== null;
  const producedBagsReady =
    !isCompletingDispatch ||
    (Number.isInteger(Number(completeDialog.producedBags)) &&
      Number(completeDialog.producedBags) > 0);
  const dispatchDateInFuture =
    isCompletingDispatch && isFutureDate(completeDialog.completedAt);
  const canSubmitComplete =
    producedBagsReady && !dispatchDateInFuture && !stageActionPending;

  const handleCompleteStage = async () => {
    if (!isQcStep && !confirmFarFuture(completeDialog.completedAt, "completion")) return;
    const body = {
      notes: completeDialog.notes.trim() || null,
      verificationImages: stageImages.filter(Boolean),
      // QC has no date of its own: it is stamped when it is submitted.
      ...(!isQcStep && completeDialog.completedAt && {
        completedAt: new Date(completeDialog.completedAt).toISOString(),
      }),
      ...(isCompletingDispatch && {
        producedBags: Number(completeDialog.producedBags),
      }),
      ...(isQcStep &&
        Object.fromEntries(
          QC_INPUT_FIELDS.map(([field]) => {
            const value = completeDialog.qcReadings[field].trim();
            return [field, value === "" ? null : Number(value)];
          }),
        )),
    };
    const saved =
      completeDialog.mode === "qc"
        ? await runStageAction("qc", body, "Quality Check recorded")
        : await runStageAction(
            "complete",
            body,
            isCompletingDispatch
              ? "Batch dispatched"
              : `${stageLabel(completeDialog.stageKey)} completed. Start the next stage when ready.`,
          );
    if (saved) closeCompleteDialog();
  };

  // ── Start next stage ───────────────────────────────────────────────────────
  // The Spawn Vault source is chosen here, when Spawn Mixing starts, because
  // the vendor delivers the spawn only at that point.
  const isStartingSpawnMixing = startDialog.stageKey === "SPAWN_MIXING";
  const requiredChamberType = NEXT_CHAMBER_TYPE[startDialog.stageKey];
  const availableNextChambers = (chambers ?? []).filter(
    (chamber: any) =>
      chamber.chamberType === requiredChamberType &&
      chamber.status === "idle" &&
      !chamber.currentBatchId,
  );
  const spawnReady =
    !isStartingSpawnMixing ||
    (startDialog.spawnType === "both"
      ? !!startDialog.internalSpawnRef &&
        Number(startDialog.internalSpawnQty) > 0 &&
        !!startDialog.externalSpawnRef &&
        Number(startDialog.externalSpawnQty) > 0
      : !!startDialog.spawnRef && Number(startDialog.spawnQty) > 0);
  const chamberReady = !requiredChamberType || !!startDialog.chamberId;
  const canSubmitStart = spawnReady && chamberReady && !stageActionPending;

  const handleStartStage = async () => {
    if (!confirmFarFuture(startDialog.startedAt, "start")) return;
    const saved = await runStageAction(
      "start",
      {
        nextStage: startDialog.stageKey,
        startedAt: startDialog.startedAt
          ? new Date(startDialog.startedAt).toISOString()
          : undefined,
        ...(requiredChamberType && { chamberId: Number(startDialog.chamberId) }),
        ...(isStartingSpawnMixing && {
          spawnBatchType: startDialog.spawnType,
          spawnUsages:
            startDialog.spawnType === "both"
              ? [
                  { spawnEntryId: Number(startDialog.internalSpawnRef), quantityUsedKg: Number(startDialog.internalSpawnQty) },
                  { spawnEntryId: Number(startDialog.externalSpawnRef), quantityUsedKg: Number(startDialog.externalSpawnQty) },
                ]
              : [{ spawnEntryId: Number(startDialog.spawnRef), quantityUsedKg: Number(startDialog.spawnQty) }],
        }),
      },
      `${stageLabel(startDialog.stageKey)} started`,
    );
    if (saved) setStartDialog(EMPTY_START_DIALOG);
  };

  // Determine stage statuses from stageLogs
  const completedStageKeys = useMemo(() => {
    if (!batch?.stageLogs) return new Set<string>();
    return new Set(
      batch.stageLogs
        .filter(
          (log: any) => log.exitedAt !== null && log.exitedAt !== undefined,
        )
        .map((log: any) => log.stage),
    );
  }, [batch?.stageLogs]);

  // Build one casing-soil-style listing: each reading carries all details from
  // its production stage. A stage without readings still gets one row.
  const combinedHistoryRows = useMemo(() => {
    const logs = (batch?.stageLogs ?? []) as any[];
    const readings = (((batch as any)?.environmentReadings ?? []) as any[]);
    const usedReadingIds = new Set<number>();
    const rows = logs.flatMap((log) => {
      const stageReadings = readings.filter((reading) => reading.stage === log.stage);
      if (stageReadings.length === 0)
        return [{ key: `stage-${log.id}`, log, reading: null }];
      return stageReadings.map((reading) => {
        usedReadingIds.add(reading.id);
        return { key: `reading-${reading.id}`, log, reading };
      });
    });
    for (const reading of readings) {
      if (!usedReadingIds.has(reading.id))
        rows.push({ key: `reading-${reading.id}`, log: null, reading });
    }
    return rows;
  }, [batch?.stageLogs, (batch as any)?.environmentReadings]);

  const currentStageKey = batch?.currentStage ?? "PRE_WETTING";
  const inProduction =
    batch?.status === "active" && currentStageKey !== "COMPLETED";
  // The current stage is done and the batch waits for the user to start the
  // next one. Readings can still be logged against it meanwhile.
  const stageCompletedAt = (batch as any)?.stageCompletedAt as string | null | undefined;
  const isWaiting = inProduction && !!stageCompletedAt;
  const waitingForStageKey = isWaiting ? nextStageOf(currentStageKey) : null;
  const qcLog = (batch?.stageLogs ?? []).find(
    (log: any) => log.stage === "QUALITY_CHECK" && log.exitedAt,
  ) as any;
  const qcDue = isWaiting && currentStageKey === "BULK_CHAMBER" && !qcLog;
  // Batches created before QC became a step may still be in a QC stage.
  const legacyQcActive =
    inProduction && currentStageKey === "QUALITY_CHECK" && !stageCompletedAt;
  const preWettingChamberLabel = assignedPreWettingChamber?.name;
  const turnChamberLabel = assignedTurnChamber?.name;
  const bulkChamberLabel = assignedBulkChamber?.name;
  const batchStartedAt = new Date(
    (batch as any)?.startedAt ?? batch?.createdAt ?? Date.now(),
  );

  // Formulation stats from saved materials (read-only, no local state)
  const formulationStats = useMemo(() => {
    const mats = batch?.materials ?? [];
    let totalWet = 0,
      totalDry = 0,
      totalN2 = 0;
    const items = mats.map((m: any) => {
      const wet = Number(m.wetWeightKg);
      const dry = Number(m.dryWeightKg ?? wet * (1 - m.moisturePercent / 100));
      const n2 = Number(m.n2Kg ?? (dry * m.nitrogenPercent) / 100);
      totalWet += wet;
      totalDry += dry;
      totalN2 += n2;
      return { ...m, wet, dry, n2 };
    });
    const nPercent = totalDry > 0 ? (totalN2 / totalDry) * 100 : 0;
    return { items, totalWet, totalDry, totalN2, nPercent };
  }, [batch?.materials]);

  const nPassed =
    formulationStats.nPercent >= 1.5 && formulationStats.nPercent <= 1.8;

  if (isLoading)
    return (
      <Shell>
        <div className="p-8 text-muted-foreground text-sm">Loading...</div>
      </Shell>
    );
  if (!batch)
    return (
      <Shell>
        <div className="p-8 text-destructive text-sm">Batch not found</div>
      </Shell>
    );

  return (
    <Shell>
      <div className="min-w-0 w-full space-y-6 p-6 md:p-8">
        {/* Back */}
        <Button
          variant="ghost"
          onClick={() => setLocation("/annur/batches")}
          className="px-0 hover:bg-transparent text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="w-4 h-4 mr-2" /> Back to Batches
        </Button>

        {/* Batch header */}
        <div className="flex flex-col md:flex-row md:items-start gap-4">
          <div>
            <div className="flex items-center gap-3 mb-1">
              <h1 className="text-3xl font-display font-bold tracking-tight text-primary">
                {batch.batchCode}
              </h1>
              <StatusBadge status={batch.currentStage} />
              <StatusBadge status={batch.status} />
            </div>
            <p className="text-sm text-muted-foreground">
              Location: {batch.locationCode} · Created:{" "}
              {new Date(batch.createdAt).toLocaleString([], {
                dateStyle: "medium",
                timeStyle: "short",
              })}
              {batch.targetBags && (
                <>
                  {" "}
                  · Target:{" "}
                  <strong>{batch.targetBags.toLocaleString()} bags</strong>
                </>
              )}
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {[
            ["Pre-Wetting Chamber", preWettingChamberLabel],
            ["Turn Chamber", turnChamberLabel],
            ["Bulk Chamber", bulkChamberLabel],
          ].map(([label, value]) => (
            <div
              key={label}
              className="rounded-md border bg-muted/20 px-4 py-3"
            >
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                {label}
              </p>
              <p className="mt-1 text-sm font-medium">
                {value || "Not recorded"}
              </p>
            </div>
          ))}
        </div>

        {/* Tabs */}
        <Tabs defaultValue="formulation" className="w-full">
          <TabsList className="rounded-sm bg-transparent border-b w-full justify-start h-auto p-0 space-x-6 mb-6">
            <TabsTrigger
              value="formulation"
              className="rounded-none border-b-2 border-transparent data-[state=active]:border-primary data-[state=active]:bg-transparent px-0 py-2 font-medium"
            >
              Formulation Record
            </TabsTrigger>
            <TabsTrigger
              value="tracker"
              className="rounded-none border-b-2 border-transparent data-[state=active]:border-primary data-[state=active]:bg-transparent px-0 py-2 font-medium"
            >
              History & Output
            </TabsTrigger>
          </TabsList>

          {/* ── FORMULATION RECORD (read-only) ────────────────────────────── */}
          <TabsContent value="formulation" className="mt-0 outline-none">
            <Card className="rounded-sm border-border shadow-md">
              {/* Locked header */}
              <CardHeader className="pb-3 border-b bg-muted/20">
                <div className="flex items-center justify-between">
                  <div>
                    <CardTitle className="text-sm font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-2">
                      <Lock className="w-3.5 h-3.5" /> Formulation Record —
                      Locked at Initiation
                    </CardTitle>
                    <p className="text-xs text-muted-foreground mt-1">
                      This is a permanent record of what was formulated when the
                      batch was initiated. It cannot be changed.
                    </p>
                  </div>
                  {formulationStats.items.length > 0 && (
                    <div className="flex items-center gap-3 bg-background border px-4 py-2 rounded-sm shadow-sm shrink-0">
                      <div className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">
                        N%
                      </div>
                      <div
                        className={`font-mono text-2xl font-bold ${nPassed ? "text-green-600" : "text-destructive"}`}
                      >
                        {formulationStats.nPercent.toFixed(2)}%
                      </div>
                      <Badge
                        variant="outline"
                        className={`border-0 rounded-sm uppercase tracking-wider px-2 py-0.5 text-[10px] font-semibold ${nPassed ? "bg-green-100 text-green-700" : "bg-red-100 text-red-700"}`}
                      >
                        {nPassed ? "PASS" : "FAIL"}
                      </Badge>
                    </div>
                  )}
                </div>
              </CardHeader>

              <CardContent className="p-0">
                {formulationStats.items.length === 0 ? (
                  <div className="p-10 text-center text-muted-foreground text-sm">
                    No formulation data recorded for this batch.
                  </div>
                ) : (
                  <>
                    <div className="overflow-x-auto">
                      <table className="w-full text-sm text-left whitespace-nowrap">
                        <thead className="bg-muted/30 text-muted-foreground text-[10px] uppercase tracking-wider border-b border-border">
                          <tr>
                            <th className="px-4 py-3 font-medium">Material</th>
                            <th className="px-4 py-3 font-medium text-right bg-blue-50/40">
                              Wet Weight (kg)
                            </th>
                            <th className="px-4 py-3 font-medium text-right bg-blue-50/40">
                              H₂O %
                            </th>
                            <th className="px-4 py-3 font-medium text-right bg-primary/5 text-primary/70">
                              Dry Weight (kg)
                            </th>
                            <th className="px-4 py-3 font-medium text-right bg-emerald-50/40">
                              N %
                            </th>
                            <th className="px-4 py-3 font-medium text-right bg-primary/5 text-primary/70">
                              N₂ (kg)
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border">
                          {formulationStats.items.map((m: any, idx: number) => (
                            <tr
                              key={idx}
                              className="h-[42px] hover:bg-muted/10"
                            >
                              <td className="px-4 font-medium">
                                {m.materialName}
                              </td>
                              <td className="px-4 font-mono text-right bg-blue-50/10">
                                {m.wet.toFixed(3)}
                              </td>
                              <td className="px-4 font-mono text-right bg-blue-50/10">
                                {Number(m.moisturePercent).toFixed(1)}
                              </td>
                              <td className="px-4 font-mono text-right font-bold text-primary bg-primary/5">
                                {m.dry.toFixed(3)}
                              </td>
                              <td className="px-4 font-mono text-right bg-emerald-50/10">
                                {Number(m.nitrogenPercent).toFixed(2)}
                              </td>
                              <td className="px-4 font-mono text-right font-bold text-primary bg-primary/5">
                                {m.n2.toFixed(4)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                        <tfoot className="border-t-2 border-border bg-muted/40">
                          <tr className="h-[42px] text-sm font-semibold">
                            <td className="px-4 text-[10px] uppercase tracking-wider text-muted-foreground">
                              Totals
                            </td>
                            <td className="px-4 font-mono text-right font-bold">
                              {formulationStats.totalWet.toFixed(2)}
                            </td>
                            <td className="px-4 font-mono text-right text-muted-foreground">
                              —
                            </td>
                            <td className="px-4 font-mono text-right font-bold text-primary bg-primary/5">
                              {formulationStats.totalDry.toFixed(2)}
                            </td>
                            <td className="px-4 font-mono text-right text-muted-foreground">
                              —
                            </td>
                            <td className="px-4 font-mono text-right font-bold text-primary bg-primary/5">
                              {formulationStats.totalN2.toFixed(4)}
                            </td>
                          </tr>
                        </tfoot>
                      </table>
                    </div>
                    {/* Target bags info */}
                    {batch.targetBags && (
                      <div className="px-5 py-3 border-t bg-muted/10 flex items-center gap-6 text-xs text-muted-foreground">
                        <span>
                          Target bags:{" "}
                          <strong className="text-foreground font-mono">
                            {batch.targetBags.toLocaleString()}
                          </strong>
                        </span>
                        <span>
                          Total wet:{" "}
                          <strong className="text-foreground font-mono">
                            {formulationStats.totalWet.toFixed(1)} kg
                          </strong>
                        </span>
                        <span>
                          Total dry:{" "}
                          <strong className="text-foreground font-mono">
                            {formulationStats.totalDry.toFixed(1)} kg
                          </strong>
                        </span>
                      </div>
                    )}
                  </>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {/* ── STAGE TRACKER ──────────────────────────────────────────────── */}
          <TabsContent value="tracker" className="mt-0 outline-none space-y-5">
            {/* Stage pipeline */}
            <Card className="rounded-sm border-border shadow-none">
              <CardHeader className="pb-3 border-b">
                <CardTitle className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">
                  Production Stage Pipeline
                </CardTitle>
              </CardHeader>
              <CardContent className="p-4 space-y-4">
                {isWaiting && waitingForStageKey && (
                  <div className="flex flex-col gap-3 rounded-sm border border-amber-300 bg-amber-50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="text-sm">
                      <p className="font-semibold text-amber-900">
                        {stageLabel(currentStageKey)} completed on{" "}
                        {new Date(stageCompletedAt!).toLocaleString([], {
                          dateStyle: "medium",
                          timeStyle: "short",
                        })}
                        . Waiting to start {stageLabel(waitingForStageKey)}.
                      </p>
                      <p className="text-xs text-amber-800">
                        {qcDue
                          ? "Record the Quality Check before starting Spawn Mixing. You can keep logging readings while the batch waits."
                          : "You can keep logging readings while the batch waits."}
                      </p>
                    </div>
                    <div className="flex shrink-0 gap-2">
                      <Button size="sm" variant="outline" className="h-8 rounded-sm bg-white" onClick={openReadingDialog}>
                        <Thermometer className="w-3.5 h-3.5 mr-1" /> Log Reading
                      </Button>
                      {qcDue ? (
                        <Button size="sm" className="h-8 rounded-sm" onClick={() => openCompleteDialog("QUALITY_CHECK", "qc")}>
                          <ShieldCheck className="w-3.5 h-3.5 mr-1" /> Record QC
                        </Button>
                      ) : (
                        <Button size="sm" className="h-8 rounded-sm" onClick={() => openStartDialog(waitingForStageKey)}>
                          <Play className="w-3.5 h-3.5 mr-1" /> Start {stageLabel(waitingForStageKey)}
                        </Button>
                      )}
                    </div>
                  </div>
                )}
                <div className="overflow-x-auto">
                  <div className="flex gap-2 min-w-max pb-2">
                    {STAGE_SEQ.map((stage, idx) => {
                      const isCompleted = completedStageKeys.has(stage.key);
                      const isCurrent = stage.key === currentStageKey;
                      const isActive = isCurrent && inProduction && !isWaiting;
                      const isReady = stage.key === waitingForStageKey;
                      const isPending = !isCompleted && !isActive;

                      // Plan dates count from the batch start, not the current stage.
                      const expectedStart = addDays(batchStartedAt, stage.dayStart);
                      const expectedEnd =
                        stage.duration > 0
                          ? addDays(batchStartedAt, stage.dayStart + stage.duration)
                          : null;
                      const logEntry = batch.stageLogs?.find(
                        (l: any) => l.stage === stage.key,
                      );

                      return (
                        <div
                          key={stage.key}
                          className="flex items-center gap-2"
                        >
                          <div
                            className={`w-36 rounded-sm border-2 p-3 transition-all ${
                              isActive
                                ? "border-primary bg-primary/5 shadow-sm"
                                : isReady
                                  ? "border-amber-300 bg-amber-50/60"
                                  : isCompleted
                                    ? "border-green-300 bg-green-50/50"
                                    : "border-border bg-muted/20 opacity-60"
                            }`}
                          >
                            {/* Status icon */}
                            <div className="flex items-center justify-between mb-2">
                              {isCompleted ? (
                                <CheckCircle2 className="w-4 h-4 text-green-600" />
                              ) : isActive ? (
                                <Clock className="w-4 h-4 text-primary animate-pulse" />
                              ) : isReady ? (
                                <Play className="w-4 h-4 text-amber-600" />
                              ) : (
                                <Circle className="w-4 h-4 text-muted-foreground/40" />
                              )}
                              <span
                                className={`text-[10px] font-semibold uppercase tracking-wider ${
                                  isActive
                                    ? "text-primary"
                                    : isReady
                                      ? "text-amber-700"
                                      : isCompleted
                                        ? "text-green-700"
                                        : "text-muted-foreground/50"
                                }`}
                              >
                                {isActive
                                  ? "Active"
                                  : isReady
                                    ? "Ready to start"
                                    : isCompleted
                                      ? "Done"
                                      : "Pending"}
                              </span>
                            </div>

                            <p
                              className={`text-sm font-semibold leading-tight mb-2 ${isPending ? "text-muted-foreground" : "text-foreground"}`}
                            >
                              {stage.label}
                            </p>

                            <div className="text-[11px] text-muted-foreground space-y-0.5">
                              <p>
                                Expected: {fmtDate(expectedStart)}
                                {expectedEnd
                                  ? ` – ${fmtDate(expectedEnd)}`
                                  : ""}
                              </p>
                              {logEntry?.enteredAt && (
                                <p className="text-green-700 font-medium">
                                  Entered:{" "}
                                  {new Date(
                                    logEntry.enteredAt,
                                  ).toLocaleDateString("en-IN", {
                                    day: "2-digit",
                                    month: "short",
                                  })}
                                </p>
                              )}
                              {stage.duration > 0 && (
                                <p className="text-[10px] text-muted-foreground/70">
                                  {stage.duration}d duration
                                </p>
                              )}
                            </div>

                            {/* Readings stay available while the batch waits after this stage. */}
                            {isCurrent && inProduction && (
                              <Button
                                size="sm"
                                variant="outline"
                                className="w-full mt-3 h-7 text-xs rounded-sm"
                                onClick={openReadingDialog}
                              >
                                <Plus className="w-3 h-3 mr-1" /> Log Reading
                              </Button>
                            )}
                            {isActive && (
                              <Button
                                size="sm"
                                className="w-full mt-3 h-7 text-xs rounded-sm"
                                onClick={() => openCompleteDialog(stage.key)}
                              >
                                Complete ✓
                              </Button>
                            )}
                            {isReady && (
                              <Button
                                size="sm"
                                className="w-full mt-3 h-7 text-xs rounded-sm"
                                disabled={qcDue}
                                title={qcDue ? "Record the Quality Check first" : undefined}
                                onClick={() => openStartDialog(stage.key)}
                              >
                                <Play className="w-3 h-3 mr-1" /> Start
                              </Button>
                            )}

                            {/* Verification image thumbnails — clickable */}
                            {isCompleted &&
                              (logEntry as any)?.verificationImages?.length >
                                0 && (
                                <div className="flex gap-1 mt-2">
                                  {(logEntry as any).verificationImages
                                    .slice(0, 2)
                                    .map((img: string, i: number) => (
                                      <button
                                        key={i}
                                        type="button"
                                        onClick={() => setLightboxSrc(img)}
                                        className="w-8 h-8 rounded-sm overflow-hidden border border-green-300 hover:border-primary hover:ring-2 hover:ring-primary/30 transition-all cursor-zoom-in focus:outline-none"
                                        title="Click to enlarge"
                                      >
                                        <img
                                          src={apiAssetUrl(img)}
                                          crossOrigin="use-credentials"
                                          className="w-full h-full object-cover"
                                          alt={`Verification ${i + 1}`}
                                        />
                                      </button>
                                    ))}
                                </div>
                              )}
                          </div>

                          {/* Connector */}
                          {idx < STAGE_SEQ.length - 1 && (
                            <div
                              className={`w-4 h-0.5 shrink-0 ${isCompleted ? "bg-green-400" : "bg-border"}`}
                            />
                          )}

                          {/* Quality Check: a quick step between Bulk Chamber and Spawn Mixing */}
                          {stage.key === "BULK_CHAMBER" && (
                            <>
                              <div
                                className={`w-28 rounded-sm border-2 border-dashed p-2.5 ${
                                  qcLog
                                    ? "border-green-300 bg-green-50/50"
                                    : qcDue || legacyQcActive
                                      ? "border-amber-300 bg-amber-50/60"
                                      : "border-border bg-muted/20 opacity-60"
                                }`}
                              >
                                <div className="flex items-center gap-1.5 mb-1">
                                  {qcLog ? (
                                    <CheckCircle2 className="w-3.5 h-3.5 text-green-600" />
                                  ) : (
                                    <ShieldCheck className={`w-3.5 h-3.5 ${qcDue || legacyQcActive ? "text-amber-600" : "text-muted-foreground/40"}`} />
                                  )}
                                  <span className="text-xs font-semibold">QC Check</span>
                                </div>
                                {qcLog ? (
                                  <>
                                    <p className="text-[11px] text-green-700 font-medium">
                                      Done{" "}
                                      {new Date(qcLog.exitedAt).toLocaleDateString("en-IN", { day: "2-digit", month: "short" })}
                                    </p>
                                    {qcLog.notes && (
                                      <p className="text-[10px] text-muted-foreground truncate" title={qcLog.notes}>
                                        {qcLog.notes}
                                      </p>
                                    )}
                                    {QC_DISPLAY_FIELDS.some(([field]) => qcLog[field] != null) && (
                                      <div className="mt-1 text-[10px] text-muted-foreground space-y-0.5">
                                        {QC_DISPLAY_FIELDS.filter(([field]) => qcLog[field] != null).map(([field, label]) => (
                                          <p key={field} className="flex justify-between gap-1">
                                            <span>{label}</span>
                                            <span className="font-mono text-foreground">{qcLog[field]}</span>
                                          </p>
                                        ))}
                                      </div>
                                    )}
                                    {qcLog.verificationImages?.length > 0 && (
                                      <div className="flex gap-1 mt-1.5">
                                        {qcLog.verificationImages.slice(0, 2).map((img: string, i: number) => (
                                          <button
                                            key={i}
                                            type="button"
                                            onClick={() => setLightboxSrc(img)}
                                            className="w-7 h-7 rounded-sm overflow-hidden border border-green-300 hover:border-primary cursor-zoom-in"
                                            title="Click to enlarge"
                                          >
                                            <img src={apiAssetUrl(img)} crossOrigin="use-credentials" className="w-full h-full object-cover" alt={`QC ${i + 1}`} />
                                          </button>
                                        ))}
                                      </div>
                                    )}
                                  </>
                                ) : qcDue || legacyQcActive ? (
                                  <Button
                                    size="sm"
                                    className="w-full mt-1 h-7 text-xs rounded-sm"
                                    onClick={() =>
                                      openCompleteDialog("QUALITY_CHECK", qcDue ? "qc" : "complete")
                                    }
                                  >
                                    Record QC
                                  </Button>
                                ) : (
                                  <p className="text-[10px] text-muted-foreground">After Bulk Chamber</p>
                                )}
                              </div>
                              <div className={`w-4 h-0.5 shrink-0 ${qcLog ? "bg-green-400" : "bg-border"}`} />
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* Stage history log */}
            <div className="grid gap-3 sm:grid-cols-3">
              <Card className="rounded-sm shadow-none">
                <CardContent className="p-4">
                  <p className="text-xs uppercase text-muted-foreground">
                    Spawn Source
                  </p>
                  <p className="mt-1 font-medium">
                    {(batch as any).spawnUsage?.sources?.length > 1
                      ? "Internal Lab + External Vendor"
                      : (batch as any).spawnUsage?.sourceTypeSnapshot ?? "Not recorded"}
                  </p>
                  {((batch as any).spawnUsage?.sources ?? []).map((source: any) => (
                    <p key={source.spawnEntryId} className="text-xs text-muted-foreground">
                      {source.sourceReferenceSnapshot || source.supplierLotSnapshot || source.strainNameSnapshot || "-"}
                    </p>
                  ))}
                </CardContent>
              </Card>
              <Card className="rounded-sm shadow-none">
                <CardContent className="p-4">
                  <p className="text-xs uppercase text-muted-foreground">
                    Spawn Used
                  </p>
                  <p className="mt-1 font-mono font-semibold">
                    {(batch as any).spawnUsage
                      ? `${((batch as any).spawnUsage.sources ?? [{ quantityUsedKg: (batch as any).spawnUsage.quantityUsedKg }]).reduce((sum: number, source: any) => sum + Number(source.quantityUsedKg), 0)} kg total`
                      : "-"}
                  </p>
                  {/* Each source can be corrected while the batch is in production. */}
                  {((batch as any).spawnUsage?.sources ?? []).map((source: any) => {
                    const key = String(source.spawnEntryId);
                    const value = spawnEditQuantities[key] ?? "";
                    return (
                      <div key={key} className="mt-1">
                        <p className="text-xs font-mono text-muted-foreground">
                          {source.sourceTypeSnapshot}: {source.quantityUsedKg} kg
                        </p>
                        {batch.status === "active" && (
                          <div className="mt-1 flex gap-2">
                            <Input
                              type="number"
                              min="0.0001"
                              step="0.0001"
                              value={value}
                              onChange={(event) =>
                                setSpawnEditQuantities((current) => ({
                                  ...current,
                                  [key]: event.target.value,
                                }))
                              }
                              placeholder="Correct quantity"
                              className="h-8 font-mono"
                            />
                            <Button
                              size="sm"
                              className="h-8"
                              disabled={savingSpawnEdit !== null || !(Number(value) > 0)}
                              onClick={() => saveSpawnQuantity(Number(source.spawnEntryId))}
                            >
                              {savingSpawnEdit === Number(source.spawnEntryId) ? "Saving…" : "Update"}
                            </Button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </CardContent>
              </Card>
              <Card className="rounded-sm shadow-none">
                <CardContent className="p-4">
                  <p className="text-xs uppercase text-muted-foreground">
                    Production Output
                  </p>
                  <p className="mt-1 font-mono font-semibold">
                    {batch.actualBags
                      ? `${batch.actualBags.toLocaleString()} bags`
                      : "Pending"}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Target: {batch.targetBags?.toLocaleString() ?? "-"}
                  </p>
                </CardContent>
              </Card>
            </div>
            <Card className="rounded-sm border-border shadow-none">
              <CardHeader className="pb-2 border-b">
                <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-2">
                  <Thermometer className="w-4 h-4" /> Production Stage & Environmental History
                </CardTitle>
              </CardHeader>
              <CardContent className="p-0 overflow-x-auto">
                <table className="w-full text-sm text-left whitespace-nowrap">
                  <thead className="bg-muted/40 text-muted-foreground text-[10px] uppercase tracking-wider border-b">
                    <tr>
                      <th className="px-4 py-2.5 font-medium">Stage</th>
                      <th className="px-4 py-2.5 font-medium">Chamber</th>
                      <th className="px-4 py-2.5 font-medium">Entered</th>
                      <th className="px-4 py-2.5 font-medium">Exited</th>
                      <th className="px-4 py-2.5 font-medium">Stage By</th>
                      <th className="px-4 py-2.5 font-medium">Photos</th>
                      <th className="px-4 py-2.5 font-medium">Stage Notes</th>
                      <th className="px-4 py-2.5 font-medium">Reading Time</th>
                      <th className="px-4 py-2.5 font-medium text-right">Temp °C</th>
                      <th className="px-4 py-2.5 font-medium text-right">NH3 ppm</th>
                      <th className="px-4 py-2.5 font-medium text-right">CO2 %</th>
                      <th className="px-4 py-2.5 font-medium text-right">Moisture %</th>
                      <th className="px-4 py-2.5 font-medium text-right">H2O %</th>
                      <th className="px-4 py-2.5 font-medium text-right">pH</th>
                      <th className="px-4 py-2.5 font-medium text-right">N2 %</th>
                      <th className="px-4 py-2.5 font-medium text-right">Ash %</th>
                      <th className="px-4 py-2.5 font-medium">Logged By</th>
                      <th className="px-4 py-2.5 font-medium">Reading Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {combinedHistoryRows.map(({ key, log, reading }) => (
                      <tr key={key} className="h-[38px] hover:bg-muted/20">
                        <td className="px-4"><StatusBadge status={log?.stage || reading?.stage || "READING"} /></td>
                        <td className="px-4 text-xs">{log?.chamberName || reading?.chamberName || "-"}</td>
                        <td className="px-4 font-mono text-xs text-muted-foreground">{log?.enteredAt ? new Date(log.enteredAt).toLocaleString([], { dateStyle: "short", timeStyle: "short" }) : "—"}</td>
                        <td className="px-4 font-mono text-xs text-muted-foreground">{log?.exitedAt ? new Date(log.exitedAt).toLocaleString([], { dateStyle: "short", timeStyle: "short" }) : "—"}</td>
                        <td className="px-4 text-xs text-muted-foreground">{log?.enteredByName || "—"}</td>
                        <td className="px-4">{log?.verificationImages?.length > 0 ? (
                          <div className="flex gap-1">{log.verificationImages.slice(0, 2).map((img: string, i: number) => (
                            <button key={i} type="button" onClick={() => setLightboxSrc(img)} className="w-7 h-7 rounded-sm overflow-hidden border hover:border-primary cursor-zoom-in">
                              <img src={apiAssetUrl(img)} crossOrigin="use-credentials" className="w-full h-full object-cover" alt="" />
                            </button>
                          ))}</div>
                        ) : "—"}</td>
                        <td className="px-4 text-xs text-muted-foreground max-w-[180px] truncate">{log?.notes || "—"}</td>
                        <td className="px-4 font-mono text-xs text-muted-foreground">
                          {reading?.recordedAt ? new Date(reading.recordedAt).toLocaleString([], { dateStyle: "short", timeStyle: "short" }) : "—"}
                          {reading?.duringWait && (
                            <Badge variant="outline" className="ml-2 border-amber-300 bg-amber-50 px-1.5 py-0 text-[10px] font-sans text-amber-800">
                              While waiting
                            </Badge>
                          )}
                        </td>
                        {/* A Quality Check row shows the readings recorded with it. */}
                        {QC_READING_FIELDS.map(([field]) => (
                          <td key={field} className="px-4 font-mono text-right">
                            {(reading ? reading[field] : log?.stage === "QUALITY_CHECK" ? log[field] : null) ?? "-"}
                          </td>
                        ))}
                        {/* Compost analysis is recorded only with the Quality Check. */}
                        {QC_ANALYSIS_FIELDS.map(([field]) => (
                          <td key={field} className="px-4 font-mono text-right">
                            {(!reading && log?.stage === "QUALITY_CHECK" ? log[field] : null) ?? "-"}
                          </td>
                        ))}
                        <td className="px-4 text-xs text-muted-foreground">{reading?.recordedByName || "-"}</td>
                        <td className="px-4 text-xs text-muted-foreground max-w-[180px] truncate">{reading?.notes || "-"}</td>
                      </tr>
                    ))}
                    {combinedHistoryRows.length === 0 && (
                      <tr><td colSpan={18} className="px-4 py-6 text-center text-muted-foreground">No production history recorded yet.</td></tr>
                    )}
                  </tbody>
                </table>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>

      {/* ── Lightbox ──────────────────────────────────────────────────────────── */}
      <ImageLightbox source={lightboxSrc} onClose={() => setLightboxSrc(null)} />

      <Dialog open={chamberPromptOpen} onOpenChange={setChamberPromptOpen}>
        <DialogContent className="rounded-sm border-border max-w-md shadow-xl">
          <DialogHeader>
            <DialogTitle className="text-base font-semibold">
              Select Bulk Chamber
            </DialogTitle>
            <p className="text-sm text-muted-foreground">
              This batch is in the Bulk Chamber stage but has no chamber
              assigned. Select an available chamber to continue.
            </p>
          </DialogHeader>
          <div className="space-y-2 py-2">
            <Label className="text-xs uppercase tracking-wider text-muted-foreground">
              Available Bulk Chambers
            </Label>
            <Select value={promptChamberId} onValueChange={setPromptChamberId}>
              <SelectTrigger className="rounded-sm">
                <SelectValue placeholder="Select a bulk chamber..." />
              </SelectTrigger>
              <SelectContent>
                {availableBulkChambers.map((chamber: any) => (
                  <SelectItem key={chamber.id} value={String(chamber.id)}>
                    {chamber.name}
                    {chamber.capacity ? ` - ${chamber.capacity} bags` : ""}
                  </SelectItem>
                ))}
                {availableBulkChambers.length === 0 && (
                  <SelectItem value="__none__" disabled>
                    No bulk chambers available
                  </SelectItem>
                )}
              </SelectContent>
            </Select>
            {availableBulkChambers.length === 0 && (
              <p className="text-xs text-amber-600">
                Create a Bulk chamber or make an occupied chamber available
                first.
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setChamberPromptOpen(false)}
            >
              Later
            </Button>
            <Button
              disabled={!promptChamberId || assigningChamber}
              onClick={assignCurrentBulkChamber}
            >
              {assigningChamber ? "Assigning..." : "Assign Chamber"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={readingDialog.open}
        onOpenChange={(open) => setReadingDialog((current) => ({ ...current, open }))}
      >
        <DialogContent className="max-w-sm rounded-md">
          <DialogHeader><DialogTitle>Log Environment Reading</DialogTitle></DialogHeader>
          <form onSubmit={submitReading} className="space-y-4 pt-2">
            <div className="space-y-1.5">
              <Label>Stage / Chamber</Label>
              <div className="rounded-md border bg-muted px-3 py-2 text-sm font-semibold">
                {stageLabel(currentStageKey)}
                {isWaiting ? " (completed, waiting)" : ""} · {activeChamber?.name ?? "No chamber"}
              </div>
              <p className="text-xs text-muted-foreground">
                A back-dated reading is filed under the stage and chamber the batch had at that date.
              </p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              {([
                ["temperatureCelsius", "Temperature (°C)", "0.1"],
                ["nh3Ppm", "NH3 (ppm)", "0.01"],
                ["co2Percent", "CO2 (%)", "0.01"],
                ["humidity", "Moisture (%)", "0.1"],
              ] as const).map(([field, label, step]) => (
                <div key={field} className="space-y-1.5">
                  <Label>{label}</Label>
                  <Input type="number" step={step} value={readingDialog[field]}
                    onChange={(event) => setReadingDialog((current) => ({ ...current, [field]: event.target.value }))} />
                </div>
              ))}
            </div>
            <div className="space-y-1.5">
              <Label>Reading Date & Time (Optional)</Label>
              <Input type="datetime-local" value={readingDialog.recordedAt} onChange={(event) => setReadingDialog((current) => ({ ...current, recordedAt: event.target.value }))} />
              <p className="text-xs text-muted-foreground">If left blank, the current device date and time will be recorded automatically.</p>
            </div>
            <div className="space-y-1.5">
              <Label>Notes</Label>
              <Input value={readingDialog.notes} placeholder="Optional conditions..."
                onChange={(event) => setReadingDialog((current) => ({ ...current, notes: event.target.value }))} />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={readingSaving}
                onClick={() => setReadingDialog((current) => ({ ...current, open: false }))}>Cancel</Button>
              <Button type="submit" disabled={readingSaving}>{readingSaving ? "Saving..." : "Submit Log"}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      {/* ── Complete Stage Dialog ──────────────────────────────────────────────── */}
      <Dialog
        open={completeDialog.open}
        onOpenChange={(open) => {
          if (!open) closeCompleteDialog();
        }}
      >
        <DialogContent className="rounded-sm border-border max-w-md shadow-xl">
          <DialogHeader>
            <DialogTitle className="text-base font-semibold">
              {isQcStep
                ? "Quality Check"
                : `Complete Stage: ${stageLabel(completeDialog.stageKey)}`}
            </DialogTitle>
            <p className="text-sm text-muted-foreground">
              {isQcStep
                ? "Add a note, readings and verification photos for the quality check."
                : isCompletingDispatch
                  ? "Verification photos are optional for this stage."
                  : "The next stage will not start automatically. Start it from the batch page when the batch is ready."}
            </p>
          </DialogHeader>

          <div className="space-y-4 pt-1">
            {isQcStep && (
              <div>
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
                  Readings (optional)
                </p>
                <div className="grid grid-cols-2 gap-3">
                  {QC_INPUT_FIELDS.map(([field, label, step]) => (
                    <div key={field} className="space-y-1.5">
                      <Label>{label}</Label>
                      <Input
                        type="number"
                        step={step}
                        value={completeDialog.qcReadings[field]}
                        onChange={(event) =>
                          setCompleteDialog((current) => ({
                            ...current,
                            qcReadings: { ...current.qcReadings, [field]: event.target.value },
                          }))
                        }
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}
            {!isQcStep && (
              <div className="space-y-1.5">
                <Label>Stage Completion Date & Time (Optional)</Label>
                <Input type="datetime-local" value={completeDialog.completedAt} onChange={(event) => setCompleteDialog((current) => ({ ...current, completedAt: event.target.value }))} />
                <p className="text-xs text-muted-foreground">
                  {isCompletingDispatch
                    ? "Any past date and time can be used; Dispatch cannot be dated in the future. If left blank, the current date and time will be recorded."
                    : "Any past or future date and time can be used. If left blank, the current date and time will be recorded."}
                </p>
                {dispatchDateInFuture && (
                  <p className="text-xs text-destructive flex items-center gap-1">
                    <AlertTriangle className="w-3.5 h-3.5" /> Dispatch adds grow bags to stock, so it cannot be dated in the future.
                  </p>
                )}
              </div>
            )}
            {/* Image capture — two slots */}
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
                Verification Photos (optional)
              </p>
              <div className="grid grid-cols-2 gap-3">
                {([0, 1] as const).map((slot) => (
                  <div key={slot} className="space-y-1.5">
                    <p className="text-[11px] text-muted-foreground">
                      Photo {slot + 1}
                    </p>
                    <input
                      ref={imgRef[slot]}
                      type="file"
                      accept="image/*"
                      capture="environment"
                      className="hidden"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) handleImageFile(slot, file);
                      }}
                    />
                    {stageImages[slot] ? (
                      <div className="relative">
                        <img
                          src={stageImages[slot]!}
                          alt={`Verification ${slot + 1}`}
                          className="w-full h-28 object-cover rounded-sm border-2 border-green-400"
                        />
                        <Button
                          variant="outline"
                          size="sm"
                          className="absolute bottom-1 right-1 h-6 text-[10px] rounded-sm bg-white/90"
                          onClick={() => imgRef[slot].current?.click()}
                        >
                          Retake
                        </Button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => imgRef[slot].current?.click()}
                        className="w-full h-28 rounded-sm border-2 border-dashed border-border hover:border-primary hover:bg-primary/5 transition-colors flex flex-col items-center justify-center gap-1.5 text-muted-foreground hover:text-primary"
                      >
                        <Camera className="w-6 h-6" />
                        <span className="text-xs font-medium">Take Photo</span>
                      </button>
                    )}
                  </div>
                ))}
              </div>
              <div className="mt-2 flex items-center gap-1.5">
                {stageImages[0] ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-green-600" />
                ) : (
                  <Circle className="w-3.5 h-3.5 text-muted-foreground/40" />
                )}
                {stageImages[1] ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-green-600" />
                ) : (
                  <Circle className="w-3.5 h-3.5 text-muted-foreground/40" />
                )}
                <span
                  className={`text-xs font-medium ${imagesReady ? "text-green-700" : "text-muted-foreground"}`}
                >
                  {stageImages.filter(Boolean).length}/2 photos added
                </span>
              </div>
            </div>

            {isCompletingDispatch && (
              <div className="p-3 bg-muted/30 border border-border rounded-sm space-y-3">
                <p className="text-xs font-semibold uppercase tracking-wider text-foreground">
                  Dispatch Details
                </p>
                <Label className="text-[11px] uppercase tracking-wider text-muted-foreground">
                  Produced Bags *
                </Label>
                <Input
                  type="number"
                  min="1"
                  step="1"
                  value={completeDialog.producedBags}
                  onChange={(e) =>
                    setCompleteDialog((previous) => ({
                      ...previous,
                      producedBags: e.target.value,
                    }))
                  }
                  className="rounded-sm h-9 bg-white font-mono"
                  placeholder="e.g. 4300"
                />
                {!producedBagsReady && (
                  <p className="text-xs text-amber-600 flex items-center gap-1">
                    <AlertTriangle className="w-3.5 h-3.5" /> Enter a positive
                    whole number of produced bags.
                  </p>
                )}
              </div>
            )}

            {/* Notes */}
            <div className="space-y-1.5">
              <Label className="text-xs uppercase tracking-wider text-muted-foreground">
                Notes (optional)
              </Label>
              <Input
                value={completeDialog.notes}
                onChange={(e) =>
                  setCompleteDialog((p) => ({ ...p, notes: e.target.value }))
                }
                className="rounded-sm h-9"
                placeholder="Any observations for this stage…"
              />
            </div>
          </div>

          <DialogFooter className="pt-2">
            <Button variant="outline" className="rounded-sm" onClick={closeCompleteDialog}>
              Cancel
            </Button>
            <Button
              className="rounded-sm"
              disabled={!canSubmitComplete}
              onClick={handleCompleteStage}
            >
              {stageActionPending
                ? "Saving…"
                : !producedBagsReady
                  ? "Enter produced bags"
                  : isQcStep
                    ? "Save Quality Check ✓"
                    : "Mark Stage Complete ✓"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Start Stage Dialog ─────────────────────────────────────────────────── */}
      <Dialog
        open={startDialog.open}
        onOpenChange={(open) => {
          if (!open) setStartDialog(EMPTY_START_DIALOG);
        }}
      >
        <DialogContent className="rounded-sm border-border max-w-md shadow-xl">
          <DialogHeader>
            <DialogTitle className="text-base font-semibold">
              Start Stage: {stageLabel(startDialog.stageKey)}
            </DialogTitle>
            <p className="text-sm text-muted-foreground">
              {isStartingSpawnMixing
                ? "Select the Spawn Vault source delivered for this batch. The quantity is deducted from the vault when the stage starts."
                : "The batch moves out of its current chamber when this stage starts."}
            </p>
          </DialogHeader>

          <div className="space-y-4 pt-1">
            <div className="space-y-1.5">
              <Label>Stage Start Date & Time (Optional)</Label>
              <Input type="datetime-local" value={startDialog.startedAt} onChange={(event) => setStartDialog((current) => ({ ...current, startedAt: event.target.value }))} />
              <p className="text-xs text-muted-foreground">Any past or future date and time can be used. If left blank, the current date and time will be recorded.</p>
            </div>
            {requiredChamberType && (
              <div className="p-3 bg-muted/30 border border-border rounded-sm space-y-3">
                <p className="text-xs font-semibold uppercase tracking-wider text-foreground">
                  {requiredChamberType.replace("_", " ")} Chamber
                </p>
                <Select
                  value={startDialog.chamberId}
                  onValueChange={(value) =>
                    setStartDialog((previous) => ({
                      ...previous,
                      chamberId: value,
                    }))
                  }
                >
                  <SelectTrigger className="rounded-sm h-9 bg-white">
                    <SelectValue placeholder="Select an available turn chamber..." />
                  </SelectTrigger>
                  <SelectContent>
                    {availableNextChambers.map((chamber: any) => (
                      <SelectItem key={chamber.id} value={String(chamber.id)}>
                        {chamber.name}
                        {chamber.capacity ? ` - ${chamber.capacity} bags` : ""}
                      </SelectItem>
                    ))}
                    {availableNextChambers.length === 0 && (
                      <SelectItem value="__none__" disabled>
                        No {requiredChamberType.replace("_", " ")} chambers
                        available
                      </SelectItem>
                    )}
                  </SelectContent>
                </Select>
                {!startDialog.chamberId && (
                  <p className="text-xs text-amber-600 flex items-center gap-1">
                    <AlertTriangle className="w-3.5 h-3.5" /> Select an
                    available {requiredChamberType.replace("_", " ")} chamber.
                  </p>
                )}
              </div>
            )}
            {/* Spawn Mixing extras */}
            {isStartingSpawnMixing && (
              <div className="p-3 bg-muted/30 border border-border rounded-sm space-y-3">
                <p className="text-xs font-semibold uppercase tracking-wider text-foreground">
                  Spawn Vault Source
                </p>
                <RadioGroup
                  value={startDialog.spawnType}
                  onValueChange={(v) =>
                    setStartDialog((p) => ({
                      ...p,
                      spawnType: v as any,
                      spawnRef: "",
                    }))
                  }
                  className="grid grid-cols-3 gap-2"
                >
                  <div className="flex items-center gap-2 bg-white px-3 py-2 border rounded-sm">
                    <RadioGroupItem value="internal" id="spawn-int" />
                    <Label
                      htmlFor="spawn-int"
                      className="cursor-pointer text-sm"
                    >
                      Internal Lab
                    </Label>
                  </div>
                  <div className="flex items-center gap-2 bg-white px-3 py-2 border rounded-sm">
                    <RadioGroupItem value="external" id="spawn-ext" />
                    <Label
                      htmlFor="spawn-ext"
                      className="cursor-pointer text-sm"
                    >
                      External Vendor
                    </Label>
                  </div>
                  <div className="flex items-center gap-2 bg-white px-3 py-2 border rounded-sm">
                    <RadioGroupItem value="both" id="spawn-both" />
                    <Label htmlFor="spawn-both" className="cursor-pointer text-sm">
                      Both
                    </Label>
                  </div>
                </RadioGroup>
                {startDialog.spawnType === "both" ? (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-2 rounded-sm border bg-white p-3">
                      <Label className="text-xs font-semibold uppercase text-muted-foreground">Internal Lab</Label>
                      <Select value={startDialog.internalSpawnRef} onValueChange={(value) => setStartDialog((p) => ({ ...p, internalSpawnRef: value }))}>
                        <SelectTrigger className="rounded-sm h-9"><SelectValue placeholder="Select lab batch..." /></SelectTrigger>
                        <SelectContent>
                          {internalSpawnEntries.map((entry: any) => (
                            <SelectItem key={entry.id} value={String(entry.id)}>
                              {entry.sourceReference || entry.supplierLot || entry.strainName} - {Number(entry.quantityKg)} kg
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Input type="number" min="0.0001" step="0.0001" value={startDialog.internalSpawnQty}
                        onChange={(e) => setStartDialog((p) => ({ ...p, internalSpawnQty: e.target.value }))}
                        className="rounded-sm h-9 font-mono" placeholder="Internal quantity (kg)" />
                    </div>
                    <div className="space-y-2 rounded-sm border bg-white p-3">
                      <Label className="text-xs font-semibold uppercase text-muted-foreground">External Vendor</Label>
                      <Select value={startDialog.externalSpawnRef} onValueChange={(value) => setStartDialog((p) => ({ ...p, externalSpawnRef: value }))}>
                        <SelectTrigger className="rounded-sm h-9"><SelectValue placeholder="Select external batch..." /></SelectTrigger>
                        <SelectContent>
                          {externalSpawnEntries.map((entry: any) => (
                            <SelectItem key={entry.id} value={String(entry.id)}>
                              {entry.sourceReference || entry.supplierLot || entry.strainName} - {Number(entry.quantityKg)} kg
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Input type="number" min="0.0001" step="0.0001" value={startDialog.externalSpawnQty}
                        onChange={(e) => setStartDialog((p) => ({ ...p, externalSpawnQty: e.target.value }))}
                        className="rounded-sm h-9 font-mono" placeholder="External quantity (kg)" />
                    </div>
                  </div>
                ) : startDialog.spawnType === "internal" ? (
                  <Select
                    value={startDialog.spawnRef}
                    onValueChange={(v) =>
                      setStartDialog((p) => ({ ...p, spawnRef: v }))
                    }
                  >
                    <SelectTrigger className="rounded-sm h-9 bg-white">
                      <SelectValue placeholder="Select lab batch…" />
                    </SelectTrigger>
                    <SelectContent>
                      {internalSpawnEntries.map((entry: any) => (
                        <SelectItem key={entry.id} value={String(entry.id)}>
                          {entry.sourceType ?? "LEGACY"} —{" "}
                          {entry.sourceReference ||
                            entry.supplierLot ||
                            entry.strainName}{" "}
                          — {Number(entry.quantityKg)} kg
                        </SelectItem>
                      ))}
                      {internalSpawnEntries.length === 0 && (
                        <SelectItem value="__none__" disabled>
                          No Spawn Vault stock available
                        </SelectItem>
                      )}
                    </SelectContent>
                  </Select>
                ) : (
                  <Select
                    value={startDialog.spawnRef}
                    onValueChange={(value) =>
                      setStartDialog((p) => ({ ...p, spawnRef: value }))
                    }
                  >
                    <SelectTrigger className="rounded-sm h-9 bg-white">
                      <SelectValue placeholder="Select external spawn batch..." />
                    </SelectTrigger>
                    <SelectContent>
                      {externalSpawnEntries.map((entry: any) => (
                        <SelectItem key={entry.id} value={String(entry.id)}>
                          {entry.strainName} - {entry.sourceReference || entry.supplierLot || entry.source} - {Number(entry.quantityKg)} kg
                        </SelectItem>
                      ))}
                      {externalSpawnEntries.length === 0 && (
                        <SelectItem value="__none__" disabled>
                          No external Spawn Vault stock available
                        </SelectItem>
                      )}
                    </SelectContent>
                  </Select>
                )}
                {startDialog.spawnType !== "both" && <Input
                  type="number"
                  min="0.0001"
                  step="0.0001"
                  value={startDialog.spawnQty}
                  onChange={(e) =>
                    setStartDialog((p) => ({
                      ...p,
                      spawnQty: e.target.value,
                    }))
                  }
                  className="rounded-sm h-9 bg-white font-mono"
                  placeholder="Quantity used (kg)"
                />}
                {startDialog.spawnType !== "both" && !startDialog.spawnRef && (
                  <p className="text-xs text-amber-600 flex items-center gap-1">
                    <AlertTriangle className="w-3.5 h-3.5" /> Spawn batch
                    reference required
                  </p>
                )}
              </div>
            )}
          </div>

          <DialogFooter className="pt-2">
            <Button variant="outline" className="rounded-sm" onClick={() => setStartDialog(EMPTY_START_DIALOG)}>
              Cancel
            </Button>
            <Button
              className="rounded-sm"
              disabled={!canSubmitStart}
              onClick={handleStartStage}
            >
              {stageActionPending
                ? "Saving…"
                : !spawnReady
                  ? "Select spawn batch"
                  : !chamberReady
                    ? "Select the required chamber"
                    : "Start Stage ▶"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Shell>
  );
}
