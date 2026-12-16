import assert from "node:assert/strict";
import test from "node:test";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

// Bulk receipts/payments posted through the real accounts router against an
// in-memory database double (never import @workspace/db: it connects).
const schemaDir = new URL("../../../lib/db/src/schema/", import.meta.url);
const tableNames = new Set();
for (const file of await readdir(schemaDir))
  for (const match of (await readFile(new URL(file, schemaDir), "utf8")).matchAll(/export const (\w+Table)\b/g)) tableNames.add(match[1]);
const dbModule = `export const db = __testDb.db;
${[...tableNames].map((name) => `export const ${name} = __testDb.table('${name}');`).join("\n")}
export const eq = (field, value) => row => String(row[field.name]) === String(value);
export const and = (...conditions) => row => conditions.every(condition => condition(row));
export const asc = field => ({field, direction: 1});
export const desc = field => ({field, direction: -1});
export const syncTableCustomIndexes = async () => {};`;

const bundled = await build({
  entryPoints: [fileURLToPath(new URL("../src/routes/accounts.ts", import.meta.url))],
  bundle: true, write: false, format: "cjs", platform: "node", packages: "external",
  plugins: [{
    name: "isolated-accounts",
    setup(builder) {
      builder.onResolve({ filter: /^@workspace\/db$/ }, () => ({ path: "db", namespace: "test" }));
      builder.onResolve({ filter: /\/lib\/(access|procurementAutomation|uploadStorage)$/ }, (args) => ({ path: args.path.split("/").pop(), namespace: "test" }));
      builder.onLoad({ filter: /.*/, namespace: "test" }, (args) => ({
        contents: args.path === "db"
          ? dbModule
          : args.path === "access"
            ? "export const getAuthUser = async r => r.acc.user; export const effectivePermissions = async () => ['*'];"
            : args.path === "uploadStorage"
              ? "export const resolveUploadPath = () => { throw Error('No test file access'); }; export const firstExistingPath = async (paths) => paths[0];"
              : "export const postMatchedPurchaseInvoice = async () => {}; export const isPurchaseInvoicePostable = () => true;",
        loader: "js",
      }));
    },
  }],
});

function fixture(seed) {
  let data = structuredClone(seed);
  let failTable = "";
  const table = (name) => new Proxy({ _name: name }, { get: (target, key) => key in target ? target[key] : { name: key } });
  const rows = (name) => data[name] ||= [];
  function query(kind, target) {
    let predicate = () => true, values, order, limit = Infinity, promise;
    const execute = () => {
      const name = target._name;
      if (kind === "insert") {
        if (failTable === name) throw new Error("Injected write failure");
        const created = { id: Math.max(0, ...rows(name).map((row) => row.id)) + 1, organizationId: 1, createdAt: new Date(), currentBalance: 0, openingBalance: 0, ...values };
        rows(name).push(created);
        return [structuredClone(created)];
      }
      let selected = rows(name).filter(predicate);
      if (kind === "update") selected.forEach((row) => Object.assign(row, structuredClone(values)));
      if (kind === "delete") data[name] = rows(name).filter((row) => !predicate(row));
      if (order) selected.sort((a, b) => String(a[order.field.name]).localeCompare(String(b[order.field.name])) * order.direction);
      return structuredClone(selected.slice(0, limit));
    };
    const chain = {
      from(value) { target = value; return chain; }, where(value) { predicate = value; return chain; },
      orderBy(value) { order = value; return chain; }, limit(value) { limit = value; return chain; },
      values(value) { values = value; return chain; }, set(value) { values = value; return chain; },
      returning() { return chain; },
      then(resolve, reject) { promise ||= Promise.resolve().then(execute); return promise.then(resolve, reject); },
    };
    return chain;
  }
  const db = {
    select: () => query("select"), insert: (t) => query("insert", t), update: (t) => query("update", t), delete: (t) => query("delete", t),
    transaction: async (fn) => {
      const before = structuredClone(data);
      try { return await fn(db); } catch (error) { data = before; throw error; }
    },
  };
  const module = { exports: {} };
  new Function("require", "module", "exports", "__testDb", bundled.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports, { db, table });
  const router = module.exports.default;
  async function call(method, path, body = {}, query = {}) {
    const route = router.stack.find((layer) => layer.route?.path === path && layer.route.methods[method]);
    assert.ok(route, `${method} ${path} exists`);
    const res = { statusCode: 200, locals: {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
    const req = { body, params: {}, query, acc: { org: 1, p: ["*"], user: { id: 7 } }, res };
    await route.route.stack[0].handle(req, res);
    return res;
  }
  return { call, rows, fail: (name) => { failTable = name; }, exports: module.exports };
}

const accounts = [
  { id: 100, organizationId: 1, accountCode: "1010", accountName: "CANARA-357", accountType: "Asset", isActive: true, currentBalance: 0, openingBalance: 0 },
  { id: 101, organizationId: 1, accountCode: "5150", accountName: "Bank Charges", accountType: "Expense", isActive: true, currentBalance: 0, openingBalance: 0 },
  { id: 102, organizationId: 1, accountCode: "5160", accountName: "Miscellaneous Expenses", accountType: "Expense", isActive: true, currentBalance: 0, openingBalance: 0 },
  { id: 103, organizationId: 1, accountCode: "1100", accountName: "Accounts Receivable", accountType: "Asset", isActive: true, currentBalance: 0, openingBalance: 0 },
  { id: 104, organizationId: 1, accountCode: "2100", accountName: "Accounts Payable", accountType: "Liability", isActive: true, currentBalance: 0, openingBalance: 0 },
];
const contacts = [
  { id: 1, type: "client", name: "AK Mushrooms", contactCode: "C1" },
  { id: 2, type: "vendor", name: "Spore Supplies", contactCode: "V1" },
];
const customerSeed = () => ({
  chartOfAccountsTable: structuredClone(accounts),
  contactsTable: contacts,
  accountsReceivableTable: [
    { id: 10, organizationId: 1, sourceType: "Manual", entryType: "Invoice", clientId: 1, clientName: "AK Mushrooms", invoiceNumber: "INV-001", invoiceDate: "2026-11-01", dueDate: "2026-11-30", amount: 1000, receivedAmount: 0, adjustedAmount: 0, approvalStatus: "Approved", status: "Pending" },
    { id: 11, organizationId: 1, sourceType: "Manual", entryType: "Invoice", clientId: 1, clientName: "AK Mushrooms", invoiceNumber: "INV-002", invoiceDate: "2026-11-02", dueDate: "2026-11-30", amount: 500, receivedAmount: 0, adjustedAmount: 0, approvalStatus: "Approved", status: "Pending" },
    { id: 12, organizationId: 1, sourceType: "Sales Invoice", sourceId: 5, entryType: "Invoice", clientId: 1, clientName: "AK Mushrooms", invoiceNumber: "SI-005", invoiceDate: "2026-11-03", dueDate: "2026-11-30", amount: 300, receivedAmount: 0, adjustedAmount: 0, approvalStatus: "Approved", status: "Pending" },
  ],
  salesInvoicesTable: [{ id: 5, invoiceNumber: "SI-005", clientId: 1, clientName: "AK Mushrooms", status: "Approved", grandTotal: 300, balanceDue: 300, amountPaid: 0, invoiceDate: "2026-11-03", dueDate: "2026-11-30" }],
  salesPaymentsTable: [],
});
const receipt = (extra = {}) => ({
  partyType: "customer", partyId: 1, requestId: "req-customer-1", paymentDate: "2026-11-10", paymentMethod: "Bank Transfer",
  settlementAccountId: 100, controlAccountId: 103, tdsAmount: 18, tdsAccountId: 102, bankCharges: 0, advanceAmount: 200, notes: "November settlement",
  allocations: [
    { itemId: 10, amount: 1000, expectedOutstanding: 1000 },
    { itemId: 11, amount: 200, expectedOutstanding: 500 },
    { itemId: 12, amount: 300, expectedOutstanding: 300 },
  ],
  ...extra,
});

test("bulk receipt posts ONE balanced journal with a single bank line and updates every invoice", async () => {
  const f = fixture(customerSeed());
  const res = await f.call("post", "/bulk-payments", receipt());
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  const journals = f.rows("journalEntriesTable");
  assert.equal(journals.length, 1, "exactly one journal");
  const [journal] = journals;
  assert.equal(journal.sourceType, "Customer Bulk Receipt");
  assert.equal(journal.totalDebit, journal.totalCredit);
  const lines = f.rows("journalLinesTable").filter((line) => line.journalEntryId === journal.id);
  const bankLines = lines.filter((line) => line.accountId === 100);
  assert.equal(bankLines.length, 1, "one bank line");
  assert.equal(bankLines[0].debit, 1682, "1500 allocated + 200 advance - 18 TDS");
  assert.equal(lines.find((line) => line.accountId === 102).debit, 18);
  const arLines = lines.filter((line) => line.accountId === 103);
  assert.deepEqual(arLines.map((line) => [line.metadata.documentReference, line.credit]), [["INV-001", 1000], ["INV-002", 200], ["SI-005", 300], ["Advance", 200]]);
  assert.equal(arLines[0].metadata.arId, 10);

  const ar = Object.fromEntries(f.rows("accountsReceivableTable").map((row) => [row.id, row]));
  assert.equal(ar[10].receivedAmount, 1000);
  assert.equal(ar[10].status, "Received");
  assert.equal(ar[11].receivedAmount, 200);
  assert.equal(ar[11].status, "Partial");
  const invoice = f.rows("salesInvoicesTable")[0];
  assert.equal(invoice.status, "Paid");
  assert.equal(Number(invoice.balanceDue), 0);
  const [payment] = f.rows("salesPaymentsTable");
  assert.equal(payment.bulkPaymentId, res.body.id);
  assert.equal(payment.journalEntryId, journal.id);
  assert.equal(Number(payment.tdsAmount), 3.6, "TDS shared in proportion: 18 × 300/1500");
  const [advance] = f.rows("partyLedgerEntriesTable");
  assert.equal(advance.amount, 200);
  assert.equal(advance.bulkPaymentId, res.body.id);

  const [bulk] = f.rows("bulkPaymentsTable");
  assert.equal(bulk.bulkNumber, "BR-000001");
  assert.equal(bulk.status, "Posted");
  assert.equal(bulk.netAmount, 1682);
  assert.match(bulk.reference, /AK Mushrooms – INV-001, INV-002, SI-005, Advance$/);
  assert.match(bulk.notes, /^Bulk receipt – AK Mushrooms – INV-001, INV-002, SI-005, Advance \| November settlement$/);
  assert.equal(journal.reference, bulk.reference);
  assert.match(res.locals.auditDescription, /bulk receipt BR-000001 .* AK Mushrooms settling INV-001, INV-002, SI-005/);

  const retry = await f.call("post", "/bulk-payments", receipt());
  assert.equal(retry.body.id, bulk.id, "same request id returns the same bulk payment");
  assert.equal(f.rows("journalEntriesTable").length, 1, "retry does not post again");
});

test("bulk receipt is all-or-nothing: a failure part-way leaves nothing posted", async () => {
  const f = fixture(customerSeed());
  f.fail("salesPaymentsTable");
  const res = await f.call("post", "/bulk-payments", receipt());
  assert.equal(res.statusCode, 400);
  assert.equal(f.rows("journalEntriesTable").length, 0);
  assert.equal(f.rows("journalLinesTable").length, 0);
  assert.equal(f.rows("bulkPaymentsTable").length, 0);
  assert.equal(f.rows("accountsReceivableTable").find((row) => row.id === 10).receivedAmount, 0);
  assert.equal(f.rows("partyLedgerEntriesTable").length, 0);
});

test("bulk receipt refuses when an outstanding changed since the user loaded it", async () => {
  const f = fixture(customerSeed());
  const res = await f.call("post", "/bulk-payments", receipt({ allocations: [{ itemId: 11, amount: 200, expectedOutstanding: 450 }] }));
  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /INV-002: outstanding changed/);
  assert.equal(f.rows("journalEntriesTable").length, 0);
});

test("bulk receipt refuses over-allocation and a duplicate typed reference", async () => {
  const f = fixture(customerSeed());
  const over = await f.call("post", "/bulk-payments", receipt({ allocations: [{ itemId: 11, amount: 600 }] }));
  assert.equal(over.statusCode, 400);
  assert.match(over.body.error, /cannot exceed its outstanding/);
  f.rows("salesPaymentsTable").push({ id: 1, invoiceId: 99, reference: "UTR-77", amount: 1 });
  const dup = await f.call("post", "/bulk-payments", receipt({ reference: "UTR-77" }));
  assert.equal(dup.statusCode, 409);
});

test("bulk vendor payment: Dr Payable per bill, bank credit for the amount and a separate one for charges, vendor payments approved and linked", async () => {
  const f = fixture({
    chartOfAccountsTable: structuredClone(accounts),
    contactsTable: contacts,
    accountsPayableTable: [
      { id: 20, organizationId: 1, sourceType: "Purchase Invoice", sourceId: 30, entryType: "Bill", vendorId: 2, vendorName: "Spore Supplies", billNumber: "PI-001", billDate: "2026-11-01", dueDate: "2026-12-01", amount: 800, paidAmount: 0, adjustedAmount: 0, approvalStatus: "Approved", status: "Pending" },
      { id: 21, organizationId: 1, sourceType: "Manual", entryType: "Bill", vendorId: 2, vendorName: "Spore Supplies", billNumber: "BILL-9", billDate: "2026-11-02", dueDate: "2026-12-01", amount: 400, paidAmount: 100, adjustedAmount: 0, approvalStatus: "Approved", status: "Partial" },
    ],
    purchaseInvoicesTable: [{ id: 30, organizationId: 1, invoiceNumber: "PI-001", vendorName: "Spore Supplies", status: "Unpaid", invoiceDate: "2026-11-01" }],
    vendorPaymentsTable: [],
  });
  const res = await f.call("post", "/bulk-payments", {
    partyType: "vendor", partyId: 2, requestId: "req-vendor-1", paymentDate: "2026-11-12", paymentMethod: "Bank Transfer",
    settlementAccountId: 100, controlAccountId: 104, tdsAmount: 20, tdsAccountId: 102, bankCharges: 5, chargesAccountId: 101,
    allocations: [{ itemId: 20, amount: 800, expectedOutstanding: 800 }, { itemId: 21, amount: 300, expectedOutstanding: 300 }],
  });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  const [journal] = f.rows("journalEntriesTable");
  assert.equal(journal.sourceType, "Vendor Bulk Payment");
  const lines = f.rows("journalLinesTable");
  // The vendor's amount and the bank charges leave the bank as separate lines.
  assert.deepEqual(lines.filter((line) => line.accountId === 100).map((line) => line.credit), [1080, 5], "1100 - 20 TDS, then 5 charges");
  assert.deepEqual(lines.filter((line) => line.accountId === 101).map((line) => [line.debit, line.credit]), [[5, 0]]);
  assert.equal(f.rows("bulkPaymentsTable")[0].chargesPaidFromAccountId, 100);
  assert.equal(f.rows("accountsPayableTable").find((row) => row.id === 20).paidAmount, 800, "charges do not touch the payable");
  assert.deepEqual(lines.filter((line) => line.accountId === 104).map((line) => line.debit), [800, 300]);
  const bills = Object.fromEntries(f.rows("accountsPayableTable").map((row) => [row.id, row]));
  assert.equal(bills[20].status, "Paid");
  assert.equal(bills[21].paidAmount, 400);
  assert.equal(bills[21].status, "Paid");
  assert.equal(f.rows("purchaseInvoicesTable")[0].status, "Paid");
  const [vendorPayment] = f.rows("vendorPaymentsTable");
  assert.equal(vendorPayment.status, "Approved");
  assert.equal(vendorPayment.bulkPaymentId, res.body.id);
  assert.equal(vendorPayment.journalEntryId, journal.id);
  assert.equal(f.rows("bulkPaymentsTable")[0].bulkNumber, "BP-000001");
});
