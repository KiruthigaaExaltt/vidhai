/**
 * Links customer/vendor contacts that are the same party. Before contacts
 * could hold both roles, such a party was entered twice in CRM: once as a
 * client, once as a vendor. This keeps the client contact, ticks "Customer and
 * vendor" on it, moves every vendor-side reference (payables, vendor advances,
 * bulk payments, Bank & Cash names, purchase requests/orders/receipts/invoices/
 * returns, journal metadata) to it and removes the vendor contact. Its
 * customer and vendor ledgers then show together in Accounts > Party Ledger.
 *
 *   pnpm --filter @workspace/scripts run production:contacts:link                  # dry run
 *   pnpm --filter @workspace/scripts run production:contacts:link -- --apply       # back up, link, verify
 *   ... -- --pair=<clientId>:<vendorId>   (repeatable; for names shared by several contacts)
 *   ... -- --only=<clientId>,<clientId>   (link just these clients' pairs)
 *   ... -- --skip=<clientId>,<clientId>   (leave these out, e.g. a catch-all "Miscellaneous")
 *   pnpm --filter @workspace/scripts run production:contacts:link -- --rollback --run=<run id> --apply
 *
 * Pairs are matched on the same name (case and spacing ignored). Vendor
 * documents store the vendor's name, so a pair with different names is not
 * linked: rename one in CRM to match, then run again. Contacts are shared by
 * all organizations, so this runs across all of them.
 */
import { writeFileSync } from "node:fs";
import { contactsTable, db } from "@workspace/db";
import { VENDOR_REFERENCES, planContactLinks, referenceUpdate } from "../../artifacts/api-server/src/lib/contactLinks";
import { BACKUP_COLLECTION, RUNS_COLLECTION, backupDocuments, finishRun, newRunId, rawDb, restoreRun, startRun } from "./lib/migrationBackup";

const apply = process.argv.includes("--apply");
const values = (name: string) => process.argv.filter((arg) => arg.startsWith(`--${name}=`)).map((arg) => arg.slice(name.length + 3));
const only = new Set(values("only").flatMap((value) => value.split(",")).map(Number).filter(Boolean));
const skip = new Set(values("skip").flatMap((value) => value.split(",")).map(Number).filter(Boolean));

if (process.argv.includes("--rollback")) {
  const runId = values("run")[0] || "";
  const run = runId ? await rawDb().collection(RUNS_COLLECTION).findOne({ runId }) : null;
  if (!run || run.script !== "link-party-contacts") throw new Error("Pass a contact link run: --run=<run id>");
  const count = await rawDb().collection(BACKUP_COLLECTION).countDocuments({ runId });
  console.log(`${apply ? "APPLYING" : "DRY RUN (add --apply to restore)"} · run ${runId} (${run.status}) · ${count} document(s) to restore, including the removed vendor contacts.`);
  if (!apply) process.exit(0);
  const result = await restoreRun(runId, []);
  await finishRun(runId, "rolled_back", { rolledBackAt: new Date(), ...result });
  console.log(`Restored ${result.restored} document(s).`);
  process.exit(0);
}

const contacts = (await db.select().from(contactsTable)) as any[];
const plan = planContactLinks(contacts, values("pair"));
const links = plan.links.filter((link) => (!only.size || only.has(link.keep.id)) && !skip.has(link.keep.id));

// How many documents point at each vendor contact, per reference.
async function referenceCounts(vendorId: number) {
  const counts: Record<string, number> = {};
  for (const reference of VENDOR_REFERENCES) {
    const { filter } = referenceUpdate(reference, vendorId, 0);
    const count = await rawDb().collection(reference.collection).countDocuments(filter);
    if (count) counts[`${reference.collection}.${reference.field}`] = count;
  }
  return counts;
}

const planned = [];
for (const link of links) planned.push({ ...link, references: await referenceCounts(link.remove.id) });
const planFile = `contact-links-plan-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}.json`;
writeFileSync(planFile, JSON.stringify({ links: planned, warnings: plan.warnings }, null, 2));
console.log(`${apply ? "APPLYING" : "DRY RUN (add --apply to link)"} · plan written to ${planFile}`);
for (const warning of plan.warnings) console.log(`  warning: ${warning}`);
console.log(`\nPairs to link: ${planned.length}`);
for (const link of planned) {
  const moved = Object.entries(link.references).map(([key, count]) => `${key}: ${count}`).join(", ") || "no vendor documents";
  console.log(`  [client #${link.keep.id}] keep ${link.keep.contactCode || link.keep.id} "${link.keep.name}" (now customer and vendor) ← ${link.remove.contactCode || link.remove.id}  [${moved}]`);
  if (Object.keys(link.fill).length) console.log(`      copies from the vendor: ${Object.keys(link.fill).join(", ")}`);
}
if (!apply || !planned.length) process.exit(0);

const runId = newRunId("contacts");
await startRun(runId, "link-party-contacts", { planFile, pairs: planned.length });
console.log(`\nRun id: ${runId}`);
const keepBefore = new Map<number, Record<string, number>>();
for (const link of planned) keepBefore.set(link.keep.id, await referenceCounts(link.keep.id));
try {
  const ids = planned.flatMap((link) => [link.keep.id, link.remove.id]);
  await backupDocuments(runId, "contacts", { id: { $in: ids } }, "linked customer/vendor contacts");
  for (const link of planned)
    for (const reference of VENDOR_REFERENCES) {
      const { filter } = referenceUpdate(reference, link.remove.id, link.keep.id);
      await backupDocuments(runId, reference.collection, filter, `vendor reference ${reference.field} ${link.remove.id} → ${link.keep.id}`);
    }
  for (const link of planned) {
    for (const reference of VENDOR_REFERENCES) {
      const { filter, update, arrayFilters } = referenceUpdate(reference, link.remove.id, link.keep.id);
      await rawDb().collection(reference.collection).updateMany(filter, update, arrayFilters ? { arrayFilters } : {});
    }
    const keep = contacts.find((row) => Number(row.id) === link.keep.id);
    const notes = [String(keep?.notes || "").trim(), `Linked vendor ${link.remove.contactCode || link.remove.id} (${runId})`].filter(Boolean).join("\n");
    await rawDb().collection("contacts").updateOne({ id: link.keep.id }, { $set: { dualRole: true, ...link.fill, notes } });
    await rawDb().collection("contacts").deleteOne({ id: link.remove.id });
  }
  // Verify: nothing points at a removed vendor and each kept contact holds
  // exactly the references the vendor had (plus its own).
  const problems: string[] = [];
  for (const link of planned) {
    const left = await referenceCounts(link.remove.id);
    if (Object.keys(left).length) problems.push(`${link.remove.name} (#${link.remove.id}) is still referenced: ${JSON.stringify(left)}`);
    const kept = await rawDb().collection("contacts").findOne({ id: link.keep.id });
    if (kept?.dualRole !== true) problems.push(`${link.keep.name} (#${link.keep.id}) is not marked customer and vendor`);
    if (await rawDb().collection("contacts").findOne({ id: link.remove.id })) problems.push(`vendor contact #${link.remove.id} was not removed`);
    const after = await referenceCounts(link.keep.id);
    const before = keepBefore.get(link.keep.id) || {};
    for (const key of new Set([...Object.keys(after), ...Object.keys(before), ...Object.keys(link.references)])) {
      const expected = (before[key] || 0) + ((link.references as Record<string, number>)[key] || 0);
      if ((after[key] || 0) !== expected) problems.push(`${link.keep.name}: ${key} has ${after[key] || 0} reference(s), expected ${expected}`);
    }
  }
  if (problems.length) throw Object.assign(new Error("Verification failed"), { problems });
  await finishRun(runId, "completed", { verified: true });
  console.log(`Linked ${planned.length} pair(s); verification passed. Undo with: --rollback --run=${runId} --apply`);
} catch (error: any) {
  console.error(`\n${error.message}`);
  for (const problem of error.problems || []) console.error(`  - ${problem}`);
  const restored = await restoreRun(runId, []);
  await finishRun(runId, "rolled_back", { reason: error.message, problems: error.problems || [], ...restored });
  console.error(`Restored ${restored.restored} document(s) from the backup.`);
  process.exit(1);
}
process.exit(0);
