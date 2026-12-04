// Account re-mapping (scripts/src/remap-accounts.ts): move posted journal
// lines from one Chart of Accounts account to another using a CSV.
//
// Step 1 exports every journal line with an empty "New Account" column.
// Step 2 reads the filled CSV and plans the moves here; the script backs up,
// applies and verifies them. This file is pure (no database) so it is tested
// directly.
//
// Rules:
//   - Only the account of a line changes: amounts, dates and journals stay,
//     so every journal still balances and the trial-balance totals are
//     unchanged (verified after applying).
//   - Lines of the receivable/payable control accounts (1100, 2100) are not
//     moved, in or out: their balances are derived from AR/AP documents.
//   - A reversed journal and its reversal move together: when a line of one
//     is re-mapped, the mirror line of the other must be re-mapped to the
//     same account in the same file.
//   - A Bank & Cash entry's bank/cash or counter account follows its line.

export const REMAP_COLUMNS = [
  "Line Id",
  "Journal Entry Id",
  "Date",
  "Reference",
  "Voucher Type",
  "Source Type",
  "Description",
  "Account Code",
  "Account Name",
  "Debit",
  "Credit",
  "Party",
  "Status",
  "New Account",
] as const;
export const LOCKED_ACCOUNT_CODES = new Set(["1100", "2100"]);

const m = (value: unknown) => {
  const parsed = Number((value as any)?.$numberDecimal ?? value ?? 0);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : 0;
};
const norm = (value: unknown) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();

export type RemapData = {
  accounts: any[];
  entries: any[];
  lines: any[];
  bankCash: any[];
};

// ---- CSV --------------------------------------------------------------------
const cell = (value: unknown) => {
  const text = String(value ?? "");
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};
export function toCsv(header: readonly string[], rows: unknown[][]) {
  return [header.map(cell).join(","), ...rows.map((row) => row.map(cell).join(","))].join("\r\n") + "\r\n";
}
export function parseCsv(text: string): Record<string, string>[] {
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let quoted = false;
  const source = text.replace(/^﻿/, "");
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') { field += '"'; index++; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") { record.push(field); field = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[index + 1] === "\n") index++;
      record.push(field);
      field = "";
      if (record.some((value) => value !== "")) records.push(record);
      record = [];
    } else field += char;
  }
  record.push(field);
  if (record.some((value) => value !== "")) records.push(record);
  const [header = [], ...body] = records;
  const keys = header.map((name) => name.trim());
  return body.map((values) => Object.fromEntries(keys.map((key, index) => [key, (values[index] ?? "").trim()])));
}

// ---- Step 1: export ---------------------------------------------------------
export function remapExportRows(data: RemapData, filter: { dateFrom?: string; dateTo?: string; accountCodes?: string[] } = {}) {
  const accountById = new Map(data.accounts.map((account) => [String(account.id), account]));
  const entryById = new Map(data.entries.map((entry) => [String(entry.id), entry]));
  const codes = new Set((filter.accountCodes || []).map(norm));
  return data.lines
    .map((line) => ({ line, entry: entryById.get(String(line.journalEntryId)), account: accountById.get(String(line.accountId)) }))
    .filter(({ entry }) => entry)
    .filter(({ entry }) => {
      const date = String(entry.entryDate || "").slice(0, 10);
      return (!filter.dateFrom || date >= filter.dateFrom) && (!filter.dateTo || date <= filter.dateTo);
    })
    .filter(({ account, line }) => !codes.size || codes.has(norm(account?.accountCode ?? line.accountCode)))
    .sort((a, b) => String(a.entry.entryDate).localeCompare(String(b.entry.entryDate)) || Number(a.line.id) - Number(b.line.id))
    .map(({ line, entry, account }) => [
      line.id,
      entry.id,
      String(entry.entryDate || "").slice(0, 10),
      entry.reference || "",
      entry.voucherType || "",
      entry.sourceType || "",
      line.memo || entry.description || "",
      account?.accountCode ?? line.accountCode ?? "",
      account?.accountName ?? line.accountName ?? "",
      m(line.debit) ? m(line.debit).toFixed(2) : "",
      m(line.credit) ? m(line.credit).toFixed(2) : "",
      entry.metadata?.clientName || entry.metadata?.vendorName || "",
      entry.status || "Posted",
      "",
    ]);
}

// ---- Step 2: plan -----------------------------------------------------------
export type RemapMove = {
  lineId: number;
  journalEntryId: number;
  date: string;
  reference: string;
  from: { id: number; code: string; name: string };
  to: { id: number; code: string; name: string };
  debit: number;
  credit: number;
  bankCash?: { id: number; field: "bankCashAccountId" | "counterAccountId" | "transferToAccountId" };
};
export type RemapPlan = {
  moves: RemapMove[];
  errors: string[];
  warnings: string[];
  accountChanges: { code: string; name: string; before: number; after: number; change: number }[];
};

export function findAccount(accounts: any[], value: string) {
  const wanted = norm(value);
  if (!wanted) return null;
  const code = wanted.split(/\s*[-·|]\s*/)[0];
  return (
    accounts.find((account) => norm(account.accountCode) === wanted) ||
    accounts.find((account) => norm(account.accountName) === wanted) ||
    accounts.find((account) => norm(account.accountCode) === code) ||
    null
  );
}

export function planRemap(rows: Record<string, string>[], data: RemapData): RemapPlan {
  const errors: string[] = [];
  const warnings: string[] = [];
  const moves: RemapMove[] = [];
  const lineById = new Map(data.lines.map((line) => [String(line.id), line]));
  const entryById = new Map(data.entries.map((entry) => [String(entry.id), entry]));
  const accountById = new Map(data.accounts.map((account) => [String(account.id), account]));
  const bankCashById = new Map(data.bankCash.map((row) => [Number(row.id), row]));
  if (rows.length && !("New Account" in rows[0] && "Line Id" in rows[0]))
    errors.push(`The CSV needs the "Line Id" and "New Account" columns from step 1.`);
  const seen = new Set<string>();
  rows.forEach((row, index) => {
    const target = String(row["New Account"] || "").trim();
    if (!target) return;
    const where = `Row ${index + 2} (line ${row["Line Id"]})`;
    const lineId = String(row["Line Id"] || "").trim();
    if (seen.has(lineId)) return void errors.push(`${where}: the line is listed twice.`);
    seen.add(lineId);
    const line = lineById.get(lineId);
    if (!line) return void errors.push(`${where}: no such journal line.`);
    const entry = entryById.get(String(line.journalEntryId));
    if (!entry) return void errors.push(`${where}: its journal entry no longer exists.`);
    if (String(row["Journal Entry Id"] || "") && String(row["Journal Entry Id"]) !== String(line.journalEntryId))
      return void errors.push(`${where}: the line now belongs to another journal; export again.`);
    const from = accountById.get(String(line.accountId));
    if (!from) return void errors.push(`${where}: the line's current account is missing.`);
    // The file must still describe the line as it is now.
    if (row["Account Code"] && norm(row["Account Code"]) !== norm(from.accountCode))
      return void errors.push(`${where}: the line is now on ${from.accountCode}, not ${row["Account Code"]}; export again.`);
    if ((row["Debit"] && m(row["Debit"]) !== m(line.debit)) || (row["Credit"] && m(row["Credit"]) !== m(line.credit)))
      return void errors.push(`${where}: the amounts differ from the database; export again.`);
    const to = findAccount(data.accounts, target);
    if (!to) return void errors.push(`${where}: "${target}" is not an account code or name.`);
    if (to.isActive === false) return void errors.push(`${where}: ${to.accountCode} ${to.accountName} is inactive.`);
    if (Number(to.id) === Number(from.id)) return void warnings.push(`${where}: already on ${to.accountCode}; skipped.`);
    if (LOCKED_ACCOUNT_CODES.has(String(from.accountCode)) || LOCKED_ACCOUNT_CODES.has(String(to.accountCode)))
      return void errors.push(`${where}: receivable/payable control accounts (1100, 2100) are derived from documents and cannot be re-mapped.`);
    if (from.accountType !== to.accountType)
      warnings.push(`${where}: moves ${from.accountType} ${from.accountCode} to ${to.accountType} ${to.accountCode}.`);
    const source = String(entry.sourceType || "");
    let bankCash: RemapMove["bankCash"];
    if (source === "Bank Cash Transaction") {
      const bank = bankCashById.get(Number(entry.sourceId));
      if (bank) {
        const field = (["bankCashAccountId", "transferToAccountId", "counterAccountId"] as const).find((key) => Number(bank[key]) === Number(from.id));
        if (field) bankCash = { id: Number(bank.id), field };
      }
    } else if (source && !/^(manual|journal|tally import)$/i.test(source))
      warnings.push(`${where}: posted automatically by ${source}; the source document still names ${from.accountCode}.`);
    moves.push({
      lineId: Number(line.id),
      journalEntryId: Number(line.journalEntryId),
      date: String(entry.entryDate || "").slice(0, 10),
      reference: String(entry.reference || ""),
      from: { id: Number(from.id), code: String(from.accountCode), name: String(from.accountName) },
      to: { id: Number(to.id), code: String(to.accountCode), name: String(to.accountName) },
      debit: m(line.debit),
      credit: m(line.credit),
      ...(bankCash ? { bankCash } : {}),
    });
  });

  // Reversal pairs move together.
  const movedTo = new Map(moves.map((move) => [String(move.lineId), move.to.id]));
  for (const move of moves) {
    const entry = entryById.get(String(move.journalEntryId));
    const pairId = entry?.reversedByEntryId || entry?.reversalOfEntryId;
    if (!pairId) continue;
    const mirror = data.lines.find(
      (line) => String(line.journalEntryId) === String(pairId) && Number(line.accountId) === move.from.id && m(line.debit) === move.credit && m(line.credit) === move.debit,
    );
    if (!mirror) continue;
    if (movedTo.get(String(mirror.id)) !== move.to.id)
      errors.push(`Line ${move.lineId} (${move.reference}) is part of a reversed pair: re-map line ${mirror.id} of journal ${pairId} to ${move.to.code} as well.`);
  }
  // Bank & Cash: both lines on one account in one entry would be ambiguous.
  const bankFields = new Map<string, number>();
  for (const move of moves) {
    if (!move.bankCash) continue;
    const key = `${move.bankCash.id}:${move.bankCash.field}`;
    if (bankFields.has(key) && bankFields.get(key) !== move.to.id)
      errors.push(`Bank & Cash entry ${move.bankCash.id}: lines on ${move.from.code} go to different accounts.`);
    bankFields.set(key, move.to.id);
  }

  const before = netByAccount(data.lines);
  const after = netByAccount(data.lines.map((line) => {
    const to = movedTo.get(String(line.id));
    return to ? { ...line, accountId: to } : line;
  }));
  const accountChanges = data.accounts
    .map((account) => {
      const b = before.get(String(account.id)) || 0;
      const a = after.get(String(account.id)) || 0;
      return { code: String(account.accountCode), name: String(account.accountName), before: b, after: a, change: m(a - b) };
    })
    .filter((row) => row.change);
  return { moves: errors.length ? [] : moves, errors, warnings, accountChanges };
}

// Debit-positive movement per account (opening balances excluded).
export function netByAccount(lines: any[]) {
  const net = new Map<string, number>();
  for (const line of lines) net.set(String(line.accountId), m((net.get(String(line.accountId)) || 0) + m(line.debit) - m(line.credit)));
  return net;
}

// ---- Verification -----------------------------------------------------------
export type RemapSnapshot = {
  totalDebit: number;
  totalCredit: number;
  journalTotals: Record<string, [number, number]>;
  lineAmounts: Record<string, [number, number]>;
  accountNet: Record<string, number>;
};
export function remapSnapshot(lines: any[]): RemapSnapshot {
  const journalTotals: Record<string, [number, number]> = {};
  const lineAmounts: Record<string, [number, number]> = {};
  let totalDebit = 0;
  let totalCredit = 0;
  for (const line of lines) {
    const debit = m(line.debit);
    const credit = m(line.credit);
    totalDebit = m(totalDebit + debit);
    totalCredit = m(totalCredit + credit);
    const totals = (journalTotals[String(line.journalEntryId)] ||= [0, 0]);
    totals[0] = m(totals[0] + debit);
    totals[1] = m(totals[1] + credit);
    lineAmounts[String(line.id)] = [debit, credit];
  }
  return { totalDebit, totalCredit, journalTotals, lineAmounts, accountNet: Object.fromEntries(netByAccount(lines)) };
}

// After applying: totals, every journal and every line amount are unchanged,
// each moved line is on its new account, and each account moved by exactly
// the planned amount.
export function verifyRemap(before: RemapSnapshot, after: RemapSnapshot, plan: RemapPlan, linesAfter: any[]) {
  const problems: string[] = [];
  if (before.totalDebit !== after.totalDebit || before.totalCredit !== after.totalCredit)
    problems.push(`Trial-balance totals changed: Dr ${before.totalDebit} → ${after.totalDebit}, Cr ${before.totalCredit} → ${after.totalCredit}`);
  for (const [id, totals] of Object.entries(before.journalTotals)) {
    const now = after.journalTotals[id];
    if (!now || now[0] !== totals[0] || now[1] !== totals[1]) problems.push(`Journal ${id} totals changed`);
  }
  for (const [id, amounts] of Object.entries(before.lineAmounts)) {
    const now = after.lineAmounts[id];
    if (!now || now[0] !== amounts[0] || now[1] !== amounts[1]) problems.push(`Line ${id} amount changed or missing`);
  }
  const byId = new Map(linesAfter.map((line) => [String(line.id), line]));
  for (const move of plan.moves)
    if (Number(byId.get(String(move.lineId))?.accountId) !== move.to.id) problems.push(`Line ${move.lineId} is not on ${move.to.code}`);
  const expected = new Map<string, number>();
  for (const move of plan.moves) {
    const net = m(move.debit - move.credit);
    expected.set(String(move.from.id), m((expected.get(String(move.from.id)) || 0) - net));
    expected.set(String(move.to.id), m((expected.get(String(move.to.id)) || 0) + net));
  }
  const ids = new Set([...Object.keys(before.accountNet), ...Object.keys(after.accountNet)]);
  for (const id of ids) {
    const change = m((after.accountNet[id] || 0) - (before.accountNet[id] || 0));
    if (change !== m(expected.get(id) || 0)) problems.push(`Account ${id} moved by ${change}, expected ${m(expected.get(id) || 0)}`);
  }
  return problems;
}
