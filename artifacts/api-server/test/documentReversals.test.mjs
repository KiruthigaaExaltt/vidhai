import assert from "node:assert/strict";
import test from "node:test";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

// Delete-with-approval (reversal) of posted documents, through the real
// deletion-requests router and accounts router against an in-memory database
// double (never import @workspace/db: it connects).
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
export { default as accounts } from ${src("routes/accounts.ts")};`,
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

const requester = { id: 7, displayName: "Riya", permissions: ["accounts.accounts_receivable.delete", "sales.invoices.delete", "sales.delivery_challans.delete", "flex.goods_receipts.delete"] };
const approver = { id: 8, displayName: "Arun", permissions: ["accounts.accounts_receivable.delete_approve", "sales.invoices.delete_approve", "sales.delivery_challans.delete_approve", "flex.goods_receipts.delete_approve"] };
const superAdmin = { id: 1, displayName: "Admin", permissions: ["*"] };

function fixture(seed) {
  let data = structuredClone(seed);
  let failTable = "";
  const table = (name) => new Proxy({ _name: name }, { get: (target, key) => key in target ? target[key] : { name: key } });
  const rows = (name) => data[name] ||= [];
  function query(kind, target) {
    let predicate = () => true, values, order, limit = Infinity, promise;
    const execute = () => {
      const name = target._name;
      if (kind !== "select" && failTable === name) throw new Error("Injected write failure");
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
    const res = { statusCode: 200, locals: {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; }, send() { return this; } };
    const req = { body, params, query, testUser: user, acc: { org: 1, p: ["*"], user }, res };
    await route.route.stack[0].handle(req, res);
    return res;
  }
  return {
    rows, fail: (name) => { failTable = name; },
    deletion: (method, path, options) => call(module.exports.deletion, method, path, options),
    accounts: (method, path, options) => call(module.exports.accounts, method, path, options),
  };
}

const accounts = [
  { id: 100, organizationId: 1, accountCode: "1010", accountName: "CANARA-357", accountType: "Asset", isActive: true, currentBalance: 0, openingBalance: 0 },
  { id: 101, organizationId: 1, accountCode: "5150", accountName: "Bank Charges", accountType: "Expense", isActive: true, currentBalance: 0, openingBalance: 0 },
  { id: 102, organizationId: 1, accountCode: "5160", accountName: "Miscellaneous Expenses", accountType: "Expense", isActive: true, currentBalance: 0, openingBalance: 0 },
  { id: 103, organizationId: 1, accountCode: "1100", accountName: "Accounts Receivable", accountType: "Asset", isActive: true, currentBalance: 0, openingBalance: 0 },
  { id: 104, organizationId: 1, accountCode: "2100", accountName: "Accounts Payable", accountType: "Liability", isActive: true, currentBalance: 0, openingBalance: 0 },
  { id: 105, organizationId: 1, accountCode: "4100", accountName: "Sales Revenue", accountType: "Revenue", isActive: true, currentBalance: 0, openingBalance: 0 },
  { id: 106, organizationId: 1, accountCode: "1030", accountName: "Cash in Hand", accountType: "Asset", isActive: true, currentBalance: 0, openingBalance: 0 },
];
const contacts = [{ id: 1, type: "client", name: "AK Mushrooms", contactCode: "C1" }];
const users = [requester, approver, superAdmin].map(({ id, displayName }) => ({ id, displayName }));

const customerSeed = () => ({
  chartOfAccountsTable: structuredClone(accounts),
  contactsTable: contacts,
  usersTable: users,
  accountsReceivableTable: [
    { id: 10, organizationId: 1, sourceType: "Manual", entryType: "Invoice", clientId: 1, clientName: "AK Mushrooms", invoiceNumber: "INV-001", invoiceDate: "2026-11-01", dueDate: "2026-11-30", amount: 1000, receivedAmount: 0, adjustedAmount: 0, approvalStatus: "Approved", status: "Pending" },
    { id: 12, organizationId: 1, sourceType: "Sales Invoice", sourceId: 5, entryType: "Invoice", clientId: 1, clientName: "AK Mushrooms", invoiceNumber: "SI-005", invoiceDate: "2026-11-03", dueDate: "2026-11-30", amount: 300, receivedAmount: 0, adjustedAmount: 0, approvalStatus: "Approved", status: "Pending", journalEntryId: 50 },
  ],
  salesInvoicesTable: [{ id: 5, organizationId: 1, invoiceNumber: "SI-005", clientId: 1, clientName: "AK Mushrooms", status: "Approved", grandTotal: 300, balanceDue: 300, amountPaid: 0, invoiceDate: "2026-11-03", dueDate: "2999-11-30", journalEntryId: 50, dcIds: [] }],
  journalEntriesTable: [{ id: 50, organizationId: 1, entryDate: "2026-11-03", reference: "AUTO:SALES:SI-005:5", description: "Sales invoice SI-005", sourceType: "Sales Invoice", sourceId: 5, totalDebit: 300, totalCredit: 300, metadata: {} }],
  journalLinesTable: [
    { id: 500, organizationId: 1, journalEntryId: 50, accountId: 103, debit: 300, credit: 0 },
    { id: 501, organizationId: 1, journalEntryId: 50, accountId: 105, debit: 0, credit: 300 },
  ],
  salesPaymentsTable: [],
});

const netByAccount = (f) => f.rows("journalLinesTable").reduce((map, line) => ({ ...map, [line.accountId]: Math.round(((map[line.accountId] || 0) + line.debit - line.credit) * 100) / 100 }), {});

test("bulk receipt deletion: requested, refused to its requester, approved by another user, then fully reversed", async () => {
  const f = fixture(customerSeed());
  const posted = await f.accounts("post", "/bulk-payments", {
    user: requester,
    body: {
      partyType: "customer", partyId: 1, requestId: "req-del-1", paymentDate: "2026-11-10", paymentMethod: "Bank Transfer",
      settlementAccountId: 100, controlAccountId: 103, tdsAmount: 0, bankCharges: 0, advanceAmount: 100,
      allocations: [{ itemId: 10, amount: 400, expectedOutstanding: 1000 }, { itemId: 12, amount: 300, expectedOutstanding: 300 }],
    },
  });
  assert.equal(posted.statusCode, 201, JSON.stringify(posted.body));
  const bulk = posted.body;
  const bulkJournal = f.rows("journalEntriesTable").find((row) => row.sourceType === "Customer Bulk Receipt");

  const preview = await f.deletion("get", "/preview", { user: requester, query: { type: "bulk_payment", id: String(bulk.id) } });
  assert.equal(preview.statusCode, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body.blockers, []);
  assert.ok(preview.body.effects.some((line) => /INV-001: 400\.00 becomes outstanding again/.test(line)));

  const wrong = await f.deletion("post", "/", { user: requester, body: { documentType: "bulk_payment", documentId: bulk.id, confirmation: "BR-1", reason: "Wrong bank" } });
  assert.equal(wrong.statusCode, 400);
  assert.match(wrong.body.error, /Type the document number BR-000001/);
  const noReason = await f.deletion("post", "/", { user: requester, body: { documentType: "bulk_payment", documentId: bulk.id, confirmation: "BR-000001" } });
  assert.equal(noReason.statusCode, 400);
  const denied = await f.deletion("post", "/", { user: approver, body: { documentType: "bulk_payment", documentId: bulk.id, confirmation: "BR-000001", reason: "x" } });
  assert.equal(denied.statusCode, 403, "Delete Approve alone does not allow requesting");

  const requested = await f.deletion("post", "/", { user: requester, body: { documentType: "bulk_payment", documentId: bulk.id, confirmation: "br-000001", reason: "Posted to the wrong bank" } });
  assert.equal(requested.statusCode, 201, JSON.stringify(requested.body));
  assert.equal(requested.body.status, "Pending Approval");
  assert.equal(requested.locals.auditAction, "delete_request");
  assert.match(requested.locals.auditDescription, /requested deletion of Bulk Payment BR-000001 .*Reason: Posted to the wrong bank/);
  assert.equal(f.rows("bulkPaymentsTable")[0].status, "Posted", "nothing changes before approval");

  const again = await f.deletion("post", "/", { user: requester, body: { documentType: "bulk_payment", documentId: bulk.id, confirmation: "BR-000001", reason: "again" } });
  assert.equal(again.statusCode, 409, "one pending request per document");

  const ownWithout = await f.deletion("get", "/", { user: requester, query: { status: "Pending Approval" } });
  assert.equal(ownWithout.body[0].canApprove, false, "requesting needs no approval rights");
  const ownWith = await f.deletion("get", "/", { user: { ...requester, permissions: [...requester.permissions, "accounts.accounts_receivable.delete_approve"] }, query: { status: "Pending Approval" } });
  assert.equal(ownWith.body[0].canApprove, true, "a requester with Delete Approve may approve their own request");

  const listed = await f.deletion("get", "/", { user: approver, query: { status: "Pending Approval" } });
  assert.equal(listed.body.length, 1);
  assert.equal(listed.body[0].canApprove, true);
  assert.equal(listed.body[0].requestedByName, "Riya");

  const approved = await f.deletion("post", "/:id/approve", { user: approver, params: { id: String(requested.body.id) }, body: { remarks: "Verified with bank statement" } });
  assert.equal(approved.statusCode, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.status, "Completed");
  assert.equal(approved.locals.auditAction, "delete_approve");
  assert.match(approved.locals.auditDescription, /approved deletion of Bulk Payment BR-000001 and deleted bulk receipt BR-000001 .*Remarks: Verified with bank statement/);

  // The original journal stays, mirrored by a reversal dated today.
  const journals = f.rows("journalEntriesTable");
  const original = journals.find((row) => row.id === bulkJournal.id);
  const reversal = journals.find((row) => row.reversalOfEntryId === bulkJournal.id);
  assert.ok(reversal, "reversing journal posted");
  assert.equal(original.reversedByEntryId, reversal.id);
  assert.equal(reversal.sourceType, "Customer Bulk Receipt Reversal");
  assert.match(reversal.reference, /^REV:/);
  assert.equal(reversal.entryDate, new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10));
  // Every account's movement from the bulk journal is netted out.
  const bulkLines = f.rows("journalLinesTable").filter((line) => [bulkJournal.id, reversal.id].includes(line.journalEntryId));
  const net = bulkLines.reduce((map, line) => ({ ...map, [line.accountId]: Math.round(((map[line.accountId] || 0) + line.debit - line.credit) * 100) / 100 }), {});
  assert.ok(Object.values(net).every((value) => Math.abs(value) < 0.005), JSON.stringify(net));

  const ar = Object.fromEntries(f.rows("accountsReceivableTable").map((row) => [row.id, row]));
  assert.equal(ar[10].receivedAmount, 0);
  assert.equal(ar[10].status, "Pending");
  assert.equal(f.rows("salesPaymentsTable").length, 0, "the invoice receipt created by the bulk is removed");
  const invoice = f.rows("salesInvoicesTable")[0];
  assert.equal(Number(invoice.balanceDue), 300);
  assert.equal(invoice.paymentStatus, "Unpaid");
  assert.equal(f.rows("partyLedgerEntriesTable").length, 0, "the advance is removed");
  const [after] = f.rows("bulkPaymentsTable");
  assert.equal(after.status, "Reversed");
  assert.equal(after.reversalJournalEntryId, reversal.id);
  assert.equal(after.reversedByUserId, approver.id);
});

test("a failure while reversing changes nothing and keeps the request pending", async () => {
  const f = fixture(customerSeed());
  const requested = await f.deletion("post", "/", { user: requester, body: { documentType: "sales_invoice", documentId: 5, confirmation: "SI-005", reason: "Duplicate" } });
  assert.equal(requested.statusCode, 201, JSON.stringify(requested.body));
  f.fail("salesInvoicesTable");
  const approved = await f.deletion("post", "/:id/approve", { user: approver, params: { id: String(requested.body.id) } });
  assert.equal(approved.statusCode, 500);
  assert.equal(f.rows("journalEntriesTable").length, 1, "no reversal left behind");
  assert.equal(f.rows("accountsReceivableTable").length, 2);
  assert.equal(f.rows("salesInvoicesTable")[0].status, "Approved");
  assert.equal(f.rows("deletionRequestsTable")[0].status, "Pending Approval");
});

test("sales invoice: blocked while a receipt exists; super admin deletes at once, reversing the invoice and its approval advance", async () => {
  const seed = customerSeed();
  seed.salesPaymentsTable.push({ id: 1, invoiceId: 5, paymentNumber: "RCPT-2026-00001", amount: 100, paymentDate: "2026-11-05", journalEntryId: null });
  const f = fixture(seed);
  const blocked = await f.deletion("get", "/preview", { user: requester, query: { type: "sales_invoice", id: "5" } });
  assert.deepEqual(blocked.body.blockers, ["Receipt RCPT-2026-00001 (100.00) is recorded against it. Delete the receipt first."]);
  const refused = await f.deletion("post", "/", { user: requester, body: { documentType: "sales_invoice", documentId: 5, confirmation: "SI-005", reason: "Duplicate" } });
  assert.equal(refused.statusCode, 409);
  assert.equal(refused.body.blockers.length, 1);

  // The advance recorded automatically on approval goes with the invoice.
  const g = fixture(customerSeed());
  g.rows("journalEntriesTable").push({ id: 51, organizationId: 1, entryDate: "2026-11-03", reference: "AUTO:SALES:PAYMENT:ADV-SI-005-5", description: "Advance", sourceType: "Customer Payment", sourceId: 2, totalDebit: 50, totalCredit: 50, metadata: {} });
  g.rows("journalLinesTable").push(
    { id: 510, organizationId: 1, journalEntryId: 51, accountId: 106, debit: 50, credit: 0 },
    { id: 511, organizationId: 1, journalEntryId: 51, accountId: 103, debit: 0, credit: 50 },
  );
  g.rows("salesPaymentsTable").push({ id: 2, invoiceId: 5, paymentNumber: "ADV-SI-005-5", amount: 50, paymentDate: "2026-11-03", journalEntryId: 51, paymentMethod: "Advance" });
  const done = await g.deletion("post", "/", { user: superAdmin, body: { documentType: "sales_invoice", documentId: 5, confirmation: "SI-005", reason: "Raised twice" } });
  assert.equal(done.statusCode, 201, JSON.stringify(done.body));
  assert.equal(done.body.status, "Completed", "super admin overrides the approval");
  assert.equal(done.locals.auditAction, "delete");
  assert.match(done.locals.auditDescription, /deleted sales invoice SI-005 .*as super admin \(approval overridden\)\. Reason: Raised twice/);
  const reversed = g.rows("journalEntriesTable").filter((row) => row.reversalOfEntryId);
  assert.deepEqual(reversed.map((row) => row.reversalOfEntryId).sort(), [50, 51]);
  assert.ok(Object.values(netByAccount(g)).every((value) => Math.abs(value) < 0.005), "invoice and advance journals net to zero");
  assert.equal(g.rows("accountsReceivableTable").some((row) => row.sourceType === "Sales Invoice"), false);
  assert.equal(g.rows("salesPaymentsTable").length, 0);
  assert.equal(g.rows("salesInvoicesTable")[0].status, "Cancelled");
});

test("delivery challan: blocked once invoiced; otherwise its stock and vault reservation are restored", async () => {
  const seed = () => ({
    usersTable: users,
    materialsTable: [{ id: 1, name: "Oyster Mushroom", unit: "kg" }],
    inventoryTable: [{ id: 1, materialId: 1, locationId: 9, quantityOnHand: "40" }],
    spawnEntriesTable: [{ id: 3, quantityKg: "10", reservedQuantityKg: "0", status: "available" }],
    vaultSalesReservationsTable: [{ id: 4, vaultType: "spawn", vaultStockId: 3, orderedQuantity: "5", dispatchedQuantity: "5", status: "fulfilled", workOrderId: 2 }],
    deliveryChallansTable: [{ id: 6, dcNumber: "DC-006", clientName: "AK Mushrooms", status: "Dispatched", stockDeducted: true, dcDate: "2026-11-04" }],
    deliveryChallanItemsTable: [
      { id: 61, dcId: 6, itemId: 1, description: "Oyster Mushroom", warehouseId: 9, warehouseName: "Main", quantity: "15", dispatchedQty: "15" },
      { id: 62, dcId: 6, itemId: 2, description: "Spawn", vaultType: "spawn", vaultReservationId: 4, vaultStockId: 3, quantity: "5", dispatchedQty: "5" },
    ],
    salesInvoicesTable: [],
    salesReturnsTable: [],
  });
  const invoiced = fixture({ ...seed(), salesInvoicesTable: [{ id: 9, invoiceNumber: "SI-009", status: "Approved", dcIds: [6] }] });
  const blocked = await invoiced.deletion("get", "/preview", { user: requester, query: { type: "delivery_challan", id: "6" } });
  assert.deepEqual(blocked.body.blockers, ["Invoiced in SI-009. Delete that invoice first."]);

  const f = fixture(seed());
  const res = await f.deletion("post", "/", { user: superAdmin, body: { documentType: "delivery_challan", documentId: 6, confirmation: "DC-006", reason: "Customer refused delivery" } });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(f.rows("inventoryTable")[0].quantityOnHand, "55");
  const [movement] = f.rows("inventoryMovementsTable");
  assert.equal(movement.reason, "Sales Dispatch Reversal");
  assert.equal(movement.toLocationId, 9);
  const spawn = f.rows("spawnEntriesTable")[0];
  assert.equal(spawn.quantityKg, "15");
  assert.equal(spawn.reservedQuantityKg, "5", "the work order reservation is held again");
  const reservation = f.rows("vaultSalesReservationsTable")[0];
  assert.equal(reservation.dispatchedQuantity, "0");
  assert.equal(reservation.status, "active");
  assert.equal(f.rows("spawnVaultTransactionsTable")[0].transactionType, "SALES_DISPATCH_REVERSAL");
  const challan = f.rows("deliveryChallansTable")[0];
  assert.equal(challan.status, "Cancelled");
  assert.equal(challan.stockDeducted, true, "a deleted challan can never dispatch again");
});

test("goods receipt: blocked when its stock has been used; the purchase order reopens when it is deleted", async () => {
  const seed = (onHand) => ({
    usersTable: users,
    materialsTable: [{ id: 1, name: "Wheat", unit: "kg" }],
    inventoryLocationsTable: [{ id: 9, locationName: "Main" }],
    inventoryTable: [{ id: 1, materialId: 1, locationId: 9, quantityOnHand: String(onHand) }],
    purchaseOrdersTable: [{ id: 3, organizationId: 1, poNumber: "PO-003", status: "Completed" }],
    goodsReceiptsTable: [{ id: 4, organizationId: 1, grnNumber: "GRN-26-27-0004", purchaseOrderId: 3, purchaseOrderIds: [3], vendorName: "Agro", status: "Complete", receivedDate: "2026-11-02", lineItems: [{ itemId: 1, warehouse: "Main", receivedQty: 100, poNumber: "PO-003" }] }],
    purchaseInvoicesTable: [],
    purchaseReturnsTable: [],
    spawnVaultTransactionsTable: [],
  });
  const used = fixture(seed(60));
  const blocked = await used.deletion("get", "/preview", { user: requester, query: { type: "goods_receipt", id: "4" } });
  assert.match(blocked.body.blockers[0], /Wheat in Main: only 60 in stock, 100 must be taken back out/);

  const f = fixture(seed(120));
  const res = await f.deletion("post", "/", { user: superAdmin, body: { documentType: "goods_receipt", documentId: 4, confirmation: "GRN-26-27-0004", reason: "Received against wrong PO" } });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(f.rows("inventoryTable")[0].quantityOnHand, "20");
  assert.equal(f.rows("inventoryMovementsTable")[0].reason, "Inward Reversal");
  assert.equal(f.rows("purchaseOrdersTable")[0].status, "Approved");
  assert.equal(f.rows("goodsReceiptsTable")[0].status, "Cancelled");
});

test("manual journals only: an automatic journal must be deleted through its document", async () => {
  const f = fixture(customerSeed());
  const res = await f.deletion("get", "/preview", { user: superAdmin, query: { type: "journal_entry", id: "50" } });
  assert.match(res.body.blockers[0], /posted automatically by Sales Invoice/);
});
