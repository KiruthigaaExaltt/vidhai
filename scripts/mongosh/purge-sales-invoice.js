// Hard-deletes one sales invoice and every record it created, leaving no trace:
// all versions of the invoice, their items, the receivable, the auto-posted
// journal (and lines, and any reversal of it), notifications, audit-log rows
// and deletion requests about it. Unlike the in-app Delete (which posts a
// reversing journal), this erases. Use only for an invoice entered by mistake.
//
// Refuses if money or another document is attached to the invoice (receipt,
// bulk receipt, return, credit note, adjustment, quotation/PI/DC link).
//
//   dry run:  mongosh "<MONGODB_URI>" --eval 'var NUM="INV-2612-1387"' --file scripts/mongosh/purge-sales-invoice.js
//   apply:    mongosh "<MONGODB_URI>" --eval 'var NUM="INV-2612-1387", APPLY=true' --file scripts/mongosh/purge-sales-invoice.js
//
// With APPLY, every document is first written to purge-<NUM>-<timestamp>.json
// in the current folder; restore with mongoimport/insertMany if needed.

/* global db, NUM, APPLY, EJSON, print, quit */
if (typeof NUM !== "string" || !NUM.trim()) { print("Set NUM, e.g. --eval 'var NUM=\"INV-2612-1387\"'"); quit(1); }
const apply = typeof APPLY !== "undefined" && APPLY === true;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const num = NUM.trim();
// Matches the number only as a whole token, so INV-2612-1387 never matches
// INV-2612-13870 or XINV-2612-1387.
const numRe = new RegExp(`(^|[^A-Za-z0-9])${esc(num)}(?![A-Za-z0-9])`);

const invoices = db.sales_invoices.find({ $or: [{ invoiceNumber: num }, { rootInvoiceNumber: num }] }).toArray();
if (!invoices.length) { print(`No sales invoice ${num}`); quit(1); }
const ids = invoices.map((row) => row.id);
const idVariants = [...ids, ...ids.map(String)];

// ---- blockers: anything that would leave money or another document dangling
const blockers = [];
for (const inv of invoices) {
  if (Number(inv.amountPaid || 0) > 0 || Number(inv.advanceAmount || 0) > 0) blockers.push(`${inv.versionLabel}: amount paid/advance is not zero`);
  for (const k of ["quotationIds", "piIds", "dcIds"]) if ((inv[k] || []).length) blockers.push(`${inv.versionLabel}: linked ${k} ${JSON.stringify(inv[k])}`);
}
const linked = {
  sales_payments: { invoiceId: { $in: idVariants } },
  sales_returns: { $or: [{ invoiceId: { $in: idVariants } }, { invoiceNumber: num }] },
  sales_receivable_adjustments: { $or: [{ invoiceId: { $in: idVariants } }, { invoiceNumber: num }] },
  bulk_payments: { "allocations.documentNumber": num },
};
for (const [c, f] of Object.entries(linked)) {
  const n = db.getCollection(c).countDocuments(f);
  if (n) blockers.push(`${c}: ${n} document(s) refer to ${num}`);
}

// ---- what gets deleted
const receivables = db.accounts_receivable.find({ $or: [{ sourceType: "Sales Invoice", sourceId: { $in: ids } }, { invoiceNumber: num }] }).toArray();
for (const ar of receivables) if (Number(ar.receivedAmount || 0) > 0 || Number(ar.adjustedAmount || 0) > 0) blockers.push(`receivable #${ar.id} has received/adjusted amounts`);

const jeIds = new Set(invoices.map((row) => row.journalEntryId).filter((id) => id != null));
db.journal_entries.find({ $or: [{ sourceType: "Sales Invoice", sourceId: { $in: ids } }, { reference: new RegExp(`^AUTO:SALES:${esc(num)}:`) }] }).forEach((row) => jeIds.add(row.id));
db.journal_entries.find({ reversalOfEntryId: { $in: [...jeIds] } }).forEach((row) => jeIds.add(row.id));
const jeList = [...jeIds];

const targets = {
  sales_invoices: { id: { $in: ids } },
  sales_invoice_items: { invoiceId: { $in: idVariants } },
  accounts_receivable: { _id: { $in: receivables.map((row) => row._id) } },
  journal_entries: { id: { $in: jeList } },
  journal_lines: { journalEntryId: { $in: jeList } },
  party_ledger_entries: { $or: [{ invoiceId: { $in: idVariants } }, { invoiceNumber: num }, { journalEntryId: { $in: jeList } }] },
  notifications: { $or: [{ sourceReference: num }, { message: numRe }] },
  notification_outbox: { $or: [{ "payload.sourceReference": num }, { "payload.message": numRe }] },
  audit_logs: { $or: [{ recordLabel: numRe }, { description: numRe }, { entityType: /sales.?invoice/i, entityId: { $in: idVariants } }] },
  deletion_requests: { $or: [{ documentType: "sales_invoice", documentId: { $in: idVariants } }, { documentNumber: num }] },
};

print(`${apply ? "APPLYING" : "DRY RUN (add APPLY=true to delete)"} Â· ${num} Â· invoice ids ${ids.join(", ")} Â· journal ids ${jeList.join(", ") || "none"}`);
for (const inv of invoices) print(`  ${inv.versionLabel}  status=${inv.status}  total=${inv.grandTotal}  client=${inv.clientName}`);
const plan = {};
for (const [c, f] of Object.entries(targets)) {
  plan[c] = db.getCollection(c).find(f).toArray();
  print(`  ${c.padEnd(24)} ${plan[c].length}`);
}
if (blockers.length) { print("\nBLOCKED:"); blockers.forEach((b) => print(`  - ${b}`)); quit(1); }
if (!apply) quit(0);

const file = `purge-${num}-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}.json`;
require("fs").writeFileSync(file, EJSON.stringify(plan, null, 2, { relaxed: false }));
print(`\nBackup written to ${file}`);

const session = db.getMongo().startSession();
try {
  session.withTransaction(() => {
    const sdb = session.getDatabase(db.getName());
    for (const [c, docs] of Object.entries(plan)) if (docs.length) sdb.getCollection(c).deleteMany({ _id: { $in: docs.map((d) => d._id) } });
  });
} finally { session.endSession(); }

// ---- verify: no document anywhere still mentions the invoice number
const left = [];
for (const c of db.getCollectionNames()) {
  if (c.startsWith("system.") || c.startsWith("_migration")) continue;
  db.getCollection(c).find().forEach((d) => { if (numRe.test(EJSON.stringify(d))) left.push(`${c} ${d._id}`); });
}
if (left.length) { print("Still mentioned in:"); left.forEach((l) => print(`  - ${l}`)); quit(1); }
print(`Deleted. No collection mentions ${num} any more.`);
