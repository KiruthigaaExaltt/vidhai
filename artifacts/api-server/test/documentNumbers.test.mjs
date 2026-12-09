import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const bundled = await build({
  entryPoints: [fileURLToPath(new URL("../src/lib/documentNumbers.ts", import.meta.url))],
  bundle: true, write: false, format: "cjs", platform: "node", packages: "external",
});
const module = { exports: {} };
new Function("module", "exports", "require", bundled.outputFiles[0].text)(module, module.exports, createRequire(import.meta.url));
const { findNumberClash, invoiceNumberFor, nextInvoiceSequence, normalizeNumber } = module.exports;

test("invoice numbers carry the month and a running 4-digit sequence", () => {
  assert.equal(invoiceNumberFor(1584, new Date(2026, 11, 9)), "INV-2612-1584");
  assert.equal(invoiceNumberFor(7, new Date(2027, 0, 1)), "INV-2701-0007");
});

test("the caller's own sequence is kept while it is free (Sales numbering unchanged)", () => {
  assert.equal(nextInvoiceSequence(["INV-2612-1583", "INV-2612-1487"], 1585), 1585);
});

test("a sequence already taken in any month jumps past the highest used", () => {
  // A manual receivable took 1585, so Sales (count + 1 = 1585) must not reuse it.
  assert.equal(nextInvoiceSequence(["INV-2612-1583", "INV-2612-1585"], 1585), 1586);
  assert.equal(nextInvoiceSequence(["INV-2611-1319", "INV-2612-1320"], 1319), 1321);
});

test("numbers outside the INV-YYMM-NNNN series never block it", () => {
  assert.equal(nextInvoiceSequence(["INV-001", "INV NO.3", "PI-0001", "", null], 3), 3);
});

test("clashes ignore case and spacing", () => {
  assert.equal(normalizeNumber("  inv-2612-1487 "), "inv-2612-1487");
  const used = [{ number: "INV-2612-1487", label: "sales invoice" }, { number: "OB-000001", label: "bill" }];
  assert.equal(findNumberClash(" inv-2612-1487", used)?.label, "sales invoice");
  assert.equal(findNumberClash("INV-2612-1488", used), undefined);
  assert.equal(findNumberClash("   ", used), undefined);
});
