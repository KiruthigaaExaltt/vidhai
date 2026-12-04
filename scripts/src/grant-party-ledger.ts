/**
 * Grants the new accounts.party_ledger permission to every role and user
 * override that can use the Customer or Vendor Ledger today, so the Party
 * Ledger (which replaces both) is visible to the same people:
 *
 *   customer_ledger.view   or vendor_ledger.view    -> party_ledger.view + export
 *   customer_ledger.update or vendor_ledger.update  -> party_ledger.update
 *
 * Existing permissions are never removed. Running it again changes nothing.
 *
 *   pnpm --filter @workspace/scripts run development:party-ledger:grant            # dry run
 *   pnpm --filter @workspace/scripts run development:party-ledger:grant -- --apply # write
 *   (staging:party-ledger:grant / production:party-ledger:grant use those .env files)
 */
import { db, eq, rolesTable, usersTable } from "@workspace/db";
import { normalizeOverrides, normalizePermissions } from "../../artifacts/api-server/src/lib/permissionCatalog";

const apply = process.argv.includes("--apply");
const SOURCES = ["accounts.customer_ledger", "accounts.vendor_ledger"];
const grantsFor = (has: (key: string) => boolean) => {
  const grants: string[] = [];
  if (SOURCES.some((source) => has(`${source}.view`))) grants.push("accounts.party_ledger.view", "accounts.party_ledger.export");
  if (SOURCES.some((source) => has(`${source}.update`))) grants.push("accounts.party_ledger.update");
  return grants;
};

console.log(apply ? "Granting accounts.party_ledger." : "Dry run: nothing is changed. Add --apply to write.");
let roleCount = 0;
for (const role of await db.select().from(rolesTable)) {
  // Super admin roles ("*") already have everything; leave them untouched.
  if (String(role.permissions || "").includes('"*"')) continue;
  const permissions = normalizePermissions(role.permissions);
  const missing = grantsFor((key) => permissions.includes(key)).filter((key) => !permissions.includes(key));
  if (!missing.length) continue;
  roleCount += 1;
  console.log(`role ${role.id} ${role.name}: + ${missing.join(", ")}`);
  if (apply)
    await db.update(rolesTable)
      .set({ permissions: JSON.stringify(normalizePermissions([...permissions, ...missing])), updatedAt: new Date() })
      .where(eq(rolesTable.id, role.id));
}

// Per-user overrides that allow a ledger also allow the Party Ledger.
let userCount = 0;
for (const user of await db.select().from(usersTable)) {
  const overrides = normalizeOverrides(user.permissionOverrides);
  const allowed = new Set(overrides.filter((item) => item.allowed).map((item) => item.permissionKey));
  const present = new Set(overrides.map((item) => item.permissionKey));
  const missing = grantsFor((key) => allowed.has(key)).filter((key) => !present.has(key));
  if (!missing.length) continue;
  userCount += 1;
  console.log(`user ${user.id} ${user.username}: + ${missing.join(", ")} (override)`);
  if (apply)
    await db.update(usersTable)
      .set({
        permissionOverrides: JSON.stringify([...overrides, ...missing.map((permissionKey) => ({ permissionKey, allowed: true }))]),
        // Signed-in sessions pick up the new permission.
        sessionVersion: Number(user.sessionVersion ?? 0) + 1,
      })
      .where(eq(usersTable.id, user.id));
}
console.log(`${apply ? "Updated" : "Would update"} ${roleCount} role(s) and ${userCount} user override(s).`);
process.exit(0);
