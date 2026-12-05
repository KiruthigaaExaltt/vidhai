// Chart of Accounts naming rules. Postings and entries reference an account
// by its id, so renaming an account keeps all its transactions; only copies
// of the name (journal lines) need refreshing.

// Two names count as the same when they differ only in letter case, spacing
// or punctuation: "Cash-Annur", "cash annur" and "Cash Annur." clash.
export function accountNameKey(value: unknown) {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

export function cleanAccountName(value: unknown) {
  return String(value ?? "").replace(/[﻿​ ]/g, " ").trim().replace(/\s+/g, " ");
}

// The account (other than `currentId`) whose name clashes with `name`.
export function accountNameClash(name: unknown, accounts: any[], currentId?: number | null) {
  const key = accountNameKey(name);
  if (!key) return undefined;
  return accounts.find((account) => Number(account.id) !== Number(currentId) && accountNameKey(account.accountName) === key);
}

// Validates a rename of `account` to `name`. Returns the cleaned name.
export function validateAccountRename(account: any, name: unknown, accounts: any[]) {
  const accountName = cleanAccountName(name);
  if (!accountName) throw new Error("Account name is required");
  if (accountName.length > 150) throw new Error("Account name must be 150 characters or fewer");
  const clash = accountNameClash(accountName, accounts, account.id);
  if (clash) throw new Error(`Account name already exists: ${clash.accountName} (${clash.accountCode}). Names that differ only in case, spaces or punctuation are treated as the same.`);
  return accountName;
}

// Fields that stay fixed once an account has transactions; only the name
// (and Tally ledger name, description, bank/cash flag and bank details) may
// change. Returns the first locked field the request tries to change.
export function lockedFieldChange(current: any, body: Record<string, any>, newOpening: number, currentOpening: number) {
  const same = (a: unknown, b: unknown) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
  if (body.accountCode !== undefined && !same(body.accountCode, current.accountCode)) return "Account Code";
  if (body.accountType !== undefined && !same(body.accountType, current.accountType)) return "Account Type";
  if (Math.round(newOpening * 100) !== Math.round(currentOpening * 100)) return "Opening Balance";
  return null;
}
