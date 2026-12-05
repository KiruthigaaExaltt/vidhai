// Planning for scripts/src/link-party-contacts.ts: a customer and a vendor
// that are the same party were kept as two CRM contacts. Linking keeps the
// client contact, marks it "customer and vendor" (dualRole) and moves every
// vendor-side reference from the vendor contact to it; the vendor contact is
// then removed. Pure, so it can be tested without a database.

export const normName = (value: unknown) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();

// Every place a vendor contact's id is stored. `kind` says how the id is held.
export const VENDOR_REFERENCES = [
  { collection: "accounts_payable", field: "vendorId", kind: "number" },
  { collection: "party_ledger_entries", field: "vendorId", kind: "number" },
  { collection: "bank_cash_transactions", field: "clientId", kind: "number" },
  { collection: "bank_cash_transactions", field: "creditContactId", kind: "number" },
  { collection: "bank_cash_transactions", field: "debitContactId", kind: "number" },
  { collection: "bulk_payments", field: "partyId", kind: "number", where: { partyType: "vendor" } },
  { collection: "journal_entries", field: "metadata.vendorId", kind: "any" },
  { collection: "journal_lines", field: "metadata.vendorId", kind: "any" },
  { collection: "purchase_requests", field: "vendorId", kind: "string" },
  { collection: "purchase_requests", field: "vendorIds", kind: "array" },
  { collection: "purchase_orders", field: "vendorId", kind: "string" },
  { collection: "vendor_availability", field: "vendorId", kind: "string" },
  { collection: "goods_receipts", field: "vendorId", kind: "string" },
  { collection: "goods_receipts", field: "vendorIds", kind: "array" },
  { collection: "purchase_invoices", field: "vendorId", kind: "string" },
  { collection: "purchase_returns", field: "vendorId", kind: "string" },
] as const;

export type ContactReference = { collection: string; field: string; kind: "number" | "string" | "any" | "array"; where?: Record<string, unknown> };

// Every place a client (customer) contact's id is stored.
export const CLIENT_REFERENCES: readonly ContactReference[] = [
  { collection: "accounts_receivable", field: "clientId", kind: "any" },
  { collection: "party_ledger_entries", field: "clientId", kind: "any" },
  { collection: "bulk_payments", field: "partyId", kind: "any", where: { partyType: "customer" } },
  { collection: "journal_entries", field: "metadata.clientId", kind: "any" },
  { collection: "journal_lines", field: "metadata.clientId", kind: "any" },
  { collection: "quotations", field: "clientId", kind: "any" },
  { collection: "proforma_invoices", field: "clientId", kind: "any" },
  { collection: "delivery_challans", field: "clientId", kind: "any" },
  { collection: "sales_invoices", field: "clientId", kind: "any" },
  { collection: "sales_returns", field: "clientId", kind: "any" },
  { collection: "sales_work_orders", field: "clientId", kind: "any" },
];

// Contact ids that name a party in either role: Bank & Cash lines and the
// metadata of the journals they post.
const BANK_CASH_REFERENCES = VENDOR_REFERENCES.filter((reference) => reference.collection === "bank_cash_transactions");
const JOURNAL_CONTACT_REFERENCES: readonly ContactReference[] = [
  { collection: "journal_entries", field: "metadata.creditContactId", kind: "any" },
  { collection: "journal_entries", field: "metadata.debitContactId", kind: "any" },
  { collection: "journal_lines", field: "metadata.creditContactId", kind: "any" },
  { collection: "journal_lines", field: "metadata.debitContactId", kind: "any" },
];

// The references to move off a contact that is merged away, by the role it
// held. A client brings its sales side, a vendor its purchase side; both bring
// Bank & Cash and journal contact ids.
export function mergeReferences(removedRole: "client" | "vendor"): ContactReference[] {
  return removedRole === "vendor"
    ? [...VENDOR_REFERENCES, ...JOURNAL_CONTACT_REFERENCES]
    : [...CLIENT_REFERENCES, ...BANK_CASH_REFERENCES, ...JOURNAL_CONTACT_REFERENCES];
}

// Ledger rows saved before contacts had ids carry only the party name; they
// are matched to a contact by name, so a merge gives them the kept id.
export function nameOnlyReferences(removedRole: "client" | "vendor") {
  return removedRole === "vendor"
    ? [
        { collection: "accounts_payable", idField: "vendorId", nameField: "vendorName", where: {} },
        { collection: "party_ledger_entries", idField: "vendorId", nameField: "vendorName", where: { partyType: "vendor" } },
      ]
    : [
        { collection: "accounts_receivable", idField: "clientId", nameField: "clientName", where: {} },
        { collection: "party_ledger_entries", idField: "clientId", nameField: "clientName", where: { partyType: "customer" } },
      ];
}

// Merging contact `remove` into contact `keep` from CRM: `keep` becomes
// "Client & Vendor" and takes over everything `remove` held in its role.
// Either side may be the client; they must hold opposite roles.
export type ContactMergePlan = { errors: string[]; warnings: string[]; removedRole: "client" | "vendor"; fill: Record<string, string> };
const looseName = (value: unknown) => String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
export function planContactMerge(keep: any, remove: any): ContactMergePlan {
  const errors: string[] = [];
  const warnings: string[] = [];
  const type = (contact: any) => String(contact?.type || "").toLowerCase();
  const removedRole = type(remove) === "vendor" ? "vendor" : "client";
  if (!keep) errors.push("The contact being edited was not found");
  if (!remove) errors.push("The contact to merge was not found");
  if (keep && remove) {
    if (Number(keep.id) === Number(remove.id)) errors.push("A contact cannot be merged with itself");
    if (!["client", "vendor"].includes(type(keep))) errors.push(`${keep.name} is not a client or vendor`);
    if (!["client", "vendor"].includes(type(remove))) errors.push(`${remove.name} is not a client or vendor`);
    else if (type(keep) === type(remove)) errors.push(`${keep.name} and ${remove.name} are both ${type(keep) === "client" ? "clients" : "vendors"}; merge a client with a vendor`);
    if (remove.dualRole === true) errors.push(`${remove.name} is already "Client & Vendor"; edit that contact instead`);
    if (!errors.length) {
      if (looseName(keep.name) !== looseName(remove.name))
        warnings.push(`The names differ ("${keep.name}" / "${remove.name}"). Merge only if they are the same party.`);
      if (keep.gstin && remove.gstin && String(keep.gstin).toUpperCase() !== String(remove.gstin).toUpperCase())
        warnings.push(`The GSTINs differ (${keep.gstin} / ${remove.gstin}); ${keep.gstin} is kept.`);
    }
  }
  const fill: Record<string, string> = {};
  if (keep && remove)
    for (const field of DETAIL_FIELDS) if (!String(keep[field] || "").trim() && String(remove[field] || "").trim()) fill[field] = String(remove[field]);
  return { errors, warnings, removedRole, fill };
}

// Why a contact of the other role may be the same party, strongest first.
export function mergeSuggestion(contact: any, other: any): string {
  const digits = (value: unknown) => String(value ?? "").replace(/\D/g, "");
  if (contact.gstin && other.gstin && String(contact.gstin).toUpperCase() === String(other.gstin).toUpperCase()) return "Same GSTIN";
  if (looseName(contact.name) && looseName(contact.name) === looseName(other.name)) return "Same name";
  if (digits(contact.phone).length === 10 && digits(contact.phone) === digits(other.phone)) return "Same phone";
  return "";
}

export type ContactLink = {
  keep: { id: number; name: string; contactCode: string };
  remove: { id: number; name: string; contactCode: string };
  // Contact details the vendor had and the client lacks.
  fill: Record<string, string>;
};
export type ContactLinkPlan = { links: ContactLink[]; warnings: string[] };

const DETAIL_FIELDS = ["company", "phone", "whatsappNumber", "gstin", "stateCode", "email", "address"] as const;

// Pairs one client with one vendor of the same name. `explicit` lists
// "clientId:vendorId" pairs for names shared by several contacts.
export function planContactLinks(contacts: any[], explicit: string[] = []): ContactLinkPlan {
  const warnings: string[] = [];
  const type = (contact: any) => String(contact.type || "").toLowerCase();
  const single = (contact: any) => contact.dualRole !== true;
  const clients = contacts.filter((contact) => type(contact) === "client" && single(contact));
  const vendors = contacts.filter((contact) => type(contact) === "vendor" && single(contact));
  const byId = new Map(contacts.map((contact) => [Number(contact.id), contact]));
  const pairs: [any, any][] = [];
  const used = new Set<number>();

  for (const item of explicit) {
    const [clientId, vendorId] = String(item).split(":").map(Number);
    const client = byId.get(clientId);
    const vendor = byId.get(vendorId);
    if (!client || type(client) !== "client" || !single(client)) { warnings.push(`--pair=${item}: ${clientId} is not a client contact (or is already linked)`); continue; }
    if (!vendor || type(vendor) !== "vendor" || !single(vendor)) { warnings.push(`--pair=${item}: ${vendorId} is not a vendor contact (or is already linked)`); continue; }
    if (normName(client.name) !== normName(vendor.name)) {
      warnings.push(`--pair=${item}: "${client.name}" and "${vendor.name}" have different names. Vendor documents store the vendor name, so rename one in CRM to match first.`);
      continue;
    }
    pairs.push([client, vendor]);
    used.add(clientId).add(vendorId);
  }

  const groupBy = (rows: any[]) => {
    const map = new Map<string, any[]>();
    for (const row of rows) map.set(normName(row.name), [...(map.get(normName(row.name)) || []), row]);
    return map;
  };
  const clientsByName = groupBy(clients.filter((row) => !used.has(Number(row.id))));
  const vendorsByName = groupBy(vendors.filter((row) => !used.has(Number(row.id))));
  for (const [name, sameClients] of clientsByName) {
    const sameVendors = vendorsByName.get(name);
    if (!sameVendors || !name) continue;
    if (sameClients.length > 1 || sameVendors.length > 1) {
      warnings.push(`"${sameClients[0].name}": ${sameClients.length} client(s) and ${sameVendors.length} vendor(s) share this name; pass the pair to link with --pair=<clientId>:<vendorId> (clients ${sameClients.map((row) => row.id).join(", ")}; vendors ${sameVendors.map((row) => row.id).join(", ")}).`);
      continue;
    }
    pairs.push([sameClients[0], sameVendors[0]]);
  }

  const links = pairs.map(([client, vendor]) => {
    const fill: Record<string, string> = {};
    for (const field of DETAIL_FIELDS) if (!String(client[field] || "").trim() && String(vendor[field] || "").trim()) fill[field] = String(vendor[field]);
    if (client.gstin && vendor.gstin && String(client.gstin).toUpperCase() !== String(vendor.gstin).toUpperCase())
      warnings.push(`"${client.name}": the client GSTIN ${client.gstin} and vendor GSTIN ${vendor.gstin} differ; the client's is kept. Check they are the same party.`);
    return {
      keep: { id: Number(client.id), name: String(client.name), contactCode: String(client.contactCode || "") },
      remove: { id: Number(vendor.id), name: String(vendor.name), contactCode: String(vendor.contactCode || "") },
      fill,
    };
  }).sort((a, b) => a.keep.name.localeCompare(b.keep.name));
  return { links, warnings };
}

// MongoDB filter/update for moving one reference from the vendor id to the
// client id.
export function referenceUpdate(reference: ContactReference | (typeof VENDOR_REFERENCES)[number], fromId: number, toId: number) {
  const where = ("where" in reference && reference.where) || {};
  if (reference.kind === "array")
    return { filter: { ...where, [reference.field]: String(fromId) }, update: { $set: { [`${reference.field}.$[item]`]: String(toId) } }, arrayFilters: [{ item: String(fromId) }] };
  const values = reference.kind === "number" ? [fromId] : reference.kind === "string" ? [String(fromId)] : [fromId, String(fromId)];
  const to = reference.kind === "string" ? String(toId) : toId;
  return { filter: { ...where, [reference.field]: { $in: values } }, update: { $set: { [reference.field]: to } }, arrayFilters: undefined };
}
