import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const load = async (file) => {
  const bundled = await build({ entryPoints: [fileURLToPath(new URL(file, import.meta.url))], bundle: true, write: false, format: "cjs", platform: "node", packages: "external" });
  const module = { exports: {} };
  new Function("module", "exports", "require", bundled.outputFiles[0].text)(module, module.exports, createRequire(import.meta.url));
  return module.exports;
};
const { buildSetOff } = await load("../src/lib/bulkPayments.ts");
const { planContactLinks, referenceUpdate } = await load("../src/lib/contactLinks.ts");

const invoices = [
  { id: 1, sourceType: "Sales Invoice", sourceId: 11, documentNumber: "INV-1", documentDate: "2026-04-01", outstanding: 500 },
  { id: 2, sourceType: "Manual", sourceId: null, documentNumber: "INV-2", documentDate: "2026-04-05", outstanding: 300 },
];
const bills = [{ id: 7, sourceType: "Purchase Invoice", sourceId: 70, documentNumber: "PI-7", documentDate: "2026-04-03", outstanding: 650 }];
const accounts = { receivableAccountId: 100, payableAccountId: 200 };

test("set-off: Dr Payable per bill, Cr Receivable per invoice, no bank line", () => {
  const plan = buildSetOff(invoices, bills, {
    receivables: [{ itemId: 1, amount: 500 }, { itemId: 2, amount: 150 }], payables: [{ itemId: 7, amount: 650 }], entryDate: "2026-04-10",
  }, accounts);
  assert.equal(plan.amount, 650);
  assert.deepEqual(plan.lines.map((line) => [line.accountId, line.debit, line.credit, line.metadata.arId ?? line.metadata.apId]), [
    [200, 650, 0, 7], [100, 0, 500, 1], [100, 0, 150, 2],
  ]);
  assert.deepEqual(plan.allocations.map((row) => [row.side, row.documentNumber, row.amount]), [
    ["receivable", "INV-1", 500], ["receivable", "INV-2", 150], ["payable", "PI-7", 650],
  ]);
});

test("set-off: both sides must match, stay within outstanding and not predate a document", () => {
  const input = (receivables, payables, entryDate = "2026-04-10") => ({ receivables, payables, entryDate });
  assert.throws(() => buildSetOff(invoices, bills, input([{ itemId: 1, amount: 500 }], [{ itemId: 7, amount: 400 }]), accounts), /same amount/);
  assert.throws(() => buildSetOff(invoices, bills, input([{ itemId: 2, amount: 301 }], [{ itemId: 7, amount: 301 }]), accounts), /outstanding/);
  assert.throws(() => buildSetOff(invoices, bills, input([{ itemId: 2, amount: 100 }], [{ itemId: 7, amount: 100 }], "2026-04-04"), accounts), /earlier than INV-2/);
  assert.throws(() => buildSetOff(invoices, bills, input([], []), accounts), /at least one invoice/);
  assert.throws(() => buildSetOff(invoices, bills, input([{ itemId: 9, amount: 10 }], [{ itemId: 7, amount: 10 }]), accounts), /no longer open/);
});

test("contact links: same-name client and vendor pair up; ambiguous and renamed ones are reported", () => {
  const contacts = [
    { id: 1, type: "client", name: "Acme  Traders", contactCode: "CLI-1", phone: "" },
    { id: 2, type: "vendor", name: "acme traders", contactCode: "VEN-2", phone: "9876543210" },
    { id: 3, type: "client", name: "Beta" }, { id: 4, type: "client", name: "Beta" }, { id: 5, type: "vendor", name: "Beta" },
    { id: 6, type: "client", name: "Gamma", dualRole: true }, { id: 7, type: "vendor", name: "Gamma" },
    { id: 8, type: "client", name: "Delta" }, { id: 9, type: "vendor", name: "Delta Co" },
  ];
  const plan = planContactLinks(contacts);
  assert.deepEqual(plan.links.map((link) => [link.keep.id, link.remove.id]), [[1, 2]]);
  assert.deepEqual(plan.links[0].fill, { phone: "9876543210" });
  assert.ok(plan.warnings.some((warning) => warning.includes("Beta") && warning.includes("--pair")));
  const explicit = planContactLinks(contacts, ["4:5", "8:9"]);
  assert.deepEqual(explicit.links.map((link) => [link.keep.id, link.remove.id]), [[1, 2], [4, 5]]);
  assert.ok(explicit.warnings.some((warning) => warning.includes("different names")));
});

test("contact links: references are rewritten in the stored form", () => {
  assert.deepEqual(referenceUpdate({ collection: "purchase_orders", field: "vendorId", kind: "string" }, 2, 1).update, { $set: { vendorId: "1" } });
  assert.deepEqual(referenceUpdate({ collection: "accounts_payable", field: "vendorId", kind: "number" }, 2, 1).filter, { vendorId: { $in: [2] } });
  const bulk = referenceUpdate({ collection: "bulk_payments", field: "partyId", kind: "number", where: { partyType: "vendor" } }, 2, 1);
  assert.deepEqual(bulk.filter, { partyType: "vendor", partyId: { $in: [2] } });
  const array = referenceUpdate({ collection: "goods_receipts", field: "vendorIds", kind: "array" }, 2, 1);
  assert.deepEqual([array.filter, array.update, array.arrayFilters], [{ vendorIds: "2" }, { $set: { "vendorIds.$[item]": "1" } }, [{ item: "2" }]]);
});
