// Group Master support. A group is a label chosen on each Bank & Cash entry
// (e.g. "Salary & wages ANNUR"); one bank/cash account can carry entries of
// many groups. The entry's only chosen account is its bank/cash account; the
// balancing line goes to the system "Bank & Cash Group Clearing" ledger, and
// Financial Statements report that line under the group's statement head.

export type StatementHead = {
  name: string;
  parent: string | null;
  nature: "Asset" | "Liability" | "Income" | "Expense";
  statement: "Balance Sheet" | "Profit & Loss";
};

// TallyPrime's predefined groups (primary groups and their standard
// sub-groups), with the nature and statement each reports in.
export const STATEMENT_HEADS: StatementHead[] = [
  { name: "Capital Account", parent: null, nature: "Liability", statement: "Balance Sheet" },
  { name: "Reserves & Surplus", parent: "Capital Account", nature: "Liability", statement: "Balance Sheet" },
  { name: "Loans (Liability)", parent: null, nature: "Liability", statement: "Balance Sheet" },
  { name: "Secured Loans", parent: "Loans (Liability)", nature: "Liability", statement: "Balance Sheet" },
  { name: "Unsecured Loans", parent: "Loans (Liability)", nature: "Liability", statement: "Balance Sheet" },
  { name: "Bank OD A/c", parent: "Loans (Liability)", nature: "Liability", statement: "Balance Sheet" },
  { name: "Current Liabilities", parent: null, nature: "Liability", statement: "Balance Sheet" },
  { name: "Duties & Taxes", parent: "Current Liabilities", nature: "Liability", statement: "Balance Sheet" },
  { name: "Provisions", parent: "Current Liabilities", nature: "Liability", statement: "Balance Sheet" },
  { name: "Sundry Creditors", parent: "Current Liabilities", nature: "Liability", statement: "Balance Sheet" },
  { name: "Suspense A/c", parent: null, nature: "Liability", statement: "Balance Sheet" },
  { name: "Fixed Assets", parent: null, nature: "Asset", statement: "Balance Sheet" },
  { name: "Investments", parent: null, nature: "Asset", statement: "Balance Sheet" },
  { name: "Current Assets", parent: null, nature: "Asset", statement: "Balance Sheet" },
  { name: "Bank Accounts", parent: "Current Assets", nature: "Asset", statement: "Balance Sheet" },
  { name: "Cash-in-Hand", parent: "Current Assets", nature: "Asset", statement: "Balance Sheet" },
  { name: "Deposits (Asset)", parent: "Current Assets", nature: "Asset", statement: "Balance Sheet" },
  { name: "Loans & Advances (Asset)", parent: "Current Assets", nature: "Asset", statement: "Balance Sheet" },
  { name: "Stock-in-Hand", parent: "Current Assets", nature: "Asset", statement: "Balance Sheet" },
  { name: "Sundry Debtors", parent: "Current Assets", nature: "Asset", statement: "Balance Sheet" },
  { name: "Misc. Expenses (ASSET)", parent: null, nature: "Asset", statement: "Balance Sheet" },
  { name: "Sales Accounts", parent: null, nature: "Income", statement: "Profit & Loss" },
  { name: "Direct Incomes", parent: null, nature: "Income", statement: "Profit & Loss" },
  { name: "Indirect Incomes", parent: null, nature: "Income", statement: "Profit & Loss" },
  { name: "Purchase Accounts", parent: null, nature: "Expense", statement: "Profit & Loss" },
  { name: "Direct Expenses", parent: null, nature: "Expense", statement: "Profit & Loss" },
  { name: "Indirect Expenses", parent: null, nature: "Expense", statement: "Profit & Loss" },
];

// Nature of a statement head, which decides the group's account type.
const NATURE_ACCOUNT_TYPE: Record<StatementHead["nature"], string> = {
  Asset: "Asset",
  Liability: "Liability",
  Income: "Revenue",
  Expense: "Expense",
};

const norm = (value: unknown) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();

export function statementHead(name: unknown) {
  return STATEMENT_HEADS.find((head) => norm(head.name) === norm(name)) ?? null;
}

export const isTransactionGroup = (group: any) => group?.groupKind === "transaction";

// Validates a create/update request for a Group Master entry.
// `usage` is how many Bank & Cash entries use the group (0 for a new one).
export function prepareGroupInput(
  body: Record<string, any>,
  groups: any[],
  existing: any | null,
  usage: number,
) {
  const patch: Record<string, any> = {};
  if (!existing || body.name !== undefined) {
    const name = String(body.name ?? "").trim().replace(/\s+/g, " ");
    if (!name) throw new Error("Group name is required");
    if (name.length > 120) throw new Error("Group name must be 120 characters or fewer");
    const clash = groups.find(
      (group) => isTransactionGroup(group) && norm(group.name) === norm(name) && Number(group.id) !== Number(existing?.id),
    );
    if (clash) throw new Error(`A group named "${clash.name}" already exists`);
    // Reports already list used groups under their name: a used group is not
    // renamed (a change of letter case or spacing is allowed).
    if (existing && usage > 0 && norm(existing.name) !== norm(name))
      throw new Error(`"${existing.name}" is used in ${usage} transaction${usage === 1 ? "" : "s"} and cannot be renamed. Deactivate it and create a new group instead.`);
    patch.name = name;
  }
  if (!existing || body.statementHead !== undefined) {
    const head = statementHead(body.statementHead);
    if (!head) throw new Error("Choose a valid statement head");
    patch.statementHead = head.name;
    patch.parentName = head.name;
    patch.accountType = NATURE_ACCOUNT_TYPE[head.nature];
  }
  if (body.description !== undefined) patch.description = String(body.description ?? "").trim().slice(0, 500);
  if (body.isActive !== undefined) patch.isActive = body.isActive !== false;
  return patch;
}

// Resolves the group of a Bank & Cash entry from an id or (for imports) a
// name. Only active Group Master entries can be chosen.
export function resolveTransactionGroup(value: unknown, groups: any[], required: boolean) {
  const supplied = value !== undefined && value !== null && String(value).trim() !== "";
  if (!supplied) {
    if (required) throw new Error("Group: choose a group from the Group Master");
    return null;
  }
  const active = groups.filter((group) => isTransactionGroup(group) && group.isActive !== false);
  const byId = /^\d+$/.test(String(value).trim())
    ? active.find((group) => Number(group.id) === Number(value))
    : undefined;
  const match = byId ?? active.find((group) => norm(group.name) === norm(value));
  if (!match) throw new Error("Group: choose an active group from the Group Master");
  return Number(match.id);
}

// Signed effect of a Bank & Cash entry for a group statement: receipts in,
// payments out; transfers move money between own accounts and are shown apart.
export function groupMovement(row: any) {
  const amount = Number(row.amount || 0);
  const mode = String(row.mode || "").toLowerCase();
  return {
    inflow: mode === "credit" ? amount : 0,
    outflow: mode === "debit" ? amount : 0,
    transfer: mode === "transfer" ? amount : 0,
  };
}

// The system ledger that takes the balancing line of grouped Bank & Cash entries.
export const GROUP_CLEARING_ROLE = "bank_cash_group_clearing";
export const GROUP_CLEARING_NAME = "Bank & Cash Group Clearing";

// The account an entry's balancing line posts to: an explicit counter account
// (older entries and imports) wins, else the clearing ledger for a grouped entry.
export function entryCounterAccountId(entry: any, clearingAccountId: number | null): number | null {
  if (String(entry?.mode || "").toLowerCase() === "transfer") return null;
  if (entry?.counterAccountId) return Number(entry.counterAccountId);
  return entry?.groupId && clearingAccountId ? Number(clearingAccountId) : null;
}
