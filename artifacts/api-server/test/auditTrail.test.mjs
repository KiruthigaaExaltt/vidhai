import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

// Runs the real audit capture (lib/db/src/audit.ts) and the real API audit
// middleware (src/lib/auditTrail.ts) against a stubbed @workspace/db: the real
// package connects to MongoDB on import.
const auditSource = fileURLToPath(new URL("../../../lib/db/src/audit.ts", import.meta.url)).replace(/\\/g, "/");
const dbModule = `export * from ${JSON.stringify(auditSource)};
const table = (name) => new Proxy({ $name: name }, { get: (t, k) => k in t ? t[k] : { name: k } });
export const auditLogsTable = table("audit_logs");
export const employeesTable = table("employees");
export const rolesTable = table("roles");
export const usersTable = table("users");
export const eq = (field, value) => ({ field, value });
export const db = {
  insert: () => ({ values: async (row) => { globalThis.__auditRows.push(row); return [row]; } }),
  select: () => ({ from: () => ({ where: () => ({ limit: async () => globalThis.__employees || [] }) }) }),
};`;
const bundled = await build({
  stdin: {
    contents: `export * from "./src/lib/auditTrail.ts"; export { recordAuditChange } from ${JSON.stringify(auditSource)};`,
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    loader: "ts",
  },
  bundle: true, write: false, format: "cjs", platform: "node", packages: "external",
  plugins: [{ name: "isolated-db", setup(builder) {
    builder.onResolve({ filter: /^@workspace\/db$/ }, () => ({ path: "db", namespace: "test" }));
    builder.onLoad({ filter: /.*/, namespace: "test" }, () => ({ contents: dbModule, loader: "js", resolveDir: "/" }));
  } }],
});
const moduleShim = { exports: {} };
new Function("module", "exports", "require", bundled.outputFiles[0].text)(moduleShim, moduleShim.exports, createRequire(import.meta.url));
const { auditTrail, recordAuditChange, describeAudit, auditActionType } = moduleShim.exports;

const user = { id: 7, displayName: "Ravi", username: "ravi", employeeId: 3, employeeName: "Ravi Kumar", employeeCode: "EMP003", organizationId: 1 };
function request(method, url, extra = {}) {
  return {
    method, originalUrl: `/api${url}`, url, path: url.replace(/^\/[^/]+/, "") || "/",
    query: {}, body: {}, ip: "127.0.0.1", authUser: user, get: () => "test-agent", ...extra,
  };
}
async function run(req, mutate, statusCode = 200) {
  globalThis.__auditRows = [];
  const res = new EventEmitter();
  res.statusCode = statusCode;
  await new Promise((resolve) => auditTrail(req, res, async () => { await mutate(); resolve(); }));
  res.emit("finish");
  await new Promise((resolve) => setTimeout(resolve, 10));
  return globalThis.__auditRows;
}

test("an update records only the changed fields with before/after values", async () => {
  const rows = await run(request("PATCH", "/flex/purchase-invoices/12", { auditScope: "flex.purchase_invoices" }), async () => {
    recordAuditChange("purchase_invoices", "update",
      { id: 12, invoiceNumber: "PI-0012", status: "Draft", amount: "100", updatedAt: new Date(1) },
      { id: 12, invoiceNumber: "PI-0012", status: "Approved", amount: "100", updatedAt: new Date(2) });
  });
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.actionType, "update");
  assert.equal(row.moduleKey, "flex.purchase_invoices");
  assert.match(row.moduleName, /Purchase Invoices/);
  assert.equal(row.employeeCode, "EMP003");
  assert.equal(row.entityType, "Purchase Invoice");
  assert.equal(row.entityId, 12);
  assert.equal(row.recordLabel, "PI-0012");
  assert.match(row.description, /^Ravi Kumar \(EMP003\) updated Purchase Invoice PI-0012 in .*Purchase Invoices \(Status\)$/);
  const [change] = JSON.parse(row.changes);
  assert.deepEqual(change.before, { status: "Draft" });
  assert.deepEqual(change.after, { status: "Approved" });
});

test("secrets are redacted but a changed secret is still recorded", async () => {
  const rows = await run(request("POST", "/users/me/password"), async () => {
    recordAuditChange("users", "update", { id: 7, passwordHash: "old" }, { id: 7, passwordHash: "new" });
  });
  const [change] = JSON.parse(rows[0].changes);
  assert.deepEqual(change.after, { passwordHash: "[redacted]" });
  assert.doesNotMatch(rows[0].changes, /"new"|"old"/);
});

test("approval, cancel and delete are classified from the route", () => {
  assert.equal(auditActionType(request("POST", "/flex/vendor-payments/4/approve"), []), "approve");
  assert.equal(auditActionType(request("POST", "/accounts/ap/4/reject"), []), "reject");
  assert.equal(auditActionType(request("POST", "/sales/invoices/4/cancel"), []), "cancel");
  assert.equal(auditActionType(request("DELETE", "/sales/payments/4"), []), "delete");
  assert.equal(auditActionType(request("POST", "/sales/payments"), [{ op: "insert" }]), "create");
});

test("writes that changed nothing, failed requests and ignored tables are not logged", async () => {
  assert.equal((await run(request("POST", "/crew/attendance/1/preview"), async () => {})).length, 0);
  assert.equal((await run(request("POST", "/sales/payments"), async () => {
    recordAuditChange("sales_payments", "insert", null, { id: 1 });
  }, 400)).length, 0);
  assert.equal((await run(request("PATCH", "/notifications/1/read"), async () => {
    recordAuditChange("notifications", "update", { id: 1, isRead: false }, { id: 1, isRead: true });
  })).length, 0);
  assert.equal((await run(request("GET", "/accounts/coa"), async () => {})).length, 0);
});

test("exports are logged even though they change nothing", async () => {
  const rows = await run(request("GET", "/accounts/tally/export", { query: { format: "xml" }, auditScope: "accounts.tally" }), async () => {});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actionType, "export");
  assert.match(rows[0].description, /exported .*Tally \(XML\)$/);
});

test("a multi-row action names the URL's record and counts the rest", () => {
  const text = describeAudit(
    { userName: "Asha", employeeName: null, employeeCode: null },
    "create", "Accounts — Journal Entries",
    [
      { table: "journal_lines", op: "insert", id: 2, after: { id: 2 } },
      { table: "journal_entries", op: "insert", id: 1, after: { id: 1, entryNumber: "JE-0001" } },
      { table: "journal_lines", op: "insert", id: 3, after: { id: 3 } },
    ],
    request("POST", "/accounts/journal-entries"),
  );
  assert.equal(text, "Asha created Journal Entry JE-0001 in Accounts — Journal Entries and 2 related records");
});

test("no audit context means nothing is captured", () => {
  assert.doesNotThrow(() => recordAuditChange("sales_payments", "insert", null, { id: 1 }));
});
