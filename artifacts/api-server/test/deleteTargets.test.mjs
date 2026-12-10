import assert from "node:assert/strict";
import test from "node:test";
import { deleteTargetForEntry, deleteTargetForJournal } from "../../vidhai-erp/src/lib/deleteTargets.ts";

const approved = (row) => ({ approvalStatus: "Approved", ...row });

test("every approved Payables / Receivables row has a delete (reversal) target", () => {
  const cases = [
    [approved({ id: 1, sourceType: "Manual", entryType: "Bill" }), "ap", "ap_entry", 1],
    [approved({ id: 2, sourceType: "Manual", entryType: "Debit Note" }), "ap", "ap_entry", 2],
    [approved({ id: 3, sourceType: "Purchase Invoice", sourceId: 30, entryType: "Bill" }), "ap", "purchase_invoice", 30],
    [approved({ id: 4, sourceType: "Purchase Return", sourceId: 40, entryType: "Debit Note" }), "ap", "purchase_return", 40],
    [approved({ id: 5, sourceType: "Manual", entryType: "Invoice" }), "ar", "ar_entry", 5],
    [approved({ id: 6, sourceType: "Manual", entryType: "Credit Note" }), "ar", "ar_entry", 6],
    [approved({ id: 7, sourceType: "Sales Invoice", sourceId: 70 }), "ar", "sales_invoice", 70],
    [approved({ id: 8, sourceType: "Sales Credit Note", sourceId: 80, entryType: "Credit Note" }), "ar", "sales_return", 80],
    // Legacy rows without a sourceType are manual entries.
    [approved({ id: 9, sourceType: null }), "ap", "ap_entry", 9],
  ];
  for (const [row, side, type, id] of cases) {
    const target = deleteTargetForEntry(row, side);
    assert.equal(target?.type, type, `${row.sourceType} ${row.entryType}`);
    assert.equal(target?.id, id);
  }
});

test("opening balances and pending entries are not deleted by reversal", () => {
  assert.equal(deleteTargetForEntry(approved({ id: 1, sourceType: "Opening Balance" }), "ap"), null);
  assert.equal(deleteTargetForEntry({ id: 1, sourceType: "Manual", approvalStatus: "Pending Approval" }, "ap"), null);
});

test("journal lines map to the document that reverses them", () => {
  assert.equal(deleteTargetForJournal({ id: 11, sourceType: "Purchase Return Debit Note", sourceId: 40 })?.type, "purchase_return");
  assert.equal(deleteTargetForJournal({ id: 11, sourceType: "Purchase Return Debit Note", sourceId: 40 })?.id, 40);
  for (const sourceType of ["Journal", "Tally Import", "manual", " "])
    assert.deepEqual([deleteTargetForJournal({ id: 12, sourceType })?.type, deleteTargetForJournal({ id: 12, sourceType })?.id], ["journal_entry", 12], sourceType);
  // Reversed journals and reversals cannot be deleted again.
  assert.equal(deleteTargetForJournal({ id: 13, sourceType: "Manual", reversedByEntryId: 14 }), null);
  assert.equal(deleteTargetForJournal({ id: 14, sourceType: "Manual", reversalOfEntryId: 13 }), null);
});
