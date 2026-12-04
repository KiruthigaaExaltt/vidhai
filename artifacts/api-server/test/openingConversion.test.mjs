import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const bundled = await build({
  entryPoints: [fileURLToPath(new URL("../src/lib/openingConversion.ts", import.meta.url))],
  bundle: true, write: false, format: "cjs", platform: "node", packages: "external",
});
const module = { exports: {} };
new Function("module", "exports", "require", bundled.outputFiles[0].text)(module, module.exports, createRequire(import.meta.url));
const { planOpeningConversion, accountPositions, verifyOpeningConversion } = module.exports;

function data() {
  return {
    accounts: [
      { id: 1, accountCode: "1010", accountName: "HDFC", accountType: "Asset", openingBalance: 0 },
      { id: 2, accountCode: "3000", accountName: "Capital", accountType: "Equity", openingBalance: 0 },
      { id: 3, accountCode: "1100", accountName: "Accounts Receivable", accountType: "Asset", openingBalance: 0 },
    ],
    entries: [
      { id: 10, reference: "AUTO:AR:OPENING:1:5", entryDate: "2026-04-01", sourceType: "Customer Opening Balance", status: "Posted" },
      { id: 11, reference: "AUTO:BANKCASH:1:7", entryDate: "2026-04-01", sourceType: "Bank Cash Transaction", status: "Posted" },
      { id: 12, reference: "AUTO:AR:OPENING:1:6", entryDate: "2026-04-01", sourceType: "Customer Opening Balance", status: "Posted", reversedByEntryId: 13 },
    ],
    lines: [
      { journalEntryId: 10, accountId: 3, debit: 500, credit: 0 }, { journalEntryId: 10, accountId: 2, debit: 0, credit: 500 },
      { journalEntryId: 11, accountId: 1, debit: 2000, credit: 0 }, { journalEntryId: 11, accountId: 2, debit: 0, credit: 2000 },
    ],
    receivables: [{ id: 50, journalEntryId: 10 }],
    payables: [],
    partyEntries: [],
    bankCash: [{ id: 7, transactionTypeName: "Opening Balance", approvalStatus: "Approved", journalEntryId: 11, bankCashAccountId: 1 }],
  };
}

test("plans reversals of live opening journals; the bank opening moves to the account", () => {
  const plan = planOpeningConversion(data());
  assert.deepEqual(plan.conversions.map((item) => item.journalId), [10, 11], "an already reversed opening is skipped");
  assert.deepEqual(plan.conversions[0].unlink, [{ collection: "accounts_receivable", id: 50 }]);
  assert.deepEqual(plan.conversions[1].coaOpening, { accountId: 1, accountCode: "1010", delta: 2000 });
  assert.equal(plan.conversions[0].date, "2026-04-01", "reversed on its own date");
  assert.deepEqual(plan.expectedChange, { 3: -500, 2: 2500, 1: 0 });
});

test("verification: a converted database passes; anything else fails", () => {
  const source = data();
  const plan = planOpeningConversion(source);
  const before = accountPositions(source.accounts, source.lines);
  const reversalLines = plan.conversions.flatMap((item) => item.lines.map((line) => ({ ...line, journalEntryId: 900 + item.journalId })));
  const accounts = source.accounts.map((account) => (account.id === 1 ? { ...account, openingBalance: 2000 } : account));
  assert.deepEqual(verifyOpeningConversion(before, accountPositions(accounts, [...source.lines, ...reversalLines]), plan), []);
  assert.ok(verifyOpeningConversion(before, accountPositions(source.accounts, [...source.lines, ...reversalLines]), plan).length > 0);
});
