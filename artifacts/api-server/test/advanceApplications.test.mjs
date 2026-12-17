import assert from "node:assert/strict";
import test from "node:test";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

// Advances recorded on their own, then applied to an invoice/bill by the user,
// through the real accounts and deletion-requests routers against an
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

const src = (path) => JSON.stringify(fileURLToPath(new URL(`../src/${path}`, import.meta.url)));
const bundled = await build({
  stdin: {
    contents: `export { default as deletion } from ${src("routes/deletionRequests.ts")};
export { default as accounts } from ${src("routes/accounts.ts")};
export * as rules from ${src("lib/advanceApplications.ts")};`,
    resolveDir: fileURLToPath(new URL("../src/", import.meta.url)), loader: "ts",
  },
  bundle: true, write: false, format: "cjs", platform: "node", packages: "external",
  plugins: [{
    name: "isolated",
    setup(builder) {
      builder.onResolve({ filter: /^@workspace\/db$/ }, () => ({ path: "db", namespace: "test" }));
      builder.onResolve({ filter: /\/lib\/(access|procurementAutomation|uploadStorage)$|^\.\/(access|procurementAutomation|uploadStorage)$/ }, (args) => ({ path: args.path.split("/").pop(), namespace: "test" }));
      builder.onLoad({ filter: /.*/, namespace: "test" }, (args) => ({
        contents: args.path === "db"
          ? dbModule
          : args.path === "access"
            ? `export const getAuthUser = async r => r.testUser || r.acc?.user;
               export const effectivePermissions = async u => u.permissions || ['*'];
               export const organizationId = () => 1;`
            : args.path === "uploadStorage"
              ? "export const resolveUploadPath = () => { throw Error('No test file access'); }; export const firstExistingPath = async (paths) => paths[0];"
              : "export const postMatchedPurchaseInvoice = async () => {}; export const isPurchaseInvoicePostable = () => true;",
        loader: "js",
      }));
    },
  }],
});

const superAdmin = { id: 1, displayName: "Admin", permissions: ["*"] };

function fixture(seed) {
  let data = structuredClone(seed);
  const table = (name) => new Proxy({ _name: name }, { get: (target, key) => key in target ? target[key] : { name: key } });
  const rows = (name) => data[name] ||= [];
  function query(kind, target) {
    let predicate = () => true, values, order, limit = Infinity, promise;
    const execute = () => {
      const name = target._name;
      if (kind === "insert") {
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
  async function call(router, method, path, { body = {}, query = {}, params = {}, user = superAdmin } = {}) {
    const route = router.stack.find((layer) => layer.route?.path === path && layer.route.methods[method]);
    assert.ok(route, `${method} ${path} exists`);
    const res = { statusCode: 200, locals: {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; }, send() { return this; }, redirect() { return this; } };
    const req = { body, params, query, testUser: user, acc: { org: 1, p: ["*"], user }, res };
    await route.route.stack[0].handle(req, res);
    return res;
  }
  return {
    rows,
    accounts: (method, path, options) => call(module.exports.accounts, method, path, options),
    deletion: (method, path, options) => call(module.exports.deletion, method, path, options),
  };
}
const { rules } = await (async () => {
  const module = { exports: {} };
  new Function("require", "module", "exports", "__testDb", bundled.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports, { db: {}, table: () => ({}) });
  return module.exports;
})();

const accounts = [
  { id: 100, organizationId: 1, accountCode: "1010", accountName: "CANARA-357", accountType: "Asset", isActive: true, currentBalance: 0, openingBalance: 0 },
  { id: 101, organizationId: 1, accountCode: "5150", accountName: "Bank Charges", accountType: "Expense", isActive: true, currentBalance: 0, openingBalance: 0 },
  { id: 103, organizationId: 1, accountCode: "1100", accountName: "Accounts Receivable", accountType: "Asset", isActive: true, currentBalance: 0, openingBalance: 0 },
  { id: 104, organizationId: 1, accountCode: "2100", accountName: "Accounts Payable", accountType: "Liability", isActive: true, currentBalance: 0, openingBalance: 0 },
];
const contacts = [
  { id: 1, type: "client", name: "AK Mushrooms", contactCode: "C1" },
  { id: 2, type: "vendor", name: "Spore Supplies", contactCode: "V1" },
  { id: 3, type: "vendor", name: "Other Vendor", contactCode: "V2" },
];
const users = [{ id: 1, displayName: "Admin" }];
const round = (value) => Math.round(value * 100) / 100;
const netOn = (f, accountId) => round(f.rows("journalLinesTable").filter((line) => line.accountId === accountId).reduce((sum, line) => sum + line.debit - line.credit, 0));

const vendorSeed = () => ({
  chartOfAccountsTable: structuredClone(accounts),
  contactsTable: contacts,
  usersTable: users,
  purchaseInvoicesTable: [{ id: 30, organizationId: 1, invoiceNumber: "PI-030", vendorId: 2, vendorName: "Spore Supplies", invoiceDate: "2026-12-10", dueDate: "2027-01-10", amount: 25000, status: "Unpaid" }],
  accountsPayableTable: [
    { id: 20, organizationId: 1, sourceType: "Purchase Invoice", sourceId: 30, entryType: "Bill", vendorId: 2, vendorName: "Spore Supplies", billNumber: "PI-030", billDate: "2026-12-10", dueDate: "2027-01-10", amount: 25000, paidAmount: 0, adjustedAmount: 0, approvalStatus: "Approved", status: "Pending" },
    { id: 21, organizationId: 1, sourceType: "Manual", entryType: "Bill", vendorId: 2, vendorName: "Spore Supplies", billNumber: "BILL-9", billDate: "2026-11-20", dueDate: "2026-12-20", amount: 4000, paidAmount: 0, adjustedAmount: 0, approvalStatus: "Approved", status: "Pending" },
  ],
  vendorPaymentsTable: [],
});
const customerSeed = () => ({
  chartOfAccountsTable: structuredClone(accounts),
  contactsTable: contacts,
  usersTable: users,
  accountsReceivableTable: [
    { id: 10, organizationId: 1, sourceType: "Manual", entryType: "Invoice", clientId: 1, clientName: "AK Mushrooms", invoiceNumber: "INV-001", invoiceDate: "2026-11-05", dueDate: "2026-11-30", amount: 1000, receivedAmount: 0, adjustedAmount: 0, approvalStatus: "Approved", status: "Pending" },
    { id: 12, organizationId: 1, sourceType: "Sales Invoice", sourceId: 5, entryType: "Invoice", clientId: 1, clientName: "AK Mushrooms", invoiceNumber: "SI-005", invoiceDate: "2026-11-03", dueDate: "2026-11-30", amount: 300, receivedAmount: 0, adjustedAmount: 0, approvalStatus: "Approved", status: "Pending" },
  ],
  salesInvoicesTable: [{ id: 5, organizationId: 1, invoiceNumber: "SI-005", clientId: 1, clientName: "AK Mushrooms", status: "Approved", grandTotal: 300, balanceDue: 300, amountPaid: 0, invoiceDate: "2026-11-03", dueDate: "2999-11-30" }],
  salesPaymentsTable: [],
});

// "Record Advance": a ledger payment with nothing allocated.
const recordAdvance = (f, partyType, partyId, amount, paymentDate, requestId) => f.accounts("post", "/bulk-payments", {
  body: { partyType, partyId, requestId, paymentDate, paymentMethod: "Bank Transfer", settlementAccountId: 100, controlAccountId: partyType === "vendor" ? 104 : 103, tdsAmount: 0, bankCharges: 0, advanceAmount: amount, allocations: [] },
});
const apply = (f, body) => f.accounts("post", "/advance-applications", { body: { requestId: `apply-${Math.random().toString(36).slice(2)}`, ...body } });

// ── pure rules ──────────────────────────────────────────────────────────────
test("rules: adjusted on the later of the advance and document dates; control account nets to zero", () => {
  const doc = { id: 20, sourceType: "Manual", sourceId: null, documentNumber: "BILL-1", documentDate: "2026-12-10", outstanding: 500 };
  const advances = [{ id: 7, entryDate: "2026-12-01", reference: "BP-1 / Advance", amount: 300, journalEntryId: 9 }, { id: 8, entryDate: "2026-12-15", reference: "BP-2 / Advance", amount: 400, journalEntryId: 10 }];
  const plan = rules.planAdvanceApplication("vendor", 104, doc, advances, [{ advanceEntryId: 7, amount: 300 }, { advanceEntryId: 8, amount: 150 }]);
  assert.equal(plan.total, 450);
  assert.deepEqual(plan.items.map((item) => [item.entryDate, item.remaining]), [["2026-12-10", 0], ["2026-12-15", 250]]);
  const [first] = plan.items;
  assert.deepEqual(first.lines.map((line) => [line.accountId, line.debit, line.credit, line.metadata.apId ?? null, Boolean(line.metadata.advance)]), [[104, 300, 0, 20, false], [104, 0, 300, null, true]]);
  const customer = rules.planAdvanceApplication("customer", 103, { ...doc, documentNumber: "INV-1" }, advances, [{ advanceEntryId: 7, amount: 100 }]);
  assert.deepEqual(customer.items[0].lines.map((line) => [line.debit, line.credit, line.metadata.arId ?? null]), [[100, 0, null], [0, 100, 20]]);
});

test("rules: refuses more than the advance, more than the outstanding, a stale outstanding and unknown advances", () => {
  const doc = { id: 20, sourceType: "Manual", sourceId: null, documentNumber: "BILL-1", documentDate: "2026-12-10", outstanding: 500 };
  const advances = [{ id: 7, entryDate: "2026-12-01", reference: "ADV-1", amount: 300, journalEntryId: 9 }, { id: 8, entryDate: "2026-12-01", reference: "ADV-2", amount: 400, journalEntryId: 10 }];
  assert.throws(() => rules.planAdvanceApplication("vendor", 104, doc, advances, [{ advanceEntryId: 7, amount: 301 }]), /available 300/);
  assert.throws(() => rules.planAdvanceApplication("vendor", 104, doc, advances, [{ advanceEntryId: 7, amount: 300 }, { advanceEntryId: 8, amount: 201 }]), /cannot exceed its outstanding 500/);
  assert.throws(() => rules.planAdvanceApplication("vendor", 104, doc, advances, [{ advanceEntryId: 7, amount: 10 }], 450), /outstanding changed/);
  assert.throws(() => rules.planAdvanceApplication("vendor", 104, doc, advances, [{ advanceEntryId: 99, amount: 10 }]), /no longer available/);
  assert.throws(() => rules.planAdvanceApplication("vendor", 104, doc, advances, [{ advanceEntryId: 7, amount: 5 }, { advanceEntryId: 7, amount: 5 }]), /selected twice/);
  assert.throws(() => rules.planAdvanceApplication("vendor", 104, doc, advances, [{ advanceEntryId: 7, amount: 0 }]), /at least one advance/);
  assert.throws(() => rules.planAdvanceApplication("vendor", 104, null, advances, [{ advanceEntryId: 7, amount: 5 }]), /no longer open/);
});

// ── vendor: advance before the bill, applied, then the rest paid ─────────────
test("vendor: advance paid before the bill, applied as a part payment, rest paid; ledger, statement and COA history agree", async () => {
  const f = fixture(vendorSeed());
  const advance = await recordAdvance(f, "vendor", 2, 10000, "2026-12-01", "adv-v-1");
  assert.equal(advance.statusCode, 201, JSON.stringify(advance.body));
  const listed = await f.accounts("get", "/vendor-ledger/:id/advances", { params: { id: "2" } });
  assert.deepEqual(listed.body.map((row) => [row.entryDate, row.amount]), [["2026-12-01", 10000]]);

  const res = await apply(f, { partyType: "vendor", partyId: 2, documentId: 20, expectedOutstanding: 25000, applications: [{ advanceEntryId: listed.body[0].id, amount: 10000 }] });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(res.body.outstanding, 15000);
  const adjustment = f.rows("journalEntriesTable").find((row) => row.sourceType === "Advance Adjustment");
  assert.equal(adjustment.reference, "AA-000001");
  assert.equal(adjustment.entryDate, "2026-12-10", "adjusted on the bill date, after the advance date");
  const bill = f.rows("accountsPayableTable").find((row) => row.id === 20);
  assert.equal(bill.paidAmount, 10000);
  assert.equal(bill.status, "Partial");
  assert.equal(f.rows("purchaseInvoicesTable")[0].status, "Partially Paid");
  const [adjPayment] = f.rows("vendorPaymentsTable");
  assert.deepEqual([adjPayment.paymentMode, adjPayment.amount, adjPayment.journalEntryId, adjPayment.payableId], ["Advance Adjustment", 10000, adjustment.id, 20]);
  const [piece] = f.rows("partyLedgerEntriesTable");
  assert.deepEqual([piece.linkedApId, piece.appliedJournalEntryId, piece.amount], [20, adjustment.id, 10000]);
  assert.deepEqual((await f.accounts("get", "/vendor-ledger/:id/advances", { params: { id: "2" } })).body, [], "nothing left to apply");
  // The adjustment moves no money: the bank only saw the advance.
  assert.equal(netOn(f, 100), -10000);

  const rest = await f.accounts("post", "/bulk-payments", { body: {
    partyType: "vendor", partyId: 2, requestId: "pay-rest", paymentDate: "2026-12-20", paymentMethod: "Bank Transfer", settlementAccountId: 100, controlAccountId: 104,
    tdsAmount: 0, bankCharges: 0, advanceAmount: 0, allocations: [{ itemId: 20, amount: 15000, expectedOutstanding: 15000 }],
  } });
  assert.equal(rest.statusCode, 201, JSON.stringify(rest.body));
  assert.equal(f.rows("accountsPayableTable").find((row) => row.id === 20).status, "Paid");
  assert.equal(f.rows("purchaseInvoicesTable")[0].status, "Paid");

  const ledger = await f.accounts("get", "/vendor-ledger", { query: {} });
  const vendor = ledger.body.find((row) => Number(row.vendorId) === 2);
  assert.equal(vendor.billed, 29000);
  assert.equal(vendor.paid, 25000, "10,000 advance + 15,000 payment, the adjustment not counted again");
  assert.equal(vendor.closingBalance, 4000, "only BILL-9 is still owed");
  const appliedRecord = vendor.records.find((row) => row.sourceType === "Advance Applied");
  assert.deepEqual([appliedRecord.billedDate, appliedRecord.paidAmount, appliedRecord.status], ["2026-12-01", 10000, "Advance applied to PI-030"]);
  const billRecord = vendor.records.find((row) => row.billNumber === "PI-030");
  assert.equal(billRecord.paidAmount, 25000);
  assert.deepEqual(billRecord.payments.map((row) => [row.amount, row.advanceAdjustment]).sort(), [[10000, true], [15000, false]]);

  // As of 5 Dec (before the bill) the vendor holds our advance.
  const asOf = await f.accounts("get", "/vendor-ledger", { query: { dateTo: "2026-12-05" } });
  assert.equal(asOf.body.find((row) => Number(row.vendorId) === 2).closingBalance, round(4000 - 10000));

  // COA history: the bank shows the advance on its payment date; Accounts
  // Payable shows the bill, the advance, the adjustment pair and the payment,
  // with no extra "payment made" line for the part settled by the advance.
  const coa = (await f.accounts("get", "/coa")).body;
  const bank = coa.find((row) => row.id === 100);
  assert.deepEqual(bank.lines.map((line) => [line.entryDate, line.debit, line.credit]), [["2026-12-01", 0, 10000], ["2026-12-20", 0, 15000]]);
  const payable = coa.find((row) => row.id === 104);
  assert.equal(payable.lines.filter((line) => String(line.id).startsWith("ap-hist-pay-20")).length, 0, "no derived duplicate payment for PI-030");
  const adjustmentLines = payable.lines.filter((line) => line.journalEntryId === adjustment.id);
  assert.deepEqual(adjustmentLines.map((line) => [line.entryDate, line.debit, line.credit]).sort(), [["2026-12-10", 0, 10000], ["2026-12-10", 10000, 0]]);
  assert.equal(payable.lines.at(-1).runningBalance, -4000, "Payable closes at the 4,000 still owed on BILL-9 (credit balance)");
});

test("vendor: a manual bill settled partly by an advance lists the adjustment as its payment", async () => {
  const f = fixture(vendorSeed());
  await recordAdvance(f, "vendor", 2, 1500, "2026-11-25", "adv-v-2");
  const [advance] = (await f.accounts("get", "/vendor-ledger/:id/advances", { params: { id: "2" } })).body;
  const res = await apply(f, { partyType: "vendor", partyId: 2, documentId: 21, applications: [{ advanceEntryId: advance.id, amount: 1000 }] });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(f.rows("journalEntriesTable").find((row) => row.sourceType === "Advance Adjustment").entryDate, "2026-11-25", "advance paid after the bill: its own date");
  assert.equal(f.rows("accountsPayableTable").find((row) => row.id === 21).paidAmount, 1000);
  assert.equal(f.rows("vendorPaymentsTable").length, 0, "manual bills carry no vendor payment record");
  const left = (await f.accounts("get", "/vendor-ledger/:id/advances", { params: { id: "2" } })).body;
  assert.deepEqual(left.map((row) => row.amount), [500], "the rest of the advance stays available");
  const vendor = (await f.accounts("get", "/vendor-ledger", { query: {} })).body.find((row) => Number(row.vendorId) === 2);
  const bill = vendor.records.find((row) => row.billNumber === "BILL-9");
  assert.deepEqual(bill.payments.map((row) => [row.amount, row.paymentMethod, row.advanceAdjustment]), [[1000, "Advance Adjustment", true]]);
  assert.equal(vendor.paid, 1500);
  assert.equal(vendor.closingBalance, round(29000 - 1500));
});

test("vendor: refuses another party's advance, over-application, and a retry posts nothing twice", async () => {
  const f = fixture(vendorSeed());
  await recordAdvance(f, "vendor", 3, 500, "2026-12-01", "adv-other");
  await recordAdvance(f, "vendor", 2, 2000, "2026-12-01", "adv-own");
  const [other] = (await f.accounts("get", "/vendor-ledger/:id/advances", { params: { id: "3" } })).body;
  const [own] = (await f.accounts("get", "/vendor-ledger/:id/advances", { params: { id: "2" } })).body;
  const wrongParty = await apply(f, { partyType: "vendor", partyId: 2, documentId: 21, applications: [{ advanceEntryId: other.id, amount: 100 }] });
  assert.equal(wrongParty.statusCode, 409);
  const tooMuch = await apply(f, { partyType: "vendor", partyId: 2, documentId: 21, applications: [{ advanceEntryId: own.id, amount: 2001 }] });
  assert.equal(tooMuch.statusCode, 400);
  assert.match(tooMuch.body.error, /available 2000/);
  const body = { partyType: "vendor", partyId: 2, documentId: 21, requestId: "same-request", applications: [{ advanceEntryId: own.id, amount: 600 }] };
  assert.equal((await apply(f, body)).statusCode, 201);
  const again = await apply(f, body);
  assert.equal(again.body.repeated, true);
  assert.equal(f.rows("journalEntriesTable").filter((row) => row.sourceType === "Advance Adjustment").length, 1);
  assert.equal(f.rows("accountsPayableTable").find((row) => row.id === 21).paidAmount, 600);
});

// ── customer ─────────────────────────────────────────────────────────────────
test("customer: advance applied to a sales invoice and a manual invoice; ledger and AR history count it once", async () => {
  const f = fixture(customerSeed());
  assert.equal((await recordAdvance(f, "customer", 1, 500, "2026-11-10", "adv-c-1")).statusCode, 201);
  const [advance] = (await f.accounts("get", "/customer-ledger/:id/advances", { params: { id: "1" } })).body;
  const toSales = await apply(f, { partyType: "customer", partyId: 1, documentId: 12, applications: [{ advanceEntryId: advance.id, amount: 300 }] });
  assert.equal(toSales.statusCode, 201, JSON.stringify(toSales.body));
  const invoice = f.rows("salesInvoicesTable")[0];
  assert.equal(invoice.status, "Paid");
  assert.equal(Number(invoice.balanceDue), 0);
  const [salesPayment] = f.rows("salesPaymentsTable");
  assert.deepEqual([salesPayment.paymentMethod, salesPayment.paymentDate, Number(salesPayment.amount)], ["Advance Adjustment", "2026-11-10", 300]);
  const [rest] = (await f.accounts("get", "/customer-ledger/:id/advances", { params: { id: "1" } })).body;
  assert.equal(rest.amount, 200);
  const toManual = await apply(f, { partyType: "customer", partyId: 1, documentId: 10, applications: [{ advanceEntryId: rest.id, amount: 200 }] });
  assert.equal(toManual.statusCode, 201, JSON.stringify(toManual.body));
  assert.equal(f.rows("accountsReceivableTable").find((row) => row.id === 10).receivedAmount, 200);

  const customer = (await f.accounts("get", "/customer-ledger", { query: {} })).body.find((row) => Number(row.clientId) === 1);
  assert.equal(customer.invoiced, 1300);
  assert.equal(customer.received, 500);
  assert.equal(customer.closingBalance, 800);
  assert.equal(customer.records.filter((row) => row.sourceType === "Advance Applied").length, 2);
  const receivable = (await f.accounts("get", "/coa")).body.find((row) => row.id === 103);
  assert.equal(receivable.lines.filter((line) => String(line.id).startsWith("ar-hist-rcpt-")).length, 0, "no derived duplicate receipts");
  assert.equal(receivable.lines.at(-1).runningBalance, 800);
  assert.equal(netOn(f, 100), 500, "the bank only saw the advance");
});

// ── undo and deletion ────────────────────────────────────────────────────────
test("undo: reverses the adjustment, reopens the bill and makes the whole advance available again", async () => {
  const f = fixture(vendorSeed());
  await recordAdvance(f, "vendor", 2, 3000, "2026-12-01", "adv-undo");
  const [advance] = (await f.accounts("get", "/vendor-ledger/:id/advances", { params: { id: "2" } })).body;
  await apply(f, { partyType: "vendor", partyId: 2, documentId: 20, applications: [{ advanceEntryId: advance.id, amount: 1200 }] });
  const applied = f.rows("partyLedgerEntriesTable").find((row) => row.appliedJournalEntryId);

  const blockedAdvance = await f.deletion("get", "/preview", { query: { type: "bulk_payment", id: String(f.rows("bulkPaymentsTable")[0].id) } });
  assert.ok(blockedAdvance.body.blockers.some((line) => /has been applied/.test(line)), "the advance cannot be deleted while applied");
  const blockedPayment = await f.deletion("get", "/preview", { query: { type: "vendor_payment", id: String(f.rows("vendorPaymentsTable")[0].id) } });
  assert.ok(blockedPayment.body.blockers.some((line) => /Undo it from the Vendor Ledger/.test(line)));

  const preview = await f.deletion("get", "/preview", { query: { type: "advance_application", id: String(applied.id) } });
  assert.deepEqual(preview.body.blockers, []);
  assert.equal(preview.body.documentNumber, "AA-000001");
  const done = await f.deletion("post", "/", { body: { documentType: "advance_application", documentId: applied.id, confirmation: "AA-000001", reason: "Applied to the wrong bill" } });
  assert.equal(done.statusCode, 201, JSON.stringify(done.body));
  assert.equal(done.body.status, "Completed");

  const bill = f.rows("accountsPayableTable").find((row) => row.id === 20);
  assert.deepEqual([bill.paidAmount, bill.status], [0, "Pending"]);
  assert.equal(f.rows("purchaseInvoicesTable")[0].status, "Unpaid");
  assert.equal(f.rows("vendorPaymentsTable").length, 0);
  const pieces = f.rows("partyLedgerEntriesTable");
  assert.equal(pieces.length, 1, "merged back into one advance");
  assert.deepEqual([pieces[0].amount, pieces[0].linkedApId ?? null, pieces[0].appliedJournalEntryId ?? null], ["3000", null, null]);
  const adjustment = f.rows("journalEntriesTable").find((row) => row.sourceType === "Advance Adjustment");
  assert.ok(adjustment.reversedByEntryId, "adjustment journal reversed");
  assert.equal(netOn(f, 104), 3000, "Payable back to just the advance (debit)");
});

test("deleting the purchase invoice releases the advance applied to it", async () => {
  const f = fixture(vendorSeed());
  await recordAdvance(f, "vendor", 2, 5000, "2026-12-01", "adv-pi");
  const [advance] = (await f.accounts("get", "/vendor-ledger/:id/advances", { params: { id: "2" } })).body;
  await apply(f, { partyType: "vendor", partyId: 2, documentId: 20, applications: [{ advanceEntryId: advance.id, amount: 5000 }] });
  const preview = await f.deletion("get", "/preview", { query: { type: "purchase_invoice", id: "30" } });
  assert.deepEqual(preview.body.blockers, [], JSON.stringify(preview.body.blockers));
  assert.ok(preview.body.effects.some((line) => /Release 5,000\.00 of vendor advance/.test(line)));
  const done = await f.deletion("post", "/", { body: { documentType: "purchase_invoice", documentId: 30, confirmation: "PI-030", reason: "Raised twice" } });
  assert.equal(done.statusCode, 201, JSON.stringify(done.body));
  assert.equal(f.rows("purchaseInvoicesTable")[0].status, "Cancelled");
  assert.equal(f.rows("accountsPayableTable").some((row) => row.id === 20), false);
  const left = (await f.accounts("get", "/vendor-ledger/:id/advances", { params: { id: "2" } })).body;
  assert.deepEqual(left.map((row) => row.amount), [5000], "available for the next bill");
});
