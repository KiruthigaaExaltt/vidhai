import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const bundled = await build({
  entryPoints: [fileURLToPath(new URL("../src/lib/tallyReports.ts", import.meta.url))],
  bundle: true, write: false, format: "cjs", platform: "node", packages: "external",
});
const module = { exports: {} };
new Function("module", "exports", "require", bundled.outputFiles[0].text)(module, module.exports, createRequire(import.meta.url));
const { buildLineReport, buildDocumentReport, parseTallyFilters, tallyReportCsv, tallyReportXml } = module.exports;

const line = (journalEntryId, entryDate, debit, credit, extra = {}) => ({ journalEntryId, entryDate, debit, credit, ...extra });
function data() {
  const bank = { id: 1, accountCode: "1010", accountName: "HDFC Bank", accountType: "Asset", isBankCash: true, openingBalance: 1000 };
  const rent = { id: 4, accountCode: "5200", accountName: "Rent", accountType: "Expense", openingBalance: 0 };
  const sales = { id: 3, accountCode: "4000", accountName: "Sales", accountType: "Revenue", openingBalance: 0 };
  bank.lines = [line(1, "2026-03-10", 500, 0), line(2, "2026-04-05", 0, 200), line(5, "2026-04-08", 0, 70)];
  sales.lines = [line(1, "2026-03-10", 0, 500)];
  rent.lines = [line(2, "2026-04-05", 200, 0), line(5, "2026-04-08", 70, 0)];
  return {
    accounts: [bank, rent, sales],
    journalLines: [
      { journalEntryId: 1, accountId: 1, debit: 500, credit: 0 }, { journalEntryId: 1, accountId: 3, debit: 0, credit: 500 },
      { journalEntryId: 2, accountId: 4, debit: 200, credit: 0 }, { journalEntryId: 2, accountId: 1, debit: 0, credit: 200 },
    ],
    entries: [
      { id: 1, status: "Posted", entryDate: "2026-03-10", reference: "INV-1", metadata: { clientName: "Acme" } },
      { id: 2, status: "Posted", entryDate: "2026-04-05", reference: "BC-1", sourceType: "Bank Cash Transaction", sourceId: 9, voucherType: "Payment" },
      { id: 5, status: "Draft", entryDate: "2026-04-08", reference: "BC-2" },
    ],
    bankCash: [{ id: 9, groupId: 7, bankCashAccountId: 1 }],
    groups: [{ id: 7, name: "Rent ANNUR", statementHead: "Direct Expenses" }],
  };
}

test("bank & cash: Dr/Cr lines, posted only, Opening and Closing rows last", () => {
  const report = buildLineReport({ ...data(), report: "bank_cash", filters: parseTallyFilters({ dateFrom: "2026-04-01", dateTo: "2026-04-30" }) });
  const kinds = report.rows.map((row) => row.kind);
  assert.deepEqual(kinds, ["line", "total", "opening", "closing"]);
  assert.equal(report.rows[0].credit, 200);
  assert.equal(report.rows[0].groupName, "Rent ANNUR");
  assert.equal(report.rows[0].statementHead, "Bank Accounts", "the bank side keeps its own head");
  assert.equal(report.rows[2].debit, 1500); // 1000 opening + March receipt
  assert.equal(report.rows[3].debit, 1300);
});

test("filters: group, statement head, COA account and side", () => {
  const byGroup = buildLineReport({ ...data(), report: "coa", filters: parseTallyFilters({ groupIds: "7" }) });
  assert.deepEqual(byGroup.rows.filter((row) => row.kind === "line").map((row) => row.accountName).sort(), ["HDFC Bank", "Rent"]);
  const byHead = buildLineReport({ ...data(), report: "coa", filters: parseTallyFilters({ heads: "Direct Expenses" }) });
  assert.deepEqual(byHead.rows.filter((row) => row.kind === "line").map((row) => row.accountName), ["Rent"]);
  const byAccount = buildLineReport({ ...data(), report: "coa", filters: parseTallyFilters({ accountIds: "3" }) });
  assert.equal(byAccount.rows.at(-1).credit, 500);
  const credits = buildLineReport({ ...data(), report: "coa", filters: parseTallyFilters({ accountIds: "1", side: "credit" }) });
  assert.ok(credits.rows.filter((row) => row.kind === "line").every((row) => row.credit > 0));
  assert.equal(credits.rows.at(-1).debit, 1300, "closing still counts every line");
  const journal = buildLineReport({ ...data(), report: "journal", filters: parseTallyFilters({}) });
  assert.equal(journal.rows.filter((row) => row.kind === "line").length, 4);
  assert.equal(journal.rows.find((row) => row.reference === "INV-1").party, "Acme");
});

test("receivables: one row per approved document; linked credit notes not counted twice", () => {
  const docs = [
    { entryType: "Invoice", invoiceNumber: "INV-1", invoiceDate: "2026-04-01", clientName: "Acme", amount: 1000, receivedAmount: 300, adjustedAmount: 100, approvalStatus: "Approved" },
    { entryType: "Credit Note", invoiceNumber: "CN-1", creditNoteNumber: "CN-1", linkedInvoiceNumber: "INV-1", invoiceDate: "2026-04-02", amount: 100, approvalStatus: "Approved" },
    { entryType: "Credit Note", invoiceNumber: "CN-2", creditNoteNumber: "CN-2", invoiceDate: "2026-04-03", amount: 50, approvalStatus: "Approved" },
    { entryType: "Invoice", invoiceNumber: "INV-2", invoiceDate: "2026-04-04", amount: 999, approvalStatus: "Pending" },
  ];
  const report = buildDocumentReport("receivables", docs, parseTallyFilters({}));
  const lines = report.rows.filter((row) => row.kind === "line");
  assert.deepEqual(lines.map((row) => [row.reference, row.debit, row.credit]), [["INV-1", 1000, 400], ["CN-2", 0, 50]]);
  assert.equal(report.rows.at(-1).debit, 550);
  assert.match(tallyReportCsv(report), /Closing Balance/);
  assert.match(tallyReportXml(report), /<CLOSING>.*<DEBIT>550.00<\/DEBIT>/);
});
