import assert from "node:assert/strict";
import test from "node:test";
import { groupMovement, prepareGroupInput, resolveTransactionGroup, statementHead, STATEMENT_HEADS } from "../src/lib/accountGroups.ts";

const groups = [
  { id: 1, name: "Rent - OOTY", groupKind: "transaction", statementHead: "Indirect Expenses", isActive: true },
  { id: 2, name: "EB charges - ANNUR", groupKind: "transaction", statementHead: "Direct Expenses", isActive: false },
  // Legacy Tally classification row: never a selectable group.
  { id: 3, name: "Bank Accounts", groupKind: "", isActive: true },
];

test("a new group needs a unique name and a valid statement head, which sets its account type", () => {
  const patch = prepareGroupInput({ name: "  Postal   & Courier ", statementHead: "indirect expenses" }, groups, null, 0);
  assert.equal(patch.name, "Postal & Courier");
  assert.equal(patch.statementHead, "Indirect Expenses");
  assert.equal(patch.accountType, "Expense");
  assert.equal(prepareGroupInput({ name: "Loan - 1", statementHead: "Secured Loans" }, groups, null, 0).accountType, "Liability");
  assert.equal(prepareGroupInput({ name: "TDS Receivables", statementHead: "Loans & Advances (Asset)" }, groups, null, 0).accountType, "Asset");
  assert.throws(() => prepareGroupInput({ name: "rent - ooty", statementHead: "Indirect Expenses" }, groups, null, 0), /already exists/);
  assert.throws(() => prepareGroupInput({ name: "", statementHead: "Indirect Expenses" }, groups, null, 0), /required/);
  assert.throws(() => prepareGroupInput({ name: "X", statementHead: "Made Up Head" }, groups, null, 0), /statement head/);
  // A legacy Tally row's name does not block a group of the same name.
  assert.equal(prepareGroupInput({ name: "Bank Accounts", statementHead: "Bank Accounts" }, groups, null, 0).name, "Bank Accounts");
});

test("a used group cannot be renamed, only re-cased; an unused one can", () => {
  assert.throws(() => prepareGroupInput({ name: "Rent - Ooty Farm" }, groups, groups[0], 4), /cannot be renamed/);
  assert.equal(prepareGroupInput({ name: "RENT - OOTY" }, groups, groups[0], 4).name, "RENT - OOTY");
  assert.equal(prepareGroupInput({ name: "Rent - Ooty Farm" }, groups, groups[0], 0).name, "Rent - Ooty Farm");
  // Head, description and active flag stay editable on a used group.
  const patch = prepareGroupInput({ statementHead: "Direct Expenses", isActive: false }, groups, groups[0], 4);
  assert.equal(patch.statementHead, "Direct Expenses");
  assert.equal(patch.isActive, false);
  assert.equal(patch.name, undefined);
});

test("Bank & Cash entries pick an active Group Master group by id or by name", () => {
  assert.equal(resolveTransactionGroup(1, groups, true), 1);
  assert.equal(resolveTransactionGroup("rent - ooty", groups, true), 1);
  assert.throws(() => resolveTransactionGroup(2, groups, true), /active group/); // inactive
  assert.throws(() => resolveTransactionGroup(3, groups, true), /active group/); // legacy row
  assert.throws(() => resolveTransactionGroup("", groups, true), /choose a group/);
  assert.equal(resolveTransactionGroup("", groups, false), null);
});

test("group statements treat receipts as in, payments as out and transfers apart", () => {
  assert.deepEqual(groupMovement({ mode: "Credit", amount: "100" }), { inflow: 100, outflow: 0, transfer: 0 });
  assert.deepEqual(groupMovement({ mode: "Debit", amount: "40.5" }), { inflow: 0, outflow: 40.5, transfer: 0 });
  assert.deepEqual(groupMovement({ mode: "Transfer", amount: 7 }), { inflow: 0, outflow: 0, transfer: 7 });
});

test("statement heads follow Tally's predefined groups", () => {
  assert.equal(new Set(STATEMENT_HEADS.map((h) => h.name)).size, STATEMENT_HEADS.length);
  for (const head of STATEMENT_HEADS) if (head.parent) assert.ok(statementHead(head.parent), head.parent);
  assert.equal(statementHead("Duties & Taxes")?.parent, "Current Liabilities");
  assert.equal(statementHead("Direct Expenses")?.statement, "Profit & Loss");
});
