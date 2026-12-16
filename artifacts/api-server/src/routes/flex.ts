import { Router } from "express";
import path from "node:path";
import {
  isPurchaseInvoicePostable,
  postMatchedPurchaseInvoice,
} from "../lib/procurementAutomation";
import { ensureCanonicalAccounts, postJournal } from "./accounts";
import { bankChargeAccounts, chosenAccount, paymentMoney, transactionFeeLines } from "../lib/accountPayments";
import { paginateQuery, paginatedResponse } from "../lib/pagination";
import { publishNotification } from "../lib/notificationService";
import { db, eq, desc, and } from "@workspace/db";
import { contactRole } from "../lib/contactRoles";
import {
  deleteProcurementDocument,
  procurementUploadFolder,
  resolveProcurementUploadPath,
  saveProcurementDocument,
  type ProcurementUploadArea,
} from "../lib/uploadStorage";
import {
  purchaseRequestsTable,
  purchaseOrdersTable,
  goodsReceiptsTable,
  purchaseInvoicesTable,
  vendorPaymentsTable,
  purchaseReturnsTable,
  contactsTable,
  usersTable,
  materialsTable,
  inventoryLocationsTable,
  departmentsTable,
  vendorAvailabilityTable,
  inventoryTable,
  inventoryMovementsTable,
  accountsPayableTable,
  inventoryCategoriesTable,
  spawnEntriesTable,
  spawnVaultTransactionsTable,
  casingSoilInventorySourcesTable,
  casingSoilTransactionsTable,
  growBagInventorySourcesTable,
} from "@workspace/db";
import {
  GROW_BAG_EXT_SKU,
  growBagExternalSourceKey,
} from "../lib/growBagVault";

const router = Router();
function paginatedList(req: any, res: any, input: any[]) {
  if (req.query.skip === undefined && req.query.limit === undefined)
    return res.json(input);
  const search = String(req.query.search || "")
    .trim()
    .toLowerCase();
  const status = String(req.query.status || "")
    .trim()
    .toLowerCase();
  const data = input.filter((row) => {
    if (search && !JSON.stringify(row).toLowerCase().includes(search))
      return false;
    if (
      status &&
      status !== "all" &&
      String(row.status || "").toLowerCase() !== status
    )
      return false;
    return true;
  });
  const pagination = paginateQuery(req.query);
  return res.json(
    paginatedResponse(
      data.slice(pagination.skip, pagination.skip + pagination.limit),
      data.length,
      pagination,
    ),
  );
}
const FLEX_API_MESSAGES = {
  amountMustBeGreaterThanZero: "Amount must be greater than 0",
  grnNumberRequired: "GRN Number is required",
  invoiceNumberRequired: "Invoice Number is required",
  itemNameRequired: "Item name is required",
  paymentNumberRequired: "Payment Number is required",
  purchaseRequestNotFound: "Purchase request not found",
  returnNumberRequired: "Return Number is required",
  successfullyConvertedPrToPo: "Successfully converted PR to PO",
  vendorNameRequired: "Vendor name is required",
} as const;

function requireAuth(req: any, res: any, next: any) {
  if (!(req.session as any)?.userId || !req.authUser)
    return res.status(401).json({ error: "Authentication required" });
  if (req.body?.vendorPhone !== undefined && req.body.vendorPhone !== "") {
    const digits = String(req.body.vendorPhone).replace(/\D/g, "");
    if (digits.length !== 10) return res.status(400).json({ error: "Vendor phone must contain exactly 10 digits" });
    req.body.vendorPhone = digits;
  }
  return next();
}

function orgId(req: any): number {
  return Number(req.authUser.organizationId);
}

function currentUserId(req: any): number {
  return Number(req.authUser.id);
}

const eventAction = (value: unknown, fallback = "CREATED") =>
  String(value || fallback)
    .trim()
    .toUpperCase()
    .replace(/\W+/g, "_");

async function publishFlexRecordNotification(
  req: any,
  res: any,
  input: {
    permissionKey: string;
    eventPrefix: string;
    titlePrefix: string;
    navigationUrl: string;
    record: any;
    reference: string;
    action?: string;
    eventType?: string;
    title?: string;
    message?: string;
    keySuffix?: string;
    additionalPermissionKeys?: string[];
    directRecipientUserIds?: number[];
  },
) {
  const action = input.action || eventAction(input.record?.status);
  await publishNotification({
    organizationId: orgId(req),
    actorId: currentUserId(req),
    permissionKey: input.permissionKey,
    eventType: input.eventType || `${input.eventPrefix}_${action}`,
    eventKey: `${input.eventPrefix.toLowerCase()}:${input.record.id}:${input.keySuffix || action}`,
    sourceModule: "flex",
    targetModule: "flex",
    submodule: input.eventPrefix.toLowerCase(),
    title:
      input.title ||
      `${input.titlePrefix} ${action.toLowerCase().replace(/_/g, " ")}`,
    message:
      input.message ||
      `${input.reference} is now ${String(input.record?.status || action).replace(/_/g, " ")}.`,
    sourceEntityType: input.eventPrefix.toLowerCase(),
    sourceEntityId: input.record.id,
    sourceReference: input.reference,
    navigationUrl: input.navigationUrl,
    metadata: { status: input.record?.status },
    additionalPermissionKeys: input.additionalPermissionKeys,
    directRecipientUserIds: input.directRecipientUserIds,
  });
  res.locals.notificationHandled = true;
}

async function publishAccountsPayableEntryNotification(req: any, entry: any) {
  const isDebitNote = entry.entryType === "Debit Note";
  const reference = String(entry.billNumber || `AP entry ${entry.id}`);
  await publishNotification({
    organizationId: orgId(req),
    actorId: currentUserId(req),
    permissionKey: "accounts.accounts_payable.notification",
    additionalPermissionKeys: ["accounts.accounts_payable.view"],
    eventType: isDebitNote
      ? "ACCOUNTS_PAYABLE_DEBIT_NOTE_CREATED"
      : "ACCOUNTS_PAYABLE_PENDING_BILL_CREATED",
    eventKey: `accounts-payable:${entry.id}:${isDebitNote ? "debit-note" : "pending-bill"}:created`,
    sourceModule: "accounts",
    targetModule: "accounts",
    submodule: "accounts_payable",
    title: isDebitNote ? "AP debit note created" : "AP pending bill created",
    message: isDebitNote
      ? `${reference} created a debit note for ${entry.vendorName || "the vendor"}.`
      : `${reference} was added to AP pending bills for ${entry.vendorName || "the vendor"}.`,
    sourceEntityType: isDebitNote ? "ap_debit_note" : "ap_pending_bill",
    sourceEntityId: entry.id,
    sourceReference: reference,
    navigationUrl: "/accounts",
    metadata: {
      entryType: entry.entryType,
      status: entry.status,
      amount: Number(entry.amount || 0),
      sourceType: entry.sourceType,
      sourceId: entry.sourceId,
    },
  });
}

async function publishAccountsPayablePaymentNotification(
  req: any,
  payment: any,
) {
  // The bill the payment settled: by payableId (bill numbers repeat across
  // vendors), by number only for legacy payments without one.
  const [bill] = await db
    .select()
    .from(accountsPayableTable)
    .where(
      Number(payment.payableId)
        ? and(
          eq(accountsPayableTable.organizationId, orgId(req)),
          eq(accountsPayableTable.id, Number(payment.payableId)),
        )
        : and(
          eq(accountsPayableTable.organizationId, orgId(req)),
          eq(accountsPayableTable.billNumber, payment.invoiceReference),
        ),
    )
    .limit(1);
  if (!bill) return;
  const balance = Math.max(
    0,
    Number(bill.amount || 0) -
    Number(bill.paidAmount || 0) -
    Number(bill.adjustedAmount || 0),
  );
  const fullyPaid = balance <= 0.005;
  await publishNotification({
    organizationId: orgId(req),
    actorId: currentUserId(req),
    permissionKey: "accounts.accounts_payable.notification",
    additionalPermissionKeys: ["accounts.accounts_payable.view"],
    eventType: fullyPaid
      ? "ACCOUNTS_PAYABLE_PAYMENT_COMPLETED"
      : "ACCOUNTS_PAYABLE_PARTIAL_PAYMENT_RECORDED",
    eventKey: `accounts-payable-payment:${payment.id}:${fullyPaid ? "completed" : "partial"}`,
    sourceModule: "accounts",
    targetModule: "accounts",
    submodule: "accounts_payable",
    title: fullyPaid ? "AP payment completed" : "AP partial payment recorded",
    message: `${payment.paymentNumber} paid INR${Number(payment.amount || 0).toLocaleString("en-IN")} toward ${bill.billNumber}. ${fullyPaid ? "The bill is fully paid." : `Remaining balance: INR${balance.toLocaleString("en-IN")}.`}`,
    sourceEntityType: "vendor_payment",
    sourceEntityId: payment.id,
    sourceReference: payment.paymentNumber,
    navigationUrl: "/accounts",
    metadata: {
      billId: bill.id,
      billNumber: bill.billNumber,
      paymentAmount: Number(payment.amount || 0),
      balance,
      settlement: fullyPaid ? "full" : "partial",
    },
  });
}

// Helper to look up user display names
async function getUserMap(org: number) {
  const users = await db
    .select()
    .from(usersTable)
    .where(eq(usersTable.organizationId, org));
  const map = new Map<number, string>();
  users.forEach((u: any) => map.set(u.id, u.displayName || u.username));
  return map;
}

async function getVendorMap() {
  const vendors = await db
    .select()
    .from(contactsTable)
    .where(contactRole("vendor"));
  return new Map(
    vendors.map((vendor: any) => [
      String(vendor.name).toLowerCase(),
      String(vendor.id),
    ]),
  );
}
// -- Dashboard ----------------------------------------------------------------
router.get("/dashboard", requireAuth, async (req, res) => {
  const org = orgId(req);

  const prs = await db
    .select()
    .from(purchaseRequestsTable)
    .where(eq(purchaseRequestsTable.organizationId, org));
  const pos = await db
    .select()
    .from(purchaseOrdersTable)
    .where(eq(purchaseOrdersTable.organizationId, org));
  const grns = await db
    .select()
    .from(goodsReceiptsTable)
    .where(eq(goodsReceiptsTable.organizationId, org));
  const invoices = await db
    .select()
    .from(purchaseInvoicesTable)
    .where(eq(purchaseInvoicesTable.organizationId, org));
  const returns = await db
    .select()
    .from(purchaseReturnsTable)
    .where(eq(purchaseReturnsTable.organizationId, org));

  const pendingPurchaseRequests = prs.filter(
    (pr: any) => pr.status === "Submitted",
  ).length;
  const pendingPOs = pos.filter(
    (po: any) => po.status === "Issued" || po.status === "Draft",
  ).length;
  const pendingGRNs = grns.filter((g: any) => g.status === "Pending").length;
  const unpaidInvoices = invoices.filter(
    (i: any) => i.status === "Unpaid" || i.status === "Overdue",
  ).length;

  const totalSpend = invoices
    .filter((i: any) => i.status === "Paid")
    .reduce((sum: number, i: any) => sum + Number(i.amount || 0), 0);

  const vendors = await db
    .select()
    .from(contactsTable)
    .where(and(contactRole("vendor")));

  const returnCountByVendor = new Map<string, number>();
  returns.forEach((item: any) =>
    returnCountByVendor.set(
      item.vendorName,
      (returnCountByVendor.get(item.vendorName) || 0) + 1,
    ),
  );
  const vendorIdByName = new Map(
    vendors.map((vendor: any) => [vendor.name, vendor.id]),
  );

  // Top vendors calculate spend
  const vendorSpendMap = new Map<string, { spend: number; count: number }>();
  invoices.forEach((inv: any) => {
    const v = inv.vendorName || "Unknown";
    const existing = vendorSpendMap.get(v) || { spend: 0, count: 0 };
    vendorSpendMap.set(v, {
      spend: existing.spend + Number(inv.amount || 0),
      count: existing.count + 1,
    });
  });

  const topVendors = Array.from(vendorSpendMap.entries())
    .map(([name, stat], idx) => ({
      id: vendorIdByName.get(name) || name,
      name,
      spend: stat.spend,
      onTimePercent: null,
      returns: returnCountByVendor.get(name) || 0,
    }))
    .slice(0, 5);

  // Fallback to contacts table if topVendors is empty
  if (topVendors.length === 0 && vendors.length > 0) {
    vendors.slice(0, 5).forEach((v: any) => {
      topVendors.push({
        id: v.id,
        name: v.name,
        spend: 0,
        onTimePercent: null,
        returns: returnCountByVendor.get(v.name) || 0,
      });
    });
  }

  // Recent activities list
  const recentPrs = [...prs]
    .sort(
      (a: any, b: any) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    )
    .slice(0, 5)
    .map((pr: any) => ({
      id: `pr-${pr.id}`,
      title: `PR #${pr.id} - ${pr.itemName}`,
      timestamp: new Date(pr.createdAt).toLocaleString("en-IN", {
        day: "2-digit",
        month: "short",
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      }),
      status: pr.status,
    }));

  const recentInvoices = [...invoices]
    .sort(
      (a: any, b: any) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    )
    .slice(0, 5)
    .map((inv: any) => ({
      id: `inv-${inv.id}`,
      title: `${inv.invoiceNumber} - ${inv.vendorName}`,
      timestamp: new Date(inv.createdAt).toLocaleString("en-IN", {
        day: "2-digit",
        month: "short",
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      }),
      status: inv.status,
    }));

  const recentActivities = [...recentPrs, ...recentInvoices].slice(0, 7);
  const now = new Date();
  const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const previousMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const paidSpend = (from: Date, to: Date) =>
    invoices
      .filter(
        (invoice: any) =>
          invoice.status === "Paid" &&
          new Date(invoice.createdAt) >= from &&
          new Date(invoice.createdAt) < to,
      )
      .reduce(
        (sum: number, invoice: any) => sum + Number(invoice.amount || 0),
        0,
      );
  const currentMonthSpend = paidSpend(currentMonthStart, now);
  const previousMonthSpend = paidSpend(previousMonthStart, currentMonthStart);
  const totalSpendChangePercent =
    previousMonthSpend > 0
      ? ((currentMonthSpend - previousMonthSpend) / previousMonthSpend) * 100
      : null;

  return res.json({
    pendingPurchaseRequests,
    openVendorResponses: null,
    pendingPOs,
    pendingGRNs,
    unpaidInvoices,
    totalSpend,
    totalSpendChangePercent,
    purchaseReturns: returns.length,
    activeVendors: vendors.length || topVendors.length,
    topVendors,
    recentActivities,
  });
});

// -- Vendor Contacts List ----------------------------------------------------
router.get("/vendors", requireAuth, async (_req, res) => {
  const vendors = await db
    .select()
    .from(contactsTable)
    .where(contactRole("vendor"));

  return res.json(
    vendors.map((v: any) => ({
      id: String(v.id),
      name: v.name,
      phone: v.phone,
      email: v.email,
    })),
  );
});

router.get("/master-data", requireAuth, async (req, res) => {
  const org = orgId(req);
  const [
    vendors,
    users,
    inventoryItems,
    warehouses,
    departments,
    purchaseOrders,
  ] = await Promise.all([
    db
      .select()
      .from(contactsTable)
      .where(contactRole("vendor"))
      .orderBy(contactsTable.name),
    db.select().from(usersTable).where(eq(usersTable.organizationId, org)),
    db
      .select()
      .from(materialsTable)
      .where(eq(materialsTable.active, true))
      .orderBy(materialsTable.name),
    db
      .select()
      .from(inventoryLocationsTable)
      .where(eq(inventoryLocationsTable.isActive, true))
      .orderBy(inventoryLocationsTable.locationName),
    db
      .select()
      .from(departmentsTable)
      .where(
        and(
          eq(departmentsTable.organizationId, org),
          eq(departmentsTable.status, "Active"),
        ),
      )
      .orderBy(departmentsTable.name),
    db
      .select()
      .from(purchaseOrdersTable)
      .where(eq(purchaseOrdersTable.organizationId, org)),
  ]);
  const activeUsers = users.filter(
    (user: any) => user.isDeleted !== true && user.isActive !== false,
  );
  const projects = Array.from(
    new Set(
      purchaseOrders
        .map((order: any) => String(order.project ?? "").trim())
        .filter(Boolean),
    ),
  ).sort();
  const items = Array.from(
    new Map(
      inventoryItems.map((item: any) => [Number(item.id), item]),
    ).values(),
  );
  return res.json({
    vendors: vendors.map((vendor: any) => ({
      id: String(vendor.id),
      name: vendor.name,
      company: vendor.company,
      phone: vendor.phone,
      whatsapp: vendor.whatsappNumber,
      email: vendor.email,
      address: vendor.address,
    })),
    users: activeUsers.map((user: any) => ({
      id: user.id,
      name: user.displayName || user.name || user.username,
      department: user.department,
    })),
    departments: departments.map((department: any) => ({
      id: department.id,
      name: department.name,
    })),
    projects,
    items: items.map((item: any) => ({
      id: item.id,
      name: item.name,
      sku: item.sku,
      unit: item.unit,
      hsnSac: item.hsnSac,
      buyPricePerUnit:
        item.buyPricePerUnit == null ? null : Number(item.buyPricePerUnit),
    })),
    warehouses: warehouses.map((warehouse: any) => ({
      id: warehouse.id,
      code: warehouse.warehouseCode,
      name: warehouse.locationName,
      address: warehouse.address,
    })),
  });
});
// -- Purchase Requests --------------------------------------------------------
router.get("/purchase-requests", requireAuth, async (req, res) => {
  const org = orgId(req);
  const userMap = await getUserMap(org);
  const vendorRecords = await db
    .select()
    .from(contactsTable)
    .where(contactRole("vendor"));
  const vendorNameById = new Map(
    vendorRecords.map((vendor: any) => [
      String(vendor.id),
      String(vendor.name),
    ]),
  );

  const prs = await db
    .select()
    .from(purchaseRequestsTable)
    .where(eq(purchaseRequestsTable.organizationId, org))
    .orderBy(desc(purchaseRequestsTable.createdAt));

  return paginatedList(
    req,
    res,
    prs.map((pr: any) => {
      const createdDateObj = new Date(pr.createdAt);
      const formattedTime = createdDateObj.toLocaleTimeString("en-US", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: true,
      });
      const formattedDate = createdDateObj.toLocaleDateString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric",
      });
      const prCode =
        pr.prNumber || `PR-26-27-${String(pr.id).padStart(4, "0")}`;

      const vendorIds = Array.isArray(pr.vendorIds)
        ? pr.vendorIds.map(String).filter(Boolean)
        : [String(pr.vendorId || "")].filter(Boolean);
      const vendorNames = vendorIds
        .map((vendorId: string) => vendorNameById.get(vendorId))
        .filter(Boolean) as string[];
      if (!vendorNames.length && pr.vendorName) {
        vendorNames.push(pr.vendorName);
      }

      return {
        id: pr.id,
        vendorId: pr.vendorId,
        vendorIds,
        vendorNames,
        vendor: vendorNames.join(", ") || pr.vendorName,
        prNumber: prCode,
        version: pr.version || `Submitted V1 - ${formattedTime}`,
        reqDate: formattedDate,
        requiredDate: pr.requiredDate,
        priority: pr.priority,
        departmentId: pr.departmentId,
        department: pr.department,
        requestedBy:
          pr.requestedByName || userMap.get(pr.requestedByUserId) || "",
        requestedByUserId: pr.requestedByUserId,
        status: pr.status,
        itemName: pr.itemName,
        lineItems:
          Array.isArray(pr.lineItems) && pr.lineItems.length > 0
            ? pr.lineItems
            : [
              {
                itemName: pr.itemName,
                description: "",
                quantity: Number(pr.quantity || 1),
                unit: pr.unit,
              },
            ],
        quantity: Number(pr.quantity || 1),
        unit: pr.unit,
        project: pr.project || "",
        ...attachmentOut(pr),
        notes: pr.notes || "",
        approvalNotes: pr.approvalNotes || "",
      };
    }),
  );
});

// ── Attachments ──────────────────────────────────────────────────────────────
// A form sends `attachment: { name, content: <data URL> }` to store a new file
// under UPLOAD_ROOT/procurement/<document type>/, or `attachment: null` to
// remove the current one. Without `attachment` the stored file is kept.
async function attachmentFields(body: any, area: ProcurementUploadArea, current?: any) {
  if (body?.attachment === undefined) return {};
  if (body.attachment === null) {
    if (current?.attachmentUrl) await deleteProcurementDocument(current.attachmentUrl);
    return { attachmentName: "", attachmentUrl: "", attachmentMimeType: "" };
  }
  const saved = await saveProcurementDocument(body.attachment, area);
  if (current?.attachmentUrl) await deleteProcurementDocument(current.attachmentUrl);
  return { attachmentName: saved.name, attachmentUrl: saved.url, attachmentMimeType: saved.mimeType };
}
// The document table that owns each attachment area.
const attachmentTables = {
  "purchase-requests": purchaseRequestsTable,
  "purchase-orders": purchaseOrdersTable,
  "goods-receipts": goodsReceiptsTable,
  "purchase-invoices": purchaseInvoicesTable,
  "purchase-returns": purchaseReturnsTable,
  "vendor-payments": vendorPaymentsTable,
} satisfies Record<ProcurementUploadArea, unknown>;
const attachmentOut = (row: any) => ({
  attachmentName: row.attachmentName || "",
  attachmentUrl: row.attachmentUrl || "",
  attachmentMimeType: row.attachmentMimeType || "",
});
// Attachment files: viewing one needs view permission on its document type
// (checked by the flex scope in routes/index.ts).
router.get("/attachments/:area/:file", requireAuth, async (req, res) => {
  const area = String(req.params.area) as ProcurementUploadArea;
  if (!(area in procurementUploadFolder)) return res.status(404).json({ error: "File not found" });
  const fileName = path.basename(String(req.params.file));
  const url = `/api/flex/attachments/${area}/${fileName}`;
  const table = attachmentTables[area] as any;
  const [owner] = await db.select().from(table)
    .where(and(eq(table.organizationId, orgId(req)), eq(table.attachmentUrl, url))).limit(1);
  if (!owner) return res.status(404).json({ error: "File not found" });
  if (req.query.download !== undefined)
    res.setHeader("Content-Disposition", `attachment; filename="${String(owner.attachmentName || fileName).replace(/["\\\r\n]/g, "_")}"`);
  return res.sendFile(resolveProcurementUploadPath(area, fileName), { dotfiles: "deny" }, (error: any) => {
    if (error && !res.headersSent) res.status(404).json({ error: "File not found" });
  });
});

router.post("/purchase-requests", requireAuth, async (req, res) => {
  const org = orgId(req);
  const currentId = currentUserId(req);
  const requestedByUserId = Number(req.body.requestedByUserId || currentId);
  const userMap = await getUserMap(org);
  const userName = userMap.get(requestedByUserId) || "";
  if (!userName) {
    return res
      .status(400)
      .json({ error: "Please select a valid requested by user" });
  }

  const selectedItemId = Number(req.body.itemId || 0);
  const [selectedItem] = selectedItemId
    ? await db
      .select()
      .from(materialsTable)
      .where(eq(materialsTable.id, selectedItemId))
      .limit(1)
    : [null];
  if (selectedItemId && (!selectedItem || selectedItem.active === false)) {
    return res
      .status(400)
      .json({ error: "Selected inventory item was not found" });
  }
  const itemName = String(selectedItem?.name ?? req.body.itemName ?? "").trim();
  const quantity = Number(req.body.quantity ?? 0);
  const unit = String(selectedItem?.unit ?? req.body.unit ?? "").trim();
  const submittedLineItems = (
    Array.isArray(req.body.lineItems)
      ? req.body.lineItems
      : [{ itemName, quantity, unit, description: "" }]
  )
    .map((line: any) => ({
      itemId: line.itemId == null ? undefined : Number(line.itemId),
      itemName: String(line.itemName ?? line.item ?? "").trim(),
      description: String(line.description ?? "").trim(),
      quantity: Number(line.quantity ?? line.qty ?? 0),
      unit: String(line.unit ?? "").trim(),
    }))
    .filter((line: any) => line.itemName);
  const submittedVendorIds: string[] = Array.from(
    new Set<string>(
      (Array.isArray(req.body.vendorIds)
        ? req.body.vendorIds
        : [req.body.vendorId]
      )
        .map((id: unknown) => String(id ?? "").trim())
        .filter(Boolean),
    ),
  );
  const vendorRecordsForCreate = await db
    .select()
    .from(contactsTable)
    .where(contactRole("vendor"));
  const vendorById = new Map(
    vendorRecordsForCreate.map((vendor: any) => [String(vendor.id), vendor]),
  );
  const selectedVendors = submittedVendorIds
    .map((vendorId) => vendorById.get(vendorId))
    .filter(Boolean);
  if (
    selectedVendors.length === 0 ||
    selectedVendors.length !== submittedVendorIds.length
  ) {
    return res
      .status(400)
      .json({ error: "One or more selected vendors were not found" });
  }
  const selectedVendor = selectedVendors[0] as any;
  const vendorId = String(selectedVendor.id);
  const vendorName = String(selectedVendor.name);
  const priority = String(req.body.priority ?? "Normal").trim();
  const selectedDepartmentId = Number(req.body.departmentId || 0);
  const [selectedDepartment] = selectedDepartmentId
    ? await db
      .select()
      .from(departmentsTable)
      .where(
        and(
          eq(departmentsTable.id, selectedDepartmentId),
          eq(departmentsTable.organizationId, org),
          eq(departmentsTable.status, "Active"),
        ),
      )
      .limit(1)
    : [null];
  if (selectedDepartmentId && !selectedDepartment) {
    return res
      .status(400)
      .json({ error: "Please select an active department" });
  }
  const departmentId = selectedDepartment?.id ?? null;
  const department = selectedDepartment?.name ?? "";
  const requiredDate = String(req.body.requiredDate ?? "").trim();
  const initialStatus = String(req.body.status ?? "Submitted").trim();

  if (!itemName)
    return res.status(400).json({ error: FLEX_API_MESSAGES.itemNameRequired });

  const now = new Date();
  const formattedTime = now.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });
  const countRes = await db
    .select()
    .from(purchaseRequestsTable)
    .where(eq(purchaseRequestsTable.organizationId, org));
  const highestSequence = countRes.reduce((highest: number, request: any) => {
    const match = String(request.prNumber || "").match(/^PR-26-27-(\d+)$/);
    return match ? Math.max(highest, Number(match[1])) : highest;
  }, 0);
  const prNum = `PR-26-27-${String(highestSequence + 1).padStart(4, "0")}`;
  const versionStr = `${initialStatus} V1 - ${formattedTime}`;

  const [created] = await db
    .insert(purchaseRequestsTable)
    .values({
      organizationId: org,
      vendorId,
      vendorName,
      vendorIds: submittedVendorIds,
      prNumber: prNum,
      version: versionStr,
      itemName,
      lineItems: submittedLineItems,
      quantity,
      unit,
      priority,
      departmentId,
      department,
      status: initialStatus,
      requestedByUserId,
      requestedByName: userName,
      requiredDate,
      project: String(req.body.project ?? ""),
      attachmentName: String(req.body.attachmentName ?? ""),
      ...(await attachmentFields(req.body, "purchase-requests")),
      termsConditions: String(req.body.termsConditions ?? ""),
      notes: String(req.body.notes ?? ""),
    })
    .returning();

  for (const selectedVendorRecord of selectedVendors as any[]) {
    await db.insert(vendorAvailabilityTable).values({
      organizationId: org,
      purchaseRequestId: created.id,
      vendorId: String(selectedVendorRecord.id),
      status: "Pending",
      updatedAt: new Date(),
    });
  }

  await publishNotification({
    organizationId: org,
    actorId: currentId,
    permissionKey: "flex.purchase_requests.notification",
    eventType: `PURCHASE_REQUEST_${String(created.status || "CREATED")
      .toUpperCase()
      .replace(/\W+/g, "_")}`,
    eventKey: `purchase-request:${created.id}:created`,
    sourceModule: "flex",
    targetModule: "flex",
    submodule: "purchase_requests",
    title: "Purchase request created",
    message: `${created.prNumber || `Purchase request ${created.id}`} was created for ${created.vendorName || "the selected vendor"} with status ${created.status || "Submitted"}.`,
    sourceEntityType: "purchase_request",
    sourceEntityId: created.id,
    sourceReference: created.prNumber,
    navigationUrl: "/flex/purchase-requests",
    metadata: { status: created.status, vendorId: created.vendorId },
  });
  res.locals.notificationHandled = true;

  return res.status(201).json(created);
});

router.patch("/purchase-requests/:id", requireAuth, async (req, res) => {
  const org = orgId(req);
  const id = Number(req.params.id);
  const [pr] = await db
    .select()
    .from(purchaseRequestsTable)
    .where(
      and(
        eq(purchaseRequestsTable.id, id),
        eq(purchaseRequestsTable.organizationId, org),
      ),
    );

  if (!pr)
    return res
      .status(404)
      .json({ error: FLEX_API_MESSAGES.purchaseRequestNotFound });

  const updates: Record<string, unknown> = {};
  if (req.body.departmentId !== undefined) {
    const departmentId = Number(req.body.departmentId);
    const [department] = await db
      .select()
      .from(departmentsTable)
      .where(
        and(
          eq(departmentsTable.id, departmentId),
          eq(departmentsTable.organizationId, org),
          eq(departmentsTable.status, "Active"),
        ),
      )
      .limit(1);
    if (!department) {
      return res
        .status(400)
        .json({ error: "Please select an active department" });
    }
    updates.departmentId = department.id;
    updates.department = department.name;
  }
  for (const key of [
    "vendorId",
    "vendorName",
    "requestedByUserId",
    "requestedByName",
    "itemName",
    "quantity",
    "unit",
    "status",
    "priority",
    "notes",
    "approvalNotes",
    "requiredDate",
  ]) {
    if (req.body[key] !== undefined) updates[key] = req.body[key];
  }
  Object.assign(updates, await attachmentFields(req.body, "purchase-requests", pr));

  // Update version on edit or status change
  if (req.body.status && req.body.status !== pr.status) {
    const formattedTime = new Date().toLocaleTimeString("en-US", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    });
    updates["version"] = `${req.body.status} V1 - ${formattedTime}`;
  }

  const [updated] = await db
    .update(purchaseRequestsTable)
    .set(updates)
    .where(eq(purchaseRequestsTable.id, id))
    .returning();

  if (req.body.status !== undefined && updated) {
    const normalizedStatus = String(updated.status || req.body.status)
      .toUpperCase()
      .replace(/\W+/g, "_");
    await publishNotification({
      organizationId: org,
      actorId: currentUserId(req),
      permissionKey: "flex.purchase_requests.notification",
      eventType: `PURCHASE_REQUEST_${normalizedStatus}`,
      eventKey: `purchase-request:${updated.id}:status:${normalizedStatus}:${new Date(updated.updatedAt || Date.now()).toISOString()}`,
      sourceModule: "flex",
      targetModule: "flex",
      submodule: "purchase_requests",
      title: `Purchase request ${String(updated.status || req.body.status).toLowerCase()}`,
      message: `${updated.prNumber || `Purchase request ${updated.id}`} status changed to ${updated.status || req.body.status}.`,
      sourceEntityType: "purchase_request",
      sourceEntityId: updated.id,
      sourceReference: updated.prNumber,
      navigationUrl: "/flex/purchase-requests",
      metadata: { previousStatus: pr.status, status: updated.status },
    });
    res.locals.notificationHandled = true;
  }

  return res.json(updated);
});

router.post(
  "/purchase-requests/:id/convert-to-po",
  requireAuth,
  async (req, res) => {
    const org = orgId(req);
    const userId = currentUserId(req);
    const id = Number(req.params.id);

    const [pr] = await db
      .select()
      .from(purchaseRequestsTable)
      .where(
        and(
          eq(purchaseRequestsTable.id, id),
          eq(purchaseRequestsTable.organizationId, org),
        ),
      );

    if (!pr)
      return res
        .status(404)
        .json({ error: FLEX_API_MESSAGES.purchaseRequestNotFound });

    await db
      .update(purchaseRequestsTable)
      .set({ status: "Closed" })
      .where(eq(purchaseRequestsTable.id, id));

    const countRes = await db
      .select()
      .from(purchaseOrdersTable)
      .where(eq(purchaseOrdersTable.organizationId, org));
    const poNum = `PO-26-27-${String(countRes.length + 1).padStart(4, "0")}`;

    const [createdPo] = await db
      .insert(purchaseOrdersTable)
      .values({
        organizationId: org,
        poNumber: poNum,
        vendorId: pr.vendorId,
        vendorName: pr.vendorName,
        prReference: pr.prNumber,
        items: `${pr.itemName} (${pr.quantity} ${pr.unit})`,
        totalAmount: 0,
        status: "Issued",
        createdByUserId: userId,
      })
      .returning();

    await publishNotification({
      organizationId: org,
      actorId: userId,
      permissionKey: "flex.purchase_requests.notification",
      eventType: "PURCHASE_REQUEST_CONVERTED_TO_PO",
      eventKey: `purchase-request:${pr.id}:converted-to-po:${createdPo.id}`,
      sourceModule: "flex",
      targetModule: "flex",
      submodule: "purchase_requests",
      title: "Purchase request converted to PO",
      message: `${pr.prNumber || `Purchase request ${pr.id}`} was converted to ${createdPo.poNumber || `purchase order ${createdPo.id}`}.`,
      sourceEntityType: "purchase_request",
      sourceEntityId: pr.id,
      sourceReference: pr.prNumber,
      navigationUrl: "/flex/purchase-requests",
      metadata: {
        purchaseOrderId: createdPo.id,
        purchaseOrderNumber: createdPo.poNumber,
      },
    });
    res.locals.notificationHandled = true;

    return res.status(201).json({
      message: FLEX_API_MESSAGES.successfullyConvertedPrToPo,
      purchaseOrder: createdPo,
    });
  },
);

router.delete("/purchase-requests/:id", requireAuth, async (req, res) => {
  const org = orgId(req);
  const id = Number(req.params.id);
  await db
    .delete(purchaseRequestsTable)
    .where(
      and(
        eq(purchaseRequestsTable.id, id),
        eq(purchaseRequestsTable.organizationId, org),
      ),
    );
  return res.json({ success: true });
});

// -- Purchase Orders ----------------------------------------------------------
router.get("/purchase-orders", requireAuth, async (req, res) => {
  const org = orgId(req);
  const userMap = await getUserMap(org);
  const vendorContacts = await db
    .select()
    .from(contactsTable)
    .where(contactRole("vendor"));
  const vendorContactById = new Map(
    vendorContacts.map((vendor: any) => [String(vendor.id), vendor]),
  );

  const pos = await db
    .select()
    .from(purchaseOrdersTable)
    .where(eq(purchaseOrdersTable.organizationId, org))
    .orderBy(desc(purchaseOrdersTable.createdAt));

  return paginatedList(
    req,
    res,
    pos.map((po: any) => {
      const createdDateObj = new Date(po.createdAt);
      const formattedDate = createdDateObj.toLocaleDateString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric",
      });
      const vendorContact: any = vendorContactById.get(String(po.vendorId));
      const poNum = po.poNumber || `PO-26-27-${String(po.id).padStart(4, "0")}`;

      return {
        id: po.id,
        vendorId: po.vendorId,
        vendor: po.vendorName,
        contactPerson:
          po.contactPerson ||
          vendorContact?.company ||
          vendorContact?.name ||
          "",
        vendorGst: po.vendorGst || vendorContact?.gstin || "",
        vendorAddress: po.vendorAddress || vendorContact?.address || "",
        vendorPhone: po.vendorPhone || vendorContact?.phone || "",
        vendorWhatsapp:
          vendorContact?.whatsappNumber || vendorContact?.phone || "",
        placeOfSupply: po.placeOfSupply || vendorContact?.stateCode || "",
        poNumber: poNum,
        prReference: po.prReference,
        items: po.items,
        lineItems: Array.isArray(po.lineItems) ? po.lineItems : [],
        poDate: formattedDate,
        poDateValue: po.createdAt,
        deliveryDate: po.deliveryDate,
        subtotal: Number(po.subtotal),
        tax: Number(po.taxAmount || 0),
        cgstAmount: Number(po.taxAmount || 0) / 2,
        sgstAmount: Number(po.taxAmount || 0) / 2,
        grandTotal: Number(po.totalAmount || 0),
        paymentTerms: po.paymentTerms || "Net 30",
        shippingMethod: po.shippingMethod || "Road Transport",
        warehouse: po.warehouse,
        project: po.project,
        department: po.department,
        notes: po.notes || "",
        ...attachmentOut(po),
        termsConditions: po.termsConditions || "",
        sentAt: po.sentAt || null,
        status: po.status,
        createdBy: userMap.get(po.createdByUserId) || "",
      };
    }),
  );
});

router.post("/purchase-orders", requireAuth, async (req, res) => {
  const org = orgId(req);
  const userId = currentUserId(req);

  const vendorName = String(
    req.body.vendorName ?? req.body.vendor ?? "",
  ).trim();
  const vendorId = String(req.body.vendorId ?? "").trim();
  const prReference = String(req.body.prReference ?? "").trim();
  const selectedItemIds = Array.isArray(req.body.itemIds)
    ? req.body.itemIds.map(Number).filter(Boolean)
    : [];
  const selectedItems = selectedItemIds.length
    ? (await db.select().from(materialsTable)).filter((item: any) =>
      selectedItemIds.includes(Number(item.id)),
    )
    : [];
  const items = String(
    selectedItems.length
      ? selectedItems.map((item: any) => item.name).join(", ")
      : (req.body.items ?? ""),
  ).trim();
  const subtotal = Number(req.body.subtotal ?? 0);
  const taxAmount = Number(req.body.tax ?? req.body.taxAmount ?? 0);
  const totalAmount = Number(
    req.body.grandTotal ?? req.body.totalAmount ?? subtotal + taxAmount,
  );
  const deliveryDate = String(req.body.deliveryDate ?? "");
  const paymentTerms = String(req.body.paymentTerms ?? "Net 30").trim();
  const shippingMethod = String(
    req.body.shippingMethod ?? "Road Transport",
  ).trim();
  const warehouseId = Number(req.body.warehouseId || 0);
  const [selectedWarehouse] = warehouseId
    ? await db
      .select()
      .from(inventoryLocationsTable)
      .where(eq(inventoryLocationsTable.id, warehouseId))
      .limit(1)
    : [null];
  const warehouse = String(
    selectedWarehouse?.locationName ?? req.body.warehouse ?? "",
  ).trim();
  const project = String(req.body.project ?? "").trim();
  const department = String(req.body.department ?? "").trim();
  const status = String(req.body.status ?? "Issued").trim();
  const submittedLineItems = Array.isArray(req.body.lineItems)
    ? req.body.lineItems
    : [];

  if (!vendorId || !vendorName) {
    return res.status(400).json({ error: "Vendor is required" });
  }
  if (
    !submittedLineItems.length ||
    submittedLineItems.some(
      (line: any) => !String(line.description || "").trim(),
    )
  ) {
    return res
      .status(400)
      .json({ error: "At least one valid line item is required" });
  }
  if (
    ![subtotal, taxAmount, totalAmount].every(Number.isFinite) ||
    totalAmount <= 0
  ) {
    return res
      .status(400)
      .json({ error: "Purchase Order total must be greater than zero" });
  }
  if (!warehouse) {
    return res.status(400).json({ error: "Destination warehouse is required" });
  }

  const [creatingUser] = await db
    .select()
    .from(usersTable)
    .where(eq(usersTable.id, userId))
    .limit(1);

  const countRes = await db
    .select()
    .from(purchaseOrdersTable)
    .where(eq(purchaseOrdersTable.organizationId, org));
  const poNumber =
    req.body.poNumber ||
    `PO-26-27-${String(countRes.length + 1).padStart(4, "0")}`;

  const [created] = await db
    .insert(purchaseOrdersTable)
    .values({
      organizationId: org,
      vendorId,
      vendorName,
      contactPerson: String(req.body.contactPerson ?? ""),
      vendorGst: String(req.body.vendorGst ?? ""),
      vendorAddress: String(req.body.vendorAddress ?? ""),
      vendorPhone: String(req.body.vendorPhone ?? ""),
      placeOfSupply: String(req.body.placeOfSupply ?? ""),
      poNumber,
      prReference,
      items,
      lineItems: submittedLineItems,
      subtotal,
      taxAmount,
      totalAmount,
      poDate: String(req.body.poDate ?? ""),
      deliveryDate,
      paymentTerms,
      shippingMethod,
      warehouse,
      project,
      department,
      notes: String(req.body.notes ?? ""),
      attachmentName: String(req.body.attachmentName ?? ""),
      ...(await attachmentFields(req.body, "purchase-orders")),
      termsConditions: String(req.body.termsConditions ?? ""),
      status,
      createdByUserId: creatingUser ? userId : null,
    })
    .returning();

  await publishFlexRecordNotification(req, res, {
    permissionKey: "flex.purchase_orders.notification",
    eventPrefix: "PURCHASE_ORDER",
    titlePrefix: "Purchase order",
    navigationUrl: "/flex/purchase-orders",
    record: created,
    reference: created.poNumber || `Purchase order ${created.id}`,
    keySuffix: "created",
  });

  return res.status(201).json(created);
});

router.patch("/purchase-orders/:id", requireAuth, async (req, res) => {
  const org = orgId(req);
  const id = Number(req.params.id);

  const updates: Record<string, unknown> = {};
  for (const key of [
    "poNumber",
    "vendorId",
    "vendorName",
    "contactPerson",
    "vendorGst",
    "vendorAddress",
    "vendorPhone",
    "placeOfSupply",
    "prReference",
    "items",
    "lineItems",
    "subtotal",
    "taxAmount",
    "totalAmount",
    "poDate",
    "deliveryDate",
    "paymentTerms",
    "shippingMethod",
    "warehouse",
    "project",
    "department",
    "notes",
    "attachmentName",
    "termsConditions",
    "status",
  ]) {
    if (req.body[key] !== undefined) updates[key] = req.body[key];
  }
  Object.assign(updates, await attachmentFields(req.body, "purchase-orders", req.body.attachment !== undefined ? (await db.select().from(purchaseOrdersTable).where(and(eq(purchaseOrdersTable.id, id), eq(purchaseOrdersTable.organizationId, org))))[0] : undefined));

  if (updates.status === "Sent") updates.sentAt = new Date();

  const [updated] = await db
    .update(purchaseOrdersTable)
    .set(updates)
    .where(
      and(
        eq(purchaseOrdersTable.id, id),
        eq(purchaseOrdersTable.organizationId, org),
      ),
    )
    .returning();

  if (updates.status === "Sent" && updated) {
    await publishNotification({
      organizationId: org,
      actorId: currentUserId(req),
      permissionKey: "flex.purchase_orders.notification",
      eventType: "PURCHASE_ORDER_SENT",
      eventKey: `purchase-order:${updated.id}:sent`,
      sourceModule: "flex",
      targetModule: "flex",
      submodule: "purchase_orders",
      title: "Purchase order sent",
      message: `${updated.poNumber || `Purchase order ${updated.id}`} was sent to ${updated.vendorName || "the vendor"}.`,
      sourceEntityType: "purchase_order",
      sourceEntityId: updated.id,
      sourceReference: updated.poNumber,
      navigationUrl: "/flex/purchase-orders",
      metadata: { vendorId: updated.vendorId },
    });
    res.locals.notificationHandled = true;
  } else if (req.body.status !== undefined && updated) {
    await publishFlexRecordNotification(req, res, {
      permissionKey: "flex.purchase_orders.notification",
      eventPrefix: "PURCHASE_ORDER",
      titlePrefix: "Purchase order",
      navigationUrl: "/flex/purchase-orders",
      record: updated,
      reference: updated.poNumber || `Purchase order ${updated.id}`,
      keySuffix: `status:${eventAction(updated.status)}:${new Date(updated.updatedAt || Date.now()).toISOString()}`,
    });
  }

  return res.json(updated);
});

router.delete("/purchase-orders/:id", requireAuth, async (req, res) => {
  const org = orgId(req);
  const id = Number(req.params.id);
  await db
    .delete(purchaseOrdersTable)
    .where(
      and(
        eq(purchaseOrdersTable.id, id),
        eq(purchaseOrdersTable.organizationId, org),
      ),
    );
  return res.json({ success: true });
});

// -- Goods Receipts (GRN) -----------------------------------------------------
router.get("/goods-receipts", requireAuth, async (req, res) => {
  const org = orgId(req);
  const userMap = await getUserMap(org);
  const [grns, purchaseOrders] = await Promise.all([
    db
      .select()
      .from(goodsReceiptsTable)
      .where(eq(goodsReceiptsTable.organizationId, org))
      .orderBy(desc(goodsReceiptsTable.createdAt)),
    db
      .select()
      .from(purchaseOrdersTable)
      .where(eq(purchaseOrdersTable.organizationId, org)),
  ]);
  const completedPurchaseOrderIds = new Set(
    (purchaseOrders as any[])
      .filter((purchaseOrder) => purchaseOrder.status === "Completed")
      .map((purchaseOrder) => Number(purchaseOrder.id)),
  );
  return paginatedList(
    req,
    res,
    grns.map((g: any) => {
      const mappedPurchaseOrderIds =
        Array.isArray(g.purchaseOrderIds) && g.purchaseOrderIds.length
          ? g.purchaseOrderIds.map(Number).filter(Boolean)
          : g.purchaseOrderId
            ? [Number(g.purchaseOrderId)]
            : [];
      return {
        id: g.id,
        grnNumber: g.grnNumber,
        purchaseOrderId: g.purchaseOrderId,
        purchaseOrderIds:
          Array.isArray(g.purchaseOrderIds) && g.purchaseOrderIds.length
            ? g.purchaseOrderIds
            : g.purchaseOrderId
              ? [g.purchaseOrderId]
              : [],
        poReferences:
          Array.isArray(g.poReferences) && g.poReferences.length
            ? g.poReferences
            : g.poReference
              ? [g.poReference]
              : [],
        vendorIds:
          Array.isArray(g.vendorIds) && g.vendorIds.length
            ? g.vendorIds
            : g.vendorId
              ? [g.vendorId]
              : [],
        poReference: g.poReference,
        vendorId: g.vendorId || "",
        vendor: g.vendorName,
        itemsReceived: g.itemsReceived,
        lineItems: Array.isArray(g.lineItems) ? g.lineItems : [],
        receivedDate:
          g.receivedDate || new Date(g.createdAt).toISOString().slice(0, 10),
        inspectedByUserId: g.inspectedByUserId,
        inspectedBy:
          userMap.get(g.inspectedByUserId) || g.inspectedByName || "",
        notes: g.notes || "",
        ...attachmentOut(g),
        receivedQuantity:
          g.receivedQuantity != null
            ? Number(g.receivedQuantity)
            : (Array.isArray(g.lineItems) ? g.lineItems : []).reduce(
              (sum: number, line: any) => sum + Number(line.receivedQty || 0),
              0,
            ),
        totalAmount: (Array.isArray(g.lineItems) ? g.lineItems : []).reduce(
          (sum: number, line: any) =>
            sum +
            Number(
              line.lineTotal ??
              Number(line.receivedQty || 0) * Number(line.unitPrice || 0),
            ),
          0,
        ),
        orderedQuantity:
          g.orderedQuantity != null
            ? Number(g.orderedQuantity)
            : (Array.isArray(g.lineItems) ? g.lineItems : []).reduce(
              (sum: number, line: any) => sum + Number(line.orderedQty || 0),
              0,
            ),
        remainingQuantity:
          g.remainingQuantity != null
            ? Number(g.remainingQuantity)
            : (Array.isArray(g.lineItems) ? g.lineItems : []).reduce(
              (sum: number, line: any) =>
                sum +
                Math.max(
                  0,
                  Number(line.orderedQty || 0) -
                  Number(line.alreadyReceived || 0) -
                  Number(line.receivedQty || 0),
                ),
              0,
            ),
        status: mappedPurchaseOrderIds.some((purchaseOrderId: number) =>
          completedPurchaseOrderIds.has(purchaseOrderId),
        )
          ? "Complete"
          : g.status,
        createdAt: g.createdAt,
      };
    }),
  );
});

router.get("/goods-receipts/external/:reference", requireAuth, async (req, res) => {
  const org = orgId(req);
  const reference = String(req.params.reference || "").trim().toUpperCase();
  const receipts = await db
    .select({
      lineItems: goodsReceiptsTable.lineItems,
      status: goodsReceiptsTable.status,
    })
    .from(goodsReceiptsTable)
    .where(eq(goodsReceiptsTable.organizationId, org));
  const matchingLines = receipts.flatMap((receipt: any) =>
    (Array.isArray(receipt.lineItems) ? receipt.lineItems : []).filter(
      (line: any) =>
        String(line.externalReference || "").trim().toUpperCase() === reference,
    ),
  );
  if (!matchingLines.length) return res.json({ found: false });
  const orderedQuantity = Math.max(
    ...matchingLines.map((line: any) => Number(line.orderedQty || 0)),
  );
  const receivedQuantity = matchingLines.reduce(
    (sum: number, line: any) => sum + Number(line.receivedQty || 0),
    0,
  );
  const complete =
    receipts.some(
      (receipt: any) =>
        receipt.status === "Complete" &&
        (Array.isArray(receipt.lineItems) ? receipt.lineItems : []).some(
          (line: any) =>
            String(line.externalReference || "").trim().toUpperCase() === reference,
        ),
    ) ||
    matchingLines.some((line: any) => line.markComplete === true) ||
    receivedQuantity >= orderedQuantity;
  return res.json({
    found: true,
    externalVaultType: matchingLines[0].externalVaultType,
    orderedQuantity,
    receivedQuantity,
    remainingQuantity: complete
      ? 0
      : Math.max(0, orderedQuantity - receivedQuantity),
    complete,
  });
});

router.post("/goods-receipts", requireAuth, async (req, res) => {
  const org = orgId(req);
  const userId = currentUserId(req);
  const purchaseOrderIds = [
    ...new Set(
      (Array.isArray(req.body.purchaseOrderIds)
        ? req.body.purchaseOrderIds
        : [req.body.purchaseOrderId]
      )
        .map(Number)
        .filter(Boolean),
    ),
  ];
  const inspectedByUserId = Number(req.body.inspectedByUserId);
  const receivedDate = String(req.body.receivedDate || "").trim();
  const requestedLines = Array.isArray(req.body.lineItems)
    ? req.body.lineItems
    : [];
  const hasOnlyManualItems =
    requestedLines.length > 0 && requestedLines.every((line: any) => line.manualItem === true);
  if (!purchaseOrderIds.length && !hasOnlyManualItems)
    return res
      .status(400)
      .json({ error: "At least one Purchase Order is required" });
  if (!inspectedByUserId)
    return res.status(400).json({ error: "Received By is required" });
  if (!receivedDate)
    return res.status(400).json({ error: "Received Date is required" });
  if (!requestedLines.length)
    return res
      .status(400)
      .json({ error: "At least one line item is required" });

  const purchaseOrders: any[] = [];
  for (const purchaseOrderId of purchaseOrderIds) {
    const [po] = await db
      .select()
      .from(purchaseOrdersTable)
      .where(
        and(
          eq(purchaseOrdersTable.id, purchaseOrderId),
          eq(purchaseOrdersTable.organizationId, org),
        ),
      )
      .limit(1);
    if (!po)
      return res
        .status(404)
        .json({ error: "A selected Purchase Order was not found" });
    purchaseOrders.push(po);
  }
  const vendorIds = [
    ...new Set(
      (purchaseOrders.length
        ? purchaseOrders.map((po) => String(po.vendorId))
        : [String(req.body.vendorId || "")]
      ).filter(Boolean),
    ),
  ];
  if (!vendorIds.length)
    return res.status(400).json({ error: "Select a CRM vendor" });
  const vendorRecords: any[] = [];
  for (const id of vendorIds) {
    const numericId = Number(id);
    const [vendor] = Number.isFinite(numericId)
      ? await db
        .select()
        .from(contactsTable)
        .where(
          and(
            eq(contactsTable.id, numericId),
            contactRole("vendor"),
          ),
        )
        .limit(1)
      : [null];
    if (!vendor)
      return res
        .status(400)
        .json({ error: "A Purchase Order vendor is invalid" });
    vendorRecords.push(vendor);
  }
  const [inspector] = await db
    .select()
    .from(usersTable)
    .where(
      and(
        eq(usersTable.id, inspectedByUserId),
        eq(usersTable.organizationId, org),
      ),
    )
    .limit(1);
  if (!inspector)
    return res.status(400).json({ error: "Selected employee is invalid" });
  const activeWarehouses = await db
    .select()
    .from(inventoryLocationsTable)
    .where(eq(inventoryLocationsTable.isActive, true));
  const validWarehouses = new Set(
    activeWarehouses.map((warehouse: any) =>
      String(warehouse.locationName).trim().toLowerCase(),
    ),
  );

  const warehouseByName = new Map(
    activeWarehouses.map((warehouse: any) => [
      String(warehouse.locationName).trim().toLowerCase(),
      warehouse,
    ]),
  );

  const keyOf = (line: any) =>
    String(line.itemId || line.poLineId || line.id || line.description || "")
      .trim()
      .toLowerCase();
  const receiptLines: any[] = [];
  const priorManualReceipts = requestedLines.some((line: any) => line.externalReference)
    ? await db
      .select({
        lineItems: goodsReceiptsTable.lineItems,
        status: goodsReceiptsTable.status,
      })
      .from(goodsReceiptsTable)
      .where(eq(goodsReceiptsTable.organizationId, org))
      .then((rows: any[]) => rows.filter((row) => row.status !== "Cancelled"))
    : [];
  const priorByPo = new Map<number, Map<string, number>>();
  for (const po of purchaseOrders) {
    const orderedLines = Array.isArray(po.lineItems) ? po.lineItems : [];
    if (!orderedLines.length)
      return res
        .status(400)
        .json({ error: `${po.poNumber} has no receivable line items` });
    const prior = await db
      .select()
      .from(goodsReceiptsTable)
      .where(eq(goodsReceiptsTable.organizationId, org));
    const priorByItem = new Map<string, number>();
    // A deleted (reversed) receipt no longer counts as received.
    for (const receipt of (prior as any[]).filter((row) => row.status !== "Cancelled"))
      for (const line of Array.isArray(receipt.lineItems)
        ? receipt.lineItems.filter(
          (item: any) =>
            Number(item.purchaseOrderId || receipt.purchaseOrderId) ===
            Number(po.id),
        )
        : [])
        priorByItem.set(
          keyOf(line),
          (priorByItem.get(keyOf(line)) || 0) + Number(line.receivedQty || 0),
        );
    priorByPo.set(po.id, priorByItem);
  }

  for (const requested of requestedLines) {
    const isManualItem = requested.manualItem === true;
    const matchedPo = purchaseOrders.find(
      (order) => Number(order.id) === Number(requested.purchaseOrderId),
    );
    if (!matchedPo && !isManualItem)
      return res
        .status(400)
        .json({ error: "A received item has an invalid Purchase Order" });
    const po: any = matchedPo || {
      id: 0,
      poNumber: "MANUAL",
      warehouse: requested.warehouse,
      lineItems: [],
    };
    const ordered = isManualItem
      ? null
      : (Array.isArray(po.lineItems) ? po.lineItems : []).find(
        (line: any) => keyOf(line) === keyOf(requested),
      );
    if (!isManualItem && !ordered)
      return res
        .status(400)
        .json({ error: "A received item is not part of its Purchase Order" });
    const receivedQty = Number(requested.receivedQty || 0);
    const externalReference = String(requested.externalReference || "")
      .trim()
      .toUpperCase();
    const priorExternalLines = externalReference
      ? priorManualReceipts.flatMap((receipt: any) =>
        (Array.isArray(receipt.lineItems) ? receipt.lineItems : [])
          .filter(
            (line: any) =>
              String(line.externalReference || "").trim().toUpperCase() ===
              externalReference &&
              line.externalVaultType === requested.externalVaultType,
          )
          .map((line: any) => ({ ...line, receiptStatus: receipt.status })),
      )
      : [];
    const priorExternalReceived = priorExternalLines.reduce(
      (sum: number, line: any) => sum + Number(line.receivedQty || 0),
      0,
    );
    const priorExternalOrdered = priorExternalLines.length
      ? Math.max(
        ...priorExternalLines.map((line: any) => Number(line.orderedQty || 0)),
      )
      : 0;
    if (
      priorExternalLines.some(
        (line: any) =>
          line.markComplete === true || line.receiptStatus === "Complete",
      )
    )
      return res.status(400).json({ error: `${externalReference} is already complete` });
    const orderedQty = isManualItem
      ? priorExternalOrdered || Number(requested.orderedQty || receivedQty)
      : Number(ordered.qty ?? ordered.quantity ?? 0);
    const alreadyReceived = isManualItem
      ? priorExternalReceived
      : priorByPo.get(po.id)?.get(keyOf(requested)) || 0;
    const remaining = Math.max(0, orderedQty - alreadyReceived);
    if (!Number.isFinite(receivedQty) || receivedQty <= 0)
      return res
        .status(400)
        .json({ error: "Received quantity must be greater than zero" });
    if (receivedQty > remaining)
      return res.status(400).json({
        error: `Cannot receive ${receivedQty}. Only ${remaining} units remain for this purchase order item.`,
      });
    const warehouse = String(requested.warehouse || po.warehouse || "").trim();
    if (!warehouse || !validWarehouses.has(warehouse.toLowerCase()))
      return res
        .status(400)
        .json({ error: "Select a valid warehouse for every received item" });
    let materialId = Number(ordered?.itemId ?? requested.itemId);
    const externalVaultType = String(requested.externalVaultType || "");
    const isExternalVaultItem =
      isManualItem &&
      (externalVaultType === "spawn" ||
        externalVaultType === "casing_soil" ||
        externalVaultType === "grow_bag");
    if (!materialId && !isExternalVaultItem)
      return res
        .status(400)
        .json({ error: "A received line is not linked to an Inventory item" });
    let [material] = materialId
      ? await db
        .select()
        .from(materialsTable)
        .where(eq(materialsTable.id, materialId))
        .limit(1)
      : [];
    if (!material && isExternalVaultItem) {
      const specialName =
        externalVaultType === "spawn"
          ? "Spawn"
          : externalVaultType === "casing_soil"
            ? "Casing Soil"
            : "Grow Bag";
      const specialSku =
        externalVaultType === "spawn"
          ? "VLT-EXT-SPAWN"
          : externalVaultType === "casing_soil"
            ? "VLT-EXT-CASING-SOIL"
            : GROW_BAG_EXT_SKU;
      const specialUnit = externalVaultType === "grow_bag" ? "Nos" : "kg";
      [material] = await db
        .select()
        .from(materialsTable)
        .where(eq(materialsTable.sku, specialSku))
        .limit(1);
      if (!material && externalVaultType !== "grow_bag") {
        [material] = await db
          .select()
          .from(materialsTable)
          .where(eq(materialsTable.name, specialName))
          .limit(1);
      }
      if (!material) {
        [material] = await db
          .insert(materialsTable)
          .values({
            name: specialName,
            sku: specialSku,
            unit: specialUnit,
            itemType: "Raw Material",
            category: "raw_material",
            itemIdentifier: specialSku,
            qrPayload: `/product/${externalVaultType}`,
            criticalLevel: "0",
            buyPricePerUnit: "0",
            sellPricePerUnit: "0",
          })
          .returning();
      }
      materialId = material.id;
    }
    if (!material)
      return res
        .status(400)
        .json({ error: "A received Inventory item was not found" });
    // The receiving user may price the line differently from the PO (directly
    // or by entering the line amount, which derives the unit price). Fall back
    // to the PO rate only when no price was submitted.
    const submittedUnitPrice =
      requested.unitPrice === undefined ||
      requested.unitPrice === null ||
      requested.unitPrice === ""
        ? NaN
        : Number(requested.unitPrice);
    if (Number.isFinite(submittedUnitPrice) && submittedUnitPrice < 0)
      return res
        .status(400)
        .json({ error: "Unit price cannot be negative" });
    const unitPrice = Number.isFinite(submittedUnitPrice)
      ? submittedUnitPrice
      : Number(ordered?.rate ?? ordered?.price ?? 0);
    const cgstPct = Number(ordered?.cgstPct || 0),
      sgstPct = Number(ordered?.sgstPct || 0),
      igstPct = Number(ordered?.igstPct || 0);
    const taxPct = cgstPct + sgstPct + igstPct;
    const baseAmount = receivedQty * unitPrice;
    receiptLines.push({
      purchaseOrderId: po.id,
      poNumber: po.poNumber,
      poLineId: ordered?.id ?? requested.poLineId ?? null,
      itemId: materialId,
      description: String(ordered?.description || requested.description || material.name),
      orderedQty,
      alreadyReceived,
      receivedQty,
      unit: String(ordered?.unit || requested.unit || ""),
      unitPrice,
      warehouse,
      cgstPct,
      sgstPct,
      igstPct,
      taxPct,
      lineTotal: baseAmount + (baseAmount * taxPct) / 100,
      supplierLot: String(requested.externalReference || requested.supplierLot || ordered?.supplierLot || ""),
      manualItem: isManualItem,
      externalVaultType: requested.externalVaultType || null,
      externalReference: requested.externalReference || null,
      markComplete: requested.markComplete === true,
    });
  }

  const completionByPurchaseOrder = new Map<number, boolean>();
  let orderedQuantity = 0;
  let remainingQuantity = 0;
  for (const po of purchaseOrders) {
    const totals = new Map(priorByPo.get(po.id));
    for (const line of receiptLines.filter(
      (item) => item.purchaseOrderId === po.id,
    ))
      totals.set(
        keyOf(line),
        (totals.get(keyOf(line)) || 0) + line.receivedQty,
      );
    for (const line of po.lineItems) {
      const ordered = Number(line.qty ?? line.quantity ?? 0);
      orderedQuantity += ordered;
      remainingQuantity += Math.max(
        0,
        ordered - (totals.get(keyOf(line)) || 0),
      );
    }
    completionByPurchaseOrder.set(
      po.id,
      po.lineItems.every(
        (line: any) =>
          (totals.get(keyOf(line)) || 0) >=
          Number(line.qty ?? line.quantity ?? 0),
      ),
    );
  }
  const receiptStatus = purchaseOrders.length
    ? purchaseOrders.every((po) => completionByPurchaseOrder.get(po.id))
      ? "Complete"
      : "Partial"
    : receiptLines.every(
      (line) =>
        line.markComplete === true ||
        Number(line.alreadyReceived || 0) + Number(line.receivedQty || 0) >=
        Number(line.orderedQty || 0),
    )
      ? "Complete"
      : "Partial";

  const primaryPo = purchaseOrders[0];
  if (!purchaseOrders.length) {
    orderedQuantity = receiptLines.reduce(
      (sum, line) => sum + Number(line.orderedQty || 0),
      0,
    );
    remainingQuantity = receiptLines.reduce(
      (sum, line) =>
        sum +
        Math.max(
          0,
          line.markComplete === true
            ? 0
            : Number(line.orderedQty || 0) -
            Number(line.alreadyReceived || 0) -
            Number(line.receivedQty || 0),
        ),
      0,
    );
  }
  const manualReferences = receiptLines
    .map((line) => line.externalReference)
    .filter(Boolean);
  const poReferences = purchaseOrders.length
    ? purchaseOrders.map((po) => po.poNumber)
    : manualReferences.length
      ? manualReferences
      : ["MANUAL"];
  const values = {
    organizationId: org,
    purchaseOrderId: primaryPo?.id ?? null,
    purchaseOrderIds,
    poReference: poReferences.join(", "),
    poReferences,
    vendorId: vendorIds.join(", "),
    vendorIds,
    vendorName: [
      ...new Set(
        (purchaseOrders.length
          ? purchaseOrders.map((po) => po.vendorName)
          : vendorRecords.map((vendor) => vendor.name)
        ).filter(Boolean),
      ),
    ].join(", "),
    itemsReceived: receiptLines.map((line) => line.description).join(", "),
    lineItems: receiptLines,
    orderedQuantity,
    receivedQuantity: receiptLines.reduce(
      (sum, line) => sum + line.receivedQty,
      0,
    ),
    remainingQuantity,
    receivedDate,
    inspectedByUserId,
    inspectedByName: inspector.displayName || inspector.username || "",
    notes: String(req.body.notes || ""),
    attachmentName: String(req.body.attachmentName || ""),
    ...(await attachmentFields(req.body, "goods-receipts")),
    status: receiptStatus,
  };
  let created: any;
  for (let attempt = 0; attempt < 5 && !created; attempt += 1) {
    const existingGrns = await db
      .select()
      .from(goodsReceiptsTable)
      .where(eq(goodsReceiptsTable.organizationId, org));
    const highestSequence = existingGrns.reduce(
      (highest: number, receipt: any) => {
        const match = String(receipt.grnNumber || "").match(
          /^GRN-26-27-(\d+)$/,
        );
        return match ? Math.max(highest, Number(match[1])) : highest;
      },
      0,
    );
    const grnNumber = `GRN-26-27-${String(highestSequence + 1).padStart(4, "0")}`;
    try {
      [created] = await db
        .insert(goodsReceiptsTable)
        .values({ ...values, grnNumber })
        .returning();
    } catch (error: any) {
      if (error?.code !== 11000) throw error;
    }
  }
  if (!created)
    return res
      .status(409)
      .json({ error: "Could not generate a unique GRN number. Please retry." });

  const stockRollbacks: Array<{
    id: number;
    created: boolean;
    previousQuantity?: string;
  }> = [];
  const movementIds: number[] = [];
  const spawnVaultEntryIds: number[] = [];
  const casingVaultSourceIds: number[] = [];
  const casingTransactionIds: number[] = [];
  const growBagVaultSourceIds: number[] = [];
  const purchaseOrderRollbacks: Array<{ id: number; status: string }> = [];
  try {
    for (const line of receiptLines) {
      const warehouseRecord: any = warehouseByName.get(
        String(line.warehouse).trim().toLowerCase(),
      );
      const locationId = Number(warehouseRecord?.id);
      if (!locationId) throw new Error("Selected GRN warehouse was not found");

      const [existingStock] = await db
        .select()
        .from(inventoryTable)
        .where(
          and(
            eq(inventoryTable.materialId, Number(line.itemId)),
            eq(inventoryTable.locationId, locationId),
          ),
        )
        .limit(1);

      let inventoryStockId: number;
      if (existingStock) {
        inventoryStockId = existingStock.id;
        stockRollbacks.push({
          id: existingStock.id,
          created: false,
          previousQuantity: String(existingStock.quantityOnHand),
        });
        await db
          .update(inventoryTable)
          .set({
            quantityOnHand: String(
              Number(existingStock.quantityOnHand) + Number(line.receivedQty),
            ),
            lastUpdated: new Date(),
          })
          .where(eq(inventoryTable.id, existingStock.id));
      } else {
        const [newStock] = await db
          .insert(inventoryTable)
          .values({
            materialId: Number(line.itemId),
            locationId,
            quantityOnHand: String(line.receivedQty),
            costBasis: String(line.unitPrice || 0),
          })
          .returning();
        inventoryStockId = newStock.id;
        stockRollbacks.push({ id: newStock.id, created: true });
      }

      const [movement] = await db
        .insert(inventoryMovementsTable)
        .values({
          materialId: Number(line.itemId),
          fromLocationId: null,
          toLocationId: locationId,
          quantityKg: String(line.receivedQty),
          reason: "Inward",
          notes: `Goods Receipt ${created.grnNumber} (${line.poNumber})`,
          createdByUserId: userId,
        })
        .returning();
      movementIds.push(movement.id);

      const [material] = await db
        .select()
        .from(materialsTable)
        .where(eq(materialsTable.id, Number(line.itemId)))
        .limit(1);
      const [category] = material?.categoryId
        ? await db
          .select()
          .from(inventoryCategoriesTable)
          .where(eq(inventoryCategoriesTable.id, material.categoryId))
          .limit(1)
        : [];
      const isSpawn =
        line.externalVaultType === "spawn" ||
        String(category?.categoryCode || "").toUpperCase() === "SPAWN";
      if (isSpawn) {
        const postingKey = `grn:${created.id}:line:${line.poLineId || line.itemId}`;
        const [existingPosting] = await db
          .select()
          .from(spawnVaultTransactionsTable)
          .where(eq(spawnVaultTransactionsTable.transactionKey, postingKey))
          .limit(1);
        if (!existingPosting) {
          let [entry] = line.externalReference
            ? await db
              .select()
              .from(spawnEntriesTable)
              .where(eq(spawnEntriesTable.sourceReference, line.externalReference))
              .limit(1)
            : [];
          const existingSpawnEntry = Boolean(entry);
          if (entry) {
            const nextQuantity =
              Number(entry.quantityKg || 0) + Number(line.receivedQty || 0);
            [entry] = await db
              .update(spawnEntriesTable)
              .set({
                quantityKg: String(nextQuantity),
                producedQuantityKg: String(nextQuantity),
                sourceReferenceId: created.id,
                receivedAt: receivedDate,
              })
              .where(eq(spawnEntriesTable.id, entry.id))
              .returning();
          } else {
            [entry] = await db.insert(spawnEntriesTable).values({
              strainName: material.name,
              quantityKg: String(line.receivedQty),
              producedQuantityKg: String(line.receivedQty),
              source: created.vendorName,
              sourceType: "EXTERNAL",
              sourceReferenceType: "GOODS_RECEIPT",
              sourceReferenceId: created.id,
              sourceReference: line.externalReference || created.grnNumber,
              supplierName: created.vendorName,
              supplierLot: line.externalReference || line.supplierLot || null,
              purchaseReference: line.poNumber,
              receivedAt: receivedDate,
              status: "available",
              notes: `Received through ${created.grnNumber}`,
            }).returning();
          }
          if (!existingSpawnEntry) spawnVaultEntryIds.push(entry.id);
          await db.insert(spawnVaultTransactionsTable).values({
            transactionKey: postingKey,
            spawnEntryId: entry.id,
            transactionType: "PURCHASE_IN",
            quantityInKg: String(line.receivedQty),
            quantityOutKg: "0",
            balanceAfterKg: String(entry.quantityKg),
            referenceType: "GOODS_RECEIPT",
            referenceId: created.id,
            reference: created.grnNumber,
            recordedByUserId: userId,
          });
        }
      }
      if (line.externalVaultType === "casing_soil") {
        const externalReference = String(line.externalReference || "");
        const sourceKey = `external-grn:${externalReference.toLowerCase()}`;
        const [existingSource] = await db
          .select()
          .from(casingSoilInventorySourcesTable)
          .where(eq(casingSoilInventorySourcesTable.sourceKey, sourceKey))
          .limit(1);
        let source: any;
        if (existingSource) {
          [source] = await db
            .update(casingSoilInventorySourcesTable)
            .set({
              originalQuantityKg: String(
                Number(existingSource.originalQuantityKg || 0) +
                Number(line.receivedQty || 0),
              ),
              availableQuantityKg: String(
                Number(existingSource.availableQuantityKg || 0) +
                Number(line.receivedQty || 0),
              ),
              stockDate: receivedDate,
              origin: "external",
            })
            .where(eq(casingSoilInventorySourcesTable.id, existingSource.id))
            .returning();
        } else {
          [source] = await db.insert(casingSoilInventorySourcesTable).values({
            sourceKey,
            sourceType: "purchased",
            origin: "external",
            productionBatchId: null,
            reference: externalReference,
            materialId: Number(line.itemId),
            warehouseId: locationId,
            inventoryId: inventoryStockId,
            inventoryAdjustmentId: null,
            originalQuantityKg: String(line.receivedQty),
            consumedQuantityKg: "0",
            availableQuantityKg: String(line.receivedQty),
            stockDate: receivedDate,
            notes: `Received through ${created.grnNumber}`,
            status: "available",
            createdByUserId: userId,
          }).returning();
        }
        if (!existingSource) casingVaultSourceIds.push(source.id);
        const [transaction] = await db
          .insert(casingSoilTransactionsTable)
          .values({
            transactionType: "buy",
            quantityKg: String(line.receivedQty),
            counterparty: externalReference,
            transactionDate: receivedDate,
            notes: `Received through ${created.grnNumber}`,
            recordedByUserId: userId,
          })
          .returning();
        casingTransactionIds.push(transaction.id);
      }
      if (line.externalVaultType === "grow_bag") {
        const externalReference = String(line.externalReference || "");
        const sourceKey = growBagExternalSourceKey(externalReference);
        const receivedBags = Math.round(Number(line.receivedQty || 0));
        const [existingSource] = await db
          .select()
          .from(growBagInventorySourcesTable)
          .where(eq(growBagInventorySourcesTable.sourceKey, sourceKey))
          .limit(1);
        let source: any;
        if (existingSource) {
          const nextAvailable =
            Number(existingSource.availableBags || 0) + receivedBags;
          [source] = await db
            .update(growBagInventorySourcesTable)
            .set({
              originalBags:
                Number(existingSource.originalBags || 0) + receivedBags,
              availableBags: nextAvailable,
              stockDate: receivedDate,
              origin: "external",
              status: nextAvailable > 0 ? "available" : existingSource.status,
              inventoryId: inventoryStockId,
              warehouseId: locationId,
            })
            .where(eq(growBagInventorySourcesTable.id, existingSource.id))
            .returning();
        } else {
          [source] = await db
            .insert(growBagInventorySourcesTable)
            .values({
              sourceKey,
              sourceType: "purchased",
              origin: "external",
              annurBatchId: null,
              reference: externalReference,
              materialId: Number(line.itemId),
              warehouseId: locationId,
              inventoryId: inventoryStockId,
              inventoryAdjustmentId: null,
              originalBags: receivedBags,
              allocatedBags: 0,
              availableBags: receivedBags,
              reservedBags: 0,
              stockDate: receivedDate,
              notes: `Received through ${created.grnNumber}`,
              status: "available",
              createdByUserId: userId,
            })
            .returning();
          growBagVaultSourceIds.push(source.id);
        }
      }
    }

    for (const po of purchaseOrders) {
      const complete = completionByPurchaseOrder.get(po.id);
      if (complete) {
        purchaseOrderRollbacks.push({ id: po.id, status: po.status });
        await db
          .update(purchaseOrdersTable)
          .set({ status: "Completed" })
          .where(
            and(
              eq(purchaseOrdersTable.id, po.id),
              eq(purchaseOrdersTable.organizationId, org),
            ),
          );
      }
    }

    // A GRN status represents the state of its purchase order. Once a PO is
    // fully received, keep every receipt mapped to that PO in sync so an
    // earlier partial receipt is not left looking incomplete.
    const completedPurchaseOrderIds = new Set(
      purchaseOrders
        .filter((po) => completionByPurchaseOrder.get(po.id))
        .map((po) => Number(po.id)),
    );
    if (completedPurchaseOrderIds.size) {
      const relatedReceipts = await db
        .select()
        .from(goodsReceiptsTable)
        .where(eq(goodsReceiptsTable.organizationId, org));
      for (const receipt of relatedReceipts as any[]) {
        const receiptPurchaseOrderIds =
          Array.isArray(receipt.purchaseOrderIds) &&
            receipt.purchaseOrderIds.length
            ? receipt.purchaseOrderIds.map(Number).filter(Boolean)
            : receipt.purchaseOrderId
              ? [Number(receipt.purchaseOrderId)]
              : [];
        if (
          receiptPurchaseOrderIds.some((purchaseOrderId: number) =>
            completedPurchaseOrderIds.has(purchaseOrderId),
          ) &&
          receipt.status !== "Complete"
        ) {
          await db
            .update(goodsReceiptsTable)
            .set({ status: "Complete" })
            .where(
              and(
                eq(goodsReceiptsTable.id, receipt.id),
                eq(goodsReceiptsTable.organizationId, org),
              ),
            );
        }
      }
    }
    if (!purchaseOrders.length && receiptStatus === "Complete") {
      const completedExternalReferences = new Set(
        receiptLines
          .filter(
            (line) =>
              line.externalReference &&
              (line.markComplete === true ||
                Number(line.alreadyReceived || 0) + Number(line.receivedQty || 0) >=
                Number(line.orderedQty || 0)),
          )
          .map((line) => String(line.externalReference).toUpperCase()),
      );
      if (completedExternalReferences.size) {
        const relatedReceipts = await db
          .select({ id: goodsReceiptsTable.id, lineItems: goodsReceiptsTable.lineItems })
          .from(goodsReceiptsTable)
          .where(eq(goodsReceiptsTable.organizationId, org));
        for (const receipt of relatedReceipts as any[]) {
          const isRelated = (Array.isArray(receipt.lineItems) ? receipt.lineItems : []).some(
            (line: any) =>
              completedExternalReferences.has(
                String(line.externalReference || "").toUpperCase(),
              ),
          );
          if (isRelated)
            await db
              .update(goodsReceiptsTable)
              .set({ status: "Complete" })
              .where(eq(goodsReceiptsTable.id, receipt.id));
        }
      }
    }
  } catch (error) {
    for (const sourceId of [...growBagVaultSourceIds].reverse())
      await db
        .delete(growBagInventorySourcesTable)
        .where(eq(growBagInventorySourcesTable.id, sourceId));
    for (const transactionId of [...casingTransactionIds].reverse())
      await db
        .delete(casingSoilTransactionsTable)
        .where(eq(casingSoilTransactionsTable.id, transactionId));
    for (const sourceId of [...casingVaultSourceIds].reverse())
      await db
        .delete(casingSoilInventorySourcesTable)
        .where(eq(casingSoilInventorySourcesTable.id, sourceId));
    for (const spawnEntryId of [...spawnVaultEntryIds].reverse()) {
      const transactions = await db
        .select()
        .from(spawnVaultTransactionsTable)
        .where(eq(spawnVaultTransactionsTable.spawnEntryId, spawnEntryId));
      for (const transaction of transactions)
        await db
          .delete(spawnVaultTransactionsTable)
          .where(eq(spawnVaultTransactionsTable.id, transaction.id));
      await db
        .delete(spawnEntriesTable)
        .where(eq(spawnEntriesTable.id, spawnEntryId));
    }
    for (const rollback of [...purchaseOrderRollbacks].reverse())
      await db
        .update(purchaseOrdersTable)
        .set({ status: rollback.status })
        .where(eq(purchaseOrdersTable.id, rollback.id));
    for (const movementId of [...movementIds].reverse())
      await db
        .delete(inventoryMovementsTable)
        .where(eq(inventoryMovementsTable.id, movementId));
    for (const rollback of [...stockRollbacks].reverse()) {
      if (rollback.created)
        await db
          .delete(inventoryTable)
          .where(eq(inventoryTable.id, rollback.id));
      else
        await db
          .update(inventoryTable)
          .set({
            quantityOnHand: rollback.previousQuantity || "0",
            lastUpdated: new Date(),
          })
          .where(eq(inventoryTable.id, rollback.id));
    }
    await db
      .delete(goodsReceiptsTable)
      .where(eq(goodsReceiptsTable.id, created.id));
    throw error;
  }
  await publishFlexRecordNotification(req, res, {
    permissionKey: "flex.goods_receipts.notification",
    eventPrefix: "GOODS_RECEIPT",
    titlePrefix: "Goods receipt",
    navigationUrl: "/flex/goods-receipts",
    record: created,
    reference: created.grnNumber || `Goods receipt ${created.id}`,
    keySuffix: "created",
  });
  return res.status(201).json(created);
});
router.patch("/goods-receipts/:id", requireAuth, async (req, res) => {
  const org = orgId(req),
    id = Number(req.params.id);
  const updates: Record<string, unknown> = {};
  for (const key of ["receivedDate", "notes", "attachmentName", "status"])
    if (req.body[key] !== undefined) updates[key] = req.body[key];
  Object.assign(updates, await attachmentFields(req.body, "goods-receipts", req.body.attachment !== undefined ? (await db.select().from(goodsReceiptsTable).where(and(eq(goodsReceiptsTable.id, id), eq(goodsReceiptsTable.organizationId, org))))[0] : undefined));
  const [updated] = await db
    .update(goodsReceiptsTable)
    .set(updates)
    .where(
      and(
        eq(goodsReceiptsTable.id, id),
        eq(goodsReceiptsTable.organizationId, org),
      ),
    )
    .returning();
  if (!updated)
    return res.status(404).json({ error: "Goods Receipt not found" });
  if (String(req.body.status || "") === "Complete") {
    const mappedPurchaseOrderIds =
      Array.isArray(updated.purchaseOrderIds) && updated.purchaseOrderIds.length
        ? updated.purchaseOrderIds.map(Number).filter(Boolean)
        : updated.purchaseOrderId
          ? [Number(updated.purchaseOrderId)]
          : [];
    for (const purchaseOrderId of mappedPurchaseOrderIds) {
      await db
        .update(purchaseOrdersTable)
        .set({ status: "Completed" })
        .where(
          and(
            eq(purchaseOrdersTable.id, purchaseOrderId),
            eq(purchaseOrdersTable.organizationId, org),
          ),
        );
    }

    const relatedReceipts = await db
      .select()
      .from(goodsReceiptsTable)
      .where(eq(goodsReceiptsTable.organizationId, org));
    const mappedPurchaseOrderIdSet = new Set(mappedPurchaseOrderIds);
    for (const receipt of relatedReceipts as any[]) {
      const receiptPurchaseOrderIds =
        Array.isArray(receipt.purchaseOrderIds) &&
          receipt.purchaseOrderIds.length
          ? receipt.purchaseOrderIds.map(Number).filter(Boolean)
          : receipt.purchaseOrderId
            ? [Number(receipt.purchaseOrderId)]
            : [];
      if (
        receiptPurchaseOrderIds.some((purchaseOrderId: number) =>
          mappedPurchaseOrderIdSet.has(purchaseOrderId),
        ) &&
        receipt.status !== "Complete"
      ) {
        await db
          .update(goodsReceiptsTable)
          .set({ status: "Complete" })
          .where(
            and(
              eq(goodsReceiptsTable.id, receipt.id),
              eq(goodsReceiptsTable.organizationId, org),
            ),
          );
      }
    }
  }
  if (req.body.status !== undefined) {
    await publishFlexRecordNotification(req, res, {
      permissionKey: "flex.goods_receipts.notification",
      eventPrefix: "GOODS_RECEIPT",
      titlePrefix: "Goods receipt",
      navigationUrl: "/flex/goods-receipts",
      record: updated,
      reference: updated.grnNumber || `Goods receipt ${updated.id}`,
      keySuffix: `status:${eventAction(updated.status)}:${new Date(updated.updatedAt || Date.now()).toISOString()}`,
    });
  }
  return res.json(updated);
});

router.delete("/goods-receipts/:id", requireAuth, async (req, res) => {
  const org = orgId(req),
    id = Number(req.params.id);
  // A goods receipt adds stock the moment it is saved, so erasing it would
  // leave the stock behind: it is deleted by reversal with approval instead.
  const [receipt] = await db.select().from(goodsReceiptsTable)
    .where(and(eq(goodsReceiptsTable.id, id), eq(goodsReceiptsTable.organizationId, org))).limit(1);
  if (receipt && receipt.status !== "Cancelled")
    return res.status(409).json({ error: "Posted documents are deleted by reversal, which needs Delete Approve. Use the Delete button on the document." });
  await db
    .delete(goodsReceiptsTable)
    .where(
      and(
        eq(goodsReceiptsTable.id, id),
        eq(goodsReceiptsTable.organizationId, org),
      ),
    );
  return res.json({ success: true });
});

// -- Purchase Invoices / Accounts ---------------------------------------------
function calculatePurchaseInvoiceMatchStatus(
  invoiceAmount: number,
  poAmount: number,
  grnAmount: number,
) {
  const poMatch = poAmount > 0 && Math.abs(invoiceAmount - poAmount) < 1;
  const grnMatch = grnAmount > 0 && Math.abs(invoiceAmount - grnAmount) < 1;
  const isClose = (comparisonAmount: number) =>
    comparisonAmount > 0 &&
    Math.abs(invoiceAmount - comparisonAmount) /
    Math.max(invoiceAmount, comparisonAmount) <=
    0.05;
  if (poAmount > 0 && grnAmount > 0) {
    if (poMatch && grnMatch) return "3-Way Match";
    if (poMatch || grnMatch) return "2-Way Match";
    if (isClose(poAmount) || isClose(grnAmount)) return "Partial Match";
    return "Mismatch";
  }
  if ((poAmount > 0 && poMatch) || (grnAmount > 0 && grnMatch)) {
    return "2-Way Match";
  }
  if (isClose(poAmount) || isClose(grnAmount)) return "Partial Match";
  return "Mismatch";
}

function isPurchaseInvoiceApprovedForPayment(invoice: any) {
  return (
    Number(invoice?.amount || 0) > 0 &&
    isPurchaseInvoicePostable(invoice) &&
    Boolean(invoice?.isPostedToLedger)
  );
}

function isPurchaseInvoicePaymentEligible(invoice: any) {
  return (
    isPurchaseInvoiceApprovedForPayment(invoice) &&
    String(invoice?.status || "Unpaid")
      .trim()
      .toLowerCase() !== "paid"
  );
}


async function postPurchaseReturnDebitNoteJournal(org: number, entry: any, userId?: number) {
  if (!entry || Number(entry.amount || 0) <= 0) return null;
  if (entry.journalEntryId) return { id: entry.journalEntryId };
  const accounts = await ensureCanonicalAccounts(org);
  const payableAccount = accounts.find((account: any) => account.accountCode === "2100");
  const debitNoteAccount = accounts.find((account: any) => account.accountCode === "2200");
  if (!payableAccount || !debitNoteAccount)
    throw new Error("Accounts Payable and Debit Note accounts must be configured");
  const amount = money(entry.amount);
  const journal = await postJournal(
    org,
    {
      entryDate: entry.billDate,
      reference: `AUTO:FLEX:PURCHASE-RETURN:${entry.billNumber}:${entry.sourceId || entry.id}`,
      description: `Purchase return debit note ${entry.billNumber}`,
      sourceType: "Purchase Return Debit Note",
      sourceId: entry.sourceId || entry.id,
      lines: [
        { accountId: payableAccount.id, debit: amount, memo: entry.billNumber },
        { accountId: debitNoteAccount.id, credit: amount, memo: entry.billNumber },
      ],
    },
    userId,
  );
  await db.update(accountsPayableTable).set({ journalEntryId: journal.id }).where(eq(accountsPayableTable.id, entry.id));
  return journal;
}
const money = (value: unknown) => Math.round(Number(value || 0) * 100) / 100;

// A purchase-invoice bill names its invoice by sourceId. Bill/invoice numbers
// can repeat across vendors, so the number is only a fallback for legacy bills.
async function invoiceForPayableBill(org: number, bill: any, reference: string) {
  const byId = bill?.sourceType === "Purchase Invoice" && Number(bill?.sourceId);
  const [invoice] = await db
    .select()
    .from(purchaseInvoicesTable)
    .where(
      byId
        ? and(
          eq(purchaseInvoicesTable.organizationId, org),
          eq(purchaseInvoicesTable.id, Number(bill.sourceId)),
        )
        : and(
          eq(purchaseInvoicesTable.organizationId, org),
          eq(purchaseInvoicesTable.invoiceNumber, reference),
        ),
    )
    .limit(1);
  return invoice;
}

function paymentTargetsBill(payment: any, bill: any, reference: string, vendorName: string) {
  if (payment.payableId) return Number(payment.payableId) === Number(bill.id);
  return (
    payment.invoiceReference === reference &&
    String(payment.vendorName || "").trim().toLowerCase() ===
      String(vendorName || "").trim().toLowerCase()
  );
}

async function settleApprovedVendorPayment(
  org: number,
  paymentId: number,
  approverUserId: number,
  remarks: string,
) {
  const [payment] = await db
    .select()
    .from(vendorPaymentsTable)
    .where(
      and(
        eq(vendorPaymentsTable.organizationId, org),
        eq(vendorPaymentsTable.id, paymentId),
      ),
    )
    .limit(1);
  if (!payment) throw new Error("Vendor payment not found");
  if (payment.status === "Rejected")
    throw new Error("Rejected payment cannot be approved");
  if (payment.status === "Approved" && payment.journalEntryId) return payment;
  const approvedByUserIds = Array.isArray(payment.approvedByUserIds)
    ? payment.approvedByUserIds.map(Number)
    : [];
  if (approvedByUserIds.includes(approverUserId))
    throw new Error("This approver has already approved the payment");
  const nextApprovers = [...approvedByUserIds, approverUserId];
  const nextApprovalLevel = Number(payment.approvalLevel || 0) + 1;
  if (nextApprovalLevel < Number(payment.requiredApprovals || 1)) {
    const [progressed] = await db
      .update(vendorPaymentsTable)
      .set({
        approvalLevel: nextApprovalLevel,
        approvalRemarks: remarks,
        approvedByUserIds: nextApprovers,
      })
      .where(eq(vendorPaymentsTable.id, payment.id))
      .returning();
    return progressed;
  }

  const payableId = Number(payment.payableId || payment.accountsPayableId || 0);
  const [bill] = await db
    .select()
    .from(accountsPayableTable)
    .where(
      payableId
        ? and(
          eq(accountsPayableTable.organizationId, org),
          eq(accountsPayableTable.id, payableId),
        )
        : and(
          eq(accountsPayableTable.organizationId, org),
          eq(accountsPayableTable.billNumber, payment.invoiceReference),
        ),
    )
    .limit(1);
  if (!bill) throw new Error("Accounts Payable bill not found");
  const invoice = await invoiceForPayableBill(org, bill, payment.invoiceReference);
  if (
    payableId
      ? bill.approvalStatus !== "Approved" &&
        !(invoice && isPurchaseInvoicePaymentEligible(invoice))
      : invoice
        ? !isPurchaseInvoicePaymentEligible(invoice)
        : bill.sourceType !== "Manual" || bill.approvalStatus !== "Approved"
  )
    throw new Error("Only approved AP bills can be paid");
  const outstanding = money(
    Number(bill.amount || 0) -
    Number(bill.paidAmount || 0) -
    Number(bill.adjustedAmount || 0),
  );
  if (money(payment.amount) <= 0 || money(payment.amount) > outstanding + 0.005)
    throw new Error(
      `Payment cannot exceed the outstanding balance of INR${outstanding.toLocaleString("en-IN")}`,
    );

  const accounts = await ensureCanonicalAccounts(org);
  const payableAccount = accounts.find((account: any) => account.accountCode === "2100");
  const settlementAccount = accounts.find((account: any) =>
    Number(account.id) === Number(payment.settlementAccountId) && account.isActive !== false);
  if (!payableAccount || !settlementAccount)
    throw new Error("Accounts Payable and a valid active payment account must be configured");
  const amount = money(payment.amount);
  // Bank charges are their own pair of lines: Dr the Bank Charges ledger, Cr
  // the account they were paid from. The bill is settled by `amount` only.
  const charges = money((payment as any).bankCharges);
  const chargesAccountId = Number((payment as any).chargesAccountId || 0);
  const chargesPaidFromId = Number((payment as any).chargesPaidFromAccountId || settlementAccount.id);
  if (charges > 0 && !accounts.some((account: any) => Number(account.id) === chargesAccountId))
    throw new Error("The Bank Charges ledger for this payment is missing");
  if (charges > 0 && !accounts.some((account: any) => Number(account.id) === chargesPaidFromId && account.isActive !== false))
    throw new Error("Bank Charges Account: the account the charges were paid from is missing or inactive");
  const fees = money((payment as any).transactionFees);
  // TDS: the bill is settled by the full amount; only amount - TDS leaves the bank.
  const tds = money((payment as any).tdsAmount);
  const tdsAccountId = Number((payment as any).tdsAccountId || 0);
  if (tds > 0 && !accounts.some((account: any) => Number(account.id) === tdsAccountId && account.isActive !== false))
    throw new Error("TDS Account: the account chosen for the TDS is missing or inactive");
  const feeLines = transactionFeeLines(accounts, fees, settlementAccount.id).map((line) => ({ ...line, memo: `Transaction fees ${payment.paymentNumber}` }));
  const journal = await postJournal(
    org,
    {
      entryDate: payment.paymentDate,
      reference: `AUTO:FLEX:PAY:${payment.invoiceReference}:${payment.paymentNumber}`,
      description: `Vendor payment ${payment.paymentNumber}`,
      sourceType: "Vendor Payment",
      sourceId: payment.id,
      // amount is what settled the bill: the party ledger shows it, never the
      // TDS, bank charges or transaction fees lines.
      metadata: {
        amount, settlementAccountId: settlementAccount.id,
        ...(tds > 0 ? { tdsAmount: tds, tdsAccountId } : {}),
        ...(charges > 0 || fees > 0 ? { bankCharges: charges, chargesAccountId, chargesPaidFromAccountId: chargesPaidFromId, transactionFees: fees } : {}),
      },
      lines: [
        { accountId: payableAccount.id, debit: amount, memo: payment.paymentNumber },
        ...(tds > 0 ? [{ accountId: tdsAccountId, credit: tds, memo: `TDS ${payment.paymentNumber}` }] : []),
        { accountId: settlementAccount.id, credit: money(amount - tds), memo: payment.paymentNumber },
        ...(charges > 0
          ? [
            { accountId: chargesAccountId, debit: charges, memo: `Bank charges ${payment.paymentNumber}` },
            { accountId: chargesPaidFromId, credit: charges, memo: `Bank charges ${payment.paymentNumber}` },
          ]
          : []),
        ...feeLines,
      ],
    },
    approverUserId,
  );

  return db.transaction(async (tx) => {
    const paidAmount = money(Number(bill.paidAmount || 0) + amount);
    const covered = money(paidAmount + Number(bill.adjustedAmount || 0));
    const balance = money(Math.max(0, Number(bill.amount || 0) - covered));
    const overdue =
      balance > 0 &&
      String(bill.dueDate).slice(0, 10) < new Date().toISOString().slice(0, 10);
    const billStatus =
      balance <= 0
        ? "Paid"
        : overdue
          ? "Overdue"
          : paidAmount > 0
            ? "Partial"
            : "Pending";
    const invoiceStatus =
      balance <= 0
        ? "Paid"
        : paidAmount > 0
          ? "Partially Paid"
          : overdue
            ? "Overdue"
            : "Unpaid";
    await tx
      .update(accountsPayableTable)
      .set({ paidAmount, status: billStatus })
      .where(eq(accountsPayableTable.id, bill.id));
    if (invoice)
      await tx
        .update(purchaseInvoicesTable)
        .set({ status: invoiceStatus })
        .where(eq(purchaseInvoicesTable.id, invoice.id));
    const [updated] = await tx
      .update(vendorPaymentsTable)
      .set({
        status: "Approved",
        approvalLevel: payment.requiredApprovals,
        approvalRemarks: remarks,
        approvedByUserId: approverUserId,
        approvedByUserIds: nextApprovers,
        approvedAt: new Date(),
        journalEntryId: journal.id,
      })
      .where(eq(vendorPaymentsTable.id, payment.id))
      .returning();
    return updated;
  });
}

function calculatePurchaseReturnPosting(
  billAmount: number,
  paidAmount: number,
  previousAdjustment: number,
  returnAmount: number,
) {
  const amount = Math.max(0, Number(billAmount || 0));
  const paid = Math.min(amount, Math.max(0, Number(paidAmount || 0)));
  const adjustment = Math.min(
    Math.max(0, amount - paid),
    Math.max(0, Number(previousAdjustment || 0)),
  );
  const returned = Math.max(0, Number(returnAmount || 0));
  const fullyPaidByPayment = amount > 0 && paid >= amount - 0.005;

  if (fullyPaidByPayment) {
    return { debitNoteAmount: returned, adjustedAmount: adjustment };
  }

  const remainingPayable = Math.max(0, amount - paid - adjustment);
  return {
    debitNoteAmount: 0,
    adjustedAmount: adjustment + Math.min(returned, remainingPayable),
  };
}
router.get("/purchase-invoices", requireAuth, async (req, res) => {
  const org = orgId(req);
  const userMap = await getUserMap(org);
  const vendorMap = await getVendorMap();

  const invoices = await db
    .select()
    .from(purchaseInvoicesTable)
    .where(eq(purchaseInvoicesTable.organizationId, org))
    .orderBy(desc(purchaseInvoicesTable.createdAt));

  return paginatedList(
    req,
    res,
    invoices.map((inv: any) => ({
      id: inv.id,
      invoiceNumber: inv.invoiceNumber,
      vendorId:
        inv.vendorId ||
        vendorMap.get(String(inv.vendorName).toLowerCase()) ||
        "",
      vendor: inv.vendorName,
      vendorAddress: inv.vendorAddress || "",
      vendorPhone: inv.vendorPhone || "",
      poReference: inv.poReference,
      grnReference: inv.grnReference,
      purchaseOrderId: inv.purchaseOrderId,
      goodsReceiptId: inv.goodsReceiptId,
      amount: Number(inv.amount),
      taxableAmount: Number(inv.taxableAmount || 0),
      cgstPercent: Number(inv.cgstPercent || 0),
      sgstPercent: Number(inv.sgstPercent || 0),
      igstPercent: Number(inv.igstPercent || 0),
      cgstAmount: Number(inv.cgstAmount || 0),
      sgstAmount: Number(inv.sgstAmount || 0),
      igstAmount: Number(inv.igstAmount || 0),
      poAmount: Number(inv.poAmount || 0),
      grnAmount: Number(inv.grnAmount || 0),
      matchStatus: inv.matchStatus || "Mismatch",
      postingApproved: inv.postingApproved === true,
      markedCompleteAt: inv.markedCompleteAt || null,
      markedCompleteBy: userMap.get(inv.markedCompleteByUserId) || "",
      lineItems: Array.isArray(inv.lineItems) ? inv.lineItems : [],
      invoiceDate: inv.invoiceDate,
      paymentDueDays: Number(inv.paymentDueDays || 0),
      dueDate: inv.dueDate,
      status: inv.status,
      paymentStatus: inv.status,
      isPostedToLedger: Boolean(inv.isPostedToLedger),
      journalEntryId: inv.journalEntryId || null,
      documentPath: inv.documentPath || "",
      documentName: inv.documentName || inv.attachmentName || "",
      notes: inv.notes,
      ...attachmentOut(inv),
      createdBy: userMap.get(inv.createdByUserId) || "",
    })),
  );
});

// Purchase invoice numbers are the organisation's own document numbers
// (PI-0001), auto-suggested but editable, and unique across the org.
const normalizeInvoiceNumber = (value: unknown) =>
  String(value ?? "").trim().toLowerCase();

function nextPurchaseInvoiceNumber(invoices: any[]) {
  const highest = invoices.reduce((max: number, invoice: any) => {
    const match = String(invoice.invoiceNumber || "").trim().match(/^PI-(\d+)$/i);
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);
  return `PI-${String(highest + 1).padStart(4, "0")}`;
}

function invoiceNumberTaken(invoices: any[], invoiceNumber: string, exceptId?: number) {
  const wanted = normalizeInvoiceNumber(invoiceNumber);
  return invoices.some(
    (invoice: any) =>
      Number(invoice.id) !== Number(exceptId) &&
      normalizeInvoiceNumber(invoice.invoiceNumber) === wanted,
  );
}

router.get("/purchase-invoices/next-number", requireAuth, async (req, res) => {
  const invoices = await db
    .select()
    .from(purchaseInvoicesTable)
    .where(eq(purchaseInvoicesTable.organizationId, orgId(req)));
  return res.json({
    invoiceNumber: nextPurchaseInvoiceNumber(invoices as any[]),
  });
});

router.post("/purchase-invoices", requireAuth, async (req, res) => {
  const org = orgId(req);
  const userId = currentUserId(req);
  let invoiceNumber = String(req.body.invoiceNumber ?? "").trim();
  const vendorName = String(
    req.body.vendorName ?? req.body.vendor ?? "",
  ).trim();
  const amount = Number(req.body.amount ?? 0);
  const poReference = String(req.body.poReference ?? "").trim();
  const poReferences = poReference
    .split(",")
    .map((reference) => reference.trim())
    .filter(Boolean);
  const grnReference = String(req.body.grnReference ?? "").trim();
  const grnReferences = grnReference
    .split(",")
    .map((reference) => reference.trim())
    .filter(Boolean);

  if (!vendorName)
    return res
      .status(400)
      .json({ error: FLEX_API_MESSAGES.vendorNameRequired });
  if (!amount || amount <= 0)
    return res
      .status(400)
      .json({ error: FLEX_API_MESSAGES.amountMustBeGreaterThanZero });

  const existingInvoices = await db
    .select()
    .from(purchaseInvoicesTable)
    .where(eq(purchaseInvoicesTable.organizationId, org));
  if (!invoiceNumber)
    invoiceNumber = nextPurchaseInvoiceNumber(existingInvoices as any[]);
  if (invoiceNumberTaken(existingInvoices as any[], invoiceNumber)) {
    return res.status(409).json({
      error: `Invoice number "${invoiceNumber}" already exists. Use a different number.`,
    });
  }
  const conflictingGrns = grnReferences.filter((reference) =>
    (existingInvoices as any[]).some((invoice) =>
      String(invoice.grnReference || "")
        .split(",")
        .map((value) => value.trim())
        .includes(reference),
    ),
  );
  if (conflictingGrns.length) {
    return res.status(409).json({
      error: `Goods receipt already invoiced: ${conflictingGrns.join(", ")}`,
    });
  }

  const purchaseOrders = poReferences.length
    ? (
      await db
        .select()
        .from(purchaseOrdersTable)
        .where(eq(purchaseOrdersTable.organizationId, org))
    ).filter((order) => poReferences.includes(order.poNumber))
    : [];
  const purchaseOrder = purchaseOrders[0];
  const goodsReceipts = grnReferences.length
    ? (
      await db
        .select()
        .from(goodsReceiptsTable)
        .where(eq(goodsReceiptsTable.organizationId, org))
    ).filter((receipt) => grnReferences.includes(receipt.grnNumber))
    : [];
  const goodsReceipt = goodsReceipts[0];

  if (poReferences.length && purchaseOrders.length !== poReferences.length)
    return res
      .status(400)
      .json({ error: "Selected purchase order was not found" });
  if (grnReferences.length && goodsReceipts.length !== grnReferences.length)
    return res
      .status(400)
      .json({ error: "Selected goods receipt was not found" });

  const grnPurchaseOrderIds = goodsReceipts.flatMap((receipt) =>
    Array.isArray(receipt.purchaseOrderIds) && receipt.purchaseOrderIds.length
      ? receipt.purchaseOrderIds.map(Number)
      : receipt.purchaseOrderId
        ? [Number(receipt.purchaseOrderId)]
        : [],
  );
  if (
    purchaseOrder &&
    goodsReceipt &&
    !grnPurchaseOrderIds.includes(Number(purchaseOrder.id))
  ) {
    return res.status(400).json({
      error:
        "Selected goods receipt is not linked to the selected purchase order",
    });
  }
  const selectedVendorNames = [
    vendorName,
    ...purchaseOrders.map((order) => order.vendorName),
    ...goodsReceipts.map((receipt) => receipt.vendorName),
  ]
    .filter(Boolean)
    .map((name) => String(name).trim().toLowerCase());
  if (new Set(selectedVendorNames).size > 1) {
    return res.status(400).json({
      error: "Purchase order, goods receipt and invoice vendor must match",
    });
  }

  const linkedPurchaseOrder =
    purchaseOrder ||
    (goodsReceipt?.purchaseOrderId
      ? (
        await db
          .select()
          .from(purchaseOrdersTable)
          .where(
            and(
              eq(purchaseOrdersTable.organizationId, org),
              eq(purchaseOrdersTable.id, goodsReceipt.purchaseOrderId),
            ),
          )
          .limit(1)
      )[0]
      : undefined);
  // Only an explicitly selected PO participates in matching. A GRN-linked PO is
  // retained for traceability, but GRN-only invoices remain a 2-way comparison.
  const poAmount = purchaseOrders.reduce(
    (sum, order) => sum + Number(order.totalAmount || 0),
    0,
  );
  const grnAmount = goodsReceipts.reduce(
    (receiptsTotal, receipt) =>
      receiptsTotal +
      (Number((receipt as any).totalAmount || 0) ||
        (Array.isArray(receipt.lineItems) ? receipt.lineItems : []).reduce(
          (sum: number, line: any) => {
            const quantity = Number(
              line.acceptedQty ?? line.receivedQty ?? line.qty ?? 0,
            );
            const rate = Number(line.rate ?? line.unitPrice ?? line.price ?? 0);
            const taxPercent =
              Number(line.cgstPct ?? line.cgstPercent ?? 0) +
              Number(line.sgstPct ?? line.sgstPercent ?? 0) +
              Number(line.igstPct ?? line.igstPercent ?? 0);
            return (
              sum +
              Number(
                line.lineTotal ??
                line.total ??
                quantity * rate * (1 + taxPercent / 100),
              )
            );
          },
          0,
        )),
    0,
  );
  const matchStatus = calculatePurchaseInvoiceMatchStatus(
    amount,
    poAmount,
    grnAmount,
  );
  const submittedLineItems = Array.isArray(req.body.lineItems)
    ? req.body.lineItems
    : [];
  if (
    !submittedLineItems.length ||
    submittedLineItems.some(
      (line: any) =>
        !String(line.item || line.description || "").trim() ||
        !Number.isFinite(Number(line.qty ?? line.quantity)) ||
        Number(line.qty ?? line.quantity) <= 0 ||
        !Number.isFinite(Number(line.price ?? line.rate)) ||
        Number(line.price ?? line.rate) < 0 ||
        ["cgst", "sgst", "igst"].some((key) => {
          const percent = Number(
            line[`${key}Pct`] ?? line[`${key}Percent`] ?? 0,
          );
          return !Number.isFinite(percent) || percent < 0 || percent > 100;
        }),
    )
  ) {
    return res.status(400).json({
      error: "At least one valid invoice line item is required",
    });
  }
  const [creatingUser] = await db
    .select()
    .from(usersTable)
    .where(eq(usersTable.id, userId))
    .limit(1);
  const taxableAmount = submittedLineItems.reduce(
    (sum: number, line: any) =>
      sum +
      Number(line.qty ?? line.quantity ?? 0) *
      Number(line.price ?? line.rate ?? 0),
    0,
  );
  const taxAmount = (key: "cgst" | "sgst" | "igst") =>
    submittedLineItems.reduce((sum: number, line: any) => {
      const base =
        Number(line.qty ?? line.quantity ?? 0) *
        Number(line.price ?? line.rate ?? 0);
      return (
        sum +
        (base * Number(line[`${key}Pct`] ?? line[`${key}Percent`] ?? 0)) / 100
      );
    }, 0);
  const cgstAmount = taxAmount("cgst");
  const sgstAmount = taxAmount("sgst");
  const igstAmount = taxAmount("igst");
  const calculatedAmount = taxableAmount + cgstAmount + sgstAmount + igstAmount;
  if (Math.abs(amount - calculatedAmount) > 0.01) {
    return res.status(400).json({
      error: `Invoice total does not match the line items. Expected INR${calculatedAmount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}.`,
    });
  }
  const effectivePercent = (tax: number) =>
    taxableAmount > 0 ? (tax / taxableAmount) * 100 : 0;

  const [created] = await db
    .insert(purchaseInvoicesTable)
    .values({
      organizationId: org,
      invoiceNumber,
      vendorName,
      vendorAddress: String(req.body.vendorAddress ?? "").trim(),
      vendorPhone: String(req.body.vendorPhone ?? "").trim(),
      poReference,
      grnReference,
      purchaseOrderId: linkedPurchaseOrder?.id || null,
      goodsReceiptId: goodsReceipt?.id || null,
      vendorId: String(
        req.body.vendorId ??
        linkedPurchaseOrder?.vendorId ??
        goodsReceipt?.vendorId ??
        "",
      ),
      amount,
      taxableAmount,
      cgstPercent: effectivePercent(cgstAmount),
      sgstPercent: effectivePercent(sgstAmount),
      igstPercent: effectivePercent(igstAmount),
      cgstAmount,
      sgstAmount,
      igstAmount,
      poAmount,
      grnAmount,
      matchStatus,
      // A PO/GRN mismatch is informational: the invoice still posts.
      postingApproved: true,
      lineItems: submittedLineItems,
      invoiceDate: String(
        req.body.invoiceDate ?? new Date().toISOString().split("T")[0],
      ),
      paymentDueDays: Number(req.body.paymentDueDays ?? 30),
      dueDate: String(
        req.body.dueDate ??
        (() => {
          const due = new Date(req.body.invoiceDate ?? new Date());
          due.setDate(due.getDate() + Number(req.body.paymentDueDays ?? 30));
          return due.toISOString().split("T")[0];
        })(),
      ),
      status: String(req.body.status ?? "Unpaid"),
      notes: String(req.body.notes ?? ""),
      attachmentName: String(req.body.attachmentName ?? ""),
      ...(await attachmentFields(req.body, "purchase-invoices")),
      documentPath: String(req.body.documentPath ?? ""),
      documentName: String(
        req.body.documentName ?? req.body.attachmentName ?? "",
      ),
      createdByUserId: creatingUser ? userId : null,
    })
    .returning();
  let posted;
  try {
    posted = await postMatchedPurchaseInvoice(org, created.id, userId);
  } catch (error: any) {
    await db
      .delete(purchaseInvoicesTable)
      .where(
        and(
          eq(purchaseInvoicesTable.id, created.id),
          eq(purchaseInvoicesTable.organizationId, org),
        ),
      );
    return res.status(400).json({
      error:
        error?.message ||
        "The invoice could not be posted to Accounts Payable.",
    });
  }
  const notificationInvoice = posted || created;
  await publishFlexRecordNotification(req, res, {
    permissionKey: "flex.purchase_invoices.notification",
    eventPrefix: "PURCHASE_INVOICE",
    titlePrefix: "Purchase invoice",
    navigationUrl: "/flex/purchase-invoices",
    record: notificationInvoice,
    reference:
      notificationInvoice.invoiceNumber ||
      `Purchase invoice ${notificationInvoice.id}`,
    keySuffix: "created",
    additionalPermissionKeys: ["flex.purchase_invoices.view"],
  });
  if (posted) {
    const [payableBill] = await db
      .select()
      .from(accountsPayableTable)
      .where(
        and(
          eq(accountsPayableTable.organizationId, org),
          eq(accountsPayableTable.sourceType, "Purchase Invoice"),
          eq(accountsPayableTable.sourceId, Number(notificationInvoice.id)),
        ),
      )
      .limit(1);
    if (payableBill)
      await publishAccountsPayableEntryNotification(req, payableBill);
  }
  return res.status(201).json(notificationInvoice);
});

router.patch("/purchase-invoices/:id", requireAuth, async (req, res) => {
  const org = orgId(req);
  const id = Number(req.params.id);

  const [previous] = await db
    .select()
    .from(purchaseInvoicesTable)
    .where(
      and(
        eq(purchaseInvoicesTable.id, id),
        eq(purchaseInvoicesTable.organizationId, org),
      ),
    )
    .limit(1);
  if (!previous)
    return res.status(404).json({ error: "Purchase invoice not found" });
  if (
    previous.isPostedToLedger &&
    ["amount", "lineItems", "invoiceNumber", "vendorName"].some(
      (key) => req.body[key] !== undefined,
    )
  ) {
    return res.status(409).json({
      error: "Posted purchase invoice financial details cannot be changed",
    });
  }
  if (req.body.invoiceNumber !== undefined) {
    const nextNumber = String(req.body.invoiceNumber ?? "").trim();
    if (!nextNumber)
      return res
        .status(400)
        .json({ error: FLEX_API_MESSAGES.invoiceNumberRequired });
    const orgInvoices = await db
      .select()
      .from(purchaseInvoicesTable)
      .where(eq(purchaseInvoicesTable.organizationId, org));
    if (invoiceNumberTaken(orgInvoices as any[], nextNumber, id))
      return res.status(409).json({
        error: `Invoice number "${nextNumber}" already exists. Use a different number.`,
      });
    req.body.invoiceNumber = nextNumber;
  }

  const updates: Record<string, unknown> = {};
  for (const key of [
    "invoiceNumber",
    "vendorName",
    "poReference",
    "grnReference",
    "purchaseOrderId",
    "goodsReceiptId",
    "vendorId",
    "amount",
    "taxableAmount",
    "cgstPercent",
    "sgstPercent",
    "igstPercent",
    "cgstAmount",
    "sgstAmount",
    "igstAmount",
    "poAmount",
    "grnAmount",
    "matchStatus",
    "lineItems",
    "invoiceDate",
    "paymentDueDays",
    "dueDate",
    "status",
    "notes",
    "documentPath",
    "documentName",
    "attachmentName",
  ]) {
    if (req.body[key] !== undefined) updates[key] = req.body[key];
  }
  Object.assign(updates, await attachmentFields(req.body, "purchase-invoices", previous));

  const [updated] = await db
    .update(purchaseInvoicesTable)
    .set(updates)
    .where(
      and(
        eq(purchaseInvoicesTable.id, id),
        eq(purchaseInvoicesTable.organizationId, org),
      ),
    )
    .returning();

  const posted = await postMatchedPurchaseInvoice(
    org,
    updated.id,
    currentUserId(req),
  );
  const notificationInvoice = posted || updated;
  if (req.body.status !== undefined) {
    await publishFlexRecordNotification(req, res, {
      permissionKey: "flex.purchase_invoices.notification",
      eventPrefix: "PURCHASE_INVOICE",
      titlePrefix: "Purchase invoice",
      navigationUrl: "/flex/purchase-invoices",
      record: notificationInvoice,
      reference:
        notificationInvoice.invoiceNumber ||
        `Purchase invoice ${notificationInvoice.id}`,
      keySuffix: `status:${eventAction(notificationInvoice.status)}:${new Date(notificationInvoice.updatedAt || Date.now()).toISOString()}`,
      additionalPermissionKeys: ["flex.purchase_invoices.view"],
    });
  }
  return res.json(notificationInvoice);
});

// Override for invoices that do not match their PO/GRN and were created before
// mismatches stopped blocking posting: approve posting and post it now.
router.patch(
  "/purchase-invoices/:id/mark-complete",
  requireAuth,
  async (req, res) => {
    const org = orgId(req);
    const id = Number(req.params.id);
    const userId = currentUserId(req);
    const [invoice] = await db
      .select()
      .from(purchaseInvoicesTable)
      .where(
        and(
          eq(purchaseInvoicesTable.id, id),
          eq(purchaseInvoicesTable.organizationId, org),
        ),
      )
      .limit(1);
    if (!invoice)
      return res.status(404).json({ error: "Purchase invoice not found" });
    if (["Cancelled", "Rejected"].includes(String(invoice.status || "")))
      return res.status(409).json({
        error: `A ${String(invoice.status).toLowerCase()} invoice cannot be marked complete`,
      });
    if (!(Number(invoice.amount || 0) > 0))
      return res
        .status(400)
        .json({ error: "Invoice amount must be greater than zero" });
    if (invoice.postingApproved === true && invoice.isPostedToLedger)
      return res.json(invoice);

    const [updated] = await db
      .update(purchaseInvoicesTable)
      .set({
        postingApproved: true,
        markedCompleteAt: new Date(),
        markedCompleteByUserId: userId || null,
      })
      .where(
        and(
          eq(purchaseInvoicesTable.id, id),
          eq(purchaseInvoicesTable.organizationId, org),
        ),
      )
      .returning();
    let posted;
    try {
      posted = await postMatchedPurchaseInvoice(org, id, userId);
    } catch (error: any) {
      await db
        .update(purchaseInvoicesTable)
        .set({
          postingApproved: Boolean(invoice.postingApproved),
          markedCompleteAt: invoice.markedCompleteAt || null,
          markedCompleteByUserId: invoice.markedCompleteByUserId || null,
        })
        .where(
          and(
            eq(purchaseInvoicesTable.id, id),
            eq(purchaseInvoicesTable.organizationId, org),
          ),
        );
      return res.status(400).json({
        error:
          error?.message ||
          "The invoice could not be posted to Accounts Payable.",
      });
    }
    const [payableBill] = await db
      .select()
      .from(accountsPayableTable)
      .where(
        and(
          eq(accountsPayableTable.organizationId, org),
          eq(accountsPayableTable.sourceType, "Purchase Invoice"),
          eq(accountsPayableTable.sourceId, id),
        ),
      )
      .limit(1);
    if (payableBill)
      await publishAccountsPayableEntryNotification(req, payableBill);
    return res.json(posted || updated);
  },
);

router.get("/purchase-invoices/export", requireAuth, async (req, res) => {
  const org = orgId(req);
  const invoices = await db
    .select()
    .from(purchaseInvoicesTable)
    .where(eq(purchaseInvoicesTable.organizationId, org))
    .orderBy(desc(purchaseInvoicesTable.createdAt));
  const escape = (value: unknown) =>
    `"${String(value ?? "").replace(/"/g, '""')}"`;
  const rows = [
    [
      "Invoice Number",
      "Vendor",
      "Invoice Date",
      "Due Date",
      "PO Reference",
      "GRN Reference",
      "Taxable Amount",
      "CGST",
      "SGST",
      "IGST",
      "Invoice Amount",
      "Match Status",
      "Payment Status",
      "Posted To Ledger",
      "Journal Entry ID",
    ],
    ...invoices.map((invoice: any) => [
      invoice.invoiceNumber,
      invoice.vendorName,
      invoice.invoiceDate,
      invoice.dueDate,
      invoice.poReference,
      invoice.grnReference,
      invoice.taxableAmount,
      invoice.cgstAmount,
      invoice.sgstAmount,
      invoice.igstAmount,
      invoice.amount,
      invoice.matchStatus,
      invoice.status,
      invoice.isPostedToLedger ? "Yes" : "No",
      invoice.journalEntryId || "",
    ]),
  ];
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="purchase-invoices-${new Date().toISOString().slice(0, 10)}.csv"`,
  );
  return res.send(rows.map((row) => row.map(escape).join(",")).join("\n"));
});

router.delete("/purchase-invoices/:id", requireAuth, async (req, res) => {
  const org = orgId(req);
  const id = Number(req.params.id);
  const [invoice] = await db
    .select()
    .from(purchaseInvoicesTable)
    .where(
      and(
        eq(purchaseInvoicesTable.id, id),
        eq(purchaseInvoicesTable.organizationId, org),
      ),
    )
    .limit(1);
  if (!invoice)
    return res.status(404).json({ error: "Purchase invoice not found" });
  if (invoice.isPostedToLedger)
    return res
      .status(409)
      .json({ error: "Posted purchase invoices cannot be deleted" });
  await db
    .delete(purchaseInvoicesTable)
    .where(
      and(
        eq(purchaseInvoicesTable.id, id),
        eq(purchaseInvoicesTable.organizationId, org),
      ),
    );
  return res.json({ success: true });
});

// -- Vendor Payments ----------------------------------------------------------
router.get(
  "/vendor-payments/outstanding-bills",
  requireAuth,
  async (req, res) => {
    const org = orgId(req);
    const vendorMap = await getVendorMap();
    const [invoices, existingBills, payments] = await Promise.all([
      db
        .select()
        .from(purchaseInvoicesTable)
        .where(eq(purchaseInvoicesTable.organizationId, org)),
      db
        .select()
        .from(accountsPayableTable)
        .where(eq(accountsPayableTable.organizationId, org)),
      db
        .select()
        .from(vendorPaymentsTable)
        .where(eq(vendorPaymentsTable.organizationId, org)),
    ]);
    // Match bills to invoices by sourceId: older invoice numbers were not
    // unique across vendors (two vendors can both have invoice "001").
    const billedInvoiceIds = new Set(
      existingBills
        .filter((bill: any) => bill.sourceType === "Purchase Invoice" && bill.sourceId)
        .map((bill: any) => Number(bill.sourceId)),
    );
    for (const invoice of invoices as any[]) {
      if (
        !isPurchaseInvoicePaymentEligible(invoice) ||
        billedInvoiceIds.has(Number(invoice.id)) ||
        Number(invoice.amount || 0) <= 0
      )
        continue;
      await db.insert(accountsPayableTable).values({
        organizationId: org,
        vendorName: invoice.vendorName,
        billNumber: invoice.invoiceNumber,
        billDate: invoice.invoiceDate,
        dueDate: invoice.dueDate || invoice.invoiceDate,
        amount: Number(invoice.amount),
        paidAmount: invoice.status === "Paid" ? Number(invoice.amount) : 0,
        adjustedAmount: 0,
        status: invoice.status === "Paid" ? "Paid" : "Pending",
        entryType: "Bill",
        notes: `From invoice ${invoice.invoiceNumber}`,
        sourceType: "Purchase Invoice",
        sourceId: invoice.id,
      });
    }
    const bills = await db
      .select()
      .from(accountsPayableTable)
      .where(eq(accountsPayableTable.organizationId, org));
    // Completed payments per bill: by payableId when the payment recorded it,
    // otherwise (legacy) by vendor + invoice number, since numbers can repeat
    // across vendors.
    const completedByPayable = new Map<number, number>();
    const completedByVendorReference = new Map<string, number>();
    for (const payment of payments as any[]) {
      if (
        !["completed", "approved"].includes(
          String(payment.status).toLowerCase(),
        )
      )
        continue;
      const value = Number(payment.amount || 0);
      if (Number(payment.payableId)) {
        const id = Number(payment.payableId);
        completedByPayable.set(id, (completedByPayable.get(id) || 0) + value);
        continue;
      }
      const reference = String(payment.invoiceReference || "")
        .trim()
        .toLowerCase();
      if (!reference) continue;
      const key = `${String(payment.vendorName || "").trim().toLowerCase()}|${reference}`;
      completedByVendorReference.set(
        key,
        (completedByVendorReference.get(key) || 0) + value,
      );
    }
    const completedPaymentsFor = (bill: any, invoice: any) =>
      (completedByPayable.get(Number(bill.id)) || 0) +
      (completedByVendorReference.get(
        `${String(invoice?.vendorName || "").trim().toLowerCase()}|${String(invoice?.invoiceNumber || "").trim().toLowerCase()}`,
      ) || 0);
    const invoiceById = new Map(
      (invoices as any[]).map((invoice) => [Number(invoice.id), invoice]),
    );
    for (const bill of bills as any[]) {
      if (bill.sourceType !== "Purchase Invoice") continue;
      const invoice = invoiceById.get(Number(bill.sourceId)) as any;
      if (!invoice) continue;
      const amount = Number(bill.amount || 0);
      const paidAmount = Math.min(
        amount,
        Math.max(
          Number(bill.paidAmount || 0),
          completedPaymentsFor(bill, invoice),
        ),
      );
      const adjustedAmount = Number(bill.adjustedAmount || 0);
      const covered = paidAmount + adjustedAmount;
      const invoiceStatus =
        covered >= amount - 0.005
          ? "Paid"
          : covered > 0
            ? "Partially Paid"
            : "Unpaid";
      const overdue =
        covered < amount - 0.005 &&
        String(bill.dueDate).slice(0, 10) <
        new Date().toISOString().slice(0, 10);
      const billStatus =
        covered >= amount - 0.005
          ? "Paid"
          : overdue
            ? "Overdue"
            : covered > 0
              ? "Partial"
              : "Pending";
      if (
        paidAmount !== Number(bill.paidAmount || 0) ||
        billStatus !== bill.status
      ) {
        await db
          .update(accountsPayableTable)
          .set({
            paidAmount,
            status: billStatus,
          })
          .where(eq(accountsPayableTable.id, bill.id));
        bill.paidAmount = paidAmount;
        bill.status = billStatus;
      }
      if (invoice.status !== invoiceStatus) {
        await db
          .update(purchaseInvoicesTable)
          .set({ status: invoiceStatus })
          .where(eq(purchaseInvoicesTable.id, invoice.id));
        invoice.status = invoiceStatus;
      }
    }
    const eligibleInvoiceIds = new Set(
      (invoices as any[])
        .filter(isPurchaseInvoiceApprovedForPayment)
        .map((invoice) => Number(invoice.id)),
    );
    return res.json(
      (bills as any[])
        .filter(
          (bill) =>
            bill.entryType !== "Debit Note" &&
            bill.sourceType === "Purchase Invoice" &&
            eligibleInvoiceIds.has(Number(bill.sourceId)),
        )
        .map((bill) => {
          const invoice = invoiceById.get(Number(bill.sourceId)) as any;
          const amount = Number(bill.amount || 0);
          const paidAmount = Math.min(
            amount,
            Math.max(
              Number(bill.paidAmount || 0),
              completedPaymentsFor(bill, invoice),
            ),
          );
          const adjustedAmount = Number(bill.adjustedAmount || 0);
          return {
            ...bill,
            vendorId:
              vendorMap.get(String(bill.vendorName).toLowerCase()) || "",
            amount,
            paidAmount,
            adjustedAmount,
            outstanding: Math.max(0, amount - paidAmount - adjustedAmount),
            poReference: invoice?.poReference || "",
            grnReference: invoice?.grnReference || "",
            invoiceDate: invoice?.invoiceDate || bill.billDate,
            dueDate: invoice?.dueDate || bill.dueDate,
            paymentStatus: invoice?.status || bill.status,
            matchStatus: invoice?.matchStatus || "",
          };
        }),
    );
  },
);

router.get("/vendor-payments", requireAuth, async (req, res) => {
  const org = orgId(req);
  const userMap = await getUserMap(org);
  const vendorMap = await getVendorMap();

  const payments = await db
    .select()
    .from(vendorPaymentsTable)
    .where(eq(vendorPaymentsTable.organizationId, org))
    .orderBy(desc(vendorPaymentsTable.createdAt));

  return paginatedList(
    req,
    res,
    payments.map((p: any) => ({
      id: p.id,
      paymentNumber: p.paymentNumber,
      vendorId: vendorMap.get(String(p.vendorName).toLowerCase()) || "",
      vendor: p.vendorName,
      invoiceReference: p.invoiceReference,
      amount: Number(p.amount),
      paymentMode: p.paymentMode,
      bankAccount: p.bankAccount || "",
      transactionReference: p.transactionReference || "",
      notes: p.notes || "",
      ...attachmentOut(p),
      paymentDate: p.paymentDate,
      status: p.status,
      requiredApprovals: Number(p.requiredApprovals || 1),
      approvalLevel: Number(p.approvalLevel || 0),
      approvalRemarks: p.approvalRemarks || "",
      journalEntryId: p.journalEntryId || null,
      createdBy: userMap.get(p.createdByUserId) || "",
    })),
  );
});

// Accounts the Record Payment dialog offers (payment account and the account
// bank charges are paid from).
router.get("/vendor-payments/accounts", requireAuth, async (req, res) => {
  const accounts = await ensureCanonicalAccounts(orgId(req));
  res.json((accounts as any[]).filter((account) => account.isActive !== false).map((account) => ({
    id: account.id, accountCode: account.accountCode, accountName: account.accountName, accountType: account.accountType,
    isActive: account.isActive, isBankCash: account.isBankCash === true, systemRole: account.systemRole || "",
  })));
});
router.post("/vendor-payments", requireAuth, async (req, res) => {
  const org = orgId(req),
    userId = currentUserId(req);
  const existingPayments = await db
    .select()
    .from(vendorPaymentsTable)
    .where(eq(vendorPaymentsTable.organizationId, org));
  const paymentNumber = String(
    req.body.paymentNumber ??
    `PAY-${String(existingPayments.length + 1).padStart(6, "0")}`,
  ).trim();
  const vendorName = String(
    req.body.vendorName ?? req.body.vendor ?? "",
  ).trim();
  const invoiceReference = String(req.body.invoiceReference ?? "").trim();
  const payableId = Number(req.body.payableId || req.body.accountsPayableId || 0);
  const amount = Number(req.body.amount ?? 0);
  const settlementAccountId = Number(req.body.settlementAccountId || 0);
  if (!paymentNumber)
    return res
      .status(400)
      .json({ error: FLEX_API_MESSAGES.paymentNumberRequired });
  if (!vendorName)
    return res
      .status(400)
      .json({ error: FLEX_API_MESSAGES.vendorNameRequired });
  if (!invoiceReference)
    return res.status(400).json({ error: "Outstanding bill is required" });
  const paymentAccounts = await ensureCanonicalAccounts(org);
  if (!paymentAccounts.some((account: any) =>
    Number(account.id) === settlementAccountId && account.isActive !== false))
    return res.status(400).json({ error: "Choose a valid active Chart of Accounts account" });
  // Bank charges: posted to the Bank Charges ledger, paid from the account the
  // user chose (the settlement account when none is given).
  let bankCharges = 0, transactionFees = 0, tdsAmount = 0, tdsAccount: any = null, charge: ReturnType<typeof bankChargeAccounts>;
  try {
    // TDS goes to the account the user chose (no default).
    tdsAmount = paymentMoney(req.body.tdsAmount, "TDS", true);
    if (tdsAmount > money(amount)) throw new Error("TDS cannot exceed the payment amount");
    tdsAccount = chosenAccount(paymentAccounts, req.body.tdsAccountId, "TDS Account", tdsAmount);
    if (tdsAccount && Number(tdsAccount.id) === settlementAccountId) throw new Error("TDS Account must differ from the payment account");
    bankCharges = paymentMoney(req.body.bankCharges, "Bank Charges", true);
    charge = bankChargeAccounts(paymentAccounts, req.body.chargesPaidFromAccountId, settlementAccountId, bankCharges);
    // Transaction fees: paid from the settlement account (checked here, posted on approval).
    transactionFees = paymentMoney(req.body.transactionFees, "Transaction Fees", true);
    transactionFeeLines(paymentAccounts, transactionFees, settlementAccountId);
  } catch (error: any) {
    return res.status(400).json({ error: error.message });
  }
  const billFilter = payableId
    ? and(
      eq(accountsPayableTable.organizationId, org),
      eq(accountsPayableTable.id, payableId),
    )
    : and(
      eq(accountsPayableTable.organizationId, org),
      eq(accountsPayableTable.billNumber, invoiceReference),
    );
  const [bill] = await db
    .select()
    .from(accountsPayableTable)
    .where(billFilter)
    .limit(1);
  if (!bill)
    return res.status(404).json({ error: "Outstanding bill not found" });
  const invoice = await invoiceForPayableBill(org, bill, invoiceReference);
  if (
    payableId
      ? bill.approvalStatus !== "Approved" &&
        !(invoice && isPurchaseInvoicePaymentEligible(invoice))
      : invoice
        ? !isPurchaseInvoicePaymentEligible(invoice)
        : bill.sourceType !== "Manual" || bill.approvalStatus !== "Approved"
  )
    return res
      .status(400)
      .json({ error: "Only approved AP bills can be paid" });
  if (
    vendorName.toLowerCase() !==
    String(invoice?.vendorName || bill.vendorName).toLowerCase()
  )
    return res
      .status(400)
      .json({ error: "Payment vendor must match the bill vendor" });
  const outstanding = Math.max(
    0,
    Number(bill.amount || 0) -
    Number(bill.paidAmount || 0) -
    Number(bill.adjustedAmount || 0),
  );
  const pendingAmount = req.body.recordImmediately === true
    ? 0
    : (existingPayments as any[])
      .filter(
        (payment) =>
          paymentTargetsBill(payment, bill, invoiceReference, vendorName) &&
          payment.status === "Pending Approval",
      )
      .reduce((sum, payment) => sum + Number(payment.amount || 0), 0);
  const availableToRequest = money(Math.max(0, outstanding - pendingAmount));
  if (!Number.isFinite(amount) || amount <= 0 || money(amount) > availableToRequest + 0.005)
    return res
      .status(400)
      .json({
        error: `Payment must be greater than zero and cannot exceed INR${availableToRequest.toLocaleString("en-IN")}`,
      });
  const paymentDate = String(
    req.body.paymentDate ?? new Date().toISOString().split("T")[0],
  );
  if (paymentDate < String(invoice?.invoiceDate || bill.billDate).slice(0, 10))
    return res
      .status(400)
      .json({ error: "Payment date cannot be earlier than the bill date" });
  const transactionReference = String(
    req.body.transactionReference ?? "",
  ).trim();
  if (
    transactionReference &&
    (existingPayments as any[]).some(
      (payment) =>
        String(payment.transactionReference || "")
          .trim()
          .toLowerCase() === transactionReference.toLowerCase(),
    )
  )
    return res
      .status(409)
      .json({ error: "Transaction reference already exists" });
  if (
    (existingPayments as any[]).some(
      (payment) =>
        paymentTargetsBill(payment, bill, invoiceReference, vendorName) &&
        Number(payment.amount) === amount &&
        payment.paymentDate === paymentDate &&
        payment.status === "Pending Approval",
    )
  )
    return res
      .status(409)
      .json({ error: "Duplicate payment request detected" });
  const requiredApprovals = req.body.recordImmediately === true
    ? 1
    : Math.max(1, Number(process.env.FLEX_VENDOR_PAYMENT_REQUIRED_APPROVALS ?? 1));
  const [created] = await db
    .insert(vendorPaymentsTable)
    .values({
      organizationId: org,
      paymentNumber,
      vendorName,
      invoiceReference,
      payableId: Number(bill.id),
      amount,
      settlementAccountId,
      bankCharges: String(bankCharges),
      chargesAccountId: charge.expense ? Number(charge.expense.id) : null,
      chargesPaidFromAccountId: charge.paidFrom ? Number(charge.paidFrom.id) : null,
      transactionFees: String(transactionFees),
      tdsAmount: String(tdsAmount),
      tdsAccountId: tdsAccount ? Number(tdsAccount.id) : null,
      paymentMode: String(req.body.paymentMode ?? "Bank Transfer"),
      bankAccount: String(req.body.bankAccount ?? ""),
      transactionReference,
      notes: String(req.body.notes ?? ""),
      attachmentName: String(req.body.attachmentName ?? ""),
      ...(await attachmentFields(req.body, "vendor-payments")),
      documentPath: String(req.body.documentPath ?? ""),
      paymentDate,
      status: "Pending Approval",
      requiredApprovals,
      approvalLevel: 0,
      createdByUserId: userId,
    })
    .returning();
  let result = created;
  if (requiredApprovals === 1) {
    result = await settleApprovedVendorPayment(
      org,
      Number(created.id),
      userId,
      "Recorded and approved",
    );
  }
  if (result.status === "Approved") {
    await publishAccountsPayablePaymentNotification(req, result);
    res.locals.notificationHandled = true;
  } else {
    await publishFlexRecordNotification(req, res, {
      permissionKey: "accounts.accounts_payable.notification",
      eventPrefix: "ACCOUNTS_PAYABLE",
      eventType: "ACCOUNTS_PAYABLE_PAYMENT_REQUESTED",
      titlePrefix: "Accounts payable",
      title: "AP payment requested",
      navigationUrl: "/accounts",
      record: result,
      reference: result.paymentNumber || `Vendor payment ${result.id}`,
      message: `${result.paymentNumber || `Vendor payment ${result.id}`} was submitted for ${result.vendorName || "the vendor"}.`,
      keySuffix: "requested",
      additionalPermissionKeys: ["accounts.accounts_payable.view"],
    });
  }
  return res.status(201).json(result);
});

router.post("/vendor-payments/:id/approve", requireAuth, async (req, res) => {
  try {
    const updated = await settleApprovedVendorPayment(
      orgId(req),
      Number(req.params.id),
      currentUserId(req),
      String(req.body.remarks ?? ""),
    );
    if (updated.status === "Approved") {
      await publishAccountsPayablePaymentNotification(req, updated);
      res.locals.notificationHandled = true;
    } else {
      await publishFlexRecordNotification(req, res, {
        permissionKey: "accounts.accounts_payable.notification",
        eventPrefix: "ACCOUNTS_PAYABLE",
        eventType: "ACCOUNTS_PAYABLE_PAYMENT_APPROVAL_UPDATED",
        titlePrefix: "Accounts payable",
        title: "AP payment approval updated",
        navigationUrl: "/accounts",
        record: updated,
        reference: updated.paymentNumber || `Vendor payment ${updated.id}`,
        message: `${updated.paymentNumber || `Vendor payment ${updated.id}`} advanced to approval level ${updated.approvalLevel}.`,
        keySuffix: `approval-${updated.approvalLevel}`,
        additionalPermissionKeys: ["accounts.accounts_payable.view"],
      });
    }
    return res.json(updated);
  } catch (error: any) {
    return res
      .status(400)
      .json({ error: error.message || "Unable to approve payment" });
  }
});

router.post("/vendor-payments/:id/reject", requireAuth, async (req, res) => {
  const org = orgId(req),
    id = Number(req.params.id),
    remarks = String(req.body.remarks ?? "").trim();
  if (!remarks)
    return res.status(400).json({ error: "Rejection remarks are required" });
  const [payment] = await db
    .select()
    .from(vendorPaymentsTable)
    .where(
      and(
        eq(vendorPaymentsTable.organizationId, org),
        eq(vendorPaymentsTable.id, id),
      ),
    )
    .limit(1);
  if (!payment)
    return res.status(404).json({ error: "Vendor payment not found" });
  if (payment.status !== "Pending Approval")
    return res
      .status(409)
      .json({ error: "Only pending payments can be rejected" });
  const [updated] = await db
    .update(vendorPaymentsTable)
    .set({
      status: "Rejected",
      approvalRemarks: remarks,
      rejectedByUserId: currentUserId(req),
      rejectedAt: new Date(),
    })
    .where(eq(vendorPaymentsTable.id, id))
    .returning();
  await publishFlexRecordNotification(req, res, {
    permissionKey: "accounts.accounts_payable.notification",
    eventPrefix: "ACCOUNTS_PAYABLE",
    eventType: "ACCOUNTS_PAYABLE_UPDATED",
    titlePrefix: "Accounts payable",
    title: "Accounts payable updated",
    navigationUrl: "/accounts",
    record: updated,
    reference: updated.paymentNumber || `Vendor payment ${updated.id}`,
    message: `${updated.paymentNumber || `Vendor payment ${updated.id}`} was rejected for ${updated.vendorName || "the vendor"}.`,
    keySuffix: "rejected",
  });
  return res.json(updated);
});

router.delete("/vendor-payments/:id", requireAuth, async (req, res) => {
  const org = orgId(req),
    id = Number(req.params.id);
  const [payment] = await db
    .select()
    .from(vendorPaymentsTable)
    .where(
      and(
        eq(vendorPaymentsTable.organizationId, org),
        eq(vendorPaymentsTable.id, id),
      ),
    )
    .limit(1);
  if (!payment)
    return res.status(404).json({ error: "Vendor payment not found" });
  if ((payment as any).bulkPaymentId)
    return res
      .status(409)
      .json({ error: "This payment is part of a bulk payment. Delete the bulk payment instead." });
  if (payment.status === "Approved" || payment.journalEntryId)
    return res
      .status(409)
      .json({ error: "Approved payments cannot be deleted" });
  await db
    .delete(vendorPaymentsTable)
    .where(
      and(
        eq(vendorPaymentsTable.id, id),
        eq(vendorPaymentsTable.organizationId, org),
      ),
    );
  return res.json({ success: true });
});
router.get("/purchase-returns", requireAuth, async (req, res) => {
  const org = orgId(req);
  const userMap = await getUserMap(org);
  const vendorMap = await getVendorMap();

  const returns = await db
    .select()
    .from(purchaseReturnsTable)
    .where(eq(purchaseReturnsTable.organizationId, org))
    .orderBy(desc(purchaseReturnsTable.createdAt));

  return paginatedList(
    req,
    res,
    returns.map((r: any) => ({
      id: r.id,
      returnNumber: r.returnNumber,
      vendorId:
        r.vendorId || vendorMap.get(String(r.vendorName).toLowerCase()) || "",
      vendor: r.vendorName,
      vendorAddress: r.vendorAddress || "",
      vendorPhone: r.vendorPhone || "",
      invoiceReference: r.invoiceReference || "",
      grnReference: r.grnReference,
      reason: r.reason,
      refundAmount: Number(r.refundAmount),
      lineItems: Array.isArray(r.lineItems) ? r.lineItems : [],
      notes: r.notes || "",
      ...attachmentOut(r),
      status: r.status,
      returnDate:
        r.returnDate || new Date(r.createdAt).toISOString().slice(0, 10),
      createdBy: userMap.get(r.createdByUserId) || "",
    })),
  );
});

router.post("/purchase-returns", requireAuth, async (req, res) => {
  const org = orgId(req);
  const userId = currentUserId(req);
  const existingReturns = await db
    .select()
    .from(purchaseReturnsTable)
    .where(eq(purchaseReturnsTable.organizationId, org));
  const returnNumber = String(
    req.body.returnNumber ??
    `RET-${String(existingReturns.length + 1).padStart(6, "0")}`,
  ).trim();
  const vendorName = String(
    req.body.vendorName ?? req.body.vendor ?? "",
  ).trim();
  const reason = String(req.body.reason ?? "").trim();

  if (!returnNumber)
    return res
      .status(400)
      .json({ error: FLEX_API_MESSAGES.returnNumberRequired });
  if (!vendorName)
    return res
      .status(400)
      .json({ error: FLEX_API_MESSAGES.vendorNameRequired });
  if (!reason)
    return res.status(400).json({ error: "Reason for return is required" });
  const lineItems = Array.isArray(req.body.lineItems) ? req.body.lineItems : [];
  if (
    !lineItems.length ||
    lineItems.some(
      (line: any) =>
        !String(line.item || line.description || "").trim() ||
        Number(line.returnQty || 0) <= 0 ||
        Number(line.returnQty || 0) > Number(line.receivedQty || 0) ||
        !String(line.warehouse || "").trim(),
    )
  )
    return res.status(400).json({
      error:
        "Add at least one valid return line with warehouse and return quantity",
    });

  // The financial return value must always follow the quantities actually
  // returned. Do not trust a separately submitted refund total.
  const calculatedReturnAmount = Number(
    lineItems
      .reduce((total: number, line: any) => {
        const quantity = Number(line.returnQty || 0);
        const rate = Number(line.rate || 0);
        const taxPercent =
          Number(line.cgstPct ?? line.cgstPercent ?? 0) +
          Number(line.sgstPct ?? line.sgstPercent ?? 0) +
          Number(line.igstPct ?? line.igstPercent ?? 0);
        const taxableAmount = quantity * rate;
        return total + taxableAmount * (1 + taxPercent / 100);
      }, 0)
      .toFixed(2),
  );

  const [created] = await db
    .insert(purchaseReturnsTable)
    .values({
      organizationId: org,
      returnNumber,
      vendorName,
      vendorId: String(req.body.vendorId ?? ""),
      vendorAddress: String(req.body.vendorAddress ?? ""),
      vendorPhone: String(req.body.vendorPhone ?? ""),
      invoiceReference: String(req.body.invoiceReference ?? ""),
      grnReference: String(req.body.grnReference ?? ""),
      reason,
      refundAmount: calculatedReturnAmount,
      returnDate: String(
        req.body.returnDate ?? new Date().toISOString().slice(0, 10),
      ),
      lineItems,
      notes: String(req.body.notes ?? ""),
      attachmentName: String(req.body.attachmentName ?? ""),
      ...(await attachmentFields(req.body, "purchase-returns")),
      status: String(req.body.status ?? "Draft"),
      createdByUserId: userId,
    })
    .returning();

  const returnAmount = Number(created.refundAmount || 0);
  // Draft returns do not affect Accounts Payable. Accounting is posted only
  // after the return is confirmed as Product Dispatched.
  if (returnAmount > 0 && created.status === "Product Dispatched") {
    const requestedInvoiceReference = String(
      created.invoiceReference || "",
    ).trim();
    const linkedInvoice = requestedInvoiceReference
      ? (
        await db
          .select()
          .from(purchaseInvoicesTable)
          .where(
            and(
              eq(purchaseInvoicesTable.organizationId, org),
              eq(
                purchaseInvoicesTable.invoiceNumber,
                requestedInvoiceReference,
              ),
            ),
          )
          .limit(1)
      )[0]
      : created.grnReference
        ? (
          await db
            .select()
            .from(purchaseInvoicesTable)
            .where(eq(purchaseInvoicesTable.organizationId, org))
        ).find(
          (invoice: any) =>
            String(invoice.grnReference || "") ===
            String(created.grnReference),
        )
        : undefined;
    const againstBillNumber = String(
      linkedInvoice?.invoiceNumber || requestedInvoiceReference,
    );
    let debitNoteAmount = 0;

    if (againstBillNumber) {
      const [bill] = await db
        .select()
        .from(accountsPayableTable)
        .where(
          and(
            eq(accountsPayableTable.organizationId, org),
            eq(accountsPayableTable.billNumber, againstBillNumber),
            eq(accountsPayableTable.vendorName, vendorName),
          ),
        )
        .limit(1);
      if (bill) {
        const billAmount = Number(bill.amount || 0);
        const paidAmount = Number(bill.paidAmount || 0);
        const posting = calculatePurchaseReturnPosting(
          billAmount,
          paidAmount,
          Number(bill.adjustedAmount || 0),
          returnAmount,
        );
        debitNoteAmount = posting.debitNoteAmount;

        // A partially paid bill stays in Pending Bills and the value of only
        // the returned quantity is applied to its adjustment.
        if (debitNoteAmount === 0) {
          const adjustedAmount = posting.adjustedAmount;
          const covered = paidAmount + adjustedAmount;
          await db
            .update(accountsPayableTable)
            .set({
              adjustedAmount,
              status: covered >= billAmount ? "Paid" : "Partial",
            })
            .where(eq(accountsPayableTable.id, bill.id));
        }
      } else if (linkedInvoice) {
        const invoiceAmount = Number(linkedInvoice.amount || 0);
        const invoicePaid = linkedInvoice.status === "Paid";
        const adjustedAmount = invoicePaid
          ? 0
          : Math.min(invoiceAmount, returnAmount);
        debitNoteAmount = invoicePaid ? returnAmount : 0;
        const [createdBill] = await db
          .insert(accountsPayableTable)
          .values({
            organizationId: org,
            vendorName,
            billNumber: againstBillNumber,
            billDate: linkedInvoice.invoiceDate,
            dueDate: linkedInvoice.dueDate || linkedInvoice.invoiceDate,
            amount: invoiceAmount,
            paidAmount: linkedInvoice.status === "Paid" ? invoiceAmount : 0,
            adjustedAmount,
            status:
              (linkedInvoice.status === "Paid" ? invoiceAmount : 0) +
                adjustedAmount >=
                invoiceAmount
                ? "Paid"
                : adjustedAmount > 0
                  ? "Partial"
                  : "Pending",
            entryType: "Bill",
            notes: `From invoice ${againstBillNumber}`,
            sourceType: "Purchase Invoice",
            sourceId: linkedInvoice.id,
          })
          .returning();
        await publishAccountsPayableEntryNotification(req, createdBill);
      }
    }

    if (debitNoteAmount > 0) {
      const [debitNote] = await db
        .insert(accountsPayableTable)
        .values({
          organizationId: org,
          vendorId: Number(created.vendorId || linkedInvoice?.vendorId || 0) || null,
          vendorName,
          billNumber: created.returnNumber,
          againstBillNumber,
          billDate: created.returnDate,
          dueDate: created.returnDate,
          amount: debitNoteAmount,
          paidAmount: 0,
          adjustedAmount: 0,
          status: "Paid",
          approvalStatus: "Approved",
          approvalLevel: 1,
          requiredApprovals: 1,
          approvedByUserIds: JSON.stringify([userId]),
          appliedAmount: 0,
          availableCredit: debitNoteAmount,
          entryType: "Debit Note",
          notes: `Purchase return ${created.returnNumber}: ${reason}`,
          sourceType: "Purchase Return",
          sourceId: created.id,
        })
        .returning();
      await postPurchaseReturnDebitNoteJournal(org, debitNote, userId);
      await publishAccountsPayableEntryNotification(req, debitNote);
    }
  }

  await publishFlexRecordNotification(req, res, {
    permissionKey: "flex.purchase_returns.notification",
    eventPrefix: "PURCHASE_RETURN",
    titlePrefix: "Purchase return",
    navigationUrl: "/flex/purchase-returns",
    record: created,
    reference: created.returnNumber || `Purchase return ${created.id}`,
    keySuffix: "created",
    additionalPermissionKeys: ["flex.purchase_returns.view"],
    directRecipientUserIds: [currentUserId(req)],
  });
  return res.status(201).json(created);
});

router.patch("/purchase-returns/:id", requireAuth, async (req, res) => {
  const org = orgId(req);
  const userId = currentUserId(req);
  const id = Number(req.params.id);

  const [existingReturn] = await db
    .select()
    .from(purchaseReturnsTable)
    .where(
      and(
        eq(purchaseReturnsTable.id, id),
        eq(purchaseReturnsTable.organizationId, org),
      ),
    )
    .limit(1);
  if (!existingReturn)
    return res.status(404).json({ error: "Purchase return not found" });

  const requestedStatus =
    req.body.status === undefined ? undefined : String(req.body.status);
  if (
    requestedStatus &&
    !["Product Dispatched", "Rejected"].includes(requestedStatus)
  )
    return res.status(400).json({ error: "Invalid purchase return status" });
  if (
    requestedStatus &&
    !["Draft", "Requested"].includes(String(existingReturn.status))
  )
    return res.status(409).json({
      error: `This purchase return is already ${existingReturn.status}`,
    });

  if (requestedStatus === "Product Dispatched") {
    const returnLines = Array.isArray(existingReturn.lineItems)
      ? existingReturn.lineItems
      : [];
    const activeWarehouses = await db
      .select()
      .from(inventoryLocationsTable)
      .where(eq(inventoryLocationsTable.isActive, true));
    const warehouseByName = new Map(
      activeWarehouses.map((warehouse: any) => [
        String(warehouse.locationName).trim().toLowerCase(),
        warehouse,
      ]),
    );
    const materials = await db.select().from(materialsTable);
    const dispatches: Array<{
      materialId: number;
      locationId: number;
      inventoryId: number;
      currentQuantity: number;
      returnQuantity: number;
    }> = [];

    for (const line of returnLines as any[]) {
      const returnQuantity = Number(line.returnQty || 0);
      const material = Number(line.itemId)
        ? materials.find((item) => Number(item.id) === Number(line.itemId))
        : materials.find(
          (item) =>
            String(item.name).trim().toLowerCase() ===
            String(line.item || line.description || "")
              .trim()
              .toLowerCase(),
        );
      const warehouse: any = warehouseByName.get(
        String(line.warehouse || "")
          .trim()
          .toLowerCase(),
      );
      if (!material)
        return res.status(400).json({
          error: `${line.item || "A returned item"} was not found in Item & Product Master`,
        });
      if (!warehouse)
        return res.status(400).json({
          error: `Warehouse ${line.warehouse || ""} was not found`,
        });
      const [stock] = await db
        .select()
        .from(inventoryTable)
        .where(
          and(
            eq(inventoryTable.materialId, Number(material.id)),
            eq(inventoryTable.locationId, Number(warehouse.id)),
          ),
        )
        .limit(1);
      const currentQuantity = Number(stock?.quantityOnHand || 0);
      const existingDispatch = dispatches.find(
        (dispatch) =>
          dispatch.materialId === Number(material.id) &&
          dispatch.locationId === Number(warehouse.id),
      );
      const combinedReturnQuantity =
        (existingDispatch?.returnQuantity || 0) + returnQuantity;
      if (!stock || currentQuantity < combinedReturnQuantity)
        return res.status(400).json({
          error: `Only ${currentQuantity} units of ${material.name} are available in ${warehouse.locationName}`,
        });
      if (existingDispatch) {
        existingDispatch.returnQuantity = combinedReturnQuantity;
      } else {
        dispatches.push({
          materialId: Number(material.id),
          locationId: Number(warehouse.id),
          inventoryId: Number(stock.id),
          currentQuantity,
          returnQuantity,
        });
      }
    }

    for (const dispatch of dispatches) {
      await db
        .update(inventoryTable)
        .set({
          quantityOnHand: String(
            dispatch.currentQuantity - dispatch.returnQuantity,
          ),
          lastUpdated: new Date(),
        })
        .where(eq(inventoryTable.id, dispatch.inventoryId));
      await db.insert(inventoryMovementsTable).values({
        materialId: dispatch.materialId,
        fromLocationId: dispatch.locationId,
        toLocationId: null,
        quantityKg: String(dispatch.returnQuantity),
        reason: "Purchase Return",
        notes: `Product dispatched for ${existingReturn.returnNumber}`,
        createdByUserId: userId,
      });
    }

    const returnAmount = Number(existingReturn.refundAmount || 0);
    const invoiceReference = String(
      existingReturn.invoiceReference || "",
    ).trim();
    const [linkedInvoice] = invoiceReference
      ? await db
        .select()
        .from(purchaseInvoicesTable)
        .where(
          and(
            eq(purchaseInvoicesTable.organizationId, org),
            eq(purchaseInvoicesTable.invoiceNumber, invoiceReference),
          ),
        )
        .limit(1)
      : [];
    const againstBillNumber = String(
      linkedInvoice?.invoiceNumber || invoiceReference,
    );

    if (returnAmount > 0 && againstBillNumber) {
      let [bill] = await db
        .select()
        .from(accountsPayableTable)
        .where(
          and(
            eq(accountsPayableTable.organizationId, org),
            eq(accountsPayableTable.billNumber, againstBillNumber),
            eq(accountsPayableTable.vendorName, existingReturn.vendorName),
          ),
        )
        .limit(1);

      if (!bill && linkedInvoice) {
        const invoiceAmount = Number(linkedInvoice.amount || 0);
        const invoiceIsPaid =
          String(linkedInvoice.status).trim().toLowerCase() === "paid";
        [bill] = await db
          .insert(accountsPayableTable)
          .values({
            organizationId: org,
            vendorId: Number(existingReturn.vendorId || linkedInvoice?.vendorId || 0) || null,
            vendorName: existingReturn.vendorName,
            billNumber: againstBillNumber,
            billDate: linkedInvoice.invoiceDate,
            dueDate: linkedInvoice.dueDate || linkedInvoice.invoiceDate,
            amount: invoiceAmount,
            paidAmount: invoiceIsPaid ? invoiceAmount : 0,
            adjustedAmount: 0,
            status: invoiceIsPaid ? "Paid" : "Pending",
            entryType: "Bill",
            notes: `From invoice ${againstBillNumber}`,
            sourceType: "Purchase Invoice",
            sourceId: linkedInvoice.id,
          })
          .returning();
        await publishAccountsPayableEntryNotification(req, bill);
      }

      if (bill) {
        const billAmount = Number(bill.amount || 0);
        const paidAmount = Number(bill.paidAmount || 0);
        const previousAdjustment = Number(bill.adjustedAmount || 0);
        const isPaid = paidAmount >= billAmount - 0.005;

        if (isPaid) {
          const existingDebitNotes = await db
            .select()
            .from(accountsPayableTable)
            .where(eq(accountsPayableTable.organizationId, org));
          const alreadyPosted = existingDebitNotes.some(
            (entry: any) =>
              entry.entryType === "Debit Note" &&
              entry.sourceType === "Purchase Return" &&
              Number(entry.sourceId) === Number(existingReturn.id),
          );
          if (!alreadyPosted) {
            const [debitNote] = await db
              .insert(accountsPayableTable)
              .values({
                organizationId: org,
                vendorId: Number(existingReturn.vendorId || linkedInvoice?.vendorId || 0) || null,
                vendorName: existingReturn.vendorName,
                billNumber: existingReturn.returnNumber,
                againstBillNumber,
                billDate: existingReturn.returnDate,
                dueDate: existingReturn.returnDate,
                amount: returnAmount,
                paidAmount: 0,
                adjustedAmount: 0,
                status: "Paid",
                approvalStatus: "Approved",
                approvalLevel: 1,
                requiredApprovals: 1,
                approvedByUserIds: JSON.stringify([userId]),
                appliedAmount: 0,
                availableCredit: returnAmount,
                entryType: "Debit Note",
                notes: `Purchase return ${existingReturn.returnNumber}: ${existingReturn.reason}`,
                sourceType: "Purchase Return",
                sourceId: existingReturn.id,
              })
              .returning();
            await postPurchaseReturnDebitNoteJournal(org, debitNote, userId);
            await publishAccountsPayableEntryNotification(req, debitNote);
          }
        } else {
          const outstanding = Math.max(
            0,
            billAmount - paidAmount - previousAdjustment,
          );
          const adjustedAmount =
            previousAdjustment + Math.min(returnAmount, outstanding);
          await db
            .update(accountsPayableTable)
            .set({
              adjustedAmount,
              status:
                paidAmount + adjustedAmount >= billAmount
                  ? "Paid"
                  : paidAmount > 0 || adjustedAmount > 0
                    ? "Partial"
                    : "Pending",
            })
            .where(eq(accountsPayableTable.id, bill.id));
          if (linkedInvoice) {
            const covered = paidAmount + adjustedAmount;
            await db
              .update(purchaseInvoicesTable)
              .set({
                status:
                  covered >= billAmount - 0.005
                    ? "Paid"
                    : covered > 0
                      ? "Partially Paid"
                      : "Unpaid",
              })
              .where(eq(purchaseInvoicesTable.id, linkedInvoice.id));
          }
        }
      }
    }
  }

  const updates: Record<string, unknown> = {};
  for (const key of [
    "returnNumber",
    "vendorName",
    "grnReference",
    "reason",
    "refundAmount",
    "status",
  ]) {
    if (req.body[key] !== undefined) updates[key] = req.body[key];
  }
  Object.assign(updates, await attachmentFields(req.body, "purchase-returns", existingReturn));

  const [updated] = await db
    .update(purchaseReturnsTable)
    .set(updates)
    .where(
      and(
        eq(purchaseReturnsTable.id, id),
        eq(purchaseReturnsTable.organizationId, org),
      ),
    )
    .returning();

  if (req.body.status !== undefined && updated) {
    await publishFlexRecordNotification(req, res, {
      permissionKey: "flex.purchase_returns.notification",
      eventPrefix: "PURCHASE_RETURN",
      titlePrefix: "Purchase return",
      navigationUrl: "/flex/purchase-returns",
      record: updated,
      reference: updated.returnNumber || `Purchase return ${updated.id}`,
      keySuffix: `status:${eventAction(updated.status)}:${new Date(updated.updatedAt || Date.now()).toISOString()}`,
      additionalPermissionKeys: ["flex.purchase_returns.view"],
      directRecipientUserIds: [currentUserId(req)],
    });
  }

  return res.json(updated);
});

router.delete("/purchase-returns/:id", requireAuth, async (req, res) => {
  const org = orgId(req);
  const id = Number(req.params.id);
  const [existing] = await db.select().from(purchaseReturnsTable)
    .where(and(eq(purchaseReturnsTable.id, id), eq(purchaseReturnsTable.organizationId, org))).limit(1);
  if (existing?.status === "Product Dispatched")
    return res.status(409).json({ error: "Posted documents are deleted by reversal, which needs Delete Approve. Use the Delete button on the document." });
  await db
    .delete(purchaseReturnsTable)
    .where(
      and(
        eq(purchaseReturnsTable.id, id),
        eq(purchaseReturnsTable.organizationId, org),
      ),
    );
  return res.json({ success: true });
});

export default router;
