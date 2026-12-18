import { Router, type IRouter } from "express";
import healthRouter from "./health";
import authRouter from "./auth";
import usersRouter from "./users";
import locationsRouter from "./locations";
import alertColorsRouter from "./alertColors";
import materialsRouter from "./materials";
import inventoryRouter from "./inventory";
import spawnRouter from "./spawn";
import growBagsRouter from "./growBags";
import batchesRouter from "./batches";
import chambersRouter from "./chambers";
import dashboardRouter from "./dashboard";
import coimbatoreRouter from "./coimbatore";
import labRouter from "./lab";
import ootyRouter from "./ooty";
import traceabilityRouter from "./traceability";
import schedulingRouter from "./scheduling";
import salesRouter from "./sales";
import fleetRouter from "./fleet";
import reportsRouter from "./reports";
import rolesRouter from "./roles";
import tasksRouter from "./tasks";
import contactsRouter from "./contacts";
import departmentsRouter from "./departments";
import crewCodesRouter from "./crewCodes";
import storedFilesRouter from "./storedFiles";
import templatesRouter from "./templates";
import permissionsRouter from "./permissions";
import flexRouter from "./flex";
import vendorAvailabilityRouter from "./vendorAvailability";
import crewRouter from "./crew";
import crewPayRouter from "./crewpay";
import servicesRouter from "./services";
import categoriesRouter from "./categories";
import vaultLocationsRouter from "./vaultLocations";
import itemNamesRouter from "./itemNames";
import assetsRouter from "./assets";
import accountsRouter from "./accounts";
import workOrdersRouter from "./workOrders";
import organizationSettingsRouter from "./organizationSettings";
import notificationsRouter from "./notifications";
import moduleAccessRouter from "./moduleAccess";
import moduleEncryptionRouter from "./moduleEncryption";
import auditLogsRouter from "./auditLogs";
import { auditTrail } from "../lib/auditTrail";
import deletionRequestsRouter from "./deletionRequests";
import { requireModulePermission } from "../lib/access";
import { requireProductModule } from "../lib/productModules";
import { requireModuleUnlock } from "../lib/moduleEncryption";
import { authenticateAccessToken } from "../lib/jwtAuth";

const segment = (path: string, index = 0) =>
  path.split("/").filter(Boolean)[index] ?? "";
const salesScope = (req: any) => {
  const part = segment(req.path);
  if (part.startsWith("proforma")) return "sales.proforma_invoices";
  if (part === "challans") return "sales.delivery_challans";
  if (part === "invoices") return "sales.invoices";
  if (part === "payments" || part === "receivable-adjustments")
    return "sales.payments";
  if (part === "returns") return "sales.returns";
  return "sales.quotations";
};
// /flex/attachments/<document type>/<file> needs the permission of that type.
const flexScope = (req: any) =>
  ({
    "purchase-requests": "flex.purchase_requests",
    "vendor-availability": "flex.purchase_requests",
    "purchase-orders": "flex.purchase_orders",
    "goods-receipts": "flex.goods_receipts",
    "purchase-invoices": "flex.purchase_invoices",
    "vendor-payments": "flex.vendor_payments",
    "purchase-returns": "flex.purchase_returns",
  })[segment(req.path, segment(req.path) === "attachments" ? 1 : 0)] ?? "flex.dashboard";
const crewScope = (req: any) =>
  ({
    leaves: "crew.leave",
    claims: "crew.claims",
    overtime: "crew.overtime",
    bonus: "crew.bonus",
    deductions: "crew.deductions",
    attendance: "crew.attendance",
    employees: "crew.employees",
    files: "crew.claims",
  })[segment(req.path)] ?? "crew.employees";
// Punching is a self-service crew action, not an attendance-management
// action. Let the crew router authenticate the request and verify ownership;
// all other crew endpoints continue through the normal RBAC middleware.
const requireCrewPermissionExceptSelfPunch = (req: any, res: any, next: any) => {
  const isPunchIn =
    req.method === "POST" &&
    req.path === "/attendance" &&
    req.body?.punchAction === "punchIn";
  const isPunchOut =
    req.method === "PATCH" &&
    /^\/attendance\/\d+$/.test(req.path) &&
    req.body?.punchAction === "punchOut";
  if (isPunchIn || isPunchOut) return next();
  // These handlers enforce crew membership and return only scoped records.
  if (req.method === "GET" && (req.path === "/attendance" || req.path === "/attendance/register" ||
      req.path === "/attendance/self" || req.path === "/attendance/settings" ||
      (req.path === "/employees" && req.query.scope === "attendance"))) return next();
  // These routes authorize their specific action/ownership inside Crew, rather
  // than requiring the generic view/create/update permission as well.
  if (req.method === "GET" && /^\/employees\/\d+\/salary-(structure|templates)$/.test(req.path)) return next();
  if (req.method === "POST" && /^\/attendance\/\d+\/preview$/.test(req.path)) return next();
  if (req.method === "PATCH" && /^\/attendance\/\d+\/punch-out-edit$/.test(req.path)) return next();
  if (req.method === "POST" && req.path === "/attendance/reverse-geocode") return next();
  // Approval has its own permission; it must not also require update.
  if (req.method === "PATCH" && /^\/attendance\/\d+\/approval$/.test(req.path)) return next();
  return requireModulePermission(crewScope)(req, res, next);
};
const crewPayScope = (req: any) =>
  segment(req.path).startsWith("payroll")
    ? "crewpay.payroll"
    : "crewpay.salary_slip";
// Party Ledger and the ledger sub-routes it uses (open items, advances,
// opening balances, applying an advance to an invoice/bill) check their
// permissions inside the route, so the Party Ledger works for roles holding
// only accounts.party_ledger. The generic check cannot be used for these: a
// path containing "/advance" maps to the "approve" action, which these scopes
// do not define ("Permission configuration error").
const ledgerSubRoute = (req: any) =>
  segment(req.path) === "party-ledger" ||
  segment(req.path) === "advance-applications" ||
  (["customer-ledger", "vendor-ledger"].includes(segment(req.path)) &&
    ["open-items", "advance", "advances", "initial-balance"].includes(segment(req.path, 2)));
const accountsScope = (req: any) =>
  ledgerSubRoute(req) ? null : ({
    "payment-accounts": req.query.context === "ap" ? "accounts.accounts_payable" : req.query.context === "ar" ? "accounts.accounts_receivable" : "accounts.finance_dashboard",
    "party-options": req.query.context === "ap" ? "accounts.accounts_payable" : req.query.context === "ar" ? "accounts.accounts_receivable" : "accounts.finance_dashboard",
    "import-options": ({ ap: "accounts.accounts_payable", ar: "accounts.accounts_receivable", journal: "accounts.journal_entries" } as Record<string, string>)[String(req.query.context)] || "accounts.finance_dashboard",
    coa: "accounts.chart_of_accounts",
    "bulk-payments": (req.body?.partyType || req.query.partyType) === "vendor" ? "accounts.accounts_payable" : "accounts.accounts_receivable",
    "journal-entries": "accounts.journal_entries",
    ap: "accounts.accounts_payable",
    ar: "accounts.accounts_receivable",
    reconcile: "accounts.journal_entries",
    // DISABLED: Masters module is not required for this phase
    // masters: "accounts.masters",
    sources: "accounts.finance_dashboard",
    // DISABLED: Opening Balances is handled through Bank & Cash.\r\n    // "opening-balances": "accounts.opening_balances",
    "bank-cash-transactions": "accounts.bank_cash",
    groups: "accounts.groups",
    "bank-cash-accounts": "accounts.bank_cash",
    files: "accounts.bank_cash",
    tally: "accounts.tally",
    "customer-ledger": "accounts.customer_ledger",
    "vendor-ledger": "accounts.vendor_ledger",
    "accounts-payable": "accounts.accounts_payable",
    "accounts-receivable": "accounts.accounts_receivable",
    "financial-statements": "accounts.financial_statements",
  })[segment(req.path)] ?? "accounts.finance_dashboard";
const router: IRouter = Router();
router.use(healthRouter);
router.use("/auth", authRouter);
router.use(authenticateAccessToken);
// Records every successful write, export and download in the audit log.
router.use(auditTrail);
router.use("/audit-logs", auditLogsRouter);
// Delete-with-approval of posted documents; permissions are checked per
// document inside (delete to request, delete_approve to approve).
router.use("/deletion-requests", deletionRequestsRouter);
router.use("/stored-files", storedFilesRouter);
router.use("/notifications", notificationsRouter);
router.use("/users", usersRouter);
router.use("/settings/users", usersRouter);
router.use(
  "/locations",
  requireModulePermission("settings.locations"),
  locationsRouter,
);
router.use(
  "/alert-colors",
  requireModulePermission("settings.alert_colors"),
  alertColorsRouter,
);
router.use(
  "/materials",
  requireModulePermission("inventory.materials"),
  materialsRouter,
);
router.use(
  "/inventory",
  requireModulePermission("inventory.stock"),
  inventoryRouter,
);
router.use(
  "/spawn",
  requireModulePermission("production.spawn_batches"),
  spawnRouter,
);
router.use(
  "/grow-bags",
  requireModulePermission("inventory.stock"),
  growBagsRouter,
);
router.use(
  "/batches",
  requireModulePermission("production.batches"),
  batchesRouter,
);
router.use(
  "/chambers",
  requireModulePermission("production.chambers"),
  chambersRouter,
);
router.use("/dashboard", requireModulePermission("dashboard"), dashboardRouter);
router.use(
  "/coimbatore",
  requireModulePermission("production.casing_soil"),
  coimbatoreRouter,
);
router.use(
  "/lab",
  requireModulePermission("production.spawn_batches"),
  labRouter,
);
router.use(
  "/ooty",
  requireModulePermission("production.growing_rooms"),
  ootyRouter,
);
router.use(
  "/traceability",
  requireModulePermission("traceability"),
  traceabilityRouter,
);
router.use(
  "/scheduling",
  requireModulePermission((req) =>
    req.path.startsWith("/suggest")
      ? "scheduling.plan_schedule"
      : "scheduling.calendar",
  ),
  schedulingRouter,
);
router.use("/organization-settings", organizationSettingsRouter);
router.use(moduleAccessRouter);
router.use(moduleEncryptionRouter);
router.use("/sales", requireModulePermission(salesScope), salesRouter);
router.use("/fleet", requireModulePermission("fleet.vehicles"), fleetRouter);
router.use("/reports", requireModulePermission("reports"), reportsRouter);
router.use("/roles", rolesRouter);
router.use("/settings/roles", rolesRouter);
router.use(
  "/tasks",
  requireModulePermission((req) =>
    req.path.includes("time-logs") ? "task.time_logs" : "task.task_board",
  ),
  tasksRouter,
);
router.use(
  "/contacts",
  requireModulePermission("crm.contacts"),
  contactsRouter,
);
router.use(
  "/departments",
  requireModulePermission("settings.master_settings"),
  departmentsRouter,
);
router.use(
  "/crew-codes",
  requireModulePermission("settings.master_settings"),
  crewCodesRouter,
);
router.use(templatesRouter);
router.use("/settings", templatesRouter);
router.use(permissionsRouter);
router.use("/flex", requireModulePermission(flexScope), flexRouter);
router.use(
  "/flex",
  requireModulePermission(flexScope),
  vendorAvailabilityRouter,
);
router.use("/crew", requireCrewPermissionExceptSelfPunch, crewRouter);
router.use("/crewpay", requireModulePermission(crewPayScope), crewPayRouter);
router.use(
  "/services",
  requireModulePermission("inventory.materials"),
  servicesRouter,
);
router.use(
  "/categories",
  requireModulePermission("inventory.categories"),
  categoriesRouter,
);
router.use(
  "/vault/locations",
  requireModulePermission("inventory.warehouses"),
  vaultLocationsRouter,
);
router.use(
  "/vault/item-names",
  requireModulePermission("inventory.materials"),
  itemNamesRouter,
);
router.use(
  "/assets",
  requireModulePermission("inventory.assets"),
  assetsRouter,
);
router.use(
  "/accounts",
  requireProductModule("ledger"),
  requireModulePermission(accountsScope),
  requireModuleUnlock("ledger"),
  accountsRouter,
);
router.use(
  "/work-orders",
  requireModulePermission("task.task_board"),
  workOrdersRouter,
);

export default router;
