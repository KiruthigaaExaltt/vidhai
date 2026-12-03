/**
 * Seeds the Group Master (Accounts → Groups) with the client's groups.
 *
 *   pnpm --filter @workspace/scripts run production:groups:seed              # dry run: shows what it would do
 *   pnpm --filter @workspace/scripts run production:groups:seed -- --apply   # writes
 *   ... -- --org=2                                                            # another organization (default 1)
 *
 * Safe to run more than once: a group whose name already exists (ignoring
 * case and spacing) is left as it is, including its statement head, so
 * changes made in Group Master are never overwritten.
 * Groups are reporting labels for Bank & Cash entries; this script does not
 * touch any transaction, account or balance.
 */
import { accountGroupsTable, db, eq } from "@workspace/db";
import { isTransactionGroup, statementHead } from "../../artifacts/api-server/src/lib/accountGroups";

// Proposed Tally heads; edit them later in Group Master if needed.
const GROUPS: [name: string, head: string][] = [
  ["Salary & wages ANNUR", "Direct Expenses"],
  ["Salary & wages Adv - ANNUR", "Loans & Advances (Asset)"],
  ["Salary & wages OOTY", "Direct Expenses"],
  ["Salary & wages Adv - OOTY", "Loans & Advances (Asset)"],
  ["Repair & maintenance - ANNUR", "Indirect Expenses"],
  ["Repair & maintenance - OOTY", "Indirect Expenses"],
  ["Repair & maintenance - vehicle", "Indirect Expenses"],
  ["Repair & maintenance - Computer", "Indirect Expenses"],
  ["Loading & unloading - ANNUR", "Direct Expenses"],
  ["Loading & unloading - OOTY", "Direct Expenses"],
  ["Freight charges - ANNUR", "Direct Expenses"],
  ["Freight Charges - OOTY", "Direct Expenses"],
  ["Staff welfare - OOTY", "Indirect Expenses"],
  ["Staff welfare - ANNUR", "Indirect Expenses"],
  ["Printing & stationeries", "Indirect Expenses"],
  ["Postal & Courier", "Indirect Expenses"],
  ["Rent - OOTY", "Indirect Expenses"],
  ["Soil - Rent - ANNUR", "Direct Expenses"],
  ["TDS on Rent", "Duties & Taxes"],
  ["TDS Receivables", "Loans & Advances (Asset)"],
  ["Interest on Term Loans", "Indirect Expenses"],
  ["Interest on vehicle loan", "Indirect Expenses"],
  ["Loan - 184004411539", "Secured Loans"],
  ["Loan - 2387101000332", "Secured Loans"],
  ["Loan - 512415619001251", "Secured Loans"],
  ["Canara Loan innova - 1330", "Secured Loans"],
  ["EB charges - ANNUR", "Direct Expenses"],
  ["EB charges - OOTY", "Direct Expenses"],
];

const NATURE_TYPE = { Asset: "Asset", Liability: "Liability", Income: "Revenue", Expense: "Expense" } as const;
const norm = (value: unknown) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();

const apply = process.argv.includes("--apply");
const orgArg = process.argv.find((arg) => arg.startsWith("--org="));
const organizationId = orgArg ? Number(orgArg.slice(6)) : 1;
if (!Number.isInteger(organizationId) || organizationId < 1) throw new Error("--org must be a positive whole number");

const existing = (await db.select().from(accountGroupsTable).where(eq(accountGroupsTable.organizationId, organizationId))) as any[];
let created = 0,
  skipped = 0;
console.log(`${apply ? "APPLYING" : "DRY RUN (add --apply to write)"} · organization ${organizationId}\n`);
for (const [name, headName] of GROUPS) {
  const head = statementHead(headName);
  if (!head) throw new Error(`Unknown statement head "${headName}" for "${name}"`);
  const match = existing.find((group) => norm(group.name) === norm(name));
  if (match) {
    skipped++;
    console.log(`  skip    ${name}${isTransactionGroup(match) ? ` (exists under "${match.statementHead || "no head"}")` : " (name used by a legacy Tally group row)"}`);
    continue;
  }
  created++;
  console.log(`  create  ${name}  →  ${head.name}`);
  if (apply)
    await db.insert(accountGroupsTable).values({
      organizationId,
      name,
      parentName: head.name,
      statementHead: head.name,
      accountType: NATURE_TYPE[head.nature],
      groupKind: "transaction",
      tallyGroupName: "",
      description: "",
      isSystem: false,
      isActive: true,
    });
}
console.log(`\n${apply ? "Created" : "Would create"} ${created}, skipped ${skipped} existing.`);
process.exit(0);
