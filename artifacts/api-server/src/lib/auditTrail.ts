import type { NextFunction, Request, Response } from "express";
import {
  auditLogsTable,
  currentAuditContext,
  db,
  employeesTable,
  eq,
  runWithAuditContext,
  type AuditChange,
} from "@workspace/db";
import { permissionAction } from "./access";
import { permissionCatalog } from "./permissionCatalog";
import { logger } from "./logger";

// System-wide activity trail. `auditTrail` wraps each authenticated request
// in an audit context (the query layer records every row the request
// changes); when the response finishes successfully, one audit_logs row is
// written with a one-line description, action type, module, the acting user
// and their employee name/code, and the before/after values.

export type AuditActor = {
  userId: number | null;
  userName: string;
  employeeId: number | null;
  employeeName: string | null;
  employeeCode: string | null;
  organizationId: number;
};

const MAX_CHANGES_JSON = 60_000;
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const moduleNames = new Map(
  permissionCatalog.map((row) => [row.key, row.module.replace(/\s+/g, " ").trim()]),
);
// Routers mounted without a module permission scope.
const SEGMENT_MODULES: Record<string, string> = {
  auth: "authentication",
  users: "settings.user_management",
  roles: "settings.user_management",
  permissions: "settings.user_management",
  "organization-settings": "settings.company_profile",
  "module-encryption": "settings.module_encryption",
  "module-access": "settings.company_profile",
  templates: "settings.templates",
  "stored-files": "files",
  notifications: "notifications",
};
const EXTRA_MODULE_NAMES: Record<string, string> = {
  authentication: "Authentication",
  files: "Files",
  notifications: "Notifications",
};

const PAST: Record<string, string> = {
  create: "created",
  update: "updated",
  delete: "deleted",
  approve: "approved",
  reject: "rejected",
  cancel: "cancelled",
  reverse: "reversed",
  post: "posted",
  export: "exported",
  import: "imported",
  download: "downloaded",
  upload: "uploaded",
  restore: "restored",
  assign: "assigned",
  delete_request: "requested deletion of",
  delete_approve: "approved deletion of",
  unlock: "unlocked",
  lock: "locked",
  login: "signed in",
  logout: "signed out",
  login_failed: "failed to sign in",
};
export const AUDIT_ACTION_TYPES = Object.keys(PAST);

// Fields that name a record, most specific first.
const LABEL_FIELDS = [
  "invoiceNumber",
  "billNumber",
  "paymentNumber",
  "receiptNumber",
  "voucherNumber",
  "entryNumber",
  "journalNumber",
  "transactionNumber",
  "orderNumber",
  "poNumber",
  "grnNumber",
  "requestNumber",
  "returnNumber",
  "noteNumber",
  "quotationNumber",
  "challanNumber",
  "batchNumber",
  "batchCode",
  "registrationNumber",
  "employeeCode",
  "accountCode",
  "code",
  "username",
  "title",
  "name",
  "displayName",
  "employeeName",
  "vendorName",
  "customerName",
  "reference",
];

const employeeCache = new Map<number, { at: number; actor: AuditActor }>();
export async function auditActor(user: any): Promise<AuditActor> {
  const userId = Number(user?.id ?? 0) || null;
  const cached = userId ? employeeCache.get(userId) : undefined;
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.actor;
  let employeeName: string | null = user?.employeeName || null;
  let employeeCode: string | null = user?.employeeCode || null;
  const employeeId = Number(user?.employeeId ?? 0) || null;
  if (employeeId && (!employeeName || !employeeCode)) {
    try {
      const [employee] = await db
        .select()
        .from(employeesTable)
        .where(eq(employeesTable.id, employeeId))
        .limit(1);
      employeeName ||= employee?.name || null;
      employeeCode ||= employee?.employeeCode || null;
    } catch {
      /* the log still names the user */
    }
  }
  const actor: AuditActor = {
    userId,
    userName: String(user?.displayName || user?.name || user?.username || "Unknown user"),
    employeeId,
    employeeName,
    employeeCode,
    organizationId: Number(user?.organizationId ?? 1),
  };
  if (userId) employeeCache.set(userId, { at: Date.now(), actor });
  return actor;
}

const actorText = (actor: AuditActor) => {
  const name = actor.employeeName || actor.userName;
  return actor.employeeCode ? `${name} (${actor.employeeCode})` : name;
};
const humanize = (value: string) =>
  value
    .replace(/[_-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
const singular = (table: string) =>
  table
    .replace(/ies$/, "y")
    .replace(/(ss|us)$/, "$1")
    .replace(/(xes|ches|shes)$/, (m) => m.slice(0, -2))
    .replace(/s$/, "");
export const entityName = (table: string) => humanize(singular(table));

function recordLabel(row: Record<string, unknown> | null | undefined) {
  if (!row) return null;
  for (const field of LABEL_FIELDS) {
    const value = row[field];
    if (value != null && String(value).trim()) {
      const text = String(value).trim();
      if (field === "accountCode" && row.accountName) return `${text} ${row.accountName}`;
      return text.length > 80 ? `${text.slice(0, 77)}…` : text;
    }
  }
  return row.id != null ? `#${row.id}` : null;
}

const labelRow = (change: AuditChange) =>
  change.op === "update"
    ? { ...(change.key ?? {}), ...(change.after ?? {}), id: change.id }
    : (change.after ?? change.before ?? null);

const apiPath = (req: Request) =>
  String(req.originalUrl || req.url || "")
    .split("?")[0]
    .replace(/^\/api(?=\/)/, "");
const segments = (req: Request) => apiPath(req).split("/").filter(Boolean);

export function auditModule(req: Request) {
  const scope = (req as any).auditScope as string | undefined;
  const first = segments(req)[0] ?? "";
  const key =
    scope ||
    SEGMENT_MODULES[first] ||
    (first === "settings" ? SEGMENT_MODULES[segments(req)[1] ?? ""] : undefined) ||
    first ||
    "system";
  return {
    moduleKey: key,
    moduleName: moduleNames.get(key) || EXTRA_MODULE_NAMES[key] || humanize(key),
  };
}

export function auditActionType(req: Request, changes: AuditChange[]) {
  const path = apiPath(req).toLowerCase();
  if (/\/module-encryption\/verify$/.test(path)) return "unlock";
  if (/\/module-encryption\/lock$/.test(path)) return "lock";
  if (/cancel/.test(path)) return "cancel";
  if (/revers/.test(path)) return "reverse";
  const base = permissionAction(req);
  if (["approve", "reject", "export", "import", "download", "upload", "restore", "assign"].includes(base))
    return base;
  if (/\/post(?:ing)?(?:\/|$)/.test(path)) return "post";
  if (req.method === "DELETE") return "delete";
  const ops = new Set(changes.map((c) => c.op));
  if (ops.size === 1 && ops.has("delete")) return "delete";
  if (req.method === "POST" && ops.has("insert")) return "create";
  return "update";
}

// The change that best represents the request: a row from the collection the
// URL names, otherwise the first row created, otherwise the first change.
function primaryChange(req: Request, changes: AuditChange[]) {
  const words = segments(req)
    .filter((s) => !/^\d+$/.test(s))
    .map((s) => singular(s.replace(/-/g, "_")));
  return (
    changes.find((c) => words.some((w) => singular(c.table) === w || singular(c.table).endsWith(`_${w}`))) ||
    changes.find((c) => c.op === "insert") ||
    changes[0]
  );
}

export function describeAudit(
  actor: AuditActor,
  actionType: string,
  moduleName: string,
  changes: AuditChange[],
  req?: Request,
) {
  const verb = PAST[actionType] || actionType;
  const who = actorText(actor);
  if (!changes.length) {
    if (actionType === "export" || actionType === "download") {
      const format = String(req?.query?.format || "").toUpperCase();
      return `${who} ${verb} ${moduleName}${format ? ` (${format})` : ""}`;
    }
    return `${who} ${verb} ${moduleName}`;
  }
  const primary = primaryChange(req as Request, changes);
  const label = recordLabel(labelRow(primary));
  let text = `${who} ${verb} ${entityName(primary.table)}${label ? ` ${label}` : ""} in ${moduleName}`;
  if (primary.op === "update" && primary.after) {
    const fields = Object.keys(primary.after).filter((k) => k !== "id");
    if (fields.length)
      text += ` (${fields.slice(0, 5).map(humanize).join(", ")}${fields.length > 5 ? ` +${fields.length - 5} more` : ""})`;
  }
  const others = changes.length - 1;
  if (others > 0) text += ` and ${others} related record${others === 1 ? "" : "s"}`;
  return text;
}

function serializeChanges(changes: AuditChange[], truncated: boolean) {
  const list: unknown[] = changes.map((c) => ({ ...c }));
  if (truncated) list.push({ note: "More changes were made than the audit log keeps for one action." });
  let json = JSON.stringify(list);
  if (json.length <= MAX_CHANGES_JSON) return json;
  // Too large: keep which rows changed, drop the values.
  json = JSON.stringify([
    ...changes.map((c) => ({ table: c.table, op: c.op, id: c.id })),
    { note: "Values omitted: this action changed too much data to store in full." },
  ]);
  return json.slice(0, MAX_CHANGES_JSON);
}

export async function writeAuditLog(entry: {
  actor: AuditActor;
  moduleKey: string;
  moduleName: string;
  actionType: string;
  description: string;
  changes?: AuditChange[];
  truncated?: boolean;
  req?: Request;
  statusCode?: number;
}) {
  const changes = entry.changes ?? [];
  const primary = changes.length ? primaryChange(entry.req as Request, changes) : undefined;
  try {
    await db.insert(auditLogsTable).values({
      organizationId: entry.actor.organizationId,
      userId: entry.actor.userId,
      userName: entry.actor.userName,
      employeeId: entry.actor.employeeId,
      employeeName: entry.actor.employeeName,
      employeeCode: entry.actor.employeeCode,
      moduleKey: entry.moduleKey,
      moduleName: entry.moduleName,
      actionType: entry.actionType,
      entityType: primary ? entityName(primary.table) : null,
      entityId: primary?.id ?? null,
      recordLabel: primary ? recordLabel(labelRow(primary)) : null,
      description: entry.description.slice(0, 500),
      method: entry.req?.method ?? null,
      path: entry.req ? apiPath(entry.req).slice(0, 300) : null,
      statusCode: entry.statusCode ?? null,
      ipAddress: entry.req?.ip ?? null,
      userAgent: String(entry.req?.get?.("user-agent") ?? "").slice(0, 300) || null,
      changeCount: changes.length,
      changes: serializeChanges(changes, Boolean(entry.truncated)),
      createdAt: new Date(),
    });
  } catch (error) {
    logger.error({ err: error, description: entry.description }, "Failed to write audit log");
  }
}

// Explicit events that do not go through `auditTrail` (sign-in/out).
export async function recordAuditEvent(
  req: Request,
  user: any,
  actionType: "login" | "logout" | "login_failed",
  detail?: string,
) {
  const actor = await auditActor(user);
  const description = `${actorText(actor)} ${PAST[actionType]}${detail ? ` (${detail})` : ""}`;
  await writeAuditLog({
    actor,
    moduleKey: "authentication",
    moduleName: "Authentication",
    actionType,
    description,
    req,
  });
}

const isExportRequest = (req: Request) =>
  req.method === "GET" && /(export|download)/i.test(apiPath(req));

export function auditTrail(req: Request, res: Response, next: NextFunction) {
  const shouldConsider = MUTATING.has(req.method) || isExportRequest(req);
  if (!shouldConsider) return next();
  return runWithAuditContext(() => {
    const ctx = currentAuditContext()!;
    res.on("finish", () => {
      if (res.statusCode >= 400) return;
      const user = (req as any).authUser;
      if (!user) return;
      const changes = ctx.changes;
      // A handler may name its action and describe it itself (for example
      // document deletion requests and the reversals they post).
      const actionType = String(res.locals?.auditAction || "") || auditActionType(req, changes);
      const customDescription = String(res.locals?.auditDescription || "");
      // A write request that changed nothing (previews, lookups sent as POST)
      // is not an activity; exports, downloads and lock/unlock always are.
      if (
        MUTATING.has(req.method) &&
        !changes.length &&
        !["export", "download", "unlock", "lock"].includes(actionType)
      )
        return;
      void (async () => {
        const actor = await auditActor(user);
        const { moduleKey, moduleName } = auditModule(req);
        await writeAuditLog({
          actor,
          moduleKey,
          moduleName,
          actionType,
          description: customDescription
            ? `${actorText(actor)} ${customDescription}`
            : describeAudit(actor, actionType, moduleName, changes, req),
          changes,
          truncated: ctx.truncated,
          req,
          statusCode: res.statusCode,
        });
      })();
    });
    next();
  });
}
