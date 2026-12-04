import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const bundled = await build({
  entryPoints: [fileURLToPath(new URL("../src/lib/bulkPaymentMigration.ts", import.meta.url))],
  bundle: true, write: false, format: "cjs", platform: "node", packages: "external",
});
const module = { exports: {} };
new Function("module", "exports", "require", bundled.outputFiles[0].text)(module, module.exports, createRequire(import.meta.url));
const { parseBatchReference, planBulkGroups, planLineMerge, compareSnapshots } = module.exports;

const candidate = (overrides) => ({
  key: `x:${overrides.journalEntryId}`, kind: "customer", type: "sales_payment", recordId: overrides.journalEntryId,
  partyId: 1, partyName: "AK Mushrooms", date: "2026-11-10", settlementAccountId: 100, method: "Bank Transfer",
  itemId: overrides.journalEntryId + 100, sourceType: "Sales Invoice", sourceId: overrides.journalEntryId + 200,
  amount: 100, tds: 0, charges: 0, ...overrides,
});

test("references: batch tag, typed prefix, single typed", () => {
  assert.deepEqual(parseBatchReference("SI-005 / LP-K3J9Z", "SI-005"), { tag: "LP-K3J9Z" });
  assert.deepEqual(parseBatchReference("Advance / LP-K3J9Z", "Advance"), { tag: "LP-K3J9Z" });
  assert.deepEqual(parseBatchReference("UTR123 / SI-005 (AUTO:AR:RECEIPT:1:10:abc)", "SI-005"), { prefix: "UTR123" });
  assert.deepEqual(parseBatchReference("UTR123", "SI-005"), {});
});

test("entries sharing an LP batch tag become one bulk payment", () => {
  const { groups, ambiguous } = planBulkGroups([
    candidate({ journalEntryId: 1, reference: "SI-001 / LP-AAA", documentNumber: "SI-001", amount: 300 }),
    candidate({ journalEntryId: 2, reference: "SI-002 / LP-AAA", documentNumber: "SI-002", amount: 200, tds: 2 }),
    candidate({ journalEntryId: 3, type: "customer_advance", reference: "Advance / LP-AAA", documentNumber: "Advance", amount: 50, itemId: null }),
    candidate({ journalEntryId: 4, reference: "SI-009 / LP-BBB", documentNumber: "SI-009" }), // alone: nothing to merge
  ]);
  assert.equal(ambiguous.length, 0);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].rule, "batch-tag");
  assert.equal(groups[0].allocated, 500);
  assert.equal(groups[0].advance, 50);
  assert.equal(groups[0].tds, 2);
  assert.deepEqual(groups[0].members.map((row) => row.journalEntryId), [1, 2, 3]);
});

test("typed references merge only when party, date, account, method and prefix match", () => {
  const { groups, ambiguous } = planBulkGroups([
    candidate({ journalEntryId: 1, reference: "UTR9 / SI-001", documentNumber: "SI-001" }),
    candidate({ journalEntryId: 2, reference: "UTR9 / SI-002", documentNumber: "SI-002" }),
    // Same prefix for another customer: its own key, single → untouched.
    candidate({ journalEntryId: 3, partyId: 2, reference: "UTR9 / SI-010", documentNumber: "SI-010" }),
    // Same prefix, same party, different date → ambiguous (reported).
    candidate({ journalEntryId: 4, partyId: 3, reference: "CHQ1 / SI-020", documentNumber: "SI-020" }),
    candidate({ journalEntryId: 5, partyId: 3, date: "2026-11-11", reference: "CHQ1 / SI-021", documentNumber: "SI-021" }),
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].rule, "typed-reference");
  assert.equal(groups[0].typedReference, "UTR9");
  assert.equal(ambiguous.length, 1);
  assert.match(ambiguous[0].reason, /different dates, accounts or methods/);
});

test("a batch with differing bank accounts, a reversed journal or an existing bulk link is reported, not merged", () => {
  const mixed = planBulkGroups([
    candidate({ journalEntryId: 1, reference: "SI-001 / LP-C", documentNumber: "SI-001" }),
    candidate({ journalEntryId: 2, reference: "SI-002 / LP-C", documentNumber: "SI-002", settlementAccountId: 101 }),
  ]);
  assert.equal(mixed.groups.length, 0);
  assert.match(mixed.ambiguous[0].reason, /bank\/cash account differs/);
  const reversed = planBulkGroups([
    candidate({ journalEntryId: 1, reference: "SI-001 / LP-D", documentNumber: "SI-001", journalReversed: true }),
    candidate({ journalEntryId: 2, reference: "SI-002 / LP-D", documentNumber: "SI-002" }),
  ]);
  assert.equal(reversed.groups.length, 0);
  assert.match(reversed.ambiguous[0].reason, /reversed/);
  const linked = planBulkGroups([
    candidate({ journalEntryId: 1, reference: "SI-001 / LP-E", documentNumber: "SI-001", alreadyBulk: true }),
    candidate({ journalEntryId: 2, reference: "SI-002 / LP-E", documentNumber: "SI-002" }),
  ]);
  assert.match(linked.ambiguous[0].reason, /already part of a bulk payment/);
});

test("line merge keeps one bank line and one receivable line per invoice; every account's net is unchanged", () => {
  const { groups } = planBulkGroups([
    candidate({ journalEntryId: 1, reference: "SI-001 / LP-F", documentNumber: "SI-001", amount: 300, tds: 3 }),
    candidate({ journalEntryId: 2, reference: "SI-002 / LP-F", documentNumber: "SI-002", amount: 200, tds: 2 }),
  ]);
  const lines = [
    { id: 11, journalEntryId: 1, accountId: 100, debit: 297, credit: 0 },
    { id: 12, journalEntryId: 1, accountId: 102, debit: 3, credit: 0 },
    { id: 13, journalEntryId: 1, accountId: 103, debit: 0, credit: 300 },
    { id: 21, journalEntryId: 2, accountId: 100, debit: 198, credit: 0 },
    { id: 22, journalEntryId: 2, accountId: 102, debit: 2, credit: 0 },
    { id: 23, journalEntryId: 2, accountId: 103, debit: 0, credit: 200 },
  ];
  const plan = planLineMerge(groups[0], lines, 103);
  assert.equal(plan.survivorJournalId, 1);
  assert.deepEqual(plan.removedJournalIds, [2]);
  assert.deepEqual(plan.deletes.sort(), [21, 22]);
  const bank = plan.updates.filter((line) => line.id === 11);
  assert.equal(bank[0].debit, 495);
  const receivable = plan.updates.filter((line) => [13, 23].includes(line.id));
  assert.deepEqual(receivable.map((line) => [line.metadata.documentReference, line.metadata.arId, line.journalEntryId]), [["SI-001", 101, 1], ["SI-002", 102, 1]]);
  assert.equal(plan.totalDebit, plan.totalCredit);
  const net = (rows) => rows.reduce((map, line) => ({ ...map, [line.accountId ?? line.id]: (map[line.accountId ?? line.id] || 0) + line.debit - line.credit }), {});
  const accountOf = new Map(lines.map((line) => [line.id, line.accountId]));
  assert.deepEqual(net(plan.updates.map((line) => ({ ...line, accountId: accountOf.get(line.id) }))), net(lines));
});

test("verification lists every changed balance and passes when nothing changed", () => {
  const before = { accountNet: { 100: 495, 103: -500 }, receivables: { 10: { received: 300, status: "Received" } } };
  assert.deepEqual(compareSnapshots(before, structuredClone(before)), []);
  const diffs = compareSnapshots(before, { accountNet: { 100: 494.99, 103: -500 }, receivables: { 10: { received: 300, status: "Partial" } } });
  assert.equal(diffs.length, 2);
  assert.match(diffs[0], /accountNet\[100\]/);
  assert.match(diffs[1], /receivables\[10\]/);
});
