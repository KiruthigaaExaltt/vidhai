import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

// The statement calculation is pure: bundle it alone.
const bundled = await build({
  entryPoints: [fileURLToPath(new URL("../src/lib/financialStatements.ts", import.meta.url))],
  bundle: true, write: false, format: "cjs", platform: "node", packages: "external",
});
const module = { exports: {} };
new Function("module", "exports", "require", bundled.outputFiles[0].text)(module, module.exports, createRequire(import.meta.url));
const { buildFinancialStatements, accountStatementHead } = module.exports;

const acc = (id, accountCode, accountName, accountType, extra = {}) => ({ id, accountCode, accountName, accountType, openingBalance: 0, lines: [], ...extra });
const line = (journalEntryId, entryDate, debit, credit) => ({ journalEntryId, entryDate, debit, credit });

function fixture() {
  const bank = acc(1, "1010", "HDFC Bank", "Asset", { isBankCash: true, openingBalance: 1000 });
  const capital = acc(2, "3000", "Capital", "Equity", { openingBalance: -1000 }); // Cr opening
  const sales = acc(3, "4000", "Sales", "Revenue");
  const rent = acc(4, "5200", "Rent", "Expense");
  const loan = acc(5, "2200", "Term Loan", "Liability");
  const draft = acc(6, "5300", "Repairs", "Expense");
  // Entry 1 (March): sale 500. Entry 2 (April): rent 200 through a grouped
  // Bank & Cash entry. Entry 3 (April): loan 300. Entry 4: a draft (ignored).
  bank.lines = [line(1, "2026-03-10", 500, 0), line(2, "2026-04-05", 0, 200), line(3, "2026-04-06", 300, 0), line(4, "2026-04-07", 0, 50)];
  sales.lines = [line(1, "2026-03-10", 0, 500)];
  rent.lines = [line(2, "2026-04-05", 200, 0)];
  loan.lines = [line(3, "2026-04-06", 0, 300)];
  draft.lines = [line(4, "2026-04-07", 50, 0)];
  return {
    accounts: [bank, capital, sales, rent, loan, draft],
    entries: [
      { id: 1, status: "Posted", sourceType: "Sales Invoice" },
      { id: 2, status: "Posted", sourceType: "Bank Cash Transaction", sourceId: 9 },
      { id: 3, status: "Posted", sourceType: "" },
      { id: 4, status: "Draft", sourceType: "" },
    ],
    bankCash: [{ id: 9, groupId: 7, bankCashAccountId: 1 }],
    groups: [{ id: 7, name: "Office rent ANNUR", statementHead: "Indirect Expenses" }],
  };
}

test("trial balance: opening, period Dr/Cr and closing for every account, posted only", () => {
  const result = buildFinancialStatements({ ...fixture(), dateFrom: "2026-04-01", dateTo: "2026-04-30" });
  const rows = Object.fromEntries(result.trialBalance.rows.map((row) => [row.accountCode, row]));
  assert.equal(result.trialBalance.rows.length, 6);
  // Bank: 1000 opening + 500 March sale brought forward; April +300 -200.
  assert.deepEqual([rows["1010"].openingDebit, rows["1010"].debit, rows["1010"].credit, rows["1010"].closingDebit], [1500, 300, 200, 1600]);
  // Capital's opening is on its credit side.
  assert.equal(rows["3000"].openingCredit, 1000);
  assert.equal(rows["4000"].openingCredit, 500);
  assert.equal(rows["5300"].debit, 0, "draft entry ignored");
  assert.deepEqual(result.trialBalance.difference, { opening: 0, period: 0, closing: 0 });
});

test("P&L is the period; Balance Sheet is the position as of To with profit carried to equity", () => {
  const result = buildFinancialStatements({ ...fixture(), dateFrom: "2026-04-01", dateTo: "2026-04-30" });
  assert.equal(result.profitLoss.netProfit, -200);
  assert.equal(result.profitLoss.heads.find((head) => head.head === "Sales Accounts"), undefined, "March sale not in April P&L");
  const bs = result.balanceSheet;
  assert.equal(bs.totalAssets, 1600);
  assert.deepEqual(bs.profitAndLoss, { broughtForward: 500, currentPeriod: -200, total: 300 });
  assert.equal(bs.totalLiabilities, 1600); // capital 1000 + loan 300 + P&L 300
  assert.equal(bs.difference, 0);
  assert.ok(bs.heads.some((head) => head.head === "Loans (Liability)" && head.amount === 300));
  assert.ok(bs.heads.some((head) => head.head === "Bank Accounts" && head.amount === 1600));
});

test("grouped Bank & Cash amounts report under the group's head; others under the COA head", () => {
  const data = fixture();
  data.groups[0].statementHead = "Direct Expenses";
  const result = buildFinancialStatements({ ...data, detail: true });
  const direct = result.profitLoss.heads.find((head) => head.head === "Direct Expenses");
  assert.equal(direct.rows[0].accountName, "Rent");
  assert.equal(direct.rows[0].groupName, "Office rent ANNUR");
  assert.equal(direct.rows[0].lines.length, 1);
  assert.equal(result.profitLoss.grossProfit, 300); // sales 500 - direct 200
  assert.equal(accountStatementHead({ accountType: "Liability", accountName: "Output CGST" }), "Duties & Taxes");
  assert.equal(accountStatementHead({ accountType: "Mystery", accountName: "X" }), "Unmapped");
  assert.equal(accountStatementHead({ accountType: "Asset", accountName: "X", tallyGroupName: "Investments" }), "Investments");
});

test("no date filter: everything is period activity and the sheet balances", () => {
  const result = buildFinancialStatements(fixture());
  assert.equal(result.profitLoss.netProfit, 300);
  assert.equal(result.balanceSheet.profitAndLoss.broughtForward, 0);
  assert.equal(result.balanceSheet.difference, 0);
});

test("openings post no counter entry: the imbalance is the Difference in Opening Balances", () => {
  const data = fixture();
  // A customer opening due: a derived opening line on the receivable, no journal.
  data.accounts.push({ id: 8, accountCode: "1100", accountName: "Accounts Receivable", accountType: "Asset", openingBalance: 0,
    lines: [{ journalEntryId: null, entryDate: "2026-05-15", debit: 300, credit: 0, opening: true }] });
  const result = buildFinancialStatements({ ...data, dateFrom: "2026-04-01", dateTo: "2026-04-30" });
  const ar = result.trialBalance.rows.find((row) => row.accountCode === "1100");
  assert.equal(ar.openingDebit, 300, "an opening line counts as opening whatever its date");
  const diff = result.trialBalance.rows.find((row) => row.accountName === "Difference in Opening Balances");
  assert.equal(diff.openingCredit, 300);
  assert.deepEqual(result.trialBalance.difference, { opening: 0, period: 0, closing: 0 });
  assert.deepEqual(result.balanceSheet.openingDifference, { side: "Liability", amount: 300 });
  assert.equal(result.balanceSheet.difference, 0);
});

test("group clearing ledger: each group appears under its own statement head, named by the group", () => {
  const bank = acc(1, "1010", "KVB", "Asset", { isBankCash: true });
  const clearing = acc(9, "2990", "Bank & Cash Group Clearing", "Liability", { systemRole: "bank_cash_group_clearing" });
  // One bank account pays rent (expense) and receives a loan (liability head).
  bank.lines = [line(1, "2026-04-05", 0, 200), line(2, "2026-04-06", 300, 0)];
  clearing.lines = [line(1, "2026-04-05", 200, 0), line(2, "2026-04-06", 0, 300)];
  const result = buildFinancialStatements({
    accounts: [bank, clearing],
    entries: [
      { id: 1, status: "Posted", sourceType: "Bank Cash Transaction", sourceId: 11 },
      { id: 2, status: "Posted", sourceType: "Bank Cash Transaction", sourceId: 12 },
    ],
    bankCash: [{ id: 11, groupId: 7, bankCashAccountId: 1 }, { id: 12, groupId: 8, bankCashAccountId: 1 }],
    groups: [{ id: 7, name: "Office rent ANNUR", statementHead: "Indirect Expenses" }, { id: 8, name: "Partner loan", statementHead: "Current Liabilities" }],
    dateFrom: "2026-04-01", dateTo: "2026-04-30",
  });
  const rows = JSON.stringify(result);
  assert.match(rows, /"accountName":"Office rent ANNUR"/);
  assert.match(rows, /"accountName":"Partner loan"/);
  assert.doesNotMatch(rows, /"head":"Current Liabilities"[^\]]*"accountName":"Bank & Cash Group Clearing"/);
  assert.equal(result.profitLoss.heads.find((head) => head.head === "Indirect Expenses")?.amount, 200);
  assert.equal(result.profitLoss.netProfit, -200);
  assert.deepEqual(result.trialBalance.difference, { opening: 0, period: 0, closing: 0 });
});
