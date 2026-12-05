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
const { planContactMerge, mergeReferences, mergeSuggestion, nameOnlyReferences, referenceUpdate, VENDOR_REFERENCES } = await load("../src/lib/contactLinks.ts");

const client = { id: 11, type: "client", name: "HARISH -MUSHROOM", phone: "7826036741", gstin: "", address: "COIMBATORE" };
const vendor = { id: 41, type: "vendor", name: "HARISH-MUSHROOM", phone: "7826036741", gstin: "33ABCDE1234F1Z5", email: "h@example.com" };

test("merge plan: a client keeps a vendor's purchase side and copies details it lacks", () => {
  const plan = planContactMerge(client, vendor);
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.removedRole, "vendor");
  assert.deepEqual(plan.fill, { gstin: "33ABCDE1234F1Z5", email: "h@example.com" });
  assert.deepEqual(plan.warnings, [], "names equal apart from spacing/punctuation do not warn");
});

test("merge plan: a vendor can be the contact kept", () => {
  const plan = planContactMerge(vendor, client);
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.removedRole, "client");
  assert.deepEqual(plan.fill, { address: "COIMBATORE" });
});

test("merge plan: refuses same role, self, other, and an already-dual contact", () => {
  assert.match(planContactMerge(client, { ...client, id: 12 }).errors.join(), /both clients/);
  assert.match(planContactMerge(client, client).errors.join(), /itself/);
  assert.match(planContactMerge(client, { id: 5, type: "other", name: "X" }).errors.join(), /not a client or vendor/);
  assert.match(planContactMerge(client, { ...vendor, dualRole: true }).errors.join(), /already "Client & Vendor"/);
  assert.match(planContactMerge(client, undefined).errors.join(), /not found/);
});

test("merge plan: warns on different names and GSTINs", () => {
  const plan = planContactMerge({ ...client, gstin: "33AAAAA0000A1Z5" }, { ...vendor, name: "Shivam Agro" });
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.warnings.length, 2);
});

test("merge references: a vendor brings purchases, a client brings sales; both bring Bank & Cash and journal contacts", () => {
  const keys = (role) => mergeReferences(role).map((ref) => `${ref.collection}.${ref.field}`);
  const vendorSide = keys("vendor");
  const clientSide = keys("client");
  for (const ref of VENDOR_REFERENCES) assert.ok(vendorSide.includes(`${ref.collection}.${ref.field}`));
  for (const key of ["accounts_receivable.clientId", "sales_invoices.clientId", "quotations.clientId", "proforma_invoices.clientId", "delivery_challans.clientId", "sales_returns.clientId", "journal_entries.metadata.clientId"])
    assert.ok(clientSide.includes(key), key);
  for (const key of ["bank_cash_transactions.clientId", "bank_cash_transactions.creditContactId", "journal_entries.metadata.creditContactId"]) {
    assert.ok(vendorSide.includes(key), key);
    assert.ok(clientSide.includes(key), key);
  }
  assert.ok(!clientSide.includes("accounts_payable.vendorId"));
  assert.ok(!vendorSide.includes("accounts_receivable.clientId"));
  assert.equal(new Set(clientSide).size, clientSide.length, "no reference listed twice");
});

test("merge references: customer bulk payments only, ids stored as number or string", () => {
  const bulk = mergeReferences("client").find((ref) => ref.collection === "bulk_payments");
  const { filter, update } = referenceUpdate(bulk, 11, 41);
  assert.deepEqual(filter, { partyType: "customer", partyId: { $in: [11, "11"] } });
  assert.deepEqual(update, { $set: { partyId: 41 } });
});

test("name-only ledger rows follow the removed role", () => {
  assert.deepEqual(nameOnlyReferences("vendor").map((row) => row.collection), ["accounts_payable", "party_ledger_entries"]);
  assert.deepEqual(nameOnlyReferences("client").map((row) => row.collection), ["accounts_receivable", "party_ledger_entries"]);
});

test("merge suggestions: GSTIN, then name ignoring spacing, then phone", () => {
  assert.equal(mergeSuggestion(client, vendor), "Same name");
  assert.equal(mergeSuggestion({ ...client, gstin: "33X" }, { ...vendor, gstin: "33x" }), "Same GSTIN");
  assert.equal(mergeSuggestion(client, { ...vendor, name: "Other" }), "Same phone");
  assert.equal(mergeSuggestion(client, { ...vendor, name: "Other", phone: "" }), "");
});
