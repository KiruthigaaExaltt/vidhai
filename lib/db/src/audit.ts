import { AsyncLocalStorage } from "node:async_hooks";

// Request-scoped audit capture. The API wraps every request in a context;
// the query layer records each insert/update/delete it performs while a
// context is active, so the request's audit entry carries the exact rows and
// field values it changed without every route handler logging by hand.
// Writes made outside a context (schedulers, startup seeding) are not captured.

export type AuditChange = {
  table: string;
  op: "insert" | "update" | "delete";
  id: number | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  // Identifying fields of the full row (number, code, name…), so an update
  // that stores only changed fields can still be named in the description.
  key?: Record<string, unknown>;
};
export type AuditContext = { changes: AuditChange[]; truncated: boolean };

const storage = new AsyncLocalStorage<AuditContext>();
const MAX_CHANGES = 200;
// Rows fetched to record "before" values of one update/delete. A broader
// statement is still applied in full; only its audit detail is capped.
export const AUDIT_ROW_CAP = 100;

// Collections whose writes are bookkeeping, not user activity.
const IGNORED = new Set([
  "audit_logs",
  "crew_audit_logs",
  "module_encryption_audit",
  "module_unlock_grants",
  "module_encryption_attempts",
  "_counters",
  "refresh_sessions",
  "sessions",
  "notifications",
  "notification_outbox",
  "push_subscriptions",
]);
// Never copied into an audit entry.
const SECRET = /password|secret|token|hash|otp|privatekey/i;

export function runWithAuditContext<T>(fn: () => T): T {
  return storage.run({ changes: [], truncated: false }, fn);
}
export function currentAuditContext() {
  return storage.getStore();
}
export function auditCaptures(table: string) {
  return Boolean(storage.getStore()) && !IGNORED.has(table);
}

function clean(row: Record<string, unknown> | null | undefined) {
  if (!row) return null;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (key === "_id" || key === "__v") continue;
    out[key] = SECRET.test(key) ? "[redacted]" : value;
  }
  return out;
}
const IDENTIFYING = /(Number|Code|^code$|^name$|Name$|^title$|^username$|^reference$)/;
function identifying(row: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (Object.keys(out).length >= 8) break;
    if (!IDENTIFYING.test(key) || SECRET.test(key)) continue;
    if (value == null || typeof value === "object" || String(value).length > 120) continue;
    out[key] = value;
  }
  return out;
}
const same = (a: unknown, b: unknown) =>
  a instanceof Date || b instanceof Date
    ? new Date(a as any).getTime() === new Date(b as any).getTime()
    : JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function recordAuditChange(
  table: string,
  op: AuditChange["op"],
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
) {
  const ctx = storage.getStore();
  if (!ctx || IGNORED.has(table)) return;
  if (ctx.changes.length >= MAX_CHANGES) {
    ctx.truncated = true;
    return;
  }
  if (op === "update" && before && after) {
    // Keep only the fields that actually changed. Diff the raw values first so
    // a changed secret still shows up (as "[redacted]" on both sides).
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
      (key) =>
        !["_id", "__v", "updatedAt", "updated_at"].includes(key) &&
        !same(before[key], after[key]),
    );
    if (!keys.length) return;
    const b = clean(before)!,
      a = clean(after)!;
    ctx.changes.push({
      table,
      op,
      id: Number(a.id ?? b.id ?? 0) || null,
      before: Object.fromEntries(keys.map((key) => [key, b[key] ?? null])),
      after: Object.fromEntries(keys.map((key) => [key, a[key] ?? null])),
      key: identifying(after),
    });
    return;
  }
  const b = clean(before),
    a = clean(after);
  ctx.changes.push({ table, op, id: Number((a ?? b)?.id ?? 0) || null, before: b, after: a });
}
