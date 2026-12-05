import { appQueryClient } from "@/lib/queryClient";
import { lazy, Suspense, useEffect } from "react";
import { Switch, Route, Router as WouterRouter, useLocation } from "wouter";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { Toaster as SonnerToaster } from "sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import NotFound from "@/pages/not-found";
import { AuthProvider, useAuth } from "@/lib/auth";
import { installImageFallback } from "@/lib/imageFallback";

import Login from "@/pages/login";
import { NotificationProvider } from "@/notifications/NotificationProvider";
import ModuleEncryptionGate from "@/components/security/ModuleEncryptionGate";
import { Shell } from "@/components/layout/Shell";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { RadialPreloader } from "@/components/ui/radial-preloader";
import { TitleManager } from "@/components/layout/TitleManager";

// Pages load only when first opened (one small file each).
const Dashboard = lazy(() => import("@/pages/dashboard"));
const Settings = lazy(() => import("@/pages/settings/index"));
const Inventory = lazy(() => import("@/pages/inventory/index"));
const CRM = lazy(() => import("@/pages/crm/index"));
const Batches = lazy(() => import("@/pages/annur/batches/index"));
const NewBatch = lazy(() => import("@/pages/annur/batches/new"));
const BatchDetail = lazy(() => import("@/pages/annur/batches/[id]"));
const Chambers = lazy(() => import("@/pages/annur/chambers"));
const CoimbatoreBatches = lazy(() => import("@/pages/coimbatore/batches/index"));
const CoimbatoreBatchDetail = lazy(() => import("@/pages/coimbatore/batches/[id]"));
const CoimbatoreChambers = lazy(() => import("@/pages/coimbatore/chambers"));
const LabBatches = lazy(() => import("@/pages/lab/batches/index"));
const LabBatchDetail = lazy(() => import("@/pages/lab/batches/[id]"));
const OotyRooms = lazy(() => import("@/pages/ooty/index"));
const OotyRoomHistory = lazy(() => import("@/pages/ooty/history"));
const OotyRoomDetail = lazy(() => import("@/pages/ooty/rooms/[id]"));
const Traceability = lazy(() => import("@/pages/traceability/index"));
const SchedulingCalendar = lazy(() => import("@/pages/scheduling/index"));
const ScheduleSuggest = lazy(() => import("@/pages/scheduling/suggest"));
const Sales = lazy(() => import("@/pages/sales/index"));
const FleetList = lazy(() => import("@/pages/fleet/index"));
const FleetDetail = lazy(() => import("@/pages/fleet/[id]"));
const ReportsLanding = lazy(() => import("@/pages/reports/index"));
const ReportBatchSummary = lazy(() => import("@/pages/reports/batch-summary"));
const ReportMonthlyProduction = lazy(() => import("@/pages/reports/monthly-production"));
const ReportQualityTrend = lazy(() => import("@/pages/reports/quality-trend"));
const ReportVehicleUtilization = lazy(() => import("@/pages/reports/vehicle-utilization"));
const ReportFuelConsumption = lazy(() => import("@/pages/reports/fuel-consumption"));
const ReportBatchCosting = lazy(() => import("@/pages/reports/batch-costing"));
const ReportAnnurBatchYield = lazy(() => import("@/pages/reports/annur-batch-yield"));
const Tasks = lazy(() => import("@/pages/tasks/index"));
const Profile = lazy(() => import("@/pages/profile"));
const FlexDashboard = lazy(() => import("@/pages/flex/index"));
const PurchaseRequests = lazy(() => import("@/pages/flex/purchase-requests"));
const PurchaseOrders = lazy(() => import("@/pages/flex/purchase-orders"));
const GoodsReceipts = lazy(() => import("@/pages/flex/goods-receipts"));
const PurchaseInvoices = lazy(() => import("@/pages/flex/purchase-invoices"));
const VendorPayments = lazy(() => import("@/pages/flex/vendor-payments"));
const PurchaseReturns = lazy(() => import("@/pages/flex/purchase-returns"));
const Crew = lazy(() => import("@/pages/crew"));
const CrewPay = lazy(() => import("@/pages/crewpay"));
const Accounts = lazy(() => import("@/pages/accounts"));
const NotificationsPage = lazy(() => import("@/pages/notifications"));
const AuditLogsPage = lazy(() => import("@/pages/audit-logs"));
const DeletionRequestsPage = lazy(() => import("@/pages/deletion-requests"));

const queryClient = appQueryClient;

const ACCOUNT_VIEW_PERMISSIONS = [
  "accounts.finance_dashboard.view",
  "accounts.customer_ledger.view",
  "accounts.vendor_ledger.view",
  "accounts.party_ledger.view",
  "accounts.chart_of_accounts.view",
  "accounts.accounts_payable.view",
  "accounts.accounts_receivable.view",
  "accounts.journal_entries.view",
  "accounts.financial_statements.view",
  "accounts.groups.view",
];
const INVENTORY_VIEW_PERMISSIONS = [
  "inventory.stock.view",
  "inventory.materials.view",
  "inventory.categories.view",
  "inventory.warehouses.view",
  "inventory.assets.view",
];
const PROCUREMENT_VIEW_PERMISSIONS = [
  "flex.dashboard.view",
  "flex.purchase_requests.view",
  "flex.purchase_orders.view",
  "flex.goods_receipts.view",
  "flex.purchase_invoices.view",
  "flex.vendor_payments.view",
  "flex.purchase_returns.view",
];

function ProtectedRoute({
  component: Component,
  adminOnly,
  permission,
  moduleKey,
  ...rest
}: any) {
  const { user, isLoading, can, isModuleEnabled, isSuperAdmin } = useAuth();
  const [, setLocation] = useLocation();

  useEffect(() => {
    if (!isLoading && !user) {
      setLocation("/login");
    }
  }, [isLoading, user, setLocation]);

  if (isLoading) {
    return <RadialPreloader />;
  }

  if (!user) return null;

  if (moduleKey && !isModuleEnabled(moduleKey)) return <NotFound />;

  if (
    (adminOnly && !isSuperAdmin) ||
    (permission &&
      !(Array.isArray(permission) ? permission.some(can) : can(permission)))
  ) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="text-sm font-mono text-destructive">ACCESS DENIED</div>
      </div>
    );
  }

  return <Component {...rest} />;
}

const landingRoutes = [
  { path: "/dashboard", permissions: ["dashboard.view"] },
  { path: "/tasks", permissions: ["task.task_board.view"] },
  {
    path: "/crew",
    permissions: [
      "crew.employees.view",
      "crew.attendance.view",
      "crew.attendance.approve",
      "crew.attendance.reject",
      "crew.leave.view",
      "crew.claims.view",
      "crew.overtime.view",
      "crew.bonus.view",
      "crew.deductions.view",
    ],
  },
  {
    path: "/crewpay",
    permissions: ["crewpay.salary_slip.view", "crewpay.payroll.view"],
  },
  { path: "/scheduling", permissions: ["scheduling.calendar.view"] },
  { path: "/annur/batches", permissions: ["production.batches.view"] },
  { path: "/ooty", permissions: ["production.growing_rooms.view"] },
  { path: "/coimbatore/batches", permissions: ["production.casing_soil.view"] },
  { path: "/coimbatore/chambers", permissions: ["production.chambers.view"] },
  { path: "/lab/batches", permissions: ["production.spawn_batches.view"] },
  { path: "/crm", permissions: ["crm.contacts.view"] },
  {
    path: "/sales",
    permissions: [
      "sales.quotations.view",
      "sales.proforma_invoices.view",
      "sales.delivery_challans.view",
      "sales.invoices.view",
      "sales.payments.view",
      "sales.returns.view",
    ],
  },
  { path: "/inventory", permissions: INVENTORY_VIEW_PERMISSIONS },
  {
    path: "/accounts",
    permissions: ACCOUNT_VIEW_PERMISSIONS,
    moduleKey: "ledger",
  },
  { path: "/reports", permissions: ["reports.view"] },
  {
    path: "/settings",
    permissions: [
      "settings.company_profile.view",
      "settings.user_management.view",
      "settings.templates.view",
      "settings.master_settings.view",
      "settings.alert_colors.view",
      "settings.locations.view",
      "settings.module_encryption.view",
    ],
  },
] as const;

function LandingRoute() {
  const { user, isLoading, can, isModuleEnabled } = useAuth();
  const [, setLocation] = useLocation();

  useEffect(() => {
    if (isLoading) return;
    if (!user) {
      setLocation("/login");
      return;
    }
    if (can("dashboard.view")) {
      setLocation("/dashboard");
      return;
    }
    const destination = landingRoutes.find(
      ({ permissions, ...route }) =>
        (!("moduleKey" in route) || isModuleEnabled(route.moduleKey)) &&
        permissions.some((permission) => can(permission)),
    );
    setLocation(destination?.path ?? "/profile");
  }, [isLoading, user, can, isModuleEnabled, setLocation]);

  return <RadialPreloader />;
}
function LedgerPage() {
  return (
    <ModuleEncryptionGate
      module="ledger"
      label="Ledger"
      hideFloatingLock={true}
      lockedLayout={(content) => <Shell>{content}</Shell>}
    >
      <Accounts />
    </ModuleEncryptionGate>
  );
}

function Router() {
  return (
    <Suspense fallback={<RadialPreloader />}>
    <Switch>
      <Route path="/login" component={Login} />

      <Route path="/notifications">
        <ProtectedRoute component={NotificationsPage} />
      </Route>

      <Route path="/deletion-requests">
        <ProtectedRoute component={DeletionRequestsPage} />
      </Route>

      <Route path="/audit-logs">
        <ProtectedRoute component={AuditLogsPage} permission="settings.audit_logs.view" />
      </Route>

      <Route path="/dashboard">
        <ProtectedRoute component={Dashboard} permission="dashboard.view" />
      </Route>

      <Route path="/settings">
        <ProtectedRoute
          component={Settings}
          permission={[
            "settings.company_profile.view",
            "settings.user_management.view",
            "settings.templates.view",
            "settings.master_settings.view",
            "settings.alert_colors.view",
            "settings.locations.view",
            "settings.module_encryption.view",
          ]}
        />
      </Route>

      {/* Inventory Routes */}
      <Route path="/inventory">
        <ProtectedRoute
          component={Inventory}
          permission={INVENTORY_VIEW_PERMISSIONS}
        />
      </Route>

      {/* CRM */}
      <Route path="/crm">
        <ProtectedRoute component={CRM} permission="crm.contacts.view" />
      </Route>

      {/* Coimbatore Routes */}
      <Route path="/coimbatore/batches">
        <ProtectedRoute
          component={CoimbatoreBatches}
          permission="production.casing_soil.view"
        />
      </Route>
      <Route path="/coimbatore/batches/:id">
        <ProtectedRoute
          component={CoimbatoreBatchDetail}
          permission="production.casing_soil.view"
        />
      </Route>

      <Route path="/coimbatore/chambers">
        <ProtectedRoute
          component={CoimbatoreChambers}
          permission="production.chambers.view"
        />
      </Route>
      {/* Ooty Routes */}
      <Route path="/ooty">
        <ProtectedRoute
          component={OotyRooms}
          permission="production.growing_rooms.view"
        />
      </Route>
      <Route path="/ooty/history">
        <ProtectedRoute
          component={OotyRoomHistory}
          permission="production.growing_rooms.view"
        />
      </Route>
      <Route path="/ooty/rooms/:id">
        <ProtectedRoute
          component={OotyRoomDetail}
          permission="production.growing_rooms.view"
        />
      </Route>
      <Route path="/traceability">
        <ProtectedRoute
          component={Traceability}
          permission="traceability.view"
        />
      </Route>
      <Route path="/scheduling/suggest">
        <ProtectedRoute
          component={ScheduleSuggest}
          permission="scheduling.plan_schedule.view"
        />
      </Route>
      <Route path="/scheduling">
        <ProtectedRoute
          component={SchedulingCalendar}
          permission="scheduling.calendar.view"
        />
      </Route>
      <Route path="/sales">
        <ProtectedRoute
          component={Sales}
          permission={[
            "sales.quotations.view",
            "sales.proforma_invoices.view",
            "sales.delivery_challans.view",
            "sales.invoices.view",
            "sales.payments.view",
            "sales.returns.view",
          ]}
        />
      </Route>
      <Route path="/fleet/settings">
        <ProtectedRoute
          component={FleetList}
          permission="fleet.vehicles.view"
        />
      </Route>
      <Route path="/fleet/:id">
        <ProtectedRoute
          component={FleetDetail}
          permission="fleet.vehicles.view"
        />
      </Route>
      <Route path="/fleet">
        <ProtectedRoute
          component={FleetList}
          permission="fleet.vehicles.view"
        />
      </Route>
      <Route path="/reports/batch-summary">
        <ProtectedRoute
          component={ReportBatchSummary}
          permission="reports.view"
        />
      </Route>
      <Route path="/reports/monthly-production">
        <ProtectedRoute
          component={ReportMonthlyProduction}
          permission="reports.view"
        />
      </Route>
      <Route path="/reports/quality-trend">
        <ProtectedRoute
          component={ReportQualityTrend}
          permission="reports.view"
        />
      </Route>
      <Route path="/reports/vehicle-utilization">
        <ProtectedRoute
          component={ReportVehicleUtilization}
          permission="reports.view"
        />
      </Route>
      <Route path="/reports/fuel-consumption">
        <ProtectedRoute
          component={ReportFuelConsumption}
          permission="reports.view"
        />
      </Route>
      <Route path="/reports/batch-costing">
        <ProtectedRoute
          component={ReportBatchCosting}
          permission="reports.view"
        />
      </Route>
      <Route path="/reports/annur-batch-yield">
        <ProtectedRoute
          component={ReportAnnurBatchYield}
          permission="reports.view"
        />
      </Route>
      <Route path="/reports">
        <ProtectedRoute component={ReportsLanding} permission="reports.view" />
      </Route>
      <Route path="/tasks">
        <ProtectedRoute component={Tasks} permission="task.task_board.view" />
      </Route>
      {/* Flex Routes */}
      <Route path="/flex">
        <ProtectedRoute
          component={FlexDashboard}
          permission={PROCUREMENT_VIEW_PERMISSIONS}
        />
      </Route>
      <Route path="/flex/purchase-requests">
        <ProtectedRoute
          component={PurchaseRequests}
          permission="flex.purchase_requests.view"
        />
      </Route>
      <Route path="/flex/purchase-orders">
        <ProtectedRoute
          component={PurchaseOrders}
          permission="flex.purchase_orders.view"
        />
      </Route>
      <Route path="/flex/goods-receipts">
        <ProtectedRoute
          component={GoodsReceipts}
          permission="flex.goods_receipts.view"
        />
      </Route>
      <Route path="/flex/purchase-invoices">
        <ProtectedRoute
          component={PurchaseInvoices}
          permission="flex.purchase_invoices.view"
        />
      </Route>
      <Route path="/flex/vendor-payments">
        <ProtectedRoute
          component={VendorPayments}
          permission="flex.vendor_payments.view"
        />
      </Route>
      <Route path="/flex/purchase-returns">
        <ProtectedRoute
          component={PurchaseReturns}
          permission="flex.purchase_returns.view"
        />
      </Route>

      <Route path="/accounts">
        <ProtectedRoute
          component={LedgerPage}
          permission={ACCOUNT_VIEW_PERMISSIONS}
          moduleKey="ledger"
        />
      </Route>

      <Route path="/profile">
        <ProtectedRoute component={Profile} />
      </Route>
      <Route path="/crew">
        <ProtectedRoute
          component={Crew}
          permission={[
            "crew.employees.view",
            "crew.attendance.view",
            "crew.attendance.approve",
            "crew.attendance.reject",
            "crew.leave.view",
            "crew.claims.view",
            "crew.overtime.view",
            "crew.bonus.view",
            "crew.deductions.view",
          ]}
        />
      </Route>
      <Route path="/crewpay">
        <ProtectedRoute
          component={CrewPay}
          permission={["crewpay.salary_slip.view", "crewpay.payroll.view"]}
        />
      </Route>

      {/* Lab Routes */}
      <Route path="/lab/batches">
        <ProtectedRoute
          component={LabBatches}
          permission="production.spawn_batches.view"
        />
      </Route>
      <Route path="/lab/batches/:id">
        <ProtectedRoute
          component={LabBatchDetail}
          permission="production.spawn_batches.view"
        />
      </Route>
      {/* Annur Routes */}
      <Route path="/annur/batches">
        <ProtectedRoute
          component={Batches}
          permission="production.batches.view"
        />
      </Route>
      <Route path="/annur/batches/new">
        <ProtectedRoute
          component={NewBatch}
          permission="production.batches.create"
        />
      </Route>
      <Route path="/annur/batches/:id">
        <ProtectedRoute
          component={BatchDetail}
          permission="production.batches.view"
        />
      </Route>
      <Route path="/annur/chambers">
        <ProtectedRoute
          component={Chambers}
          permission="production.chambers.view"
        />
      </Route>

      <Route path="/" component={LandingRoute} />
      <Route component={NotFound} />
    </Switch>
    </Suspense>
  );
}

function App() {
  useEffect(() => installImageFallback(), []);

  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <AuthProvider>
          <NotificationProvider>
            <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
              <TitleManager />
              <ErrorBoundary>
                <Router />
              </ErrorBoundary>
            </WouterRouter>
          </NotificationProvider>
        </AuthProvider>
        <Toaster />
        <SonnerToaster position="bottom-right" closeButton />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
