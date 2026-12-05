// Merges two CRM contacts that are the same party: one held as a client, one
// as a vendor. The kept contact becomes "Client & Vendor" and takes over every
// document, ledger row, payment, Bank & Cash line and journal reference of the
// other, which is then deleted, so the party has one customer + vendor ledger
// (Accounts > Party Ledger) that can be set off. Amounts, journals and
// balances are not changed: only which contact they belong to.
//
// Runs in one transaction and verifies before committing. Every document it
// changes or deletes is first copied to `migration_backups` under a run id
// recorded in `migration_runs` as a "link-party-contacts" run, so it can be
// undone with:
//   pnpm --filter @workspace/scripts run production:contacts:link -- --rollback --run=<run id> --apply
import { contactsTable, db, mongoCollection, rawTransaction } from "@workspace/db";
import { mergeReferences, nameOnlyReferences, normName, planContactMerge, referenceUpdate } from "./contactLinks";

const BACKUP_COLLECTION = "migration_backups";
const RUNS_COLLECTION = "migration_runs";

async function contactPair(keepId: number, removeId: number, collection?: (name: string) => any, session?: any) {
  const contacts = (collection ? await collection("contacts").find({}, { session }).toArray() : await db.select().from(contactsTable)) as any[];
  const keep = contacts.find((row) => Number(row.id) === keepId);
  const remove = contacts.find((row) => Number(row.id) === removeId);
  return { contacts, keep, remove };
}

// Ids of name-only ledger rows that belong to `remove`: no contact id, and the
// name matches `remove` and no other contact of that role.
async function nameOnlyRows(contacts: any[], remove: any, role: "client" | "vendor", collection: (name: string) => any, session?: any) {
  const sameName = contacts.filter((row) => (String(row.type).toLowerCase() === role || row.dualRole === true) && normName(row.name) === normName(remove.name));
  const result: { collection: string; idField: string; ids: any[] }[] = [];
  if (sameName.length !== 1) return result;
  for (const ref of nameOnlyReferences(role)) {
    const rows = await collection(ref.collection)
      .find({ ...ref.where, [ref.idField]: { $in: [null, ""] } }, { session, projection: { _id: 1, [ref.nameField]: 1 } })
      .toArray();
    const ids = rows.filter((row: any) => normName(row[ref.nameField]) === normName(remove.name)).map((row: any) => row._id);
    if (ids.length) result.push({ collection: ref.collection, idField: ref.idField, ids });
  }
  return result;
}

async function referenceCounts(contactId: number, role: "client" | "vendor", collection: (name: string) => any, session?: any) {
  const counts: Record<string, number> = {};
  for (const reference of mergeReferences(role)) {
    const { filter } = referenceUpdate(reference, contactId, 0);
    const count = await collection(reference.collection).countDocuments(filter, { session });
    if (count) counts[`${reference.collection}.${reference.field}`] = (counts[`${reference.collection}.${reference.field}`] || 0) + count;
  }
  return counts;
}

const LABELS: Record<string, string> = {
  accounts_receivable: "receivable entries", accounts_payable: "payable entries", party_ledger_entries: "ledger advances",
  bulk_payments: "bulk payments", bank_cash_transactions: "Bank & Cash entries", journal_entries: "journal entries",
  journal_lines: "journal lines", quotations: "quotations", proforma_invoices: "proforma invoices",
  delivery_challans: "delivery challans", sales_invoices: "sales invoices", sales_returns: "sales returns",
  sales_work_orders: "work orders", purchase_requests: "purchase requests", purchase_orders: "purchase orders",
  vendor_availability: "vendor availability rows", goods_receipts: "goods receipts", purchase_invoices: "purchase invoices",
  purchase_returns: "purchase returns",
};
// "accounts_payable.vendorId: 4" → "4 payable entries", per collection.
export function describeMoves(counts: Record<string, number>) {
  const byCollection = new Map<string, number>();
  for (const [key, count] of Object.entries(counts)) {
    const collection = key.split(".")[0];
    byCollection.set(collection, Math.max(byCollection.get(collection) || 0, count));
  }
  return [...byCollection].map(([collection, count]) => `${count} ${LABELS[collection] || collection}`);
}

export async function previewContactMerge(keepId: number, removeId: number) {
  const { contacts, keep, remove } = await contactPair(keepId, removeId);
  const plan = planContactMerge(keep, remove);
  if (plan.errors.length) return { ...plan, keep, remove, moves: {}, summary: [] as string[] };
  const collection = (name: string) => mongoCollection(name);
  const moves = await referenceCounts(removeId, plan.removedRole, collection);
  for (const row of await nameOnlyRows(contacts, remove, plan.removedRole, collection))
    moves[`${row.collection}.${row.idField} (by name)`] = row.ids.length;
  return { ...plan, keep, remove, moves, summary: describeMoves(moves) };
}

export class ContactMergeError extends Error {
  status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.status = status;
  }
}

// Merges `removeId` into `keepId`, applying `updates` (the edit form's fields)
// to the kept contact in the same transaction. Returns the kept contact.
export async function mergeContacts(keepId: number, removeId: number, updates: Record<string, any>, actor: { userId?: number | null }) {
  const runId = `crm-merge-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  return rawTransaction(async (collection, session) => {
    const { contacts, keep, remove } = await contactPair(keepId, removeId, collection, session);
    const plan = planContactMerge(keep, remove);
    if (plan.errors.length) throw new ContactMergeError(plan.errors.join("; "));
    const role = plan.removedRole;
    const moving = await referenceCounts(removeId, role, collection, session);
    const keepBefore = await referenceCounts(keepId, role, collection, session);
    const byName = await nameOnlyRows(contacts, remove, role, collection, session);
    const savedAt = new Date();

    // Back up everything this changes, exactly as stored.
    const backup = async (name: string, filter: Record<string, unknown>, note: string) => {
      const docs = await collection(name).find(filter, { session }).toArray();
      for (const doc of docs) {
        const exists = await collection(BACKUP_COLLECTION).findOne({ runId, collection: name, docId: doc._id }, { session });
        if (!exists) await collection(BACKUP_COLLECTION).insertOne({ runId, collection: name, docId: doc._id, doc, note, savedAt }, { session });
      }
    };
    await backup("contacts", { id: { $in: [keepId, removeId] } }, "merged contacts");
    for (const reference of mergeReferences(role))
      await backup(reference.collection, referenceUpdate(reference, removeId, keepId).filter, `${reference.field} ${removeId} → ${keepId}`);
    for (const row of byName) await backup(row.collection, { _id: { $in: row.ids } }, `${row.idField} set by name`);

    // Move the references, then the contact.
    for (const reference of mergeReferences(role)) {
      const { filter, update, arrayFilters } = referenceUpdate(reference, removeId, keepId);
      await collection(reference.collection).updateMany(filter, update, arrayFilters ? { arrayFilters, session } : { session });
    }
    for (const row of byName) await collection(row.collection).updateMany({ _id: { $in: row.ids } }, { $set: { [row.idField]: keepId } }, { session });
    const note = `Merged ${role} ${remove.contactCode || remove.id} "${remove.name}" (${runId})`;
    const notes = [String(updates.notes ?? keep.notes ?? "").trim(), note].filter(Boolean).join("\n");
    await collection("contacts").updateOne({ id: keepId }, { $set: { ...plan.fill, ...updates, dualRole: true, notes } }, { session });
    await collection("contacts").deleteOne({ id: removeId }, { session });

    // Verify before committing.
    const problems: string[] = [];
    const left = await referenceCounts(removeId, role, collection, session);
    if (Object.keys(left).length) problems.push(`${remove.name} is still referenced: ${JSON.stringify(left)}`);
    const after = await referenceCounts(keepId, role, collection, session);
    for (const key of new Set([...Object.keys(after), ...Object.keys(keepBefore), ...Object.keys(moving)]))
      if ((after[key] || 0) !== (keepBefore[key] || 0) + (moving[key] || 0)) problems.push(`${key}: ${after[key] || 0}, expected ${(keepBefore[key] || 0) + (moving[key] || 0)}`);
    if (await collection("contacts").findOne({ id: removeId }, { session })) problems.push("the merged contact was not removed");
    const kept = await collection("contacts").findOne({ id: keepId }, { session });
    if (kept?.dualRole !== true) problems.push("the kept contact is not Client & Vendor");
    if (problems.length) throw new ContactMergeError(`Merge verification failed, nothing was changed: ${problems.join("; ")}`, 500);

    await collection(RUNS_COLLECTION).insertOne({
      runId, script: "link-party-contacts", source: "crm", status: "completed", verified: true,
      keepId, removeId, removedRole: role, moved: moving, byName: byName.map((row) => ({ collection: row.collection, count: row.ids.length })),
      userId: actor.userId ?? null, startedAt: savedAt, finishedAt: new Date(),
    }, { session });
    const { _id, ...contact } = kept;
    return { contact, runId, removed: remove, summary: describeMoves(moving) };
  });
}
