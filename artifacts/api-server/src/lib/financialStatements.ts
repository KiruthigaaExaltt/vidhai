// Financial Statements (Trial Balance, Profit & Loss, Balance Sheet) from the
// Chart of Accounts. Every amount comes from an account's opening balance and
// its posted lines (journal lines, or the derived lines coa() builds for the
// receivable/payable/GST accounts), worked out one way for every report:
//
//   opening  = opening balance + lines dated before From   (debit positive)
//   period   = lines dated From..To (debit and credit totals)
//   closing  = opening + period debit - period credit
//
// The Balance Sheet is the position as of To (opening + period), with the
// cumulative profit of the P&L accounts carried to the liabilities side as
// "Profit & Loss A/c". The P&L shows the period only.
//
// Tally headings: an amount posted through a grouped Bank & Cash entry reports
// under its group's statement head; any other amount reports under the head
// derived from its COA account (its Tally group when that is a Tally head,
// else its type and name); an account of unknown type is "Unmapped". Groups
// only decide the heading: the COA account stays the account of every line.
import { GROUP_CLEARING_ROLE, STATEMENT_HEADS, statementHead } from "./accountGroups";

export const UNMAPPED = "Unmapped";
export const OPENING_DIFFERENCE = "Difference in Opening Balances";
const KNOWN_TYPES = new Set(["Asset", "Liability", "Equity", "Revenue", "Expense"]);
const TRADING_HEADS = new Set(["Sales Accounts", "Direct Incomes", "Purchase Accounts", "Direct Expenses"]);

const m = (value: unknown) => {
  const parsed = Number((value as any)?.$numberDecimal ?? value ?? 0);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : 0;
};
const has = (value: unknown, pattern: RegExp) => pattern.test(String(value || "").toLowerCase());

export type StatementLine = {
  date: string;
  reference: string;
  description: string;
  sourceType: string;
  debit: number;
  credit: number;
};

// The head an account reports under when no group head applies.
export function accountStatementHead(account: any): string {
  const tally = statementHead(account?.tallyGroupName);
  if (tally) return tally.name;
  const type = String(account?.accountType || "");
  const code = String(account?.accountCode || "");
  const name = `${account?.accountName || ""}`;
  switch (type) {
    case "Asset":
      if (account?.isBankCash) return has(name, /cash/) && !has(name, /bank/) ? "Cash-in-Hand" : "Bank Accounts";
      if (code === "1100" || has(name, /receivable|debtor/)) return "Sundry Debtors";
      if (has(name, /stock|inventory/)) return "Stock-in-Hand";
      if (has(name, /deposit/)) return "Deposits (Asset)";
      if (has(name, /loan|advance/)) return "Loans & Advances (Asset)";
      if (has(name, /investment/)) return "Investments";
      if (has(name, /fixed asset|machinery|furniture|equipment|vehicle|building|land|computer|plant/)) return "Fixed Assets";
      if (has(name, /^cash|cash in hand|petty cash/)) return "Cash-in-Hand";
      if (has(name, /bank/)) return "Bank Accounts";
      return "Current Assets";
    case "Liability":
      if (code === "2100" || has(name, /payable|creditor/)) return "Sundry Creditors";
      if (has(name, /gst|tds|tcs|tax|duty|duties|cess/)) return "Duties & Taxes";
      if (has(name, /provision/)) return "Provisions";
      if (has(name, /secured loan/)) return has(name, /unsecured/) ? "Unsecured Loans" : "Secured Loans";
      if (has(name, /loan|borrowing/)) return "Loans (Liability)";
      if (has(name, /overdraft|\bod\b/)) return "Bank OD A/c";
      if (has(name, /suspense/)) return "Suspense A/c";
      return "Current Liabilities";
    case "Equity":
      return has(name, /reserve|surplus|retained/) ? "Reserves & Surplus" : "Capital Account";
    case "Revenue":
      if (has(name, /sale/)) return "Sales Accounts";
      if (has(name, /direct income/) && !has(name, /indirect/)) return "Direct Incomes";
      return "Indirect Incomes";
    case "Expense":
      if (has(name, /purchase|cost of goods|cogs/)) return "Purchase Accounts";
      if (has(name, /indirect/)) return "Indirect Expenses";
      if (has(name, /direct|freight inward|carriage inward|wages|manufactur|raw material|power and fuel|power & fuel/)) return "Direct Expenses";
      return "Indirect Expenses";
    default:
      return UNMAPPED;
  }
}

// Which report and side a head belongs to. Unmapped amounts follow the
// account's type (assets/liabilities on the Balance Sheet, else the P&L).
type Placement = { statement: "Balance Sheet" | "Profit & Loss"; side: "Asset" | "Liability" | "Income" | "Expense" };
function placement(head: string, account: any): Placement {
  const known = STATEMENT_HEADS.find((item) => item.name === head);
  if (known) return { statement: known.statement, side: known.nature };
  const type = String(account?.accountType || "");
  if (type === "Revenue") return { statement: "Profit & Loss", side: "Income" };
  if (type === "Expense") return { statement: "Profit & Loss", side: "Expense" };
  if (type === "Liability" || type === "Equity") return { statement: "Balance Sheet", side: "Liability" };
  return { statement: "Balance Sheet", side: "Asset" };
}

// The head (and custom group) a posted line reports under: a grouped Bank &
// Cash entry's group head for its counter side, else the account's own head.
export function lineHeadResolver(bankCash: any[], groups: any[]) {
  const groupById = new Map(groups.map((group: any) => [Number(group.id), group]));
  const bankCashById = new Map(bankCash.map((row: any) => [Number(row.id), row]));
  return (account: any, entry: any) => {
    const own = KNOWN_TYPES.has(String(account?.accountType)) ? accountStatementHead(account) : UNMAPPED;
    // Any line of a grouped entry belongs to the group; only the counter side
    // takes the group's head.
    const row = entry && String(entry.sourceType || "") === "Bank Cash Transaction" ? bankCashById.get(Number(entry.sourceId)) : null;
    const group = row?.groupId ? groupById.get(Number(row.groupId)) : null;
    const groupHead = group && Number(row.bankCashAccountId) !== Number(account?.id) ? statementHead(group.statementHead) : null;
    return { head: groupHead ? groupHead.name : own, groupId: group ? Number(group.id) : null, groupName: group ? String(group.name || "") : "" };
  };
}

export type FinancialStatementInput = {
  accounts: any[]; // coa() rows, each with .lines
  entries: any[]; // journal entries (for status and source)
  bankCash: any[]; // bank & cash rows with groupId and bankCashAccountId
  groups: any[]; // Group Master entries (id, name, statementHead)
  dateFrom?: string;
  dateTo?: string;
  detail?: boolean; // include the lines behind each schedule row
};

type Bucket = {
  key: string;
  account: any;
  head: string;
  groupName: string;
  opening: number; // debit positive, before From
  debit: number;
  credit: number;
  lines: StatementLine[];
};

export function buildFinancialStatements(input: FinancialStatementInput) {
  const dateFrom = String(input.dateFrom || "").slice(0, 10);
  const dateTo = String(input.dateTo || "").slice(0, 10);
  const entryById = new Map(input.entries.map((entry: any) => [String(entry.id), entry]));
  const headOf = lineHeadResolver(input.bankCash, input.groups);

  const buckets = new Map<string, Bucket>();
  const bucket = (account: any, head: string, groupName: string) => {
    const key = `${account.id}|${head}|${groupName}`;
    let found = buckets.get(key);
    if (!found) {
      found = { key, account, head, groupName, opening: 0, debit: 0, credit: 0, lines: [] };
      buckets.set(key, found);
    }
    return found;
  };

  // Opening balances (account openings and opening lines, e.g. party opening
  // dues/advances) post no counter entry, as in Tally: whatever they don't
  // balance by is the "Difference in Opening Balances".
  let openingTotal = 0;
  const trial = input.accounts.map((account: any) => {
    const ownHead = KNOWN_TYPES.has(String(account.accountType)) ? accountStatementHead(account) : UNMAPPED;
    // Opening balances are stored debit positive (a credit opening is negative).
    const openingBalance = m(account.openingBalance);
    const own = bucket(account, ownHead, "");
    own.opening = m(own.opening + openingBalance);
    openingTotal = m(openingTotal + openingBalance);
    let opening = openingBalance;
    let debit = 0;
    let credit = 0;
    for (const line of Array.isArray(account.lines) ? account.lines : []) {
      const entry = line.journalEntryId ? entryById.get(String(line.journalEntryId)) : null;
      // Posted entries only; derived lines (no journal) come from approved documents.
      if (entry && String(entry.status || "Posted").toLowerCase() !== "posted") continue;
      if (line.journalEntryId && !entry) continue;
      const date = String(line.metadata?.paymentDate || line.paymentDate || line.entryDate || entry?.entryDate || "").slice(0, 10);
      const lineDebit = m(line.debit);
      const lineCredit = m(line.credit);
      if (!lineDebit && !lineCredit) continue;
      if (line.opening) {
        opening = m(opening + lineDebit - lineCredit);
        own.opening = m(own.opening + lineDebit - lineCredit);
        openingTotal = m(openingTotal + lineDebit - lineCredit);
        continue;
      }
      if (dateTo && date > dateTo) continue;
      const resolved = headOf(account, entry);
      // The group clearing ledger is always shown group by group.
      const groupWise = resolved.head !== ownHead || (account?.systemRole === GROUP_CLEARING_ROLE && Boolean(resolved.groupName));
      const target = groupWise ? bucket(account, resolved.head, resolved.groupName) : own;
      if (dateFrom && date < dateFrom) {
        opening = m(opening + lineDebit - lineCredit);
        target.opening = m(target.opening + lineDebit - lineCredit);
        continue;
      }
      debit = m(debit + lineDebit);
      credit = m(credit + lineCredit);
      target.debit = m(target.debit + lineDebit);
      target.credit = m(target.credit + lineCredit);
      if (input.detail)
        target.lines.push({
          date,
          reference: String(line.metadata?.documentReference || line.reference || entry?.reference || ""),
          description: String(line.description || entry?.description || line.notes || ""),
          sourceType: String(line.sourceType || entry?.sourceType || ""),
          debit: lineDebit,
          credit: lineCredit,
        });
    }
    const closing = m(opening + debit - credit);
    return {
      accountId: account.id,
      accountCode: String(account.accountCode || ""),
      accountName: String(account.accountName || ""),
      accountType: String(account.accountType || ""),
      statementHead: ownHead,
      openingDebit: opening > 0 ? opening : 0,
      openingCredit: opening < 0 ? -opening : 0,
      debit,
      credit,
      closingDebit: closing > 0 ? closing : 0,
      closingCredit: closing < 0 ? -closing : 0,
    };
  });
  trial.sort((left, right) => left.accountCode.localeCompare(right.accountCode, undefined, { numeric: true }));
  // The balancing figure is the opposite of what the openings leave over.
  const openingDifference = m(-openingTotal);
  if (openingDifference)
    trial.push({
      accountId: 0,
      accountCode: "",
      accountName: OPENING_DIFFERENCE,
      accountType: "",
      statementHead: OPENING_DIFFERENCE,
      openingDebit: openingDifference > 0 ? openingDifference : 0,
      openingCredit: openingDifference < 0 ? -openingDifference : 0,
      debit: 0,
      credit: 0,
      closingDebit: openingDifference > 0 ? openingDifference : 0,
      closingCredit: openingDifference < 0 ? -openingDifference : 0,
    });
  const total = (key: keyof (typeof trial)[number]) => m(trial.reduce((sum, row) => sum + Number(row[key] || 0), 0));
  const trialTotals = {
    openingDebit: total("openingDebit"),
    openingCredit: total("openingCredit"),
    debit: total("debit"),
    credit: total("credit"),
    closingDebit: total("closingDebit"),
    closingCredit: total("closingCredit"),
  };

  // Schedule rows: one per account and head (an account appears under a
  // second head only for amounts posted through a grouped entry).
  type ScheduleRow = {
    accountId: number;
    accountCode: string;
    accountName: string;
    accountType: string;
    groupName: string;
    opening: number;
    debit: number;
    credit: number;
    closing: number;
    amount: number;
    lines?: StatementLine[];
  };
  type Head = { head: string; side: Placement["side"]; trading: boolean; amount: number; rows: ScheduleRow[] };
  const profitLoss = new Map<string, Head>();
  const balanceSheet = new Map<string, Head>();
  let profitBroughtForward = 0; // credit positive: P&L accounts before From
  for (const item of buckets.values()) {
    const place = placement(item.head, item.account);
    const closing = m(item.opening + item.debit - item.credit);
    const pnl = place.statement === "Profit & Loss";
    if (pnl) profitBroughtForward = m(profitBroughtForward - item.opening);
    // P&L: period movement; Balance Sheet: position as of To.
    const net = pnl ? m(item.debit - item.credit) : closing;
    const debitSide = place.side === "Asset" || place.side === "Expense";
    const amount = debitSide ? net : m(-net);
    if (!item.opening && !item.debit && !item.credit) continue;
    if (pnl && !item.debit && !item.credit) continue;
    const target = pnl ? profitLoss : balanceSheet;
    let head = target.get(item.head);
    if (!head) {
      head = { head: item.head, side: place.side, trading: TRADING_HEADS.has(item.head), amount: 0, rows: [] };
      target.set(item.head, head);
    }
    head.amount = m(head.amount + amount);
    head.rows.push({
      accountId: Number(item.account.id),
      accountCode: String(item.account.accountCode || ""),
      // Clearing-ledger rows read as their group ("Salary & wages ANNUR").
      accountName: item.account.systemRole === GROUP_CLEARING_ROLE && item.groupName ? item.groupName : String(item.account.accountName || ""),
      accountType: String(item.account.accountType || ""),
      groupName: item.groupName,
      opening: pnl ? 0 : item.opening,
      debit: item.debit,
      credit: item.credit,
      closing: pnl ? m(item.debit - item.credit) : closing,
      amount,
      ...(input.detail ? { lines: item.lines.sort((a, b) => a.date.localeCompare(b.date)) } : {}),
    });
  }
  const headOrder = (name: string) => {
    const index = STATEMENT_HEADS.findIndex((head) => head.name === name);
    return index < 0 ? STATEMENT_HEADS.length : index;
  };
  const sortHeads = (heads: Map<string, Head>) =>
    [...heads.values()]
      .map((head) => ({
        ...head,
        rows: head.rows.sort((a, b) => a.accountCode.localeCompare(b.accountCode, undefined, { numeric: true }) || a.groupName.localeCompare(b.groupName)),
      }))
      .sort((a, b) => headOrder(a.head) - headOrder(b.head) || a.head.localeCompare(b.head));

  const pnlHeads = sortHeads(profitLoss);
  const sum = (heads: Head[], test: (head: Head) => boolean) => m(heads.filter(test).reduce((total, head) => total + head.amount, 0));
  const tradingIncome = sum(pnlHeads, (head) => head.trading && head.side === "Income");
  const tradingExpense = sum(pnlHeads, (head) => head.trading && head.side === "Expense");
  const grossProfit = m(tradingIncome - tradingExpense);
  const indirectIncome = sum(pnlHeads, (head) => !head.trading && head.side === "Income");
  const indirectExpense = sum(pnlHeads, (head) => !head.trading && head.side === "Expense");
  const netProfit = m(grossProfit + indirectIncome - indirectExpense);

  const bsHeads = sortHeads(balanceSheet);
  // A debit difference sits with the assets, a credit one with the liabilities.
  const openingDifferenceRow = openingDifference
    ? { side: openingDifference > 0 ? ("Asset" as const) : ("Liability" as const), amount: Math.abs(openingDifference) }
    : null;
  const totalAssets = m(sum(bsHeads, (head) => head.side === "Asset") + (openingDifferenceRow?.side === "Asset" ? openingDifferenceRow.amount : 0));
  const liabilityHeads = sum(bsHeads, (head) => head.side === "Liability");
  const profitAndLossAccount = m(profitBroughtForward + netProfit);
  const totalLiabilities = m(liabilityHeads + profitAndLossAccount + (openingDifferenceRow?.side === "Liability" ? openingDifferenceRow.amount : 0));

  return {
    dateFrom: dateFrom || null,
    dateTo: dateTo || null,
    trialBalance: {
      rows: trial,
      totals: trialTotals,
      difference: {
        opening: m(trialTotals.openingDebit - trialTotals.openingCredit),
        period: m(trialTotals.debit - trialTotals.credit),
        closing: m(trialTotals.closingDebit - trialTotals.closingCredit),
      },
    },
    profitLoss: {
      heads: pnlHeads,
      tradingIncome,
      tradingExpense,
      grossProfit,
      indirectIncome,
      indirectExpense,
      totalIncome: m(tradingIncome + indirectIncome),
      totalExpense: m(tradingExpense + indirectExpense),
      netProfit,
    },
    balanceSheet: {
      heads: bsHeads,
      profitAndLoss: { broughtForward: profitBroughtForward, currentPeriod: netProfit, total: profitAndLossAccount },
      openingDifference: openingDifferenceRow,
      totalAssets,
      totalLiabilities,
      difference: m(totalAssets - totalLiabilities),
    },
  };
}
