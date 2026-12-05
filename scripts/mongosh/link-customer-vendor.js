// Merges a customer contact and a vendor contact that are the same party into
// ONE contact marked "Customer and vendor" (dualRole), so its customer and
// vendor ledgers show as one in Accounts > Party Ledger and can be set off.
//
// Same steps as scripts/src/link-party-contacts.ts, for running directly with
// mongosh on the server (no pnpm/env file needed):
//   - keeps the CLIENT contact (its code and receivables are untouched),
//     ticks dualRole, copies contact details it lacks from the vendor;
//   - moves every vendor-side reference (payables, vendor advances, bulk
//     payments, Bank & Cash, purchase requests/orders/GRNs/invoices/returns,
//     journal metadata) from the vendor id to the client id;
//   - deletes the vendor contact;
//   - verifies, all inside one transaction (nothing changes if anything fails).
//
//   dry run: mongosh "<MONGODB_URI>" --eval "var CLIENT_ID=11, VENDOR_ID=41" --file link-customer-vendor.js
//   apply:   mongosh "<MONGODB_URI>" --eval "var CLIENT_ID=11, VENDOR_ID=41, APPLY=true" --file link-customer-vendor.js
//   undo:    mongosh "<MONGODB_URI>" --eval "var ROLLBACK='<backup file>.json', APPLY=true" --file link-customer-vendor.js
//
// With APPLY a backup of every document it changes is written to
// link-<client>-<vendor>-<timestamp>.json in the current folder.

/* global db, CLIENT_ID, VENDOR_ID, APPLY, ROLLBACK, EJSON, print, quit, require */
const apply = typeof APPLY !== "undefined" && APPLY === true;
const fs = require("fs");

// Keep in step with VENDOR_REFERENCES in artifacts/api-server/src/lib/contactLinks.ts
const REFS = [
  ["accounts_payable", "vendorId", "number"],
  ["party_ledger_entries", "vendorId", "number"],
  ["bank_cash_transactions", "clientId", "number"],
  ["bank_cash_transactions", "creditContactId", "number"],
  ["bank_cash_transactions", "debitContactId", "number"],
  ["bulk_payments", "partyId", "number", { partyType: "vendor" }],
  ["journal_entries", "metadata.vendorId", "any"],
  ["journal_lines", "metadata.vendorId", "any"],
  ["purchase_requests", "vendorId", "string"],
  ["purchase_requests", "vendorIds", "array"],
  ["purchase_orders", "vendorId", "string"],
  ["vendor_availability", "vendorId", "string"],
  ["goods_receipts", "vendorId", "string"],
  ["goods_receipts", "vendorIds", "array"],
  ["purchase_invoices", "vendorId", "string"],
  ["purchase_returns", "vendorId", "string"],
];
const filterFor = ([, field, kind, where], id) => {
  if (kind === "array") return { ...(where || {}), [field]: String(id) };
  const values = kind === "number" ? [id] : kind === "string" ? [String(id)] : [id, String(id)];
  return { ...(where || {}), [field]: { $in: values } };
};
const counts = (sdb, id) => {
  const out = {};
  for (const ref of REFS) { const n = sdb.getCollection(ref[0]).countDocuments(filterFor(ref, id)); if (n) out[`${ref[0]}.${ref[1]}`] = n; }
  return out;
};
const inTransaction = (fn) => {
  const session = db.getMongo().startSession();
  try { session.withTransaction(() => fn(session.getDatabase(db.getName()))); } finally { session.endSession(); }
};

// ---------------------------------------------------------------- rollback
if (typeof ROLLBACK === "string") {
  const backup = EJSON.parse(fs.readFileSync(ROLLBACK, "utf8"), { relaxed: false });
  const total = Object.values(backup.documents).reduce((n, docs) => n + docs.length, 0);
  print(`${apply ? "RESTORING" : "DRY RUN (add APPLY=true)"} · ${ROLLBACK} · ${total} document(s)`);
  if (!apply) quit(0);
  inTransaction((sdb) => {
    for (const [c, docs] of Object.entries(backup.documents))
      for (const doc of docs) sdb.getCollection(c).replaceOne({ _id: doc._id }, doc, { upsert: true });
  });
  print("Restored.");
  quit(0);
}

// ---------------------------------------------------------------- plan
if (typeof CLIENT_ID !== "number" || typeof VENDOR_ID !== "number") { print('Set the ids: --eval "var CLIENT_ID=11, VENDOR_ID=41"'); quit(1); }
const client = db.contacts.findOne({ id: CLIENT_ID });
const vendor = db.contacts.findOne({ id: VENDOR_ID });
const problems = [];
if (!client || client.type !== "client") problems.push(`contact #${CLIENT_ID} is not a client`);
if (!vendor || vendor.type !== "vendor") problems.push(`contact #${VENDOR_ID} is not a vendor`);
if (client && client.dualRole === true) problems.push(`client #${CLIENT_ID} is already "Customer and vendor"`);
if (vendor && vendor.dualRole === true) problems.push(`vendor #${VENDOR_ID} is already "Customer and vendor"`);
if (problems.length) { problems.forEach((p) => print(`  - ${p}`)); quit(1); }
const loose = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
if (loose(client.name) !== loose(vendor.name)) { print(`Names differ: "${client.name}" vs "${vendor.name}". Check these are the same party.`); quit(1); }
if (client.gstin && vendor.gstin && client.gstin.toUpperCase() !== vendor.gstin.toUpperCase()) print(`  warning: GSTINs differ (${client.gstin} / ${vendor.gstin}); the client's is kept`);

const fill = {};
for (const f of ["company", "phone", "whatsappNumber", "gstin", "stateCode", "email", "address"])
  if (!String(client[f] || "").trim() && String(vendor[f] || "").trim()) fill[f] = String(vendor[f]);
const moving = counts(db, VENDOR_ID);
const keepBefore = counts(db, CLIENT_ID);

print(`${apply ? "APPLYING" : "DRY RUN (add APPLY=true to link)"}`);
print(`  keep   client #${client.id} ${client.contactCode} "${client.name}"  → becomes Customer and vendor`);
print(`  remove vendor #${vendor.id} ${vendor.contactCode} "${vendor.name}"`);
print(`  references moved: ${JSON.stringify(moving)}`);
if (Object.keys(fill).length) print(`  copied from vendor: ${Object.keys(fill).join(", ")}`);
if (!apply) quit(0);

// ---------------------------------------------------------------- backup
const documents = { contacts: db.contacts.find({ id: { $in: [CLIENT_ID, VENDOR_ID] } }).toArray() };
for (const ref of REFS) {
  const docs = db.getCollection(ref[0]).find(filterFor(ref, VENDOR_ID)).toArray();
  if (!docs.length) continue;
  const seen = new Set((documents[ref[0]] || []).map((d) => String(d._id)));
  documents[ref[0]] = [...(documents[ref[0]] || []), ...docs.filter((d) => !seen.has(String(d._id)))];
}
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
const file = `link-${CLIENT_ID}-${VENDOR_ID}-${stamp}.json`;
fs.writeFileSync(file, EJSON.stringify({ clientId: CLIENT_ID, vendorId: VENDOR_ID, documents }, null, 2, { relaxed: false }));
print(`  backup: ${file}`);

// ---------------------------------------------------------------- apply + verify (one transaction)
inTransaction((sdb) => {
  for (const ref of REFS) {
    const [c, field, kind] = ref;
    if (kind === "array")
      sdb.getCollection(c).updateMany(filterFor(ref, VENDOR_ID), { $set: { [`${field}.$[item]`]: String(CLIENT_ID) } }, { arrayFilters: [{ item: String(VENDOR_ID) }] });
    else
      sdb.getCollection(c).updateMany(filterFor(ref, VENDOR_ID), { $set: { [field]: kind === "string" ? String(CLIENT_ID) : CLIENT_ID } });
  }
  const notes = [String(client.notes || "").trim(), `Linked vendor ${vendor.contactCode || vendor.id} (${stamp})`].filter(Boolean).join("\n");
  sdb.contacts.updateOne({ id: CLIENT_ID }, { $set: { dualRole: true, ...fill, notes } });
  sdb.contacts.deleteOne({ id: VENDOR_ID });

  const errors = [];
  const left = counts(sdb, VENDOR_ID);
  if (Object.keys(left).length) errors.push(`vendor #${VENDOR_ID} still referenced: ${JSON.stringify(left)}`);
  if (sdb.contacts.findOne({ id: VENDOR_ID })) errors.push("vendor contact not removed");
  if (sdb.contacts.findOne({ id: CLIENT_ID }).dualRole !== true) errors.push("client not marked Customer and vendor");
  const after = counts(sdb, CLIENT_ID);
  for (const key of new Set([...Object.keys(after), ...Object.keys(keepBefore), ...Object.keys(moving)]))
    if ((after[key] || 0) !== (keepBefore[key] || 0) + (moving[key] || 0)) errors.push(`${key}: ${after[key] || 0}, expected ${(keepBefore[key] || 0) + (moving[key] || 0)}`);
  if (errors.length) throw new Error(`Verification failed, nothing changed:\n  - ${errors.join("\n  - ")}`);
});
print(`Done. "${client.name}" is now one Customer and vendor contact (#${CLIENT_ID}).`);
print(`Undo: mongosh "<MONGODB_URI>" --eval "var ROLLBACK='${file}', APPLY=true" --file link-customer-vendor.js`);
