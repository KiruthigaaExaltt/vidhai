import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const bundled = await build({
  entryPoints: [fileURLToPath(new URL("../src/lib/accountRemap.ts", import.meta.url))],
  bundle: true, write: false, format: "cjs", platform: "node", packages: "external",
});
const module = { exports: {} };
new Function("module", "exports", "require", bundled.outputFiles[0].text)(module, module.exports, createRequire(import.meta.url));
const { REMAP_COLUMNS, parseCsv, planRemap, remapExportRows, remapSnapshot, toCsv, verifyRemap } = module.exports;

function data() {
  return {
    accounts: [
      { id: 1, accountCode: "1010", accountName: "HDFC Bank", accountType: "Asset" },
      { id: 2, accountCode: "5200", accountName: "Misc Expense", accountType: "Expense" },
      { id: 3, accountCode: "5300", accountName: "Rent", accountType: "Expense" },
      { id: 4, accountCode: "1100", accountName: "Accounts Receivable", accountType: "Asset" },
      { id: 5, accountCode: "5400", accountName: "Old", accountType: "Expense", isActive: false },
    ],
    entries: [
      { id: 10, entryDate: "2026-04-05", reference: "BC-1", sourceType: "Bank Cash Transaction", sourceId: 90 },
      { id: 11, entryDate: "2026-04-06", reference: "JV-1", sourceType: "Manual", reversedByEntryId: 12 },
      { id: 12, entryDate: "2026-04-07", reference: "REV:JV-1", sourceType: "Manual Reversal", reversalOfEntryId: 11 },
    ],
    lines: [
      { id: 100, journalEntryId: 10, accountId: 2, debit: 200, credit: 0 },
      { id: 101, journalEntryId: 10, accountId: 1, debit: 0, credit: 200 },
      { id: 110, journalEntryId: 11, accountId: 2, debit: 50, credit: 0 },
      { id: 111, journalEntryId: 11, accountId: 1, debit: 0, credit: 50 },
      { id: 120, journalEntryId: 12, accountId: 2, debit: 0, credit: 50 },
      { id: 121, journalEntryId: 12, accountId: 1, debit: 50, credit: 0 },
    ],
    bankCash: [{ id: 90, bankCashAccountId: 1, counterAccountId: 2 }],
  };
}
// Step 1 output with "New Account" filled for the given line ids.
function filled(source, targets) {
  const csv = toCsv(REMAP_COLUMNS, remapExportRows(source).map((row) => {
    const copy = [...row];
    copy[copy.length - 1] = targets[row[0]] || "";
    return copy;
  }));
  return parseCsv(csv);
}

test("export then plan: moves the line and its Bank & Cash counter account", () => {
  const source = data();
  const rows = filled(source, { 100: "5300" });
  assert.equal(rows.length, 6);
  assert.equal(rows[0]["New Account"], "5300");
  const plan = planRemap(rows, source);
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.moves.length, 1);
  assert.deepEqual(plan.moves[0].bankCash, { id: 90, field: "counterAccountId" });
  assert.deepEqual(plan.accountChanges.map((row) => [row.code, row.change]), [["5200", -200], ["5300", 200]]);
});

test("reversal pairs, control accounts, inactive and unknown accounts are refused", () => {
  const source = data();
  assert.match(planRemap(filled(source, { 110: "Rent" }), source).errors.join(), /reversed pair/);
  assert.deepEqual(planRemap(filled(source, { 110: "Rent", 120: "5300" }), source).errors, []);
  assert.match(planRemap(filled(source, { 101: "1100" }), source).errors.join(), /control accounts/);
  assert.match(planRemap(filled(source, { 100: "5400" }), source).errors.join(), /inactive/);
  assert.match(planRemap(filled(source, { 100: "9999" }), source).errors.join(), /not an account/);
  const stale = filled(source, { 100: "5300" });
  stale[0]["Debit"] = "999";
  assert.match(planRemap(stale, source).errors.join(), /export again/);
});

test("verification: unchanged totals pass; a changed amount fails", () => {
  const source = data();
  const plan = planRemap(filled(source, { 100: "5300" }), source);
  const before = remapSnapshot(source.lines);
  const moved = source.lines.map((line) => (line.id === 100 ? { ...line, accountId: 3 } : line));
  assert.deepEqual(verifyRemap(before, remapSnapshot(moved), plan, moved), []);
  const broken = moved.map((line) => (line.id === 101 ? { ...line, credit: 199 } : line));
  assert.ok(verifyRemap(before, remapSnapshot(broken), plan, broken).length > 0);
  const notMoved = source.lines;
  assert.ok(verifyRemap(before, remapSnapshot(notMoved), plan, notMoved).some((problem) => /not on 5300/.test(problem)));
});
