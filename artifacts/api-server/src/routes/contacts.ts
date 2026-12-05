import { Router } from "express";
import {
  and,
  asc,
  contactsTable,
  db,
  desc,
  eq,
  ilike,
  modelFor,
  or,
  syncTableCustomIndexes,
  accountsPayableTable,
  accountsReceivableTable,
} from "@workspace/db";
import { contactRole, hasContactRole } from "../lib/contactRoles";
import { mergeSuggestion } from "../lib/contactLinks";
import { ContactMergeError, mergeContacts, previewContactMerge } from "../lib/contactMerge";
import { effectivePermissions, permissionSetHas } from "../lib/access";
import { paginateQuery, paginatedResponse } from "../lib/pagination";

const router = Router();
const validTypes = new Set(["client", "vendor", "other"]);
const normalizePhone = (value: unknown, label: string) => {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits && digits.length !== 10)
    throw new Error(`${label} must contain exactly 10 digits`);
  return digits;
};
const prefixes: Record<string, string> = {
  client: "CLI-",
  vendor: "VEN-",
  other: "OTH-",
};
const normalizeCode = (value: unknown) => String(value || "").trim().toUpperCase();
const normalizeType = (value: unknown) => {
  const type = String(value || "").trim().toLowerCase();
  return type === "customer" ? "client" : type;
};
// "Customer and vendor": only clients and vendors can hold both roles.
const dualRoleFor = (type: string, value: unknown) =>
  (type === "client" || type === "vendor") && (value === true || ["true", "yes", "y", "1", "both"].includes(String(value ?? "").trim().toLowerCase()));
const typeFilter = (type: string) =>
  type === "both" ? eq(contactsTable.dualRole as any, true) : type === "client" || type === "vendor" ? contactRole(type) : eq(contactsTable.type, type);
const contactCode = (type: string, sequence: number) => `${prefixes[type]}${String(sequence).padStart(6, "0")}`;

let setupPromise: Promise<void> | null = null;

function nextSequenceFor(type: string, contacts: any[]) {
  const prefix = prefixes[type];
  return contacts.reduce((max, contact) => {
    const code = normalizeCode(contact.contactCode || contact.normalizedContactCode);
    if (!code.startsWith(prefix)) return max;
    const value = Number(code.slice(prefix.length));
    return Number.isInteger(value) ? Math.max(max, value) : max;
  }, 0) + 1;
}

async function ensureContactCodeIndexes() {
  try {
    await syncTableCustomIndexes(contactsTable, [
      { key: { contactCode: 1 }, name: "contacts_contact_code_unique", unique: true },
      { key: { normalizedContactCode: 1 }, name: "contacts_normalized_contact_code_unique", unique: true },
    ] as any);
  } catch (error: any) {
    if (error?.code !== 85 && error?.code !== 86) throw error;
  }
}

export async function ensureContactCodes() {
  const contacts = await db
    .select()
    .from(contactsTable)
    .orderBy(asc(contactsTable.createdAt), asc(contactsTable.id));
  const sequences: Record<string, number> = {
    client: nextSequenceFor("client", contacts),
    vendor: nextSequenceFor("vendor", contacts),
    other: nextSequenceFor("other", contacts),
  };
  for (const contact of contacts as any[]) {
    const type = normalizeType(contact.type);
    if (!validTypes.has(type)) continue;
    const existingCode = normalizeCode(contact.contactCode);
    const code = existingCode || contactCode(type, sequences[type]++);
    const updates: Record<string, any> = {};
    if (contact.type !== type) updates.type = type;
    if (contact.contactCode !== code) updates.contactCode = code;
    if (contact.normalizedContactCode !== normalizeCode(code)) updates.normalizedContactCode = normalizeCode(code);
    if (Object.keys(updates).length)
      await db.update(contactsTable).set(updates).where(eq(contactsTable.id, contact.id));
  }
  await ensureContactCodeIndexes();
}

async function ensureContactsReady() {
  if (!setupPromise) setupPromise = ensureContactCodes();
  await setupPromise;
}

async function createCodeForType(type: string) {
  const contacts = await db.select().from(contactsTable);
  return contactCode(type, nextSequenceFor(type, contacts));
}

async function insertContactWithCode(type: string, values: Record<string, any>) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = await createCodeForType(type);
    try {
      const [contact] = await db
        .insert(contactsTable)
        .values({
          ...values,
          type,
          contactCode: code,
          normalizedContactCode: normalizeCode(code),
        })
        .returning();
      return contact;
    } catch (error: any) {
      if (error?.code !== 11000 || attempt === 4) throw error;
    }
  }
  throw new Error("Unable to generate a unique contact code");
}

router.get("/", async (req, res) => {
  await ensureContactsReady();
  const pagination = paginateQuery(req.query);
  const type = normalizeType(req.query.type || "all");
  const search = String(req.query.search || "").trim();
  const filter = and(
    type !== "all" ? typeFilter(type) : undefined,
    search
      ? or(
          ilike(contactsTable.name, `%${search}%`),
          ilike(contactsTable.company, `%${search}%`),
          ilike(contactsTable.phone, `%${search}%`),
          ilike(contactsTable.whatsappNumber, `%${search}%`),
          ilike(contactsTable.gstin, `%${search}%`),
          ilike(contactsTable.email, `%${search}%`),
          ilike(contactsTable.contactCode, `%${search}%`),
        )
      : undefined,
  );
  const searchFilter = and(
    search
      ? or(
          ilike(contactsTable.name, `%${search}%`),
          ilike(contactsTable.company, `%${search}%`),
          ilike(contactsTable.phone, `%${search}%`),
          ilike(contactsTable.whatsappNumber, `%${search}%`),
          ilike(contactsTable.gstin, `%${search}%`),
          ilike(contactsTable.email, `%${search}%`),
          ilike(contactsTable.contactCode, `%${search}%`),
        )
      : undefined,
  );
  const [contacts, totalCount, all, client, vendor, other, both] = await Promise.all([
    db
      .select()
      .from(contactsTable)
      .where(filter)
      .orderBy(desc(contactsTable.createdAt))
      .offset(pagination.skip)
      .limit(pagination.limit),
    db.count(contactsTable, filter),
    db.count(contactsTable, searchFilter),
    db.count(contactsTable, and(searchFilter, typeFilter("client"))),
    db.count(contactsTable, and(searchFilter, typeFilter("vendor"))),
    db.count(contactsTable, and(searchFilter, eq(contactsTable.type, "other"))),
    db.count(contactsTable, and(searchFilter, typeFilter("both"))),
  ]);
  res.json({
    ...paginatedResponse(contacts, totalCount, pagination),
    counts: { all, client, vendor, other, both },
  });
});

router.post("/", async (req, res) => {
  await ensureContactsReady();
  const {
    type,
    name,
    company,
    phone,
    whatsappNumber,
    gstin,
    stateCode,
    email,
    address,
    notes,
  } = req.body;
  const normalizedType = normalizeType(type);
  const dualRole = dualRoleFor(normalizedType, req.body.dualRole);
  if (!name?.trim()) return res.status(400).json({ error: "Name is required" });
  if (!validTypes.has(normalizedType))
    return res.status(400).json({ error: "Invalid contact type" });

  const normalizedName = name.trim().toLocaleLowerCase();
  if (normalizedType === "vendor" || dualRole) {
    const existingVendors = await db
      .select()
      .from(contactsTable)
      .where(contactRole("vendor"));
    const duplicate = existingVendors.some(
      (contact) => contact.name.trim().toLocaleLowerCase() === normalizedName,
    );
    if (duplicate) return res.status(409).json({ error: "Vendor already exists" });
  }
  try {
    const contact = await insertContactWithCode(normalizedType, {
      dualRole,
      name: name.trim(),
      company: company?.trim() ?? "",
      phone: normalizePhone(phone, "Phone number"),
      whatsappNumber: normalizePhone(whatsappNumber, "WhatsApp number"),
      gstin: gstin?.trim().toUpperCase() ?? "",
      stateCode: stateCode?.trim() || gstin?.trim().slice(0, 2) || "",
      email: email?.trim() ?? "",
      address: address?.trim() ?? "",
      notes: notes?.trim() ?? "",
    });
    return res.status(201).json(contact);
  } catch (error: any) {
    return res.status(error?.code === 11000 ? 409 : 500).json({
      error: error?.code === 11000 ? "Contact code already exists. Please retry." : error.message,
    });
  }
});

router.post("/import", async (req, res) => {
  await ensureContactsReady();
  const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
  if (!rows.length) {
    return res.status(400).json({ error: "No rows provided for import" });
  }

  const existingVendors = await db
    .select()
    .from(contactsTable)
    .where(contactRole("vendor"));
  const vendorNameSet = new Set(
    existingVendors.map((v) => v.name.trim().toLowerCase()),
  );

  let createdCount = 0;
  const errors: string[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const name = String(row.name || "").trim();
    if (!name) {
      errors.push(`Row ${i + 1}: Name is required`);
      continue;
    }
    const rawType = String(row.type || "client").trim().toLowerCase();
    // "Client & Vendor" (or "Customer and Vendor", "Both") is a client contact
    // that is also a vendor.
    const bothType = /^(both|(client|customer)\s*(&|and|\/)\s*vendor)$/.test(rawType);
    const normalizedType = bothType ? "client" : rawType === "customer" ? "client" : rawType;
    if (!validTypes.has(normalizedType)) {
      errors.push(`Row ${i + 1}: Invalid type "${row.type}". Must be Client, Vendor, Client & Vendor, or Other.`);
      continue;
    }

    const dualRole = bothType || dualRoleFor(normalizedType, row.dualRole ?? row.customerAndVendor);
    if ((normalizedType === "vendor" || dualRole) && vendorNameSet.has(name.toLowerCase())) {
      errors.push(`Row ${i + 1}: Vendor "${name}" already exists`);
      continue;
    }

    try {
      await insertContactWithCode(normalizedType, {
        dualRole,
        name,
        company: String(row.company || "").trim(),
        phone: normalizePhone(row.phone, "Phone number"),
        whatsappNumber: normalizePhone(row.whatsappNumber, "WhatsApp number"),
        gstin: String(row.gstin || "").trim().toUpperCase(),
        stateCode: String(row.stateCode || row.gstin?.slice?.(0, 2) || "").trim(),
        email: String(row.email || "").trim(),
        address: String(row.address || "").trim(),
        notes: String(row.notes || "").trim(),
      });
      if (normalizedType === "vendor" || dualRole) {
        vendorNameSet.add(name.toLowerCase());
      }
      createdCount++;
    } catch (err: any) {
      errors.push(`Row ${i + 1}: ${err.message}`);
    }
  }

  return res.json({
    success: true,
    created: createdCount,
    total: rows.length,
    errors: errors.length ? errors : undefined,
  });
});

// CRM bulk action "Mark as customer & vendor". Contacts are shared by every
// organization, so this changes them for all. A customer whose name matches
// another vendor contact is skipped: that is a duplicate pair to merge with
// the production:contacts:link script, not to mark.
router.patch("/bulk/dual-role", async (req, res) => {
  await ensureContactsReady();
  const ids: number[] = [...new Set<number>((Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter((id: number) => Number.isInteger(id) && id > 0))];
  if (!ids.length) return res.status(400).json({ error: "Select at least one contact" });
  if (ids.length > 500) return res.status(400).json({ error: "Mark at most 500 contacts at a time" });
  const contacts = await db.select().from(contactsTable);
  const vendorNames = new Map<string, number[]>();
  for (const row of contacts as any[])
    if (hasContactRole(row, "vendor")) {
      const key = String(row.name).trim().toLocaleLowerCase();
      vendorNames.set(key, [...(vendorNames.get(key) || []), Number(row.id)]);
    }
  const updated: number[] = [];
  const skipped: { id: number; name: string; reason: string }[] = [];
  for (const id of ids) {
    const contact = (contacts as any[]).find((row) => Number(row.id) === id);
    if (!contact) {
      skipped.push({ id, name: "", reason: "Contact not found" });
      continue;
    }
    const type = normalizeType(contact.type);
    if (type !== "client" && type !== "vendor") {
      skipped.push({ id, name: contact.name, reason: "Only customers and vendors can hold both roles" });
      continue;
    }
    if (contact.dualRole === true) continue;
    const sameNameVendors = (vendorNames.get(String(contact.name).trim().toLocaleLowerCase()) || []).filter((other) => other !== id);
    if (sameNameVendors.length) {
      skipped.push({ id, name: contact.name, reason: `A separate vendor contact has the same name (id ${sameNameVendors.join(", ")}); merge them with the contacts:link script` });
      continue;
    }
    await db.update(contactsTable).set({ dualRole: true }).where(eq(contactsTable.id, id));
    updated.push(id);
  }
  (res.locals as any).auditDescription = `marked ${updated.length} contact(s) as customer and vendor${skipped.length ? `; ${skipped.length} skipped` : ""}`;
  return res.json({ updated: updated.length, skipped });
});

// Edit form, type "Client & Vendor": contacts of the other role that may be the
// same party, to merge into this one. Likely matches first.
router.get("/:id/merge-candidates", async (req, res) => {
  await ensureContactsReady();
  const id = Number(req.params.id);
  const contacts = (await db.select().from(contactsTable)) as any[];
  const contact = contacts.find((row) => Number(row.id) === id);
  if (!contact) return res.status(404).json({ error: "Contact not found" });
  const otherRole = normalizeType(contact.type) === "vendor" ? "client" : "vendor";
  const rows = contacts
    .filter((row) => Number(row.id) !== id && normalizeType(row.type) === otherRole && row.dualRole !== true)
    .map((row) => ({ id: row.id, contactCode: row.contactCode, name: row.name, phone: row.phone, gstin: row.gstin, type: row.type, reason: mergeSuggestion(contact, row) }))
    .sort((a, b) => Number(!a.reason) - Number(!b.reason) || String(a.name).localeCompare(String(b.name)));
  return res.json({ otherRole, candidates: rows });
});

// What merging contact `with` into this one would move, and what blocks it.
router.get("/:id/merge-preview", async (req, res) => {
  await ensureContactsReady();
  try {
    const preview = await previewContactMerge(Number(req.params.id), Number(req.query.with));
    return res.json({
      errors: preview.errors, warnings: preview.warnings, summary: preview.summary,
      fill: Object.keys(preview.fill),
      remove: preview.remove ? { id: preview.remove.id, contactCode: preview.remove.contactCode, name: preview.remove.name, type: preview.remove.type } : null,
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

router.patch("/:id", async (req, res) => {
  await ensureContactsReady();
  const {
    type,
    name,
    company,
    phone,
    whatsappNumber,
    gstin,
    stateCode,
    email,
    address,
    notes,
  } = req.body;
  if (name !== undefined && !name.trim())
    return res.status(400).json({ error: "Name is required" });
  const normalizedType = type === undefined ? undefined : normalizeType(type);
  if (normalizedType !== undefined && !validTypes.has(normalizedType))
    return res.status(400).json({ error: "Invalid contact type" });
  try {
    if (phone !== undefined) normalizePhone(phone, "Phone number");
    if (whatsappNumber !== undefined)
      normalizePhone(whatsappNumber, "WhatsApp number");
  } catch (error: any) {
    return res.status(400).json({ error: error.message });
  }

  const [current] = await db.select().from(contactsTable).where(eq(contactsTable.id, Number(req.params.id))).limit(1);
  if (!current) return res.status(404).json({ error: "Contact not found" });
  const nextType = normalizedType ?? normalizeType(current.type);
  const nextDual = req.body.dualRole === undefined ? dualRoleFor(nextType, (current as any).dualRole) : dualRoleFor(nextType, req.body.dualRole);
  const id = Number(req.params.id);
  // Merging the other-role contact of the same party into this one. It is
  // deleted, so this needs delete as well as update permission.
  const mergeWithId = req.body.mergeWithId ? Number(req.body.mergeWithId) : null;
  if (mergeWithId) {
    if (!nextDual) return res.status(400).json({ error: 'Choose type "Client & Vendor" to merge contacts' });
    const user = (req as any).authUser;
    if (!user || !permissionSetHas(await effectivePermissions(user), "crm.contacts.delete"))
      return res.status(403).json({ error: "Merging removes the other contact: it needs the CRM contacts delete permission", permission: "crm.contacts.delete" });
  }
  // A role cannot be taken away while receivables / payables still use it.
  for (const role of ["client", "vendor"] as const) {
    if (!hasContactRole(current, role) || hasContactRole({ type: nextType, dualRole: nextDual }, role)) continue;
    const rows = role === "client"
      ? (await db.select().from(accountsReceivableTable)).filter((row: any) => Number(row.clientId) === id)
      : (await db.select().from(accountsPayableTable)).filter((row: any) => Number(row.vendorId) === id);
    if (rows.length)
      return res.status(409).json({ error: `${current.name} has ${rows.length} ${role === "client" ? "receivable" : "payable"} record(s) as a ${role === "client" ? "customer" : "vendor"}; keep that role (tick "Customer and vendor") or move the records first.` });
  }
  if (nextDual || hasContactRole({ type: nextType }, "vendor")) {
    const vendors = await db.select().from(contactsTable).where(contactRole("vendor"));
    const nextName = String(name ?? current.name).trim().toLocaleLowerCase();
    const sameName = (vendors as any[]).find((row) => Number(row.id) !== id && Number(row.id) !== mergeWithId && String(row.name).trim().toLocaleLowerCase() === nextName);
    if (sameName)
      return res.status(409).json({
        error: nextDual && !hasContactRole(current, "vendor")
          ? `Vendor ${sameName.contactCode || sameName.id} "${sameName.name}" already exists. If it is the same party, pick it under "Merge an existing vendor contact".`
          : "Vendor already exists",
      });
  }

  const updates: Record<string, any> = { dualRole: nextDual };
  if (normalizedType !== undefined) updates.type = normalizedType;
  if (name !== undefined) updates.name = name.trim();
  if (company !== undefined) updates.company = company.trim();
  if (phone !== undefined) updates.phone = normalizePhone(phone, "Phone number");
  if (whatsappNumber !== undefined)
    updates.whatsappNumber = normalizePhone(whatsappNumber, "WhatsApp number");
  if (gstin !== undefined) updates.gstin = gstin.trim().toUpperCase();
  if (stateCode !== undefined) updates.stateCode = stateCode.trim();
  if (email !== undefined) updates.email = email.trim();
  if (address !== undefined) updates.address = address.trim();
  if (notes !== undefined) updates.notes = notes.trim();

  if (mergeWithId) {
    try {
      const result = await mergeContacts(id, mergeWithId, updates, { userId: (req as any).authUser?.id });
      (res.locals as any).auditDescription =
        `merged ${result.removed.type} ${result.removed.contactCode || result.removed.id} "${result.removed.name}" into ${current.contactCode || id} "${updates.name ?? current.name}" as Client & Vendor (${result.summary.join(", ") || "no documents"}; run ${result.runId})`;
      return res.json({ ...result.contact, merge: { runId: result.runId, merged: result.removed.contactCode || result.removed.id, summary: result.summary } });
    } catch (error: any) {
      return res.status(error instanceof ContactMergeError ? error.status : 500).json({ error: error.message });
    }
  }

  const [contact] = await db
    .update(contactsTable)
    .set(updates)
    .where(eq(contactsTable.id, Number(req.params.id)))
    .returning();
  if (!contact) return res.status(404).json({ error: "Contact not found" });
  return res.json(contact);
});

router.delete("/:id", async (req, res) => {
  await ensureContactsReady();
  const [contact] = await db
    .delete(contactsTable)
    .where(eq(contactsTable.id, Number(req.params.id)))
    .returning();
  return res.json({
    success: true,
    id: contact?.id ?? Number(req.params.id),
    alreadyDeleted: !contact,
  });
});

ensureContactCodes().catch(() => {});
void modelFor;

export default router;
