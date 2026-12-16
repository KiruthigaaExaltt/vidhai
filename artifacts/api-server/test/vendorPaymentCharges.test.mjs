import assert from "node:assert/strict";
import test from "node:test";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

// Runs the real Flex vendor-payment handlers (and the Accounts journal poster
// they call) against an in-memory database double. Never import @workspace/db
// at runtime: its startup connects and bootstraps users.
const srcDir = fileURLToPath(new URL("../src", import.meta.url));
async function sourcesUnder(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(await sourcesUnder(full));
    else if (entry.name.endsWith(".ts")) out.push(await readFile(full, "utf8"));
  }
  return out.join("\n");
}
const allSource = await sourcesUnder(srcDir);
const tableNames = [...new Set(allSource.match(/\b\w+Table\b/g))].filter((name) => /^[a-z]/.test(name));
const operators = ["eq", "and", "or", "ne", "asc", "desc", "inArray", "sql", "gte", "lte", "gt", "lt", "isNull", "like", "ilike", "not", "count"];
const dbModule = `export const db = __testDb.db;
${tableNames.map((name) => `export const ${name} = __testDb.table('${name}');`).join("\n")}
export const eq = (field, value) => row => String(row[field.name]) === String(value);
export const and = (...conditions) => row => conditions.filter(Boolean).every(condition => condition(row));
export const or = (...conditions) => row => conditions.filter(Boolean).some(condition => condition(row));
export const ne = (field, value) => row => String(row[field.name]) !== String(value);
export const asc = field => ({field, direction: 1});
export const desc = field => ({field, direction: -1});
${operators.filter((name) => !["eq", "and", "or", "ne", "asc", "desc"].includes(name)).map((name) => `export const ${name} = () => () => true;`).join("\n")}
export const syncTableCustomIndexes = async () => {};
export const recordAuditChange = () => {};
export default {};`;
const bundled = await build({
  entryPoints: [`${srcDir}/routes/flex.ts`],
  bundle: true, write: false, format: "cjs", platform: "node", packages: "external",
  plugins: [{ name: "isolated-flex", setup(builder) {
    builder.onResolve({ filter: /^@workspace\/db$/ }, () => ({ path: "db", namespace: "test" }));
    builder.onResolve({ filter: /\/lib\/(access|procurementAutomation|uploadStorage|notificationService)$/ }, (args) => ({ path: args.path.split("/").pop(), namespace: "test" }));
    builder.onLoad({ filter: /.*/, namespace: "test" }, (args) => ({ loader: "js", contents:
      args.path === "db" ? dbModule
      : args.path === "access" ? "export const getAuthUser = async r => r.acc?.user; export const effectivePermissions = async () => ['*']; export const hasPermission = () => true; export const can = () => true;"
      : args.path === "uploadStorage" ? "export const resolveUploadPath = () => { throw Error('No test file access'); }; export const firstExistingPath = async (paths) => paths[0]; export const deleteProcurementDocument = async () => {}; export const procurementUploadFolder = () => ''; export const resolveProcurementUploadPath = () => ''; export const saveProcurementDocument = async () => ({});"
      : args.path === "notificationService" ? "export const publishNotification = async () => {}; export default {};"
      : "export const postMatchedPurchaseInvoice = async () => {}; export const isPurchaseInvoicePostable = () => true;" }));
  } }],
  logLevel: "silent",
});

function fixture() {
  const data = {};
  const rows = (name) => data[name] ||= [];
  const table = (name) => new Proxy({ _name: name }, { get: (target, key) => key in target ? target[key] : { name: key } });
  function query(kind, target) {
    let predicate = () => true, values, order, limit = Infinity, promise;
    const execute = () => {
      const name = target._name;
      if (kind === "insert") {
        const created = { id: Math.max(0, ...rows(name).map((row) => row.id)) + 1, organizationId: 1, createdAt: new Date(), isActive: true, currentBalance: 0, openingBalance: 0, ...values };
        rows(name).push(created);
        return [structuredClone(created)];
      }
      const selected = rows(name).filter(predicate);
      if (kind === "update") selected.forEach((row) => Object.assign(row, values));
      if (kind === "delete") data[name] = rows(name).filter((row) => !predicate(row));
      if (order) selected.sort((a, b) => String(a[order.field.name]).localeCompare(String(b[order.field.name])) * order.direction);
      return structuredClone(selected.slice(0, limit));
    };
    const chain = {
      from(value) { target = value; return chain; }, where(value) { predicate = value || (() => true); return chain; },
      orderBy(value) { order = value; return chain; }, limit(value) { limit = value; return chain; }, offset() { return chain; },
      values(value) { values = value; return chain; }, set(value) { values = value; return chain; },
      returning() { return chain; }, innerJoin() { return chain; }, leftJoin() { return chain; }, groupBy() { return chain; },
      then(resolve, reject) { promise ||= Promise.resolve().then(execute); return promise.then(resolve, reject); },
    };
    return chain;
  }
  const db = { select: () => query("select"), insert: (t) => query("insert", t), update: (t) => query("update", t), delete: (t) => query("delete", t),
    transaction: async (fn) => { const before = structuredClone(data); try { return await fn(db); } catch (error) { for (const key of Object.keys(data)) delete data[key]; Object.assign(data, before); throw error; } },
  };
  const module = { exports: {} };
  new Function("require", "module", "exports", "__testDb", bundled.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports, { db, table });
  const router = module.exports.default;
  async function call(method, path, body = {}, params = {}) {
    const route = router.stack.find((layer) => layer.route?.path === path && layer.route.methods[method]);
    assert.ok(route, `${method} ${path} exists`);
    const handlers = route.route.stack.map((layer) => layer.handle);
    const req = { body, params, query: {}, session: { userId: 1 }, authUser: { id: 1, organizationId: 1 }, acc: { org: 1, p: ["*"], user: { id: 1 } }, get: () => "", headers: {} };
    const res = { statusCode: 200, locals: {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; }, send(value) { this.body = value; return this; } };
    for (const handle of handlers) {
      let next = false;
      await handle(req, res, () => { next = true; });
      if (!next) break;
    }
    return res;
  }
  rows("chartOfAccountsTable").push(
    { id: 100, organizationId: 1, accountCode: "1099", accountName: "Custom Bank", accountType: "Asset", isActive: true, isBankCash: true, currentBalance: 0, openingBalance: 0 },
    { id: 101, organizationId: 1, accountCode: "1098", accountName: "Petty Cash", accountType: "Asset", isActive: true, isBankCash: true, currentBalance: 0, openingBalance: 0 },
    { id: 102, organizationId: 1, accountCode: "2300", accountName: "TDS Payable", accountType: "Liability", isActive: true, currentBalance: 0, openingBalance: 0 },
  );
  rows("contactsTable").push({ id: 8, type: "vendor", name: "Spore Supplies", contactCode: "V8" });
  rows("accountsPayableTable").push({ id: 20, organizationId: 1, sourceType: "Manual", entryType: "Bill", vendorId: 8, vendorName: "Spore Supplies", billNumber: "BILL-77", billDate: "2026-09-01", dueDate: "2026-12-30", amount: 1000, paidAmount: 0, adjustedAmount: 0, approvalStatus: "Approved", status: "Pending" });
  return { call, rows };
}

test("bill payment: TDS, bank charges and fees post on their own lines; the bill and party ledger see only the amount", async () => {
  const f = fixture();
  const options = await f.call("get", "/vendor-payments/accounts");
  assert.equal(options.statusCode, 200);
  assert.ok(options.body.some((account) => account.id === 100 && account.isBankCash === true));
  const ledgerId = f.rows("chartOfAccountsTable").find((row) => row.accountCode === "5150").id;
  const feesId = f.rows("chartOfAccountsTable").find((row) => row.systemRole === "transaction_fees").id;
  const base = { vendorName: "Spore Supplies", invoiceReference: "BILL-77", payableId: 20, amount: 1000, settlementAccountId: 100, recordImmediately: true, paymentDate: "2026-09-10" };

  // Refused: TDS without an account, charges "paid from" the Bank Charges ledger.
  assert.equal((await f.call("post", "/vendor-payments", { ...base, tdsAmount: 10 })).statusCode, 400);
  assert.equal((await f.call("post", "/vendor-payments", { ...base, bankCharges: 5, chargesPaidFromAccountId: ledgerId })).statusCode, 400);
  assert.equal(f.rows("vendorPaymentsTable").length, 0);

  const res = await f.call("post", "/vendor-payments", { ...base, tdsAmount: 10, tdsAccountId: 102, bankCharges: 5, chargesPaidFromAccountId: 101, transactionFees: 2 });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  const [payment] = f.rows("vendorPaymentsTable");
  assert.equal(payment.status, "Approved");
  const journal = f.rows("journalEntriesTable").find((row) => row.id === payment.journalEntryId);
  assert.equal(journal.sourceType, "Vendor Payment");
  assert.equal(journal.metadata.amount, 1000);
  const lines = f.rows("journalLinesTable").filter((line) => line.journalEntryId === journal.id);
  const at = (id) => lines.filter((line) => Number(line.accountId) === id).map((line) => [line.debit || 0, line.credit || 0]);
  const payable = f.rows("chartOfAccountsTable").find((row) => row.accountCode === "2100").id;
  assert.deepEqual(at(payable), [[1000, 0]], "the payable is settled by the amount only");
  assert.deepEqual(at(102), [[0, 10]], "TDS to the chosen account");
  assert.deepEqual(at(100), [[0, 990], [0, 2]], "the bank pays amount - TDS, then the fee");
  assert.deepEqual(at(101), [[0, 5]], "charges paid from the chosen account");
  assert.deepEqual(at(ledgerId), [[5, 0]]);
  assert.deepEqual(at(feesId), [[2, 0]]);
  assert.equal(journal.totalDebit, journal.totalCredit);
  const bill = f.rows("accountsPayableTable").find((row) => row.id === 20);
  assert.equal(bill.paidAmount, 1000);
  assert.equal(bill.status, "Paid");
});
