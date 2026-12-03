import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

// Runs the real postMatchedPurchaseInvoice against an in-memory database double.
// Never import @workspace/db at runtime: its startup connects to MongoDB.
const tableNames = ["accountsPayableTable", "chartOfAccountsTable", "journalEntriesTable", "journalLinesTable", "purchaseInvoicesTable"];
const dbModule = `export const db = new Proxy({}, { get: (_, key) => globalThis.__testDb[key] });
${tableNames.map((name) => `export const ${name} = new Proxy({ _name: '${name}' }, { get: (t, k) => k in t ? t[k] : { name: k } });`).join("\n")}
export const eq = (field, value) => row => String(row[field.name]) === String(value);
export const and = (...conditions) => row => conditions.every(condition => condition(row));`;
const bundled = await build({
  entryPoints: [fileURLToPath(new URL("../src/lib/procurementAutomation.ts", import.meta.url))],
  bundle: true, write: false, format: "cjs", platform: "node", packages: "external",
  plugins: [{ name: "isolated-db", setup(builder) {
    builder.onResolve({ filter: /^@workspace\/db$/ }, () => ({ path: "db", namespace: "test" }));
    builder.onLoad({ filter: /.*/, namespace: "test" }, () => ({ contents: dbModule, loader: "js" }));
  } }],
});
const moduleShim = { exports: {} };
new Function("module", "exports", "require", bundled.outputFiles[0].text)(moduleShim, moduleShim.exports, createRequire(import.meta.url));
const { postMatchedPurchaseInvoice } = moduleShim.exports;

function fixture(data) {
  const rows = (name) => (data[name] ||= []);
  function query(kind, target) {
    let predicate = () => true, values, limit = Infinity, promise;
    const execute = () => {
      const name = target._name;
      if (kind === "insert") {
        const created = { id: Math.max(0, ...rows(name).map((row) => row.id)) + 1, organizationId: 1, ...values };
        rows(name).push(created);
        return [structuredClone(created)];
      }
      const selected = rows(name).filter(predicate);
      if (kind === "update") selected.forEach((row) => Object.assign(row, values));
      return structuredClone(selected.slice(0, limit));
    };
    const chain = {
      from(value) { target = value; return chain; }, where(value) { predicate = value; return chain; },
      limit(value) { limit = value; return chain; }, values(value) { values = value; return chain; },
      set(value) { values = value; return chain; }, returning() { return chain; },
      then(resolve, reject) { promise ||= Promise.resolve().then(execute); return promise.then(resolve, reject); },
    };
    return chain;
  }
  const db = { select: () => query("select"), insert: (t) => query("insert", t), update: (t) => query("update", t) };
  db.transaction = async (fn) => fn(db);
  globalThis.__testDb = db;
  return data;
}

const accounts = () => [
  { id: 1, organizationId: 1, accountCode: "5100", accountName: "Purchase Expense", accountType: "Expense", currentBalance: 0 },
  { id: 2, organizationId: 1, accountCode: "2100", accountName: "Accounts Payable", accountType: "Liability", currentBalance: 0 },
];
const invoice = (id, vendorName, amount, extra = {}) => ({
  id, organizationId: 1, invoiceNumber: "001", vendorName, vendorId: String(id), amount,
  matchStatus: "Matched", invoiceDate: "2026-11-20", dueDate: "2026-12-20", status: "Unpaid",
  isPostedToLedger: false, journalEntryId: null, ...extra,
});

test("two vendors sharing invoice number 001 each get their own journal and payable", async () => {
  const data = fixture({
    chartOfAccountsTable: accounts(),
    purchaseInvoicesTable: [invoice(43, "SPK ENTERPRISES", 15000), invoice(44, "Senthil Paddy Straw", 42900)],
  });
  await postMatchedPurchaseInvoice(1, 43, 7);
  await postMatchedPurchaseInvoice(1, 44, 7);

  assert.equal(data.journalEntriesTable.length, 2);
  const [first, second] = data.purchaseInvoicesTable;
  assert.notEqual(first.journalEntryId, second.journalEntryId);
  const bills = data.accountsPayableTable;
  assert.deepEqual(bills.map((bill) => [bill.sourceId, bill.amount]), [[43, 15000], [44, 42900]]);
});

test("an invoice wrongly linked to another invoice's journal is repaired on the next post", async () => {
  // Production state: #44 borrowed #43's journal 566 and never got a payable.
  const data = fixture({
    chartOfAccountsTable: accounts(),
    journalEntriesTable: [{ id: 566, organizationId: 1, reference: "PURCH:001", sourceType: "Purchase Invoice", sourceId: 43, totalDebit: 15000 }],
    accountsPayableTable: [{ id: 1, organizationId: 1, sourceType: "Purchase Invoice", sourceId: 43, billNumber: "001", amount: 15000 }],
    purchaseInvoicesTable: [
      invoice(43, "SPK ENTERPRISES", 15000, { isPostedToLedger: true, journalEntryId: 566 }),
      invoice(44, "Senthil Paddy Straw", 42900, { isPostedToLedger: true, journalEntryId: 566 }),
    ],
  });
  await postMatchedPurchaseInvoice(1, 43);
  await postMatchedPurchaseInvoice(1, 44);

  const repaired = data.purchaseInvoicesTable.find((row) => row.id === 44);
  assert.notEqual(repaired.journalEntryId, 566);
  const journal = data.journalEntriesTable.find((row) => row.id === repaired.journalEntryId);
  assert.equal(journal.sourceId, 44);
  assert.equal(journal.totalDebit, 42900);
  const bill = data.accountsPayableTable.find((row) => row.sourceId === 44);
  assert.equal(bill.amount, 42900);
  assert.equal(bill.journalEntryId, journal.id);
  // #43 is untouched: still one journal, one bill.
  assert.equal(data.accountsPayableTable.filter((row) => row.sourceId === 43).length, 1);
  assert.equal(data.purchaseInvoicesTable.find((row) => row.id === 43).journalEntryId, 566);
});

test("a journaled invoice that is missing its payable gets the payable created", async () => {
  const data = fixture({
    chartOfAccountsTable: accounts(),
    journalEntriesTable: [{ id: 9, organizationId: 1, reference: "PURCH:001", sourceType: "Purchase Invoice", sourceId: 43 }],
    purchaseInvoicesTable: [invoice(43, "SPK ENTERPRISES", 15000, { isPostedToLedger: true, journalEntryId: 9 })],
  });
  await postMatchedPurchaseInvoice(1, 43);
  assert.equal(data.journalEntriesTable.length, 1);
  assert.equal(data.accountsPayableTable.length, 1);
  assert.equal(data.accountsPayableTable[0].journalEntryId, 9);
});

test("an already fully posted invoice is left alone", async () => {
  const data = fixture({
    chartOfAccountsTable: accounts(),
    journalEntriesTable: [{ id: 9, organizationId: 1, reference: "PURCH:001", sourceType: "Purchase Invoice", sourceId: 43 }],
    accountsPayableTable: [{ id: 1, organizationId: 1, sourceType: "Purchase Invoice", sourceId: 43, amount: 15000 }],
    purchaseInvoicesTable: [invoice(43, "SPK ENTERPRISES", 15000, { isPostedToLedger: true, journalEntryId: 9 })],
  });
  await postMatchedPurchaseInvoice(1, 43);
  assert.equal(data.journalEntriesTable.length, 1);
  assert.equal(data.accountsPayableTable.length, 1);
});

test("an older mismatched invoice is not posted until it is marked complete", async () => {
  const data = fixture({
    chartOfAccountsTable: accounts(),
    purchaseInvoicesTable: [invoice(43, "SPK ENTERPRISES", 15000, { matchStatus: "Mismatch" })],
  });
  assert.equal(await postMatchedPurchaseInvoice(1, 43), null);
  assert.equal((data.journalEntriesTable || []).length, 0);
  assert.equal((data.accountsPayableTable || []).length, 0);

  // "Mark as complete" approves posting regardless of the match.
  data.purchaseInvoicesTable[0].postingApproved = true;
  await postMatchedPurchaseInvoice(1, 43);
  assert.equal(data.journalEntriesTable.length, 1);
  assert.deepEqual(data.accountsPayableTable.map((bill) => [bill.sourceId, bill.amount]), [[43, 15000]]);
});

test("a mismatched invoice approved for posting at creation posts immediately", async () => {
  const data = fixture({
    chartOfAccountsTable: accounts(),
    purchaseInvoicesTable: [invoice(44, "Senthil Paddy Straw", 42900, { matchStatus: "Partial Match", postingApproved: true })],
  });
  await postMatchedPurchaseInvoice(1, 44);
  assert.equal(data.purchaseInvoicesTable[0].isPostedToLedger, true);
  assert.equal(data.accountsPayableTable.length, 1);
});
