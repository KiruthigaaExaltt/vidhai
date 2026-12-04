import { parseReceivableSheet } from "./receivableImport";
import { parsePayableSheet } from "./payableImport";
const SYSTEM_ACCOUNT_CODES = new Set(["1030", "1100", "1200", "2100", "2200", "3000", "3100", "4100", "5100", "5140", "5150", "5160"]);
const SYSTEM_ACCOUNT_NAMES = new Set(["Input CGST", "Input SGST", "Input IGST", "Output CGST", "Output SGST", "Output IGST"]);
const isSystemAccount = (account: any) => SYSTEM_ACCOUNT_CODES.has(String(account?.accountCode || "")) || SYSTEM_ACCOUNT_NAMES.has(String(account?.accountName || ""));

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Shell } from "@/components/layout/Shell";
import { useAuth } from "@/lib/auth";
import { DeleteButton, useDeleteDocument } from "@/components/DeleteDocumentDialog";
import { deleteTargetForJournal, deleteTargetForPayment } from "@/lib/deleteTargets";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Landmark,
  BookOpen,
  Calendar,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CreditCard,
  DollarSign,
  Download,
  Eye,
  EyeOff,
  FileDown,
  FileUp,
  Plus,
  Receipt,
  RefreshCw,
  Search,
  X,
  LogOut,
  LayoutDashboard,
  Wallet,
  ArrowDownLeft,
  ArrowUpRight,
  Users,
  Building2,
  FileSpreadsheet,
  Layers,
  Briefcase,
  FileBarChart,
  Sliders,
  Loader2,
  ArrowRight,
  CheckCircle2,
  FileText,
  MessageSquare,
  Copy,
  Check,
  Printer,
  ShieldCheck,
  Pencil,
  Tags,
} from "lucide-react";
import { DataPagination } from "@/components/ui/data-pagination";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useClientPagination } from "@/hooks/use-client-pagination";
import { useToast } from "@/hooks/use-toast";
import { notifyModuleLocked, lockModule } from "@/components/security/ModuleEncryptionGate";
import { FinancialStatements } from "./FinancialStatements";
import { FinanceDashboard } from "./FinanceDashboard";
import { OpeningBalanceDialog, type OpeningBalanceParty } from "./OpeningBalanceDialog";
import { LedgerPaymentDialog, type LedgerPaymentParty } from "./LedgerPaymentDialog";
import { AccountHistoryPanel } from "./AccountHistoryPanel";
import { BulkPartyPicker } from "./BulkPartyPicker";
import { BulkPaymentsList } from "./BulkPaymentsList";
import { parseBankCashSheet } from "./bankCashImport";
import { GroupsTab } from "./GroupsTab";
import { TallyExport } from "./TallyExport";
import { PartyLedgerTab } from "./PartyLedgerTab";
import { appQueryClient } from "@/lib/queryClient";
import { ChargeAccountSelect, chargeAccountError } from "./ChargeAccountSelect";
const base = import.meta.env.BASE_URL?.replace(/\/$/, "") ?? "",
  api = (p: string, o?: RequestInit) =>
    fetch(`${base}/api/accounts${p}`, {
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      ...o,
    }).then(async (r) => {
      if (r.status === 423) notifyModuleLocked("ledger");
      if (!r.ok)
        throw Error(
          (await r.json().catch(() => ({}))).error || "Request failed",
        );
      // A write changes balances everywhere: cached lists must be refetched.
      if ((o?.method || "GET").toUpperCase() !== "GET")
        void appQueryClient.invalidateQueries({ queryKey: ["accounts"], refetchType: "none" });
      return r.status === 204 ? null : r.json();
    }),
  salesApi = (p: string, o?: RequestInit) =>
    fetch(`${base}/api/sales${p}`, {
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      ...o,
    }).then(async (r) => {
      if (!r.ok)
        throw Error(
          (await r.json().catch(() => ({}))).error || "Request failed",
        );
      return r.status === 204 ? null : r.json();
    }),
  flexApi = (p: string, o?: RequestInit) =>
    fetch(`${base}/api/flex${p}`, {
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      ...o,
    }).then(async (r) => {
      if (!r.ok)
        throw Error(
          (await r.json().catch(() => ({}))).error || "Request failed",
        );
      return r.status === 204 ? null : r.json();
    });
const accountTypes = ["Asset", "Liability", "Equity", "Revenue", "Expense"] as const;

const numberValue = (value: any) => {
  const parsed = Number(
    value?.$numberDecimal ?? value?.toString?.() ?? value ?? 0,
  );
  return Number.isFinite(parsed) ? parsed : 0;
};
// Balances are stored debit positive (credit negative); shown as amount + Dr/Cr.
const drCrLabel = (value: any) => (numberValue(value) < 0 ? "Cr" : numberValue(value) > 0 ? "Dr" : "");
const inr = (v: any) =>
  new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2,
  }).format(numberValue(v));
type AccountImportKind = "bankCash" | "apBill" | "apDebitNote" | "arInvoice" | "arCreditNote" | "journal" | "coa";
type ManualPartyEntryKind = "arInvoice" | "arCreditNote" | "apBill" | "apDebitNote";
const paymentMethods = ["Bank Transfer", "UPI", "Cheque", "Cash"];
const emptyPartyEntry = (kind: ManualPartyEntryKind, date: string) => ({
  kind,
  partyId: "",
  reference: "",
  linkedReference: "",
  documentDate: date,
  dueDate: date,
  amount: "",
  settledAmount: "",
  adjustedAmount: "",
  accountId: "",
  fromAccountId: "",
  toAccountId: "",
  notes: "",
});
const emptyBankForm = () => ({ mode: "Credit", transactionTypeId: "", transactionTypeName: "", bankCashAccountId: "", transferToAccountId: "", counterAccountId: "", creditContactId: "", debitContactId: "", amount: "", transactionDate: new Date().toISOString().slice(0, 10), reference: "", remarks: "", clientId: "", paymentMethod: "Bank Transfer", period: "", bankCharges: "", bankChargesAccountId: "", transactionFees: "", groupId: "" });

// Lists paged on the server: journals, payables, receivables, bank & cash,
// customer ledger, vendor ledger.
type ListKey = "j" | "ap" | "ar" | "bc" | "cu" | "v";
// Cached list data younger than this is shown without asking the server again.
const FRESH_MS = 15_000;
interface AccountsTableContextValue {
  listPaging: Record<ListKey, { page: number; size: number }>;
  listMeta: Record<ListKey, { totalCount: number; totalPages: number }>;
  setListPaging: React.Dispatch<
    React.SetStateAction<Record<ListKey, { page: number; size: number }>>
  >;
  loading: boolean;
}

const AccountsTableContext = createContext<AccountsTableContextValue | null>(null);

const tableScrollPositions = new Map<string, { left: number; top: number }>();

const isNotesColumn = (header: string, key: string) => {
  const h = String(header || "").toLowerCase();
  const k = String(key || "").toLowerCase();
  return (
    h.includes("note") ||
    h.includes("remark") ||
    h.includes("description") ||
    h.includes("memo") ||
    k.includes("note") ||
    k.includes("remark") ||
    k.includes("description") ||
    k.includes("memo") ||
    k.includes("rejectionremarks")
  );
};

const Table = ({
  rows,
  cols,
  showFooter = true,
  serverKey,
  tableId,
  loading: tableLoading,
}: {
  rows: any[];
  cols: [string, string, ((v: any, row: any) => React.ReactNode)?][];
  showFooter?: boolean;
  serverKey?: ListKey;
  tableId?: string;
  loading?: boolean;
}) => {
  const context = useContext(AccountsTableContext);
  const isLoading = tableLoading !== undefined ? tableLoading : Boolean(context?.loading);
  const clientPagination = useClientPagination(serverKey ? [] : rows);
  const displayedRows = serverKey ? rows : clientPagination.paginatedRows;
  const displayedCols = tableId === "ap-bills" || tableId === "ar-invoices"
    ? [...cols.filter((column) => column[0] !== "Actions"), ...cols.filter((column) => column[0] === "Actions")]
    : cols;
  const containerRef = useRef<HTMLDivElement>(null);
  const tableKey = tableId || serverKey || String(cols[0]?.[0] || "table");

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    tableScrollPositions.set(tableKey, {
      left: e.currentTarget.scrollLeft,
      top: e.currentTarget.scrollTop,
    });
  };

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const saved = tableScrollPositions.get(tableKey);
    if (saved) {
      if (el.scrollLeft !== saved.left) el.scrollLeft = saved.left;
      if (el.scrollTop !== saved.top) el.scrollTop = saved.top;
    }
  });

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const saved = tableScrollPositions.get(tableKey);
    if (!saved) return;
    const raf = requestAnimationFrame(() => {
      if (el && saved) {
        if (el.scrollLeft !== saved.left) el.scrollLeft = saved.left;
        if (el.scrollTop !== saved.top) el.scrollTop = saved.top;
      }
    });
    const timer = setTimeout(() => {
      if (el && saved) {
        if (el.scrollLeft !== saved.left) el.scrollLeft = saved.left;
        if (el.scrollTop !== saved.top) el.scrollTop = saved.top;
      }
    }, 50);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
  }, [displayedRows, tableKey]);

  return (
    <div className="overflow-hidden rounded-md border bg-white shadow-xs">
      <div
        ref={containerRef}
        onScroll={handleScroll}
        data-table-scroll={tableKey}
        className="overflow-x-auto max-h-[calc(100vh-280px)] overflow-y-auto accounts-scroll"
      >
        <table className="w-full text-sm text-left border-collapse min-w-full">
          <thead className="sticky top-0 z-20 bg-slate-100 dark:bg-muted shadow-xs border-b">
            <tr>
              {displayedCols.map((c) => {
                const isNotes = isNotesColumn(c[0], c[1]);
                return (
                  <th
                    key={c[0]}
                    className={`sticky top-0 z-20 bg-slate-100 dark:bg-muted px-4 py-3 text-left font-semibold text-xs tracking-wider uppercase text-slate-700 dark:text-slate-200 border-b whitespace-nowrap ${isNotes ? "min-w-[320px]" : "min-w-fit"
                      }`}
                  >
                    {c[0]}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {isLoading ? (
              <tr className="border-t">
                <td
                  colSpan={displayedCols.length}
                  className="px-4 py-16 text-center text-muted-foreground"
                >
                  <div className="flex flex-col items-center justify-center gap-3 py-6">
                    <div className="flex items-center justify-center h-10 w-10 rounded-full bg-emerald-50 dark:bg-emerald-950/50 text-primary ring-1 ring-emerald-200 dark:ring-emerald-800/60 shadow-xs">
                      <Loader2 className="h-5 w-5 animate-spin text-primary" />
                    </div>
                    <div className="space-y-0.5">
                      <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                        Loading data...
                      </p>
                      <p className="text-[11px] text-slate-400 dark:text-slate-500">
                        Please wait while records are being fetched
                      </p>
                    </div>
                  </div>
                </td>
              </tr>
            ) : displayedRows.length > 0 ? (
              displayedRows.map((r, i) => (
                <tr
                  key={r.id ?? i}
                  className="border-t hover:bg-slate-50/70 dark:hover:bg-slate-800/30 transition-colors"
                >
                  {displayedCols.map((c) => {
                    const isNotes = isNotesColumn(c[0], c[1]);
                    return (
                      <td
                        key={c[1]}
                        className={`px-4 py-3 align-middle text-sm ${isNotes
                          ? "min-w-[320px] max-w-[480px] whitespace-normal break-words text-slate-600 dark:text-slate-300"
                          : "whitespace-nowrap text-slate-800 dark:text-slate-100"
                          }`}
                      >
                        {c[2] ? c[2](r[c[1]], r) : String(r[c[1]] ?? "—")}
                      </td>
                    );
                  })}
                </tr>
              ))
            ) : (
              <tr className="border-t">
                <td
                  colSpan={displayedCols.length}
                  className="px-4 py-14 text-center text-muted-foreground"
                >
                  No records found.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {showFooter && context && (
        <DataPagination
          currentPage={
            serverKey
              ? context.listPaging[serverKey].page
              : clientPagination.currentPage
          }
          pageSize={
            serverKey ? context.listPaging[serverKey].size : clientPagination.pageSize
          }
          totalCount={
            serverKey
              ? context.listMeta[serverKey].totalCount
              : clientPagination.totalCount
          }
          totalPages={serverKey ? context.listMeta[serverKey].totalPages : undefined}
          onPageChange={(page) =>
            serverKey
              ? context.setListPaging((current) => ({
                ...current,
                [serverKey]: { ...current[serverKey], page },
              }))
              : clientPagination.setCurrentPage(page)
          }
          onPageSizeChange={(size) =>
            serverKey
              ? context.setListPaging((current) => ({
                ...current,
                [serverKey]: { page: 1, size },
              }))
              : clientPagination.setPageSize(size)
          }
          loading={context.loading}
        />
      )}
    </div>
  );
};

// Pager for the server-paged lists that are not tables (the ledgers).
const LedgerPager = ({ listKey }: { listKey: ListKey }) => {
  const context = useContext(AccountsTableContext);
  if (!context) return null;
  return (
    <DataPagination
      currentPage={context.listPaging[listKey].page}
      pageSize={context.listPaging[listKey].size}
      totalCount={context.listMeta[listKey].totalCount}
      totalPages={context.listMeta[listKey].totalPages}
      pageSizeOptions={[10, 25, 50, 100]}
      onPageChange={(page) => context.setListPaging((current) => ({ ...current, [listKey]: { ...current[listKey], page } }))}
      onPageSizeChange={(size) => context.setListPaging((current) => ({ ...current, [listKey]: { page: 1, size } }))}
      loading={context.loading}
    />
  );
};

export default function Accounts() {
  const { can } = useAuth();
  const { toast } = useToast();
  const [summary, setSummary] = useState<any>({}),
    [coa, setCoa] = useState<any[]>([]),
    [journals, setJournals] = useState<any[]>([]),
    [ap, setAp] = useState<any[]>([]),
    [ar, setAr] = useState<any[]>([]),
    [customers, setCustomers] = useState<any[]>([]),
    [vendors, setVendors] = useState<any[]>([]),
    [crmClients, setCrmClients] = useState<any[]>([]),
    [crmVendors, setCrmVendors] = useState<any[]>([]),
    [masters, setMasters] = useState<any>({ transactionTypes: [], sourceRegistry: {} }),
    [bankCash, setBankCash] = useState<any[]>([]),
    [bankDecision, setBankDecision] = useState<{ row: any; remarks: string } | null>(null),
    // The open tab is kept for the browser session, so leaving Accounts and
    // coming back returns to it.
    [activeTab, setActiveTabState] = useState(() => sessionStorage.getItem("accounts.activeTab") || "dashboard"),
    [search, setSearch] = useState(""),
    [debouncedSearch, setDebouncedSearch] = useState(""),
    [fromDate, setFromDate] = useState(""),
    [toDate, setToDate] = useState(""),
    [apStatusFilter, setApStatusFilter] = useState("All"),
    [apApprovalFilter, setApApprovalFilter] = useState("All"),
    [apFromDate, setApFromDate] = useState(""),
    [apToDate, setApToDate] = useState(""),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [paymentAr, setPaymentAr] = useState<any | null>(null),
    [paymentAp, setPaymentAp] = useState<any | null>(null),
    [expandedCustomers, setExpandedCustomers] = useState<Record<string, boolean>>({}),
    [expandedVendors, setExpandedVendors] = useState<Record<string, boolean>>({}),
    [paymentAmount, setPaymentAmount] = useState(""),
    [paymentApAmount, setPaymentApAmount] = useState(""),
    [apSettlementAccountId, setApSettlementAccountId] = useState(""),
    [arFromDate, setArFromDate] = useState(""),
    [arToDate, setArToDate] = useState(""),
    [arCustomer, setArCustomer] = useState("All"),
    [submitting, setSubmitting] = useState(false),
    [settlement, setSettlement] = useState<{
      kind: "ap" | "ar";
      row: any;
    } | null>(null),
    [settlementAmount, setSettlementAmount] = useState(""),
    [manualType, setManualType] = useState<"account" | "journal" | null>(null),
    [manual, setManual] = useState<any>({});
  const bankCashContacts = useMemo(() => {
    const map = new Map<string | number, any>();
    (crmClients || []).forEach((c) => { if (c && c.id) map.set(c.id, c); });
    (crmVendors || []).forEach((v) => { if (v && v.id) map.set(v.id, { ...v, type: v.type || "vendor" }); });
    return Array.from(map.values()).sort((a, b) =>
      String(a.displayName || a.name).localeCompare(String(b.displayName || b.name))
    );
  }, [crmClients, crmVendors]);
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const [accountImport, setAccountImport] = useState<AccountImportKind | null>(null);
  const [accountImportRows, setAccountImportRows] = useState<any[]>([]);
  const [accountImportFile, setAccountImportFile] = useState("");
  const [accountImportOptions, setAccountImportOptions] = useState<any | null>(null);
  const [partyEntry, setPartyEntry] = useState<any | null>(null);
  const [partyEntryCandidates, setPartyEntryCandidates] = useState<any[]>([]);
  const [apSubTab, setApSubTab] = useState("bills");
  const [arSubTab, setArSubTab] = useState("invoices");
  const [listPaging, setListPaging] = useState<
    Record<ListKey, { page: number; size: number }>
  >({
    j: { page: 1, size: 10 },
    ap: { page: 1, size: 10 },
    ar: { page: 1, size: 10 },
    bc: { page: 1, size: 10 },
    cu: { page: 1, size: 25 },
    v: { page: 1, size: 25 },
  });
  const [listMeta, setListMeta] = useState<
    Record<ListKey, { totalCount: number; totalPages: number }>
  >({
    j: { totalCount: 0, totalPages: 0 },
    ap: { totalCount: 0, totalPages: 0 },
    ar: { totalCount: 0, totalPages: 0 },
    bc: { totalCount: 0, totalPages: 0 },
    cu: { totalCount: 0, totalPages: 0 },
    v: { totalCount: 0, totalPages: 0 },
  });
  const setActiveTab = (tab: string) => {
    sessionStorage.setItem("accounts.activeTab", tab);
    setActiveTabState(tab);
  };
  // Back to page 1 of every list when a filter changes.
  const resetListPages = () =>
    setListPaging((current) =>
      (Object.keys(current) as ListKey[]).every((key) => current[key].page === 1)
        ? current
        : (Object.fromEntries((Object.keys(current) as ListKey[]).map((key) => [key, { ...current[key], page: 1 }])) as typeof current),
    );
  // Search reaches the server once typing pauses, not on every key.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(search.trim());
      resetListPages();
    }, 350);
    return () => window.clearTimeout(timer);
  }, [search]);
  const [apPayment, setApPayment] = useState({
    paymentDate: new Date().toISOString().slice(0, 10),
    paymentMode: "Bank Transfer",
    bankAccount: "Cash in Hand (1030)",
    transactionReference: "",
    notes: "",
    attachmentName: "",
  });
  const [arPayment, setArPayment] = useState({
    paymentDate: new Date().toISOString().slice(0, 10),
    paymentMethod: "Bank Transfer",
    bankCharges: "0",
    chargesAccountId: "",
    tdsAmount: "0",
    tdsAccountId: "",
    reference: "",
    notes: "",
    settlementAccountId: "",
    fromAccountId: "",
    receiptId: "",
    period: "",
    transactionFees: "",
  });
  const [apPaymentForm, setApPaymentForm] = useState({
    paymentDate: new Date().toISOString().slice(0, 10),
    paymentMethod: "Bank Transfer",
    bankCharges: "0",
    chargesAccountId: "",
    tdsAmount: "0",
    tdsAccountId: "",
    reference: "",
    notes: "",
    settlementAccountId: "",
    fromAccountId: "",
    toAccountId: "",
    paymentId: "",
    period: "",
    transactionFees: "",
  });
  const [bankForm, setBankForm] = useState(emptyBankForm);
  const [bankFormKey, setBankFormKey] = useState(0);
  // The Bank & Cash form opens in a dialog from "New Transaction"; closing it
  // discards the half-filled entry.
  const [bankFormOpen, setBankFormOpen] = useState(false);
  const [bankGroups, setBankGroups] = useState<{ id: number; name: string; statementHead: string }[]>([]);
  const [classifyRow, setClassifyRow] = useState<{ row: any; groupId: string; counterAccountId: string } | null>(null);
  const bankTransferSameAccount = bankForm.mode === "Transfer" && Boolean(bankForm.bankCashAccountId) && String(bankForm.bankCashAccountId) === String(bankForm.transferToAccountId);
  const [accountDocument, setAccountDocument] = useState<any | null>(null);
  const [historyModal, setHistoryModal] = useState<{
    title: string;
    reference?: string;
    contactName?: string;
    payments: any[];
  } | null>(null);
  const [activeHistoryIdx, setActiveHistoryIdx] = useState(0);
  const [openingParty, setOpeningParty] = useState<OpeningBalanceParty | null>(null);
  const [coaBulkKind, setCoaBulkKind] = useState<"customer" | "vendor" | null>(null);
  const [ledgerPaymentParty, setLedgerPaymentParty] = useState<
    (LedgerPaymentParty & { preselectIds?: number[]; preselectAll?: boolean; source?: "ledger" | "payables" | "receivables" | "coa" }) | null
  >(null);
  const [copiedRef, setCopiedRef] = useState(false);
  const accountTabGroups = [
    {
      group: "Overview",
      icon: LayoutDashboard,
      badgeStyle:
        "bg-emerald-50/90 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300 border-emerald-200/70 dark:border-emerald-800/60",
      tabs: [
        ["dashboard", "Dashboard", "accounts.finance_dashboard.view", LayoutDashboard] as const,
      ],
    },
    {
      group: "Daily Work",
      icon: Briefcase,
      badgeStyle:
        "bg-sky-50/90 text-sky-700 dark:bg-sky-950/50 dark:text-sky-300 border-sky-200/70 dark:border-sky-800/60",
      tabs: [
        ["bankcash", "Bank & Cash", "accounts.bank_cash.view", Wallet] as const,
        ["ar", "Receivables", "accounts.accounts_receivable.view", ArrowDownLeft] as const,
        ["ap", "Payables", "accounts.accounts_payable.view", ArrowUpRight] as const,
        // The Party Ledger replaces the Customer and Vendor Ledger tabs (hidden
        // for one release before their code is removed).
        ["party", "Party Ledger", "accounts.party_ledger.view", Users] as const,
      ],
    },
    {
      group: "Reports",
      icon: FileBarChart,
      badgeStyle:
        "bg-purple-50/90 text-purple-700 dark:bg-purple-950/50 dark:text-purple-300 border-purple-200/70 dark:border-purple-800/60",
      tabs: [
        ["statements", "Financial Statements", "accounts.financial_statements.view", FileSpreadsheet] as const,
        ["journals", "Journal Entries", "accounts.journal_entries.view", BookOpen] as const,
      ],
    },
    {
      group: "Setup & Audit",
      icon: Sliders,
      badgeStyle:
        "bg-amber-50/90 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300 border-amber-200/70 dark:border-amber-800/60",
      tabs: [
        ["coa", "Chart of Accounts", "accounts.chart_of_accounts.view", Layers] as const,
        ["groups", "Groups", "accounts.groups.view", Tags] as const,
        ["tally", "Tally Export", "accounts.tally.view", Download] as const,
      ],
    },
  ];
  // Until roles get accounts.party_ledger (scripts: party-ledger:grant),
  // viewing both old ledgers also opens the Party Ledger.
  const canPartyLedger = (action: "view" | "update" | "export") =>
    can(`accounts.party_ledger.${action}`) ||
    (can(`accounts.customer_ledger.${action === "export" ? "view" : action}`) && can(`accounts.vendor_ledger.${action === "export" ? "view" : action}`));
  const canTab = (permission: string) => (permission === "accounts.party_ledger.view" ? canPartyLedger("view") : can(permission));
  const visibleAccountGroups = accountTabGroups
    .map((section) => ({
      ...section,
      tabs: section.tabs.filter(([, , permission]) => canTab(permission)),
    }))
    .filter((section) => section.tabs.length);
  const visibleAccountTabs = visibleAccountGroups.flatMap((section) => section.tabs);
  const today = new Intl.DateTimeFormat("en-CA").format(new Date());
  const openManual = (
    type: "account" | "journal",
    seed: any = {},
  ) => {
    setManualType(type);
    setError("");
    setManual({
      entryDate: today,
      accountCode: "",
      accountName: "",
      accountType: "Asset",
      description: "",
      reference: "",
      debitAccountId: "",
      creditAccountId: "",
      amount: "",
      memo: "",
      ...seed,
      // The form takes a positive amount and a Dr/Cr side.
      openingBalance: seed.openingBalance !== undefined || seed.currentBalance !== undefined ? Math.abs(numberValue(seed.openingBalance ?? seed.currentBalance)) : "",
      openingBalanceSide: numberValue(seed.openingBalance ?? seed.currentBalance) < 0 ? "Cr" : seed.id ? "Dr" : ["Liability", "Equity", "Revenue"].includes(String(seed.accountType)) ? "Cr" : "Dr",
    });
  };
  const setManualField = (key: string, value: any) =>
    setManual((current: any) => ({ ...current, [key]: value }));
  const setPartyEntryField = (key: string, value: any) =>
    setPartyEntry((current: any) => ({ ...current, [key]: value }));
  const loadPartyEntryCandidates = async (kind: ManualPartyEntryKind, partyId: string) => {
    if (kind === "arCreditNote") {
      setPartyEntryCandidates(await api(`/receivable-documents?mode=credit-note&clientId=${partyId}`));
    } else if (kind === "apDebitNote") {
      setPartyEntryCandidates(await api(`/payable-documents?mode=debit-note&vendorId=${partyId}`));
    }
  };
  const openPartyEntry = (kind: ManualPartyEntryKind, existing?: any) => {
    setError("");
    const arAcc = String(coa.find((a: any) => a.accountCode === "1100" && a.isActive !== false)?.id || "");
    const apAcc = String(coa.find((a: any) => a.accountCode === "2100" && a.isActive !== false)?.id || "");
    const bankAcc = String(coa.find((a: any) => a.accountCode !== "1100" && a.accountCode !== "2100" && a.isActive !== false)?.id || "");
    const isAr = kind.startsWith("ar");
    const baseEntry = existing ? {
      ...existing,
      kind,
      settledAmount: String(existing.receivedAmount ?? existing.paidAmount ?? existing.settledAmount ?? ""),
      fromAccountId: existing.fromAccountId ? String(existing.fromAccountId) : (isAr ? arAcc : bankAcc),
      toAccountId: existing.toAccountId ? String(existing.toAccountId) : (isAr ? bankAcc : apAcc),
    } : {
      ...emptyPartyEntry(kind, today),
      fromAccountId: isAr ? arAcc : bankAcc,
      toAccountId: isAr ? bankAcc : apAcc,
    };
    setPartyEntry(baseEntry);
    setPartyEntryCandidates([]);
  };
  const submitPartyEntry = async () => {
    if (!partyEntry) return;
    const isAr = partyEntry.kind.startsWith("ar");
    const isNote = partyEntry.kind.endsWith("CreditNote") || partyEntry.kind.endsWith("DebitNote");
    const amount = numberValue(partyEntry.amount);
    const settledAmount = numberValue(partyEntry.settledAmount);
    const adjustedAmount = numberValue(partyEntry.adjustedAmount);
    if (!partyEntry.partyId || !partyEntry.reference.trim() || !partyEntry.documentDate || !partyEntry.dueDate || !(amount > 0)) {
      setError("Complete all required fields and enter an amount greater than zero.");
      return;
    }
    if (settledAmount < 0 || adjustedAmount < 0 || settledAmount + adjustedAmount > amount + 0.009) {
      setError(`${isAr ? "Received" : "Paid"} and adjusted amounts must be non-negative and cannot exceed the amount.`);
      return;
    }
    if (isNote && (!partyEntry.linkedReference || !partyEntry.accountId)) {
      setError(`${isAr ? "Linked Invoice" : "Against Bill"} and Account Name are required.`);
      return;
    }
    if (!isNote && settledAmount > 0) {
      if (!partyEntry.fromAccountId || !partyEntry.toAccountId) {
        setError(`From Account and To Account are required when a ${isAr ? "Received" : "Paid"} Amount is specified.`);
        return;
      }
    }
    setSubmitting(true);
    setError("");
    try {
      const body = isAr
        ? {
          clientId: Number(partyEntry.partyId),
          invoiceNumber: partyEntry.reference.trim(),
          creditNoteNumber: isNote ? partyEntry.reference.trim() : "",
          linkedInvoiceNumber: isNote ? partyEntry.linkedReference : "",
          invoiceDate: partyEntry.documentDate,
          dueDate: partyEntry.dueDate,
          amount,
          receivedAmount: isNote ? amount : settledAmount,
          adjustedAmount: isNote ? 0 : adjustedAmount,
          coaAccountId: isNote ? Number(partyEntry.accountId) : null,
          fromAccountId: !isNote && settledAmount > 0 ? Number(partyEntry.fromAccountId) : undefined,
          toAccountId: !isNote && settledAmount > 0 ? Number(partyEntry.toAccountId) : undefined,
          settlementAccountId: !isNote && settledAmount > 0 ? Number(partyEntry.toAccountId) : undefined,
          entryType: isNote ? "Credit Note" : "Invoice",
          notes: partyEntry.notes || "",
          sourceType: "Manual",
        }
        : {
          vendorId: Number(partyEntry.partyId),
          billNumber: partyEntry.reference.trim(),
          againstBillNumber: isNote ? partyEntry.linkedReference : "",
          billDate: partyEntry.documentDate,
          dueDate: partyEntry.dueDate,
          amount,
          paidAmount: isNote ? amount : settledAmount,
          adjustedAmount: isNote ? 0 : adjustedAmount,
          coaAccountId: isNote ? Number(partyEntry.accountId) : null,
          fromAccountId: !isNote && settledAmount > 0 ? Number(partyEntry.fromAccountId) : undefined,
          toAccountId: !isNote && settledAmount > 0 ? Number(partyEntry.toAccountId) : undefined,
          settlementAccountId: !isNote && settledAmount > 0 ? Number(partyEntry.fromAccountId) : undefined,
          entryType: isNote ? "Debit Note" : "Bill",
          notes: partyEntry.notes || "",
          sourceType: "Manual",
        };
      await api(isAr ? "/ar" : "/ap", { method: "POST", body: JSON.stringify(body) });
      setPartyEntry(null);
      setPartyEntryCandidates([]);
      if (isAr) {
        setArSubTab(isNote ? "credit-notes" : "invoices");
        setListPaging((current) => ({ ...current, ar: { ...current.ar, page: 1 } }));
      } else {
        setApSubTab(isNote ? "debit-notes" : "bills");
        setListPaging((current) => ({ ...current, ap: { ...current.ap, page: 1 } }));
      }
      await load();
      toast({ title: `${isNote ? (isAr ? "Credit note" : "Debit note") : (isAr ? "Invoice" : "Bill")} added successfully` });
    } catch (e: any) {
      setError(e.message || "Unable to save entry");
    } finally {
      setSubmitting(false);
    }
  };
  const submitManual = async () => {
    if (!manualType) return;
    setSubmitting(true);
    setError("");
    try {
      if (manualType === "account") {
        if (!manual.accountCode?.trim() || !manual.accountName?.trim()) {
          throw Error("Account Code and Account Name are required.");
        }
        await api(manual.id ? `/coa/${manual.id}` : "/coa", {
          method: manual.id ? "PATCH" : "POST",
          body: JSON.stringify({
            accountCode: manual.accountCode?.trim(),
            accountName: manual.accountName?.trim(),
            accountType: manual.accountType,
            description: manual.description || "",
            openingBalance: Math.abs(numberValue(manual.openingBalance ?? manual.currentBalance)),
            openingBalanceSide: manual.openingBalanceSide === "Cr" ? "Cr" : "Dr",
            isActive: manual.isActive !== false,
          }),
        });
      }
      if (manualType === "journal") {
        if (manual.entryDate && manual.entryDate > today) {
          throw Error("Entry Date cannot be a future date");
        }
        const debitAccount = coa.find(
          (account) => String(account.id) === String(manual.debitAccountId),
        );
        const creditAccount = coa.find(
          (account) => String(account.id) === String(manual.creditAccountId),
        );
        const amount = numberValue(manual.amount);
        if (
          !debitAccount ||
          !creditAccount ||
          debitAccount.id === creditAccount.id ||
          amount <= 0
        ) {
          throw Error(
            "Choose two different accounts and enter a positive amount.",
          );
        }
        if (!manual.reference?.trim() || !manual.description?.trim()) {
          throw Error("Reference and Description are required.");
        }
        await api("/journal-entries", {
          method: "POST",
          body: JSON.stringify({
            entryDate: manual.entryDate || today,
            reference: manual.reference?.trim(),
            description: manual.description?.trim(),
            sourceType: "Manual",
            sourceId: null,
            metadata: { notes: manual.notes || manual.memo || "" },
            lines: [
              {
                accountId: debitAccount.id,
                accountCode: debitAccount.accountCode,
                accountName: debitAccount.accountName,
                debit: amount,
                credit: 0,
                memo: manual.memo || "",
              },
              {
                accountId: creditAccount.id,
                accountCode: creditAccount.accountCode,
                accountName: creditAccount.accountName,
                debit: 0,
                credit: amount,
                memo: manual.memo || "",
              },
            ],
          }),
        });
      }
      setManualType(null);
      setManual({});
      await load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSubmitting(false);
    }
  };
  const listingDateQuery = () => {
    const params = new URLSearchParams();
    if (fromDate) params.set("dateFrom", fromDate);
    if (toDate) params.set("dateTo", toDate);
    if (debouncedSearch) params.set("search", debouncedSearch);
    const query = params.toString();
    return query ? `&${query}` : "";
  };
  const withListingDates = (path: string) => {
    const query = listingDateQuery();
    if (!query) return path;
    return `${path}${path.includes("?") ? query : `?${query.slice(1)}`}`;
  };
  // Posted documents are deleted by reversal with approval (Delete Approve).
  const [deletionRefresh, setDeletionRefresh] = useState(0);
  // Bumped after an opening balance or ledger payment so the Party Ledger reloads.
  const [partyRefresh, setPartyRefresh] = useState(0);
  const { requestDelete, deleteDialog } = useDeleteDocument(() => {
    setDeletionRefresh((value) => value + 1);
    setHistoryModal(null);
    setActiveHistoryIdx(0);
    void load();
  });
  // Each tab loads only its own list; the option lists (accounts, parties,
  // groups) feed forms on every tab. Results are cached in the app query
  // client: switching tabs, or leaving Accounts and coming back, shows the
  // cached data at once and refreshes it in the background when older than
  // FRESH_MS. A write (any non-GET through api) marks the cache stale.
  const latestPath = useRef<Record<string, string>>({});
  const loadSeq = useRef(0);
  const pageQuery = (key: ListKey) => `page=${listPaging[key].page}&pageSize=${listPaging[key].size}`;
  const applyLoaded = (k: string, v: any) => {
    if (k === "s") setSummary(v);
    if (k === "c") setCoa(v as any[]);
    if (k === "paymentCoa") setCoa(v as any[]);
    if (k === "bankOptions") {
      const options = v as any;
      if (options.accounts.length) setCoa(options.accounts);
      setCrmClients(options.clients);
      setBankGroups(options.groups || []);
    }
    if (k === "clients") setCrmClients(v as any[]);
    if (k === "vendorsOpt") setCrmVendors(v as any[]);
    if (k === "j" || k === "ap" || k === "ar" || k === "bc" || k === "cu" || k === "v") {
      const response = v as any;
      const items = response.items || [];
      if (k === "j") setJournals(items);
      if (k === "ap") setAp(items);
      if (k === "ar") setAr(items);
      if (k === "bc") setBankCash(items);
      if (k === "cu") setCustomers(items);
      if (k === "v") setVendors(items);
      setListMeta((current) => ({
        ...current,
        [k]: {
          totalCount: Number(response.totalCount ?? response.total ?? 0),
          totalPages: Number(response.totalPages ?? 0),
        },
      }));
    }
  };
  const load = async ({ force = true }: { force?: boolean } = {}) => {
    const seq = ++loadSeq.current;
    setError("");
    const fullCoa = can("accounts.chart_of_accounts.view");
    const bankOptions = can("accounts.bank_cash.view") && !fullCoa;
    const tab = activeTab;
    const calls = [
      ...(tab === "dashboard" && can("accounts.finance_dashboard.view")
        ? [["s", "/dashboard-summary"]]
        : []),
      ...(fullCoa || (!bankOptions && can("accounts.journal_entries.view") && !can("accounts.accounts_receivable.edit") && !can("accounts.accounts_payable.edit"))
        ? [["c", "/coa"]]
        : []),
      ...(!fullCoa && !bankOptions &&
        (can("accounts.accounts_receivable.edit") ||
          can("accounts.accounts_payable.edit"))
        ? [["paymentCoa", `/payment-accounts?context=${can("accounts.accounts_receivable.edit") ? "ar" : "ap"}`]]
        : []),
      ...(can("accounts.accounts_receivable.view") && !bankOptions ? [["clients", "/party-options?type=client&context=ar"]] : []),
      ...(can("accounts.bank_cash.view")
        ? [["bankOptions", `/bank-cash-transactions/options${fullCoa ? "?clientsOnly=1" : ""}`]] : []),
      ...(can("accounts.accounts_payable.view") ? [["vendorsOpt", "/party-options?type=vendor&context=ap"]] : []),
      ...(tab === "bankcash" && can("accounts.bank_cash.view")
        ? [["bc", withListingDates(`/bank-cash-transactions?excludeOpening=true&${pageQuery("bc")}`)]]
        : []),
      ...(tab === "journals" && can("accounts.journal_entries.view")
        ? [["j", withListingDates(`/journal-entries?skip=${(listPaging.j.page - 1) * listPaging.j.size}&limit=${listPaging.j.size}`)]]
        : []),
      ...(tab === "ap" && can("accounts.accounts_payable.view")
        ? [["ap", withListingDates(`/ap?skip=${(listPaging.ap.page - 1) * listPaging.ap.size}&limit=${listPaging.ap.size}`)]]
        : []),
      ...(tab === "ar" && can("accounts.accounts_receivable.view")
        ? [["ar", withListingDates(`/ar?skip=${(listPaging.ar.page - 1) * listPaging.ar.size}&limit=${listPaging.ar.size}`)]]
        : []),
      ...(tab === "customers" && can("accounts.customer_ledger.view")
        ? [["cu", withListingDates(`/customer-ledger?${pageQuery("cu")}`)]]
        : []),
      ...(tab === "vendors" && can("accounts.vendor_ledger.view")
        ? [["v", withListingDates(`/vendor-ledger?${pageQuery("v")}`)]]
        : []),
    ] as string[][];
    // Show what is cached straight away; spin only for data never loaded.
    let missing = false;
    for (const [k, p] of calls) {
      latestPath.current[k] = p;
      const cached = appQueryClient.getQueryData(["accounts", p]);
      if (cached !== undefined) applyLoaded(k, cached);
      else missing = true;
    }
    if (missing) setLoading(true);
    await Promise.all(
      calls.map(async ([k, p]) => {
        const state = appQueryClient.getQueryState(["accounts", p]);
        const fresh = state?.data !== undefined && !state.isInvalidated && Date.now() - state.dataUpdatedAt < FRESH_MS;
        if (!force && fresh) return;
        try {
          const v = await api(p);
          appQueryClient.setQueryData(["accounts", p], v);
          // A newer request for this list (other page / filter) wins.
          if (latestPath.current[k] === p) applyLoaded(k, v);
        } catch (e: any) {
          if (latestPath.current[k] === p) setError(e.message);
        }
      }),
    );
    if (seq === loadSeq.current) setLoading(false);
  };
  useEffect(() => {
    void load({ force: false });
  }, [
    activeTab,
    listPaging.j.page,
    listPaging.j.size,
    listPaging.ap.page,
    listPaging.ap.size,
    listPaging.ar.page,
    listPaging.ar.size,
    listPaging.bc.page,
    listPaging.bc.size,
    listPaging.cu.page,
    listPaging.cu.size,
    listPaging.v.page,
    listPaging.v.size,
    fromDate,
    toDate,
    debouncedSearch,
  ]);
  useEffect(() => {
    if (
      visibleAccountTabs.length &&
      !visibleAccountTabs.some(([value]) => value === activeTab)
    )
      setActiveTab(visibleAccountTabs[0][0]);
  }, [activeTab, visibleAccountTabs.map(([value]) => value).join("|")]);
  const reconcile = async () => {
    setLoading(true);
    setError("");
    try {
      await api("/reconcile", { method: "POST" });
      await load();
    } catch (e: any) {
      setError(e.message);
      setLoading(false);
    }
  };
  const [lockingLedger, setLockingLedger] = useState(false);
  const handleLockLedger = async () => {
    setLockingLedger(true);
    try {
      await lockModule("ledger");
    } catch {
      notifyModuleLocked("ledger");
    } finally {
      setLockingLedger(false);
    }
  };
  const toggleCustomer = (key: string) =>
    setExpandedCustomers((current) => ({ ...current, [key]: !current[key] }));
  const toggleVendor = (key: string) =>
    setExpandedVendors((current) => ({ ...current, [key]: !current[key] }));
  const [expandedTypes, setExpandedTypes] = useState<Record<string, boolean>>({
    Asset: true,
    Liability: true,
    Equity: true,
    Revenue: true,
    Expense: true,
  });
  const [expandedAccounts, setExpandedAccounts] = useState<Record<string, boolean>>({});

  const toggleType = (type: string) =>
    setExpandedTypes((current) => ({ ...current, [type]: !current[type] }));
  const toggleAccount = (id: string | number) =>
    setExpandedAccounts((current) => ({ ...current, [id]: !current[id] }));

  const setListingFromDate = (value: string) => {
    setFromDate(value);
    resetListPages();
  };
  const setListingToDate = (value: string) => {
    setToDate(value);
    resetListPages();
  };
  const clearListingDates = () => {
    setFromDate("");
    setToDate("");
    resetListPages();
  };
  const match = (x: any) => JSON.stringify(x).toLowerCase().includes(search.toLowerCase()),
    f = (xs: any[]) => xs.filter(match);
  const outstanding = (row: any) =>
    Math.max(
      0,
      numberValue(row.amount) -
      numberValue(row.receivedAmount) -
      numberValue(row.adjustedAmount),
    );
  const payableOutstanding = (row: any) =>
    Math.max(
      0,
      numberValue(row?.amount) -
      numberValue(row?.paidAmount) -
      numberValue(row?.adjustedAmount),
    );
  // Bulk selection in Pending Bills / Pending Invoices: one party at a time,
  // paid together as a single bulk transaction.
  const [bulkSelection, setBulkSelection] = useState<{
    kind: "customer" | "vendor";
    partyId: number;
    partyName: string;
    ids: number[];
  } | null>(null);
  const bulkEligible = (row: any, kind: "customer" | "vendor") =>
    row.approvalStatus === "Approved" &&
    Boolean(kind === "vendor" ? row.vendorId : row.clientId) &&
    (kind === "vendor" ? payableOutstanding(row) : outstanding(row)) > 0.009;
  const toggleBulkRow = (row: any, kind: "customer" | "vendor", checked: boolean) => {
    const partyId = Number(kind === "vendor" ? row.vendorId : row.clientId);
    const partyName = String((kind === "vendor" ? row.vendorDisplay || row.vendorName : row.customerDisplay || row.clientName) || "");
    setBulkSelection((current) => {
      if (!checked) {
        if (!current) return null;
        const ids = current.ids.filter((id) => id !== Number(row.id));
        return ids.length ? { ...current, ids } : null;
      }
      if (current && (current.kind !== kind || current.partyId !== partyId)) {
        toast({
          title: `One ${kind === "vendor" ? "vendor" : "customer"} at a time`,
          description: `${current.partyName} is already selected. Pay those first or clear the selection.`,
          variant: "destructive",
        });
        return current;
      }
      return { kind, partyId, partyName, ids: [...new Set([...(current?.ids || []), Number(row.id)])] };
    });
  };
  const bulkSelectColumn = (kind: "customer" | "vendor"): [string, string, (value: any, row: any) => React.ReactNode] => [
    "Select",
    "select",
    (_value: any, row: any) =>
      bulkEligible(row, kind) ? (
        <input
          type="checkbox"
          className="h-4 w-4 accent-primary"
          aria-label={`Select ${row.billNumber || row.invoiceNumber} for bulk ${kind === "vendor" ? "payment" : "receipt"}`}
          checked={Boolean(bulkSelection?.kind === kind && bulkSelection.ids.includes(Number(row.id)))}
          onChange={(event) => toggleBulkRow(row, kind, event.target.checked)}
        />
      ) : null,
  ];
  const openBulkSelection = (kind: "customer" | "vendor") => {
    if (!bulkSelection || bulkSelection.kind !== kind) return;
    setLedgerPaymentParty({
      kind,
      id: bulkSelection.partyId,
      name: bulkSelection.partyName,
      settled: 0,
      closing: 0,
      preselectIds: bulkSelection.ids,
      source: kind === "vendor" ? "payables" : "receivables",
    });
  };
  const bulkPayButton = (kind: "customer" | "vendor") =>
    bulkSelection?.kind === kind ? (
      <>
        <Button variant="outline" onClick={() => setBulkSelection(null)}>Clear selection</Button>
        <Button onClick={() => openBulkSelection(kind)}>
          <CreditCard className="mr-1.5 h-4 w-4" />
          {kind === "vendor" ? "Pay" : "Receive"} selected ({bulkSelection.ids.length}) – {bulkSelection.partyName}
        </Button>
      </>
    ) : null;
  const saveSettlement = async () => {
    if (!settlement) return;
    const amount = numberValue(settlementAmount);
    const field = settlement.kind === "ap" ? "paidAmount" : "receivedAmount";
    const remaining = Math.max(
      0,
      numberValue(settlement.row.amount) -
      numberValue(settlement.row[field]) -
      numberValue(settlement.row.adjustedAmount),
    );
    if (!(amount > 0) || amount > remaining + 0.009) {
      setError(
        "Enter an amount greater than zero and not more than the balance.",
      );
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      if (settlement.kind === "ap") {
        await flexApi("/vendor-payments", {
          method: "POST",
          body: JSON.stringify({
            vendorName: settlement.row.vendorName,
            invoiceReference: settlement.row.billNumber,
            payableId: settlement.row.id,
            amount,
            settlementAccountId: Number(apSettlementAccountId),
            recordImmediately: true,
            ...apPayment,
          }),
        });
      } else {
        await api(`/${settlement.kind}/${settlement.row.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            [field]: numberValue(settlement.row[field]) + amount,
          }),
        });
      }
      setSettlement(null);
      setSettlementAmount("");
      await load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSubmitting(false);
    }
  };
  const openSettlement = (kind: "ap" | "ar", row: any) => {
    const paidField = kind === "ap" ? "paidAmount" : "receivedAmount";
    const balance = Math.max(
      0,
      numberValue(row.amount) -
      numberValue(row[paidField]) -
      numberValue(row.adjustedAmount),
    );
    setSettlement({ kind, row });
    setSettlementAmount(balance.toFixed(2));
    if (kind === "ap") setApSettlementAccountId("");
    setError("");
  };
  const reviewAp = async (row: any, action: "approve" | "reject") => {
    const scrollY = window.scrollY;
    const tableKey = apSubTab === "debit-notes" ? "ap-debit-notes" : "ap-bills";
    const tableEl = document.querySelector(`[data-table-scroll="${tableKey}"]`) as HTMLDivElement | null;
    if (tableEl) {
      tableScrollPositions.set(tableKey, {
        left: tableEl.scrollLeft,
        top: tableEl.scrollTop,
      });
    }
    setActionLoadingId(`ap-${action}-${row.id}`);
    setError("");
    try {
      await api(`/ap/${row.id}/${action}`, {
        method: "POST",
        body: JSON.stringify({ remarks: action === "approve" ? "Approved" : "Rejected" }),
      });
      await load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setActionLoadingId(null);
      const restore = () => {
        window.scrollTo({ top: scrollY, behavior: "instant" });
        const el = document.querySelector(`[data-table-scroll="${tableKey}"]`) as HTMLDivElement | null;
        const saved = tableScrollPositions.get(tableKey);
        if (el && saved) {
          el.scrollLeft = saved.left;
          el.scrollTop = saved.top;
        }
      };
      requestAnimationFrame(restore);
      setTimeout(restore, 50);
    }
  };
  const openApPayment = (row: any) => {
    setPaymentAp(row);
    setPaymentApAmount(String(payableOutstanding(row)));
    // No preselected bank/cash account: the user chooses it.
    const defaultFrom = "";
    const payableAccount = coa.find((a) => a.accountCode === "2100" && a.isActive !== false);
    setApPaymentForm({
      paymentDate: new Date().toISOString().slice(0, 10),
      paymentMethod: "Bank Transfer",
      fromAccountId: defaultFrom,
      settlementAccountId: defaultFrom,
      toAccountId: String(payableAccount?.id || ""),
      paymentId: crypto.randomUUID(),
      reference: String(row.billNumber || row.reference || row.invoiceNumber || ""),
      notes: "",
      period: "",
      transactionFees: "",
      bankCharges: "0",
      chargesAccountId: "",
      tdsAmount: "0",
      tdsAccountId: "",
    });
    setError("");
  };
  const recordApPayment = async () => {
    if (!paymentAp) return;
    if (!apPaymentForm.paymentDate || !apPaymentForm.fromAccountId || !apPaymentForm.toAccountId) {
      setError("Payment Date, From Account and To Account are required");
      return;
    }
    const apAccountError = chargeAccountError("TDS Account", numberValue(apPaymentForm.tdsAmount), apPaymentForm.tdsAccountId) || chargeAccountError("Bank Charges Account", numberValue(apPaymentForm.bankCharges), apPaymentForm.chargesAccountId);
    if (apAccountError) { setError(apAccountError); return; }
    const amount = numberValue(paymentApAmount);
    if (!(amount > 0) || amount > payableOutstanding(paymentAp) + 0.009) {
      setError("Enter a payment amount greater than zero and not more than the balance.");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      if (paymentAp.sourceType === "Purchase Invoice" && paymentAp.sourceId) {
        await flexApi("/vendor-payments", {
          method: "POST",
          body: JSON.stringify({
            vendorName: paymentAp.vendorName,
            invoiceReference: paymentAp.billNumber,
            payableId: paymentAp.id,
            amount,
            settlementAccountId: Number(apPaymentForm.fromAccountId),
            fromAccountId: Number(apPaymentForm.fromAccountId),
            toAccountId: Number(apPaymentForm.toAccountId),
            recordImmediately: true,
            paymentDate: apPaymentForm.paymentDate,
            paymentMode: apPaymentForm.paymentMethod,
            paymentMethod: apPaymentForm.paymentMethod,
            transactionReference: apPaymentForm.reference,
            notes: apPaymentForm.notes,
            bankCharges: numberValue(apPaymentForm.bankCharges),
            tdsAmount: numberValue(apPaymentForm.tdsAmount),
            chargesAccountId: Number(apPaymentForm.chargesAccountId) || null,
            tdsAccountId: Number(apPaymentForm.tdsAccountId) || null,
          }),
        });
      } else {
        await api(`/ap/${paymentAp.id}/payment`, {
          method: "POST",
          body: JSON.stringify({
            amount,
            paymentDate: apPaymentForm.paymentDate,
            fromAccountId: Number(apPaymentForm.fromAccountId),
            toAccountId: Number(apPaymentForm.toAccountId),
            settlementAccountId: Number(apPaymentForm.fromAccountId),
            paymentMethod: apPaymentForm.paymentMethod,
            reference: apPaymentForm.reference,
            notes: apPaymentForm.notes,
            paymentId: apPaymentForm.paymentId,
            period: apPaymentForm.period,
            transactionFees: apPaymentForm.transactionFees,
            bankCharges: apPaymentForm.bankCharges,
            tdsAmount: numberValue(apPaymentForm.tdsAmount),
            chargesAccountId: Number(apPaymentForm.chargesAccountId) || null,
            tdsAccountId: Number(apPaymentForm.tdsAccountId) || null,
          }),
        });
      }
      setPaymentAp(null);
      setPaymentApAmount("");
      await load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSubmitting(false);
    }
  };
  const openPayment = (row: any) => {
    setPaymentAr(row);
    setPaymentAmount(String(outstanding(row)));
    setArPayment((value) => ({ ...value, paymentDate: new Date().toISOString().slice(0, 10), fromAccountId: String(coa.find((account) => account.accountCode === "1100" && account.isActive !== false)?.id || ""), settlementAccountId: "", receiptId: crypto.randomUUID(), reference: String(row.invoiceNumber || row.reference || row.billNumber || ""), notes: "", period: "", transactionFees: "", bankCharges: "0", chargesAccountId: "", tdsAmount: "0", tdsAccountId: "" }));
  };
  const reviewAr = async (row: any, action: "approve" | "reject") => {
    const scrollY = window.scrollY;
    const tableKey = arSubTab === "credit-notes" ? "ar-credit-notes" : "ar-invoices";
    const tableEl = document.querySelector(`[data-table-scroll="${tableKey}"]`) as HTMLDivElement | null;
    if (tableEl) {
      tableScrollPositions.set(tableKey, {
        left: tableEl.scrollLeft,
        top: tableEl.scrollTop,
      });
    }
    setActionLoadingId(`ar-${action}-${row.id}`);
    setError("");
    try {
      await api(`/ar/${row.id}/${action}`, {
        method: "POST",
        body: JSON.stringify({ remarks: action === "approve" ? "Approved" : "Rejected" }),
      });
      await load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setActionLoadingId(null);
      const restore = () => {
        window.scrollTo({ top: scrollY, behavior: "instant" });
        const el = document.querySelector(`[data-table-scroll="${tableKey}"]`) as HTMLDivElement | null;
        const saved = tableScrollPositions.get(tableKey);
        if (el && saved) {
          el.scrollLeft = saved.left;
          el.scrollTop = saved.top;
        }
      };
      requestAnimationFrame(restore);
      setTimeout(restore, 50);
    }
  };
  const receivePayment = async () => {
    if (!paymentAr) return;
    if (!arPayment.paymentDate || !arPayment.fromAccountId || !arPayment.settlementAccountId) { setError("Payment Date, From Account and To Account are required"); return; }
    const arAccountError = chargeAccountError("TDS Account", numberValue(arPayment.tdsAmount), arPayment.tdsAccountId) || chargeAccountError("Bank Charges Account", numberValue(arPayment.bankCharges), arPayment.chargesAccountId);
    if (arAccountError) { setError(arAccountError); return; }
    const amount = numberValue(paymentAmount);
    if (!(amount > 0) || amount > outstanding(paymentAr) + 0.009) {
      setError(
        "Enter a payment amount greater than zero and not more than the balance.",
      );
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      if (paymentAr.sourceType === "Sales Invoice" && paymentAr.sourceId) {
        await salesApi("/payments", {
          method: "POST",
          body: JSON.stringify({
            invoiceId: paymentAr.sourceId,
            amount,
            ...arPayment,
            fromAccountId: Number(arPayment.fromAccountId), toAccountId: Number(arPayment.settlementAccountId),
            bankCharges: numberValue(arPayment.bankCharges),
            tdsAmount: numberValue(arPayment.tdsAmount),
            chargesAccountId: Number(arPayment.chargesAccountId) || null,
            tdsAccountId: Number(arPayment.tdsAccountId) || null,
          }),
        });
      } else {
        await api(`/ar/${paymentAr.id}/payment`, {
          method: "POST",
          body: JSON.stringify({
            amount,
            paymentDate: arPayment.paymentDate,
            bankCharges: arPayment.bankCharges,
            tdsAmount: numberValue(arPayment.tdsAmount),
            chargesAccountId: Number(arPayment.chargesAccountId) || null,
            tdsAccountId: Number(arPayment.tdsAccountId) || null,
            settlementAccountId: Number(arPayment.settlementAccountId),
            fromAccountId: Number(arPayment.fromAccountId), toAccountId: Number(arPayment.settlementAccountId),
            paymentMethod: arPayment.paymentMethod, reference: arPayment.reference, notes: arPayment.notes,
            receiptId: arPayment.receiptId, period: arPayment.period, transactionFees: arPayment.transactionFees,
          }),
        });
      }
      setPaymentAr(null);
      setPaymentAmount("");
      await load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSubmitting(false);
    }
  };
  const readAccountFile = (file?: File | null) =>
    new Promise<any | null>((resolve, reject) => {
      if (!file) return resolve(null);
      const reader = new FileReader();
      reader.onload = () => resolve({ name: file.name, content: String(reader.result || "") });
      reader.onerror = () => reject(reader.error || new Error("Unable to read document"));
      reader.readAsDataURL(file);
    });
  const submitBankCash = async () => {
    setActionLoadingId("bank-cash-form-submit");
    setError("");
    try {
      const type = (masters.transactionTypes || []).find((row: any) => String(row.id) === String(bankForm.transactionTypeId));
      await api("/bank-cash-transactions", { method: "POST", body: JSON.stringify({ ...bankForm, transactionTypeName: bankForm.transactionTypeName || type?.name || "Bank/Cash Transaction", transactionTypeId: bankForm.transactionTypeId ? Number(bankForm.transactionTypeId) : undefined, bankCashAccountId: Number(bankForm.bankCashAccountId), transferToAccountId: bankForm.transferToAccountId ? Number(bankForm.transferToAccountId) : undefined, counterAccountId: bankForm.counterAccountId ? Number(bankForm.counterAccountId) : undefined, groupId: bankForm.groupId ? Number(bankForm.groupId) : undefined, creditContactId: bankForm.creditContactId ? Number(bankForm.creditContactId) : undefined, debitContactId: bankForm.debitContactId ? Number(bankForm.debitContactId) : undefined, clientId: bankForm.mode === "Credit" ? (bankForm.creditContactId ? Number(bankForm.creditContactId) : undefined) : bankForm.mode === "Debit" ? (bankForm.debitContactId ? Number(bankForm.debitContactId) : undefined) : undefined, amount: numberValue(bankForm.amount), document: accountDocument }) });
      // Keep the chosen Credit/Debit/Transfer mode for the next entry; clear
      // every account and contact, and remount the selects so none of them
      // keeps showing the previous entry's choice.
      setBankForm({ ...emptyBankForm(), mode: bankForm.mode });
      setBankFormKey((key) => key + 1);
      setAccountDocument(null);
      setBankFormOpen(false);
      await load();
    } catch (e: any) { setError(e.message); } finally { setActionLoadingId(null); }
  };
  const closeBankForm = () => {
    setBankFormOpen(false);
    setBankForm(emptyBankForm());
    setBankFormKey((key) => key + 1);
    setAccountDocument(null);
  };
  const saveClassification = async () => {
    if (!classifyRow) return;
    setActionLoadingId(`bank-cash-classify-${classifyRow.row.id}`);
    setError("");
    try {
      await api(`/bank-cash-transactions/${classifyRow.row.id}/classify`, {
        method: "PATCH",
        body: JSON.stringify({
          groupId: classifyRow.groupId ? Number(classifyRow.groupId) : undefined,
          ...(classifyRow.counterAccountId ? { counterAccountId: Number(classifyRow.counterAccountId) } : {}),
        }),
      });
      setClassifyRow(null);
      await load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setActionLoadingId(null);
    }
  };
  const bankCashDecision = async (row: any, action: "approve" | "reject", remarks = "Approved") => {
    if (action === "reject" && !remarks.trim()) return;
    const scrollY = window.scrollY;
    const tableEl = document.querySelector('[data-table-scroll="bank-cash"]') as HTMLDivElement | null;
    if (tableEl) {
      tableScrollPositions.set("bank-cash", {
        left: tableEl.scrollLeft,
        top: tableEl.scrollTop,
      });
    }
    setActionLoadingId(`bank-cash-${action}-${row.id}`);
    setError("");
    try {
      await api(`/bank-cash-transactions/${row.id}/${action}`, {
        method: "POST",
        body: JSON.stringify({ remarks }),
      });
      setBankDecision(null);
      await load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setActionLoadingId(null);
      const restore = () => {
        window.scrollTo({ top: scrollY, behavior: "instant" });
        const el = document.querySelector('[data-table-scroll="bank-cash"]') as HTMLDivElement | null;
        const saved = tableScrollPositions.get("bank-cash");
        if (el && saved) {
          el.scrollLeft = saved.left;
          el.scrollTop = saved.top;
        }
      };
      requestAnimationFrame(restore);
      setTimeout(restore, 50);
    }
  };
  const saveTransactionType = async (row: any, patch: any) => {
    setSubmitting(true);
    setError("");
    try { await api(`/masters/transaction-types/${row.id}`, { method: "PATCH", body: JSON.stringify(patch) }); await load(); }
    catch (e: any) { setError(e.message); }
    finally { setSubmitting(false); }
  };
  const downloadBlob = (blob: Blob, fileName: string) => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = fileName;
    link.click();
    URL.revokeObjectURL(link.href);
  };
  const fetchTallyExport = async (format: "xml" | "csv" | "json") => {
    const response = await fetch(`${base}/api/accounts/tally/export?format=${format}`, { credentials: "include" });
    if (response.status === 423) notifyModuleLocked("ledger");
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || `Unable to export Tally ${format.toUpperCase()}`);
    }
    return response;
  };
  const exportTallyFile = async (format: "xml" | "csv") => {
    setActionLoadingId(`tally-${format}`);
    setError("");
    try {
      const response = await fetchTallyExport(format);
      const blob = await response.blob();
      downloadBlob(blob, `tally-export-${new Date().toISOString().slice(0, 10)}.${format}`);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setActionLoadingId(null);
    }
  };
  const exportTallyXlsx = async () => {
    setActionLoadingId("tally-xlsx");
    setError("");
    try {
      const response = await fetchTallyExport("json");
      const payload = await response.json();
      const XLSX = await import("xlsx");
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(payload.ledgers || []), "Ledgers");
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(payload.vouchers || []), "Vouchers");
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(payload.voucherLines || []), "Voucher Lines");
      XLSX.writeFile(workbook, `tally-export-${new Date().toISOString().slice(0, 10)}.xlsx`);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setActionLoadingId(null);
    }
  };
  const accountImportConfig = {
    bankCash: {
      title: "Bank & Cash",
      file: "bank-cash",
      endpoint: "/bank-cash-transactions/import",
      exportEndpoint: "/bank-cash-transactions/export",
      exportQuery: "",
      headers: ["Type *", "Account Name", "Counter Account", "Amount *", "Payment Date *", "Reference", "Notes", "Credit Name", "Debit Name", "Payment Method", "Period", "Bank Charges", "Bank Charges Account", "Transaction Fees", "Group *"],
      keys: ["mode", "bankCashAccount", "counterAccount", "amount", "transactionDate", "reference", "remarks", "creditName", "debitName", "paymentMethod", "period", "bankCharges", "bankChargesAccount", "transactionFees", "groupName"],
      dropdowns: { 0: ["Credit", "Debit", "Transfer"], 1: "accounts", 2: "accounts", 7: "clients", 8: "clients", 9: paymentMethods, 12: "accounts", 14: "groups" },
    },
    apBill: {
      title: "Pending Bills",
      file: "payable-bills",
      endpoint: "/ap/import",
      exportEndpoint: "/ap/export",
      exportQuery: "entryType=Bill",
      entryType: "Bill",
      headers: ["Vendor *", "Bill Number *", "Bill Date *", "Due Date *", "Amount *", "Paid Amount", "Payment Date", "From Account", "To Account", "Notes"],
      keys: ["vendor", "billNumber", "billDate", "dueDate", "amount", "paidAmount", "paymentDate", "fromAccount", "toAccount", "notes"],
      dropdowns: { 0: "vendors", 7: "accounts", 8: "accounts" },
    },
    apDebitNote: {
      title: "Debit Notes",
      file: "payable-debit-notes",
      endpoint: "/ap/import",
      exportEndpoint: "/ap/export",
      exportQuery: "entryType=Debit Note",
      entryType: "Debit Note",
      headers: ["Vendor *", "Debit Note Number *", "Against Bill *", "Bill Date *", "Due Date *", "Amount *", "Account Name *", "Notes"],
      keys: ["vendor", "billNumber", "againstBillNumber", "billDate", "dueDate", "amount", "accountName", "notes"],
      dropdowns: { 0: "vendors", 6: "accounts" },
    },
    arInvoice: {
      title: "Pending Invoices",
      file: "receivable-invoices",
      endpoint: "/ar/import",
      exportEndpoint: "/ar/export",
      exportQuery: "entryType=Invoice",
      entryType: "Invoice",
      headers: ["Customer *", "Invoice Number *", "Invoice Date *", "Due Date *", "Amount *", "Received Amount", "Payment Date", "From Account", "To Account", "Notes"],
      keys: ["customer", "invoiceNumber", "invoiceDate", "dueDate", "amount", "receivedAmount", "paymentDate", "fromAccount", "toAccount", "notes"],
      dropdowns: { 0: "clients", 7: "accounts", 8: "accounts" },
    },
    arCreditNote: {
      title: "Credit Notes",
      file: "receivable-credit-notes",
      endpoint: "/ar/import",
      exportEndpoint: "/ar/export",
      exportQuery: "entryType=Credit Note",
      entryType: "Credit Note",
      headers: ["Customer *", "Credit Note Number *", "Linked Invoice *", "Invoice Date *", "Due Date *", "Amount *", "Account Name *", "Notes"],
      keys: ["customer", "invoiceNumber", "linkedInvoiceNumber", "invoiceDate", "dueDate", "amount", "accountName", "notes"],
      dropdowns: { 0: "clients", 6: "accounts" },
    },
    journal: {
      title: "Journal Entries",
      file: "journal-entries",
      endpoint: "/journal-entries/import",
      exportEndpoint: "/journal-entries/export",
      exportQuery: "",
      headers: ["Entry Date *", "Reference *", "Description *", "Debit Account *", "Credit Account *", "Amount *", "Memo", "Notes"],
      keys: ["entryDate", "reference", "description", "debitAccount", "creditAccount", "amount", "memo", "notes"],
      dropdowns: { 3: "accounts", 4: "accounts" },
    },
    coa: {
      title: "Chart of Accounts",
      file: "chart-of-accounts",
      endpoint: "/coa/import",
      exportEndpoint: "/coa/export",
      exportQuery: "",
      headers: ["Account Code *", "Account Name *", "Account Type *", "Opening Balance *", "Description", "Opening Dr/Cr"],
      keys: ["accountCode", "accountName", "accountType", "openingBalance", "description", "openingBalanceSide"],
      dropdowns: { 2: ["Asset", "Liability", "Equity", "Revenue", "Expense"], 5: ["Dr", "Cr"] },
    },
  } as const;
  const localImportOptions = () => ({
    accounts: coa
      .filter((account: any) => account.isActive !== false)
      .map((account: any) => ({ id: account.id, label: `${account.accountCode} - ${account.accountName}` })),
    clients: crmClients
      .map((client: any) => ({ id: client.id, label: client.name || client.displayName || client.clientName || "" }))
      .filter((item: any) => item.label),
    vendors: crmVendors
      .map((vendor: any) => ({ id: vendor.id, label: vendor.name || vendor.displayName || vendor.vendorName || "" }))
      .filter((item: any) => item.label),
  });
  const loadImportOptions = async (kind: AccountImportKind) => {
    if (kind === "coa") {
      const options = localImportOptions();
      setAccountImportOptions(options);
      return options;
    }
    const payload = await api(kind === "bankCash" ? "/bank-cash-transactions/options" : `/import-options?context=${kind.startsWith("ap") ? "ap" : kind.startsWith("ar") ? "ar" : "journal"}`);
    const options = kind === "bankCash" ? {
      accounts: payload.accounts.map((account: any) => ({ id: account.id, label: `${account.accountCode} - ${account.accountName}` })),
      clients: payload.clients.map((client: any) => ({ id: client.id, label: client.displayName || client.name })),
      groups: (payload.groups || []).map((group: any) => ({ id: group.id, label: group.name })),
    } : payload;
    setAccountImportOptions(options);
    return options;
  };
  const xmlText = (value: unknown) =>
    String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const excelColumn = (index: number) => {
    let value = index + 1;
    let column = "";
    while (value > 0) {
      const remainder = (value - 1) % 26;
      column = String.fromCharCode(65 + remainder) + column;
      value = Math.floor((value - 1) / 26);
    }
    return column;
  };
  const crc32 = (input: Uint8Array) => {
    let crc = -1;
    for (const byte of input) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return (crc ^ -1) >>> 0;
  };
  const uint16 = (value: number) => [value & 255, (value >>> 8) & 255];
  const uint32 = (value: number) => [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255];
  const zipStore = (files: { name: string; content: string }[]) => {
    const encoder = new TextEncoder();
    const chunks: Uint8Array[] = [];
    const central: Uint8Array[] = [];
    let offset = 0;
    for (const file of files) {
      const name = encoder.encode(file.name);
      const content = encoder.encode(file.content);
      const crc = crc32(content);
      const local = new Uint8Array([
        ...uint32(0x04034b50), ...uint16(20), ...uint16(0), ...uint16(0), ...uint16(0), ...uint16(0),
        ...uint32(crc), ...uint32(content.length), ...uint32(content.length), ...uint16(name.length), ...uint16(0),
      ]);
      chunks.push(local, name, content);
      central.push(new Uint8Array([
        ...uint32(0x02014b50), ...uint16(20), ...uint16(20), ...uint16(0), ...uint16(0), ...uint16(0), ...uint16(0),
        ...uint32(crc), ...uint32(content.length), ...uint32(content.length), ...uint16(name.length), ...uint16(0), ...uint16(0),
        ...uint16(0), ...uint16(0), ...uint32(0), ...uint32(offset),
      ]), name);
      offset += local.length + name.length + content.length;
    }
    const centralOffset = offset;
    central.forEach((chunk) => { chunks.push(chunk); offset += chunk.length; });
    chunks.push(new Uint8Array([
      ...uint32(0x06054b50), ...uint16(0), ...uint16(0), ...uint16(files.length), ...uint16(files.length),
      ...uint32(offset - centralOffset), ...uint32(centralOffset), ...uint16(0),
    ]));
    const blobParts = chunks.map((chunk) => chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength) as ArrayBuffer);
    return new Blob(blobParts, { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  };
  const worksheetXml = (headers: readonly string[], validations: { column: number; optionColumn: number; count: number }[], rows: string[][] = []) => {
    const headerCells = headers.map((header, index) => `<c r="${excelColumn(index)}1"${header.includes("*") ? " s=\"1\"" : ""} t="inlineStr"><is><t>${xmlText(header)}</t></is></c>`).join("");
    const bodyRows = rows.map((row, rowIndex) => `<row r="${rowIndex + 2}">${row.map((cell, columnIndex) => `<c r="${excelColumn(columnIndex)}${rowIndex + 2}" t="inlineStr"><is><t>${xmlText(cell)}</t></is></c>`).join("")}</row>`).join("");
    const validationXml = validations.length
      ? `<dataValidations count="${validations.length}">${validations.map((item) => `<dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="${excelColumn(item.column)}2:${excelColumn(item.column)}5001"><formula1>'Dropdown Values'!$${excelColumn(item.optionColumn)}$2:$${excelColumn(item.optionColumn)}$${item.count + 1}</formula1></dataValidation>`).join("")}</dataValidations>`
      : "";
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:${excelColumn(Math.max(headers.length - 1, 0))}5001"/><sheetViews><sheetView workbookViewId="0"/></sheetViews><sheetFormatPr defaultRowHeight="15"/><cols>${headers.map((header, index) => `<col min="${index + 1}" max="${index + 1}" width="${Math.max(16, header.length + 4)}" customWidth="1"/>`).join("")}</cols><sheetData><row r="1">${headerCells}</row>${bodyRows}</sheetData>${validationXml}</worksheet>`;
  };
  const downloadXlsxBlob = (blob: Blob, fileName: string) => {
    const link = document.createElement("a");
    const url = URL.createObjectURL(blob);
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  };
  const downloadAccountTemplate = (kind: AccountImportKind) => {
    const config = accountImportConfig[kind];
    const options = accountImportOptions || localImportOptions();
    const dropdownRows: string[][] = [];
    const validations: { column: number; optionColumn: number; count: number }[] = [];
    Object.entries(config.dropdowns).forEach(([index, source], optionColumn) => {
      const values = (Array.isArray(source) ? source : (options[source] || []).map((item: any) => item.label)).filter(Boolean)
        .filter((label: string) => kind !== "arInvoice" || Number(index) !== 7 || /^1100\s*-/.test(label))
        .filter((label: string) => kind !== "apBill" || Number(index) !== 7 || !/^2100\s*-/.test(label))
        .filter((label: string) => kind !== "apBill" || Number(index) !== 8 || /^2100\s*-/.test(label));
      values.forEach((value: string, rowIndex: number) => {
        dropdownRows[rowIndex] = dropdownRows[rowIndex] || [];
        dropdownRows[rowIndex][optionColumn] = value;
      });
      if (values.length) validations.push({ column: Number(index), optionColumn, count: values.length });
    });
    const files = [
      { name: "[Content_Types].xml", content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>` },
      { name: "_rels/.rels", content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
      { name: "xl/_rels/workbook.xml.rels", content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
      { name: "xl/workbook.xml", content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xmlText(config.title.slice(0, 31))}" sheetId="1" r:id="rId1"/><sheet name="Dropdown Values" sheetId="2" r:id="rId2"/></sheets></workbook>` },
      { name: "xl/styles.xml", content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFF2CC"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="0" fillId="1" borderId="0" xfId="0" applyFill="1"/></cellXfs></styleSheet>` },
      { name: "xl/worksheets/sheet1.xml", content: worksheetXml(config.headers, validations, []) },
      { name: "xl/worksheets/sheet2.xml", content: worksheetXml(Object.keys(config.dropdowns).map((column) => `${config.headers[Number(column)].replace(" *", "")} Options`), [], dropdownRows) },
    ];
    downloadXlsxBlob(zipStore(files), `${config.file}-template.xlsx`);
  };
  const openAccountImport = (kind: keyof typeof accountImportConfig) => {
    setAccountImport(kind);
    setAccountImportRows([]);
    setAccountImportFile("");
    setAccountImportOptions(localImportOptions());
    setError("");
    void loadImportOptions(kind).catch((error) => setError(error.message));
  };
  const parseAccountImportFile = async (file?: File | null) => {
    if (!accountImport || !file) return;
    setAccountImportFile(file.name);
    setAccountImportRows([]);
    setError("");
    if (!/\.xlsx$/i.test(file.name)) {
      setError("Select an Excel .xlsx file");
      return;
    }
    const config = accountImportConfig[accountImport];
    const XLSX = await import("xlsx");
    const workbook = XLSX.read(await file.arrayBuffer(), { type: "array", cellDates: false });
    let sheet = workbook.Sheets[workbook.SheetNames[0]];
    if (accountImport === "apBill") {
      const match = workbook.SheetNames.find((name) => {
        const s = workbook.Sheets[name];
        if (!s) return false;
        const rows = XLSX.utils.sheet_to_json<any[]>(s, { header: 1, defval: "", raw: false });
        return rows.some((row) => row.some((c) => /vendor/i.test(String(c))) && row.some((c) => /bill/i.test(String(c))));
      }) || workbook.SheetNames.find((name) => /pending\s*bills|bills|payables/i.test(name)) || workbook.SheetNames[0];
      sheet = workbook.Sheets[match];
    } else if (accountImport === "arInvoice") {
      const match = workbook.SheetNames.find((name) => {
        const s = workbook.Sheets[name];
        if (!s) return false;
        const rows = XLSX.utils.sheet_to_json<any[]>(s, { header: 1, defval: "", raw: false });
        return rows.some((row) => row.some((c) => /customer/i.test(String(c))) && row.some((c) => /invoice/i.test(String(c))));
      }) || workbook.SheetNames.find((name) => /unpaid\s*invoices|pending\s*invoices|invoices|receivables/i.test(name)) || workbook.SheetNames[0];
      sheet = workbook.Sheets[match];
    }
    const data = XLSX.utils.sheet_to_json<any[]>(sheet, { header: 1, defval: "", raw: false });
    if (accountImport === "bankCash") {
      try {
        const rows = parseBankCashSheet(data);
        if (!rows.length) {
          setError("The Excel worksheet contains no import rows");
          setAccountImportRows([]);
          return;
        }
        if (rows.length > 5000) {
          setError("Maximum 5000 rows can be imported at once");
          setAccountImportRows([]);
          return;
        }
        setAccountImportRows(rows);
      } catch (error: any) {
        setError(error.message);
        setAccountImportRows([]);
      }
      return;
    }
    if (accountImport === "arInvoice") {
      try {
        const rows = parseReceivableSheet(data);
        if (!rows.length) {
          setError("The Excel worksheet contains no import rows");
          setAccountImportRows([]);
          return;
        }
        if (rows.length > 5000) {
          setError("Maximum 5000 rows can be imported at once");
          setAccountImportRows([]);
          return;
        }
        setAccountImportRows(rows);
      } catch (error: any) {
        setError(error.message);
        setAccountImportRows([]);
      }
      return;
    }
    if (accountImport === "apBill") {
      try {
        const rows = parsePayableSheet(data);
        if (!rows.length) {
          setError("The Excel worksheet contains no import rows");
          setAccountImportRows([]);
          return;
        }
        if (rows.length > 5000) {
          setError("Maximum 5000 rows can be imported at once");
          setAccountImportRows([]);
          return;
        }
        setAccountImportRows(rows);
      } catch (error: any) {
        setError(error.message);
        setAccountImportRows([]);
      }
      return;
    }
    if (accountImport === "coa") {
      try {
        const bodyRows = data.slice(1).filter((row) => row.some((cell) => String(cell || "").trim()));
        if (!bodyRows.length) {
          setError("The Excel worksheet contains no import rows");
          setAccountImportRows([]);
          return;
        }
        if (bodyRows.length > 5000) {
          setError("Maximum 5000 rows can be imported at once");
          setAccountImportRows([]);
          return;
        }
        const validTypes = ["Asset", "Liability", "Equity", "Revenue", "Expense"];
        const rows = bodyRows.map((row, index) => {
          const rawCode = String(row[0] ?? "").trim();
          const rawName = String(row[1] ?? "").trim();
          const rawType = String(row[2] ?? "").trim();
          const matchedType = validTypes.find((t) => t.toLowerCase() === rawType.toLowerCase()) || rawType;
          const rawOpening = Number(String(row[3] ?? "0").replace(/[^0-9.-]/g, "")) || 0;
          const rawDesc = String(row[4] ?? "").trim();
          // Optional Dr/Cr column; without it a negative amount is a Cr opening.
          const rawSide = String(row[5] ?? "").trim();

          return {
            rowNumber: index + 2,
            accountCode: rawCode,
            accountName: rawName,
            accountType: matchedType,
            openingBalance: rawOpening,
            ...(rawSide ? { openingBalanceSide: rawSide } : {}),
            description: rawDesc,
          };
        });
        setAccountImportRows(rows);
      } catch (error: any) {
        setError(error.message);
        setAccountImportRows([]);
      }
      return;
    }
    const bodyRows = data.slice(1).filter((row) => row.some((cell) => String(cell || "").trim()));
    if (!bodyRows.length) {
      setError("The Excel worksheet contains no import rows");
      return;
    }
    if (bodyRows.length > 5000) {
      setError("Maximum 5000 rows can be imported at once");
      return;
    }
    setAccountImportRows(bodyRows.map((row, index) => {
      const record: any = { rowNumber: index + 2 };
      config.keys.forEach((key, columnIndex) => record[key] = String(row[columnIndex] ?? "").trim());
      if ("entryType" in config) record.entryType = config.entryType;
      return record;
    }));
  };
  const submitAccountImport = async () => {
    if (!accountImport || !accountImportRows.length) return;
    const config = accountImportConfig[accountImport];
    setSubmitting(true);
    setError("");
    try {
      const result = await api(config.endpoint, { method: "POST", body: JSON.stringify({ rows: accountImportRows }) });
      toast({ title: `${config.title} import completed`, description: `${result.created || accountImportRows.length} records created.` });
      setAccountImport(null);
      setAccountImportRows([]);
      setAccountImportFile("");
      await load();
    } catch (e: any) {
      const message = e.message || "Import failed";
      setError(message);
      toast({ title: "Import failed", description: message, variant: "destructive" });
    } finally {
      setSubmitting(false);
    }
  };
  const exportAccountXlsx = async (kind: keyof typeof accountImportConfig) => {
    const config = accountImportConfig[kind];
    setActionLoadingId(`export-${kind}`);
    setError("");
    try {
      if (kind === "coa") {
        const XLSX = await import("xlsx");
        const workbook = XLSX.utils.book_new();
        const exportRows = (coa || []).map((a: any) => ({
          "Account Code": String(a.accountCode || ""),
          "Account Name": String(a.accountName || ""),
          "Account Type": String(a.accountType || ""),
          "Opening Balance": Math.abs(numberValue(a.openingBalance || 0)),
          "Description": String(a.description || ""),
          "Opening Dr/Cr": drCrLabel(a.openingBalance),
          "Current Balance": Math.abs(numberValue(a.currentBalance || 0)),
          "Balance Dr/Cr": drCrLabel(a.currentBalance),
          "Status": a.isActive !== false ? "Active" : "Inactive",
        }));
        const worksheet = XLSX.utils.json_to_sheet(exportRows);
        worksheet["!cols"] = [
          { wch: 16 },
          { wch: 30 },
          { wch: 18 },
          { wch: 18 },
          { wch: 18 },
          { wch: 35 },
          { wch: 12 },
        ];
        XLSX.utils.book_append_sheet(workbook, worksheet, "Chart of Accounts");
        XLSX.writeFile(workbook, `chart-of-accounts-${today}.xlsx`);
        toast({ title: "Chart of Accounts exported", description: `${exportRows.length} account(s) exported to Excel.` });
        return;
      }
      const params = new URLSearchParams(config.exportQuery || "");
      if (kind === "apBill" || kind === "apDebitNote") {
        if (apStatusFilter !== "All") params.set("status", apStatusFilter);
        if (apApprovalFilter !== "All") params.set("approvalStatus", apApprovalFilter);
        if (apFromDate) params.set("localDateFrom", apFromDate);
        if (apToDate) params.set("localDateTo", apToDate);
      }
      if (kind === "arInvoice" || kind === "arCreditNote") {
        if (arFromDate) params.set("localDateFrom", arFromDate);
        if (arToDate) params.set("localDateTo", arToDate);
        if (arCustomer !== "All") params.set("customer", arCustomer);
      }
      const suffix = params.toString();
      const path = suffix ? `${config.exportEndpoint}?${suffix}` : config.exportEndpoint;
      const payload = await api(withListingDates(path));
      const XLSX = await import("xlsx");
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(payload.rows || []), config.title.slice(0, 31));
      XLSX.writeFile(workbook, `${config.file}-${today}.xlsx`);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setActionLoadingId(null);
    }
  };
  const ExcelIconButton = ({ action, loading, onClick }: { action: "import" | "export"; loading?: boolean; onClick: () => void }) => {
    const isImport = action === "import";
    const label = isImport ? "Import" : "Export";
    return (
      <Button
        type="button"
        variant="outline"
        disabled={loading || Boolean(actionLoadingId) || submitting}
        onClick={onClick}
        aria-label={label}
        className="h-9 px-3 gap-1.5 border-primary bg-background text-black dark:text-white hover:bg-primary hover:text-white hover:border-primary transition-colors font-medium text-xs sm:text-sm shadow-xs"
      >
        {loading ? (
          <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
        ) : isImport ? (
          <FileUp className="h-4 w-4 shrink-0" />
        ) : (
          <FileDown className="h-4 w-4 shrink-0" />
        )}
        <span>{loading ? "Exporting..." : label}</span>
      </Button>
    );
  };
  const statusBadge = (value: any) => {
    const status = String(value || "Pending");
    const settled = status === "Paid" || status === "Approved";
    return (
      <span
        className={`inline-flex rounded-full border px-2.5 py-0.5 text-xs ${settled ? "border-emerald-200 bg-emerald-50 text-emerald-700" : "border-orange-200 bg-orange-50 text-orange-600"}`}
      >
        {status}
      </span>
    );
  };
  const arStatusBadge = (value: any) => {
    const status = String(value || "Pending");
    const complete =
      status === "Received" ||
      status === "Settled" ||
      status === "Paid" ||
      status === "Approved";
    return (
      <span
        className={`inline-flex rounded-full border px-2.5 py-0.5 text-xs ${complete ? "border-emerald-200 bg-emerald-50 text-emerald-700" : "border-orange-200 bg-orange-50 text-orange-600"}`}
      >
        {status === "Pending" ? "$ Pending" : status}
      </span>
    );
  };
  const apBills = ap.filter((entry) => entry.entryType !== "Debit Note");
  const apDebitNotes = ap.filter((entry) => entry.entryType === "Debit Note");
  const filterAp = (rows: any[]) =>
    f(rows).filter(
      (row) =>
        (apStatusFilter === "All" || row.status === apStatusFilter) &&
        (apApprovalFilter === "All" ||
          row.approvalStatus === apApprovalFilter) &&
        (!apFromDate || row.billDate >= apFromDate) &&
        (!apToDate || row.billDate <= apToDate),
    );
  const apSummary = [
    [
      "Total Outstanding",
      apBills.reduce(
        (sum, row) =>
          sum +
          Math.max(
            0,
            numberValue(row.amount) -
            numberValue(row.paidAmount) -
            numberValue(row.adjustedAmount),
          ),
        0,
      ),
    ],
    [
      "Due Today",
      apBills
        .filter((row) => row.dueDate === today)
        .reduce(
          (sum, row) =>
            sum +
            Math.max(
              0,
              numberValue(row.amount) -
              numberValue(row.paidAmount) -
              numberValue(row.adjustedAmount),
            ),
          0,
        ),
    ],
    [
      "Overdue Amount",
      apBills
        .filter((row) => row.dueDate < today && row.status !== "Paid")
        .reduce(
          (sum, row) =>
            sum +
            Math.max(
              0,
              numberValue(row.amount) -
              numberValue(row.paidAmount) -
              numberValue(row.adjustedAmount),
            ),
          0,
        ),
    ],
    [
      "Payments Made",
      apBills.reduce((sum, row) => sum + numberValue(row.paidAmount), 0),
    ],
    [
      "Debit Adjustments",
      apBills.reduce((sum, row) => sum + numberValue(row.adjustedAmount), 0),
    ],
    [
      "Vendor Credits",
      apDebitNotes.reduce(
        (sum, row) => sum + numberValue(row.availableCredit),
        0,
      ),
    ],
  ];
  const arInvoices = ar.filter((row) => row.entryType !== "Credit Note");
  const arCustomers = [
    ...new Set(arInvoices.map((row) => String(row.clientName)).filter(Boolean)),
  ].sort();
  const filteredArInvoices = f(arInvoices).filter(
    (row) =>
      (!arFromDate || row.invoiceDate >= arFromDate) &&
      (!arToDate || row.invoiceDate <= arToDate) &&
      (arCustomer === "All" || row.clientName === arCustomer),
  );
  const arOutstanding = filteredArInvoices.reduce(
    (sum, row) => sum + outstanding(row),
    0,
  );
  const exportAr = () => {
    const fields = [
      "Customer",
      "Invoice",
      "Invoice Date",
      "Due Date",
      "Amount",
      "Received",
      "Adjustment",
      "Balance",
      "Status",
      "Approval",
    ];
    const lines = filteredArInvoices.map((row) => [
      row.clientName,
      row.invoiceNumber,
      row.invoiceDate,
      row.dueDate,
      numberValue(row.amount),
      numberValue(row.receivedAmount),
      numberValue(row.adjustedAmount),
      outstanding(row),
      row.status,
      row.approvalStatus,
    ]);
    const csv = [fields, ...lines]
      .map((line) =>
        line
          .map((value) => `"${String(value ?? "").replace(/"/g, '""')}"`)
          .join(","),
      )
      .join("\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    link.download = `accounts-receivable-${today}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
  };
  const pageTitles: Record<string, [string, string]> = {
    dashboard: ["Finance Dashboard", "Today's receivables, payables, cash position and account health"],
    bankcash: ["Bank & Cash", "Record deposits, withdrawals, transfers and cash movements"],
    ar: ["Receivables", "Customer invoices, credit notes and receipts"],
    ap: ["Payables", "Vendor bills, debit notes and payments"],
    customers: ["Customer Ledger", "Customer-wise invoices, receipts, credits and outstanding balances"],
    vendors: ["Vendor Ledger", "Vendor-wise bills, payments, credits and outstanding balances"],
    statements: ["Financial Statements", "Profit & Loss, Balance Sheet and Trial Balance from posted vouchers"],
    journals: ["Journal Entries", "Posted double-entry vouchers behind every account movement"],
    coa: ["Chart of Accounts", "Ledger structure, bank/cash accounts and account balances"],
    // opening: ["Opening Balances", "Starting balances for bank and cash ledgers with approval"],
    masters: ["Accounts Masters", "Transaction types and source mapping used by accounting workflows"],
    tally: ["Tally Export", "Export ledgers and posted vouchers for TallyPrime and audit review"],
  };
  const activePageTitle = pageTitles[activeTab] || ["Accounts", "Finance and accounting operations"];
  return (
    <AccountsTableContext.Provider value={{ listPaging, listMeta, setListPaging, loading }}>
      <Shell>
        <div className="min-h-full space-y-5 p-4 sm:p-6">
          <div className="sticky top-16 lg:top-[72px] z-30 -mx-4 -mt-4 mb-2 px-4 py-3 sm:-mx-6 sm:-mt-6 sm:px-6 bg-background/95 backdrop-blur-md border-b border-border/70 shadow-xs flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between transition-all">
            <div className="flex items-center gap-2 min-w-0">
              <h1 className="text-2xl font-bold flex items-center gap-2.5 text-slate-900 dark:text-slate-100">
                <Landmark className="h-6 w-6 text-primary shrink-0" />
                <span>Accounts</span>
              </h1>
            </div>
            <div className="flex items-center gap-0 overflow-x-auto pb-1 sm:pb-0 scrollbar-none">
              {can("accounts.finance_dashboard.view") && (
                <Button
                  type="button"
                  variant="ghost"
                  className="h-8 border-0 bg-transparent shadow-none px-3 text-[12px] font-normal text-primary hover:bg-primary/5 hover:text-primary cursor-pointer whitespace-nowrap inline-flex items-center gap-2 transition-colors"
                  style={{ border: "unset", fontWeight: 400, fontSize: "12px", background: "unset" }}
                  onClick={() => void reconcile()}
                  disabled={loading}
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 shrink-0 text-primary ${loading ? "animate-spin" : ""}`}
                  />
                  <span>Refresh</span>
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                className="h-8 border-0 bg-transparent shadow-none px-3 text-[12px] font-normal text-primary hover:bg-primary/5 hover:text-primary cursor-pointer whitespace-nowrap inline-flex items-center gap-2 transition-colors"
                style={{ border: "unset", fontWeight: 400, fontSize: "12px", background: "unset" }}
                onClick={() => void handleLockLedger()}
                disabled={lockingLedger}
              >
                {lockingLedger ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 text-primary animate-spin" />
                ) : (
                  <LogOut className="h-3.5 w-3.5 shrink-0 text-primary" />
                )}
                <span>{lockingLedger ? "Locking..." : "Lock Ledger"}</span>
              </Button>
            </div>
          </div>
          {error && (
            <div className="rounded border border-destructive/40 bg-destructive/10 p-3 text-sm">
              {error}
            </div>
          )}
          <div className="space-y-1">
            <h2 className="text-xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
              {activePageTitle[0]}
            </h2>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              {activePageTitle[1]}
            </p>
          </div>

          {/* Dedicated Filter & Search Bar */}
          <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-card p-3 shadow-xs">
            <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
              {/* Date Filters */}
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-900/60 px-2.5 py-1 text-xs transition-colors focus-within:border-primary focus-within:bg-background">
                  <Calendar className="h-3.5 w-3.5 text-primary shrink-0" />
                  <span className="font-semibold text-slate-600 dark:text-slate-400 whitespace-nowrap select-none">
                    From:
                  </span>
                  <input
                    type="date"
                    value={fromDate}
                    onChange={(e) => setListingFromDate(e.target.value)}
                    className="h-7 border-0 bg-transparent p-0 text-xs font-medium text-foreground outline-none focus:ring-0 cursor-pointer"
                  />
                </div>
                <div className="flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-900/60 px-2.5 py-1 text-xs transition-colors focus-within:border-primary focus-within:bg-background">
                  <Calendar className="h-3.5 w-3.5 text-primary shrink-0" />
                  <span className="font-semibold text-slate-600 dark:text-slate-400 whitespace-nowrap select-none">
                    To:
                  </span>
                  <input
                    type="date"
                    value={toDate}
                    onChange={(e) => setListingToDate(e.target.value)}
                    className="h-7 border-0 bg-transparent p-0 text-xs font-medium text-foreground outline-none focus:ring-0 cursor-pointer"
                  />
                </div>
                {(fromDate || toDate) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-8 px-2.5 text-xs text-muted-foreground hover:text-destructive hover:bg-destructive/10 gap-1 rounded-lg cursor-pointer transition-colors"
                    onClick={clearListingDates}
                  >
                    <X className="h-3.5 w-3.5" />
                    Clear Dates
                  </Button>
                )}
              </div>

              {/* Search Box with Icon */}
              <div className="relative w-full lg:w-80">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 pointer-events-none" />
                <Input
                  type="text"
                  placeholder={`Search ${activePageTitle[0].toLowerCase()}...`}
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                  }}
                  className="h-9 pl-9 pr-8 text-xs bg-slate-50/60 dark:bg-slate-900/60 rounded-lg border-slate-200 dark:border-slate-700 focus-visible:ring-1 focus-visible:ring-primary focus-visible:border-primary focus-visible:bg-background transition-all"
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearch("");
                    }}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer p-0.5 rounded-full hover:bg-muted"
                    aria-label="Clear search"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          </div>
          <Tabs value={activeTab} onValueChange={setActiveTab}>
            <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900/90 shadow-2xs p-3 space-y-2">
              {visibleAccountGroups.map((section, idx) => (
                <div
                  key={section.group}
                  className={`flex items-center gap-3 ${idx > 0 ? "pt-2 border-t border-slate-100 dark:border-slate-800/60" : ""
                    }`}
                >
                  <div className="w-28 shrink-0 text-[11px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                    {section.group}
                  </div>
                  <TabsList className="flex h-auto flex-1 flex-wrap items-center justify-start !justify-start gap-1.5 bg-transparent p-0 [&>*]:shrink-0">
                    {section.tabs.map(([value, label, , TabIcon]) => (
                      <TabsTrigger
                        key={value}
                        value={value}
                        className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100/80 dark:hover:bg-slate-800/60 data-[state=active]:bg-[#21C7B3] data-[state=active]:text-white data-[state=active]:font-semibold data-[state=active]:shadow-xs transition-all duration-150 cursor-pointer focus:outline-none focus-visible:outline-none focus-visible:ring-0 focus:ring-0 select-none"
                      >
                        <TabIcon className="h-3.5 w-3.5 opacity-75" />
                        <span>{label}</span>
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </div>
              ))}
            </div>          <TabsContent value="dashboard">
              <FinanceDashboard
                request={api}
                summary={summary}
                receivables={ar}
                payables={ap}
                can={can}
              />
            </TabsContent>
            <TabsContent value="customers" className="space-y-3">
              <BulkPaymentsList partyType="customer" request={api} refreshKey={deletionRefresh}
                canDelete={can("accounts.accounts_receivable.delete")} onDelete={(id) => requestDelete("bulk_payment", id)} />
              {loading ? (
                <Card className="rounded-md border bg-white p-12 text-center">
                  <div className="flex flex-col items-center justify-center gap-3 py-6">
                    <div className="flex items-center justify-center h-10 w-10 rounded-full bg-emerald-50 dark:bg-emerald-950/50 text-primary ring-1 ring-emerald-200 dark:ring-emerald-800/60 shadow-xs">
                      <Loader2 className="h-5 w-5 animate-spin text-primary" />
                    </div>
                    <div className="space-y-0.5">
                      <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                        Loading customer ledger data...
                      </p>
                      <p className="text-[11px] text-slate-400 dark:text-slate-500">
                        Please wait while records are being fetched
                      </p>
                    </div>
                  </div>
                </Card>
              ) : !f(customers).length ? (
                <Card className="rounded-md border bg-white p-12 text-center text-sm text-muted-foreground">
                  No customer records found.
                </Card>
              ) : (
                <>
                <div className="flex items-center gap-2 px-4 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  <div className="flex flex-1 items-center justify-between gap-4">
                    <span>Customer</span>
                    <div className="grid min-w-[700px] grid-cols-5 gap-3 text-right">
                      <span>Opening</span>
                      <span>Invoiced</span>
                      <span>Received</span>
                      <span>Credits</span>
                      <span>Closing</span>
                    </div>
                  </div>
                  {can("accounts.accounts_receivable.edit") && <span className="w-8 shrink-0" />}
                  {can("accounts.customer_ledger.update") && <span className="w-8 shrink-0" />}
                </div>
                {f(customers).map((customer) => {
                  const key = String(customer.clientId || customer.clientName);
                  const open = Boolean(expandedCustomers[key]);
                  return (
                    <Card key={key} className="overflow-hidden rounded-md">
                      <div className="flex items-center gap-2 pr-4 hover:bg-muted/40 transition-colors">
                      <button
                        type="button"
                        className="flex flex-1 items-center justify-between gap-4 px-4 py-3 text-left group cursor-pointer"
                        onClick={() => toggleCustomer(key)}
                        title={open ? "Close detail view" : "Open detail view"}
                      >
                        <div className="flex items-center gap-2.5 font-medium min-w-0">
                          <span
                            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-all duration-150 ${open
                              ? "bg-primary text-primary-foreground shadow-sm"
                              : "bg-primary/10 text-primary group-hover:bg-primary/20"
                              }`}
                            title={open ? "Close detail view" : "Open detail view"}
                          >
                            {open ? (
                              <EyeOff className="h-4 w-4" />
                            ) : (
                              <Eye className="h-4 w-4" />
                            )}
                          </span>
                          <span className="truncate">{customer.customerDisplay || customer.clientName}</span>
                        </div>
                        <div className="grid min-w-[700px] grid-cols-5 gap-3 text-right text-sm">
                          <span title={customer.broughtForward ? `Opening ${inr(customer.openingBalance)} + brought forward ${inr(customer.broughtForward)}` : undefined}>{inr(customer.periodOpening)}</span>
                          <span>{inr(customer.invoiced)}</span>
                          <span>{inr(customer.received)}</span>
                          <span>{inr(customer.credited)}</span>
                          <span className={`font-semibold ${Number(customer.closingBalance) < 0 ? "text-amber-600" : ""}`} title={Number(customer.closingBalance) < 0 ? "Advance held for customer" : undefined}>{inr(customer.closingBalance)}</span>
                        </div>
                      </button>
                      {can("accounts.accounts_receivable.edit") && (
                        <span className="w-8 shrink-0">
                          {customer.clientId && (
                            <Button
                              type="button"
                              size="icon"
                              className="h-8 w-8"
                              title="Receive payment"
                              aria-label="Receive payment"
                              onClick={() =>
                                setLedgerPaymentParty({
                                  kind: "customer",
                                  id: Number(customer.clientId),
                                  name: customer.customerDisplay || customer.clientName,
                                  settled: numberValue(customer.received) + numberValue(customer.credited),
                                  closing: numberValue(customer.closingBalance),
                                })
                              }
                            >
                              <CreditCard className="h-4 w-4" />
                            </Button>
                          )}
                        </span>
                      )}
                      {can("accounts.customer_ledger.update") && customer.clientId && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 shrink-0 text-muted-foreground hover:text-primary"
                          title="Edit opening balance"
                          aria-label="Edit opening balance"
                          onClick={() =>
                            setOpeningParty({
                              kind: "customer",
                              id: Number(customer.clientId),
                              name: customer.customerDisplay || customer.clientName,
                              openingBalance: customer.openingBalance,
                              openingDate: customer.openingDate,
                              openingDirection: customer.openingDirection,
                              openingNotes: customer.openingNotes,
                            })
                          }
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                      )}
                      </div>
                      {open && (
                        <div className="overflow-x-auto max-h-96 overflow-y-auto border-t accounts-scroll">
                          <table className="w-full text-sm min-w-full">
                            <thead className="sticky top-0 z-20 bg-slate-100 dark:bg-muted font-semibold text-xs uppercase tracking-wider text-muted-foreground shadow-sm">
                              <tr>
                                <th className="sticky top-0 z-20 bg-slate-100 dark:bg-muted px-4 py-2.5 text-left whitespace-nowrap border-b">Invoice Number</th>
                                <th className="sticky top-0 z-20 bg-slate-100 dark:bg-muted px-4 py-2.5 text-left whitespace-nowrap border-b">Invoice Date</th>
                                <th className="sticky top-0 z-20 bg-slate-100 dark:bg-muted px-4 py-2.5 text-right whitespace-nowrap border-b">Invoiced</th>
                                <th className="sticky top-0 z-20 bg-slate-100 dark:bg-muted px-4 py-2.5 text-right whitespace-nowrap border-b">Received</th>
                                <th className="sticky top-0 z-20 bg-slate-100 dark:bg-muted px-4 py-2.5 text-right whitespace-nowrap border-b">Credits</th>
                                <th className="sticky top-0 z-20 bg-slate-100 dark:bg-muted px-4 py-2.5 text-right whitespace-nowrap border-b">Outstanding</th>
                                <th className="sticky top-0 z-20 bg-slate-100 dark:bg-muted px-4 py-2.5 text-left whitespace-nowrap border-b">Paid Date</th>
                                <th className="sticky top-0 z-20 bg-slate-100 dark:bg-muted px-4 py-2.5 text-left whitespace-nowrap border-b">Status</th>
                              </tr>
                            </thead>
                            <tbody>
                              {!(customer.records || []).length && (
                                <tr className="border-t">
                                  <td colSpan={8} className="px-4 py-6 text-center text-sm text-muted-foreground">No transactions yet.</td>
                                </tr>
                              )}
                              {(customer.records || []).map((record: any) => (
                                <tr key={`${record.sourceType || "row"}-${record.id}`} className={`border-t hover:bg-slate-50/60 dark:hover:bg-slate-800/30 transition-colors ${record.isOpening ? "bg-primary/5" : ""}`}>
                                  <td className="px-4 py-2.5 whitespace-nowrap align-middle">{record.invoiceNumber}</td>
                                  <td className="px-4 py-2.5 whitespace-nowrap align-middle">{String(record.invoiceDate || "").slice(0, 10)}</td>
                                  <td className="px-4 py-2.5 text-right whitespace-nowrap align-middle">{inr(record.invoicedAmount)}</td>
                                  <td className="px-4 py-2.5 text-right whitespace-nowrap align-middle">{inr(record.receivedAmount)}</td>
                                  <td className="px-4 py-2.5 text-right whitespace-nowrap align-middle">{inr(record.credits)}</td>
                                  <td className="px-4 py-2.5 text-right whitespace-nowrap align-middle font-medium">{inr(record.outstanding)}</td>
                                  <td className="px-4 py-2.5 whitespace-nowrap align-middle">
                                    {record.paidDate || "-"}
                                    {record.payments?.length > 0 && (
                                      <div className="mt-1">
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setHistoryModal({
                                              title: "Receipt Events",
                                              reference: record.invoiceNumber,
                                              contactName: customer.customerDisplay || customer.clientName,
                                              payments: record.payments,
                                            })
                                          }
                                          className="font-semibold text-xs text-primary hover:text-primary/80 transition-colors cursor-pointer"
                                        >
                                          {record.payments.length}{" "}
                                          {record.payments.length === 1 ? "receipt" : "receipts"}
                                        </button>
                                      </div>
                                    )}
                                  </td>
                                  <td className="px-4 py-2.5 whitespace-nowrap align-middle">
                                    {record.status || "-"}
                                    {/^advance (receipt|payment)$/i.test(String(record.sourceType || "")) && (record.bulkPaymentId
                                      ? can("accounts.accounts_receivable.delete") && <DeleteButton label="Delete bulk" onClick={() => requestDelete("bulk_payment", record.bulkPaymentId)} />
                                      : can("accounts.customer_ledger.delete") && <DeleteButton onClick={() => requestDelete("ledger_advance", record.sourceId)} />)}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </Card>
                  );
                })}
                <LedgerPager listKey="cu" />
                </>
              )}
            </TabsContent>
            <TabsContent value="vendors" className="space-y-3">
              <BulkPaymentsList partyType="vendor" request={api} refreshKey={deletionRefresh}
                canDelete={can("accounts.accounts_payable.delete")} onDelete={(id) => requestDelete("bulk_payment", id)} />
              {loading ? (
                <Card className="rounded-md border bg-white p-12 text-center">
                  <div className="flex flex-col items-center justify-center gap-3 py-6">
                    <div className="flex items-center justify-center h-10 w-10 rounded-full bg-emerald-50 dark:bg-emerald-950/50 text-primary ring-1 ring-emerald-200 dark:ring-emerald-800/60 shadow-xs">
                      <Loader2 className="h-5 w-5 animate-spin text-primary" />
                    </div>
                    <div className="space-y-0.5">
                      <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                        Loading vendor ledger data...
                      </p>
                      <p className="text-[11px] text-slate-400 dark:text-slate-500">
                        Please wait while records are being fetched
                      </p>
                    </div>
                  </div>
                </Card>
              ) : !f(vendors).length ? (
                <Card className="rounded-md border bg-white p-12 text-center text-sm text-muted-foreground">
                  No vendor records found.
                </Card>
              ) : (
                <>
                <div className="flex items-center gap-2 px-4 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  <div className="flex flex-1 items-center justify-between gap-4">
                    <span>Vendor</span>
                    <div className="grid min-w-[560px] grid-cols-5 gap-3 text-right">
                      <span>Opening</span>
                      <span>Billed</span>
                      <span>Paid</span>
                      <span>Debit Notes</span>
                      <span>Closing</span>
                    </div>
                  </div>
                  {can("accounts.accounts_payable.edit") && <span className="w-8 shrink-0" />}
                  {can("accounts.vendor_ledger.update") && <span className="w-8 shrink-0" />}
                </div>
                {f(vendors).map((vendor) => {
                  const key = String(vendor.vendorId || vendor.vendorName);
                  const open = Boolean(expandedVendors[key]);
                  return (
                    <Card key={key} className="overflow-hidden rounded-md">
                      <div className="flex items-center gap-2 pr-4 hover:bg-muted/40 transition-colors">
                      <button
                        type="button"
                        className="flex flex-1 items-center justify-between gap-4 px-4 py-3 text-left group cursor-pointer"
                        onClick={() => toggleVendor(key)}
                        title={open ? "Close detail view" : "Open detail view"}
                      >
                        <div className="flex items-center gap-2.5 font-medium min-w-0">
                          <span
                            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-all duration-150 ${open
                              ? "bg-primary text-primary-foreground shadow-sm"
                              : "bg-primary/10 text-primary group-hover:bg-primary/20"
                              }`}
                            title={open ? "Close detail view" : "Open detail view"}
                          >
                            {open ? (
                              <EyeOff className="h-4 w-4" />
                            ) : (
                              <Eye className="h-4 w-4" />
                            )}
                          </span>
                          <span className="truncate">{vendor.vendorDisplay || vendor.vendorName}</span>
                        </div>
                        <div className="grid min-w-[560px] grid-cols-5 gap-3 text-right text-sm">
                          <span title={vendor.broughtForward ? `Opening ${inr(vendor.openingBalance)} + brought forward ${inr(vendor.broughtForward)}` : undefined}>{inr(vendor.periodOpening)}</span>
                          <span>{inr(vendor.billed)}</span>
                          <span>{inr(vendor.paid)}</span>
                          <span>{inr(vendor.credited)}</span>
                          <span className={`font-semibold ${Number(vendor.closingBalance) < 0 ? "text-amber-600" : ""}`} title={Number(vendor.closingBalance) < 0 ? "Advance paid to vendor" : undefined}>{inr(vendor.closingBalance)}</span>
                        </div>
                      </button>
                      {can("accounts.accounts_payable.edit") && (
                        <span className="w-8 shrink-0">
                          {vendor.vendorId && (
                            <Button
                              type="button"
                              size="icon"
                              className="h-8 w-8"
                              title="Make payment"
                              aria-label="Make payment"
                              onClick={() =>
                                setLedgerPaymentParty({
                                  kind: "vendor",
                                  id: Number(vendor.vendorId),
                                  name: vendor.vendorDisplay || vendor.vendorName,
                                  settled: numberValue(vendor.paid) + numberValue(vendor.credited),
                                  closing: numberValue(vendor.closingBalance),
                                })
                              }
                            >
                              <CreditCard className="h-4 w-4" />
                            </Button>
                          )}
                        </span>
                      )}
                      {can("accounts.vendor_ledger.update") && vendor.vendorId && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 shrink-0 text-muted-foreground hover:text-primary"
                          title="Edit opening balance"
                          aria-label="Edit opening balance"
                          onClick={() =>
                            setOpeningParty({
                              kind: "vendor",
                              id: Number(vendor.vendorId),
                              name: vendor.vendorDisplay || vendor.vendorName,
                              openingBalance: vendor.openingBalance,
                              openingDate: vendor.openingDate,
                              openingDirection: vendor.openingDirection,
                              openingNotes: vendor.openingNotes,
                            })
                          }
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                      )}
                      </div>
                      {open && (
                        <div className="overflow-x-auto max-h-96 overflow-y-auto border-t accounts-scroll">
                          <table className="w-full text-sm min-w-full">
                            <thead className="sticky top-0 z-20 bg-slate-100 dark:bg-muted font-semibold text-xs uppercase tracking-wider text-muted-foreground shadow-sm">
                              <tr>
                                <th className="sticky top-0 z-20 bg-slate-100 dark:bg-muted px-4 py-2.5 text-left whitespace-nowrap border-b">Bill Number</th>
                                <th className="sticky top-0 z-20 bg-slate-100 dark:bg-muted px-4 py-2.5 text-left whitespace-nowrap border-b">Billed Date</th>
                                <th className="sticky top-0 z-20 bg-slate-100 dark:bg-muted px-4 py-2.5 text-right whitespace-nowrap border-b">Billed</th>
                                <th className="sticky top-0 z-20 bg-slate-100 dark:bg-muted px-4 py-2.5 text-right whitespace-nowrap border-b">Paid</th>
                                <th className="sticky top-0 z-20 bg-slate-100 dark:bg-muted px-4 py-2.5 text-right whitespace-nowrap border-b">Debit Note</th>
                                <th className="sticky top-0 z-20 bg-slate-100 dark:bg-muted px-4 py-2.5 text-right whitespace-nowrap border-b">Outstanding</th>
                                <th className="sticky top-0 z-20 bg-slate-100 dark:bg-muted px-4 py-2.5 text-left whitespace-nowrap border-b">Paid Date</th>
                                <th className="sticky top-0 z-20 bg-slate-100 dark:bg-muted px-4 py-2.5 text-left whitespace-nowrap border-b">Status</th>
                              </tr>
                            </thead>
                            <tbody>
                              {!(vendor.records || []).length && (
                                <tr className="border-t">
                                  <td colSpan={8} className="px-4 py-6 text-center text-sm text-muted-foreground">No transactions yet.</td>
                                </tr>
                              )}
                              {(vendor.records || []).map((record: any) => (
                                <tr key={`${record.sourceType || "row"}-${record.id}`} className={`border-t hover:bg-slate-50/60 dark:hover:bg-slate-800/30 transition-colors ${record.isOpening ? "bg-primary/5" : ""}`}>
                                  <td className="px-4 py-2.5 whitespace-nowrap align-middle">{record.billNumber}</td>
                                  <td className="px-4 py-2.5 whitespace-nowrap align-middle">{String(record.billedDate || "").slice(0, 10)}</td>
                                  <td className="px-4 py-2.5 text-right whitespace-nowrap align-middle">{inr(record.billedAmount)}</td>
                                  <td className="px-4 py-2.5 text-right whitespace-nowrap align-middle">{inr(record.paidAmount)}</td>
                                  <td className="px-4 py-2.5 text-right whitespace-nowrap align-middle">{inr(record.debitNote)}</td>
                                  <td className="px-4 py-2.5 text-right whitespace-nowrap align-middle font-medium">{inr(record.outstanding)}</td>
                                  <td className="px-4 py-2.5 whitespace-nowrap align-middle">
                                    {record.paidDate || "-"}
                                    {record.payments?.length > 0 && (
                                      <div className="mt-1">
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setHistoryModal({
                                              title: "Payment Events",
                                              reference: record.billNumber,
                                              contactName: vendor.vendorDisplay || vendor.vendorName,
                                              payments: record.payments,
                                            })
                                          }
                                          className="font-semibold text-xs text-primary hover:text-primary/80 transition-colors cursor-pointer"
                                        >
                                          {record.payments.length}{" "}
                                          {record.payments.length === 1 ? "payment" : "payments"}
                                        </button>
                                      </div>
                                    )}
                                  </td>
                                  <td className="px-4 py-2.5 whitespace-nowrap align-middle">
                                    {record.status || "-"}
                                    {/^advance (receipt|payment)$/i.test(String(record.sourceType || "")) && (record.bulkPaymentId
                                      ? can("accounts.accounts_payable.delete") && <DeleteButton label="Delete bulk" onClick={() => requestDelete("bulk_payment", record.bulkPaymentId)} />
                                      : can("accounts.vendor_ledger.delete") && <DeleteButton onClick={() => requestDelete("ledger_advance", record.sourceId)} />)}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </Card>
                  );
                })}
                <LedgerPager listKey="v" />
                </>
              )}
            </TabsContent>
            <TabsContent value="coa" className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="text-sm font-medium text-muted-foreground">
                  Master ledger accounts, groupings and opening balances
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {(can("accounts.chart_of_accounts.import") || can("accounts.chart_of_accounts.create")) && (
                    <ExcelIconButton action="import" onClick={() => openAccountImport("coa")} />
                  )}
                  {(can("accounts.chart_of_accounts.export") || can("accounts.chart_of_accounts.view")) && (
                    <ExcelIconButton
                      action="export"
                      loading={actionLoadingId === "export-coa"}
                      onClick={() => void exportAccountXlsx("coa")}
                    />
                  )}
                  {can("accounts.chart_of_accounts.create") && (
                    <Button onClick={() => openManual("account")}>
                      <Plus className="mr-2 h-4 w-4" />
                      Add Account
                    </Button>
                  )}
                </div>
              </div>
              {loading ? (
                <Card className="rounded-md border bg-white p-12 text-center">
                  <div className="flex flex-col items-center justify-center gap-3 py-6">
                    <div className="flex items-center justify-center h-10 w-10 rounded-full bg-emerald-50 dark:bg-emerald-950/50 text-primary ring-1 ring-emerald-200 dark:ring-emerald-800/60 shadow-xs">
                      <Loader2 className="h-5 w-5 animate-spin text-primary" />
                    </div>
                    <div className="space-y-0.5">
                      <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                        Loading chart of accounts...
                      </p>
                      <p className="text-[11px] text-slate-400 dark:text-slate-500">
                        Please wait while records are being fetched
                      </p>
                    </div>
                  </div>
                </Card>
              ) : (
                ["Asset", "Liability", "Equity", "Revenue", "Expense"].map((type) => {
                  const categoryAccounts = f(coa).filter(
                    (a: any) => String(a.accountType || "").toLowerCase() === type.toLowerCase()
                  );
                  if (!categoryAccounts.length && search) return null;
                  const categoryTotal = categoryAccounts.reduce(
                    (sum: number, a: any) => sum + numberValue(a.currentBalance),
                    0
                  );
                  const isTypeExpanded = expandedTypes[type] !== false;

                  return (
                    <Card key={type} className="overflow-hidden border border-border shadow-xs">
                      <div
                        onClick={() => toggleType(type)}
                        className="flex cursor-pointer items-center justify-between bg-muted/40 px-4 py-3 font-semibold hover:bg-muted/70 transition-colors"
                      >
                        <div className="flex items-center gap-2">
                          <Button size="icon" variant="ghost" className="h-6 w-6 p-0 pointer-events-none">
                            {isTypeExpanded ? (
                              <ChevronDown className="h-4 w-4" />
                            ) : (
                              <ChevronRight className="h-4 w-4" />
                            )}
                          </Button>
                          <span className="text-base text-foreground font-bold">{type}</span>
                          <span className="rounded-full bg-primary/10 px-2.5 py-0.5 text-xs text-primary font-semibold">
                            {categoryAccounts.length} {categoryAccounts.length === 1 ? "account" : "accounts"}
                          </span>
                        </div>
                        <div className="flex items-center gap-3">
                          <span className="text-xs text-muted-foreground font-medium">Category Balance:</span>
                          <span className="text-sm font-bold text-foreground font-mono">
                            {inr(Math.abs(categoryTotal))} {drCrLabel(categoryTotal)}
                          </span>
                        </div>
                      </div>

                      {isTypeExpanded && (
                        <div className="divide-y border-t">
                          {!categoryAccounts.length ? (
                            <div className="p-4 text-center text-xs text-muted-foreground">
                              No accounts configured under {type}.
                            </div>
                          ) : (
                            categoryAccounts.map((account: any) => {
                              const isAccExpanded = Boolean(expandedAccounts[account.id]);
                              const historyLines = account.lines || [];
                              const displayedBalance = Math.abs(numberValue(account.currentBalance));
                              const balanceSide = drCrLabel(account.currentBalance);
                              return (
                                <div key={account.id} className="bg-background">
                                  <div className="flex flex-wrap items-center justify-between px-4 py-3 hover:bg-muted/20 gap-2">
                                    <div className="flex items-center gap-3">
                                      <Button
                                        size="icon"
                                        variant="ghost"
                                        className="h-6 w-6 p-0"
                                        onClick={() => toggleAccount(account.id)}
                                        title="Toggle Entry History"
                                      >
                                        {isAccExpanded ? (
                                          <ChevronDown className="h-4 w-4 text-primary" />
                                        ) : (
                                          <ChevronRight className="h-4 w-4 text-muted-foreground" />
                                        )}
                                      </Button>
                                      <span className="font-mono text-xs font-semibold text-muted-foreground min-w-14">
                                        {account.accountCode}
                                      </span>
                                      <span className="text-sm font-semibold text-foreground">
                                        {account.accountName}
                                      </span>
                                    </div>
                                    <div className="flex items-center gap-4">
                                      <div className="flex items-center gap-2">
                                        <span className="font-mono text-sm font-bold text-foreground">
                                          {inr(displayedBalance)}
                                        </span>
                                        {balanceSide && (
                                          <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${balanceSide === "Cr" ? "border-emerald-200 bg-emerald-50 text-emerald-700" : "border-sky-200 bg-sky-50 text-sky-700"}`}>
                                            {balanceSide}
                                          </span>
                                        )}
                                      </div>
                                      {account.accountCode === "1100" && can("accounts.accounts_receivable.edit") && (
                                        <Button size="sm" className="h-7 text-xs" onClick={() => setCoaBulkKind("customer")}>
                                          <CreditCard className="mr-1 h-3.5 w-3.5" />
                                          Bulk Receive
                                        </Button>
                                      )}
                                      {account.accountCode === "2100" && can("accounts.accounts_payable.edit") && (
                                        <Button size="sm" className="h-7 text-xs" onClick={() => setCoaBulkKind("vendor")}>
                                          <CreditCard className="mr-1 h-3.5 w-3.5" />
                                          Bulk Pay
                                        </Button>
                                      )}
                                      {can("accounts.chart_of_accounts.edit") ? (
                                        <Button
                                          size="sm"
                                          variant="outline"
                                          className="h-7 text-xs"
                                          onClick={() => openManual("account", account)}
                                        >
                                          Edit
                                        </Button>
                                      ) : null}
                                    </div>
                                  </div>

                                  {isAccExpanded && (
                                    <div className="bg-muted/15 p-4 border-t">
                                      <div className="mb-2 flex items-center justify-between">
                                        <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                                          Entry History & Ledger Movement
                                        </h4>
                                        <span className="text-[11px] text-muted-foreground font-medium">
                                          {historyLines.length} {historyLines.length === 1 ? "entry" : "entries"} recorded
                                        </span>
                                      </div>
                                      {account.receivablePaymentEvents?.length > 0 && (
                                        <div className="mb-2">
                                          <button
                                            type="button"
                                            onClick={() =>
                                              setHistoryModal({
                                                title: "Receivable Payment Events",
                                                reference: account.accountName,
                                                payments: account.receivablePaymentEvents.map((event: any) => ({
                                                  ...event,
                                                  paymentDate: event.entryDate,
                                                  amount: event.credit || event.debit,
                                                  reference: event.metadata?.documentReference || event.reference,
                                                })),
                                              })
                                            }
                                            className="font-semibold text-xs text-primary hover:text-primary/80 transition-colors cursor-pointer whitespace-nowrap"
                                          >
                                            {account.receivablePaymentEvents.length} receivable payment events
                                          </button>
                                        </div>
                                      )}
                                      {account.payablePaymentEvents?.length > 0 && (
                                        <div className="mb-2">
                                          <button
                                            type="button"
                                            onClick={() =>
                                              setHistoryModal({
                                                title: "Payable Payment Events",
                                                reference: account.accountName,
                                                payments: account.payablePaymentEvents.map((event: any) => ({
                                                  ...event,
                                                  paymentDate: event.entryDate,
                                                  amount: event.debit || event.credit,
                                                  reference: event.metadata?.documentReference || event.reference,
                                                })),
                                              })
                                            }
                                            className="font-semibold text-xs text-primary hover:text-primary/80 transition-colors cursor-pointer whitespace-nowrap"
                                          >
                                            {account.payablePaymentEvents.length} payable payment events
                                          </button>
                                        </div>
                                      )}
                                      <AccountHistoryPanel
                                        account={account}
                                        renderLineActions={(line: any) => {
                                          const target = deleteTargetForJournal(line);
                                          return target && can(target.permission) ? <DeleteButton label={target.label} onClick={() => requestDelete(target.type, target.id)} /> : null;
                                        }}
                                      />
                                    </div>
                                  )}
                                </div>
                              );
                            })
                          )}
                        </div>
                      )}
                    </Card>
                  );
                }))}
            </TabsContent>
            <TabsContent value="bankcash" className="space-y-3">
              <Dialog open={bankFormOpen} onOpenChange={(open) => { if (!open && actionLoadingId !== "bank-cash-form-submit") closeBankForm(); }}>
                <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-5xl">
                <DialogHeader><DialogTitle>New Bank &amp; Cash Transaction</DialogTitle></DialogHeader>
                {error && <p className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p>}
                <div key={bankFormKey} className="grid gap-4 md:grid-cols-12">
                  <div className="space-y-1.5 text-sm md:col-span-4">
                    <Label className="text-xs font-semibold text-slate-700">Transaction Type *</Label>
                    <Select
                      value={bankForm.mode}
                      onValueChange={(val) =>
                        setBankForm({
                          ...bankForm,
                          mode: val,
                          bankCashAccountId: "",
                          transferToAccountId: "",
                          counterAccountId: "",
                          creditContactId: "",
                          debitContactId: "",
                        })
                      }
                    >
                      <SelectTrigger aria-label="Credit/Debit/Transfer" className="h-10 w-full bg-white font-medium shadow-sm">
                        <SelectValue placeholder="Transaction Type *" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="Credit">
                          <div className="flex items-center gap-2 font-medium">
                            <span className="h-2.5 w-2.5 rounded-full bg-emerald-500 shrink-0 shadow-sm" />
                            <span>Credit</span>
                            <span className="text-xs text-muted-foreground group-data-[highlighted]:text-white/80 font-normal ml-auto pl-2">(Inward / Receipt)</span>
                          </div>
                        </SelectItem>
                        <SelectItem value="Debit">
                          <div className="flex items-center gap-2 font-medium">
                            <span className="h-2.5 w-2.5 rounded-full bg-rose-500 shrink-0 shadow-sm" />
                            <span>Debit</span>
                            <span className="text-xs text-muted-foreground group-data-[highlighted]:text-white/80 font-normal ml-auto pl-2">(Outward / Payment)</span>
                          </div>
                        </SelectItem>
                        <SelectItem value="Transfer">
                          <div className="flex items-center gap-2 font-medium">
                            <span className="h-2.5 w-2.5 rounded-full bg-cyan-500 shrink-0 shadow-sm" />
                            <span>Transfer</span>
                            <span className="text-xs text-muted-foreground group-data-[highlighted]:text-white/80 font-normal ml-auto pl-2">(Account Transfer)</span>
                          </div>
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  {bankForm.mode === "Transfer" ? (
                    <>
                      <div className="space-y-1.5 text-sm md:col-span-4">
                        <Label className="text-xs font-semibold text-slate-700">From Account *</Label>
                        <Select
                          value={bankForm.bankCashAccountId ? String(bankForm.bankCashAccountId) : ""}
                          onValueChange={(val) => setBankForm({ ...bankForm, bankCashAccountId: val })}
                        >
                          <SelectTrigger aria-label="From Account" className="h-10 w-full bg-white font-medium shadow-sm">
                            <SelectValue placeholder="From Account *" />
                          </SelectTrigger>
                          <SelectContent className="max-h-72">
                            {coa.filter((a) => a.isActive !== false).map((a: any) => (
                              <SelectItem key={a.id} value={String(a.id)}>
                                <div className="flex items-center gap-2">
                                  <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                    {a.accountCode}
                                  </span>
                                  <span className="truncate">{a.accountName}</span>
                                </div>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-1.5 text-sm md:col-span-4">
                        <Label className="text-xs font-semibold text-slate-700">To Account *{bankTransferSameAccount && <span className="ml-2 font-normal text-rose-600">must differ from From Account</span>}</Label>
                        <Select
                          value={bankForm.transferToAccountId ? String(bankForm.transferToAccountId) : ""}
                          onValueChange={(val) => setBankForm({ ...bankForm, transferToAccountId: val })}
                        >
                          <SelectTrigger aria-label="To Account" className="h-10 w-full bg-white font-medium shadow-sm">
                            <SelectValue placeholder="To Account *" />
                          </SelectTrigger>
                          <SelectContent className="max-h-72">
                            {coa.filter((a) => a.isActive !== false).map((a: any) => (
                              <SelectItem key={a.id} value={String(a.id)}>
                                <div className="flex items-center gap-2">
                                  <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                    {a.accountCode}
                                  </span>
                                  <span className="truncate">{a.accountName}</span>
                                </div>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-1.5 text-sm md:col-span-4">
                        <Label className="text-xs font-semibold text-slate-700">Credit Name (optional)</Label>
                        <Select
                          value={bankForm.creditContactId ? String(bankForm.creditContactId) : "__none__"}
                          onValueChange={(val) => setBankForm({ ...bankForm, creditContactId: val === "__none__" ? "" : val })}
                        >
                          <SelectTrigger className="h-10 w-full bg-white font-medium shadow-sm">
                            <SelectValue placeholder="Select CRM contact (optional)" />
                          </SelectTrigger>
                          <SelectContent className="max-h-72">
                            <SelectItem value="__none__">
                              <span className="text-muted-foreground group-data-[highlighted]:text-white/80 italic font-normal">None / Unassigned</span>
                            </SelectItem>
                            {bankCashContacts.map((client) => (
                              <SelectItem key={client.id} value={String(client.id)}>
                                <div className="flex items-center gap-2 w-full">
                                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[10px] font-bold text-primary group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                    {(client.displayName || client.name || "C").charAt(0).toUpperCase()}
                                  </span>
                                  <span className="truncate">{client.displayName || client.name}</span>
                                  <span className="ml-auto text-[10px] font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors shrink-0">
                                    {client.dualRole ? "Customer & Vendor" : client.type === "vendor" ? "Vendor" : client.type === "client" ? "Customer" : client.type || "Customer"}
                                  </span>
                                </div>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-1.5 text-sm md:col-span-4">
                        <Label className="text-xs font-semibold text-slate-700">Debit Name (optional)</Label>
                        <Select
                          value={bankForm.debitContactId ? String(bankForm.debitContactId) : "__none__"}
                          onValueChange={(val) => setBankForm({ ...bankForm, debitContactId: val === "__none__" ? "" : val })}
                        >
                          <SelectTrigger className="h-10 w-full bg-white font-medium shadow-sm">
                            <SelectValue placeholder="Select CRM contact (optional)" />
                          </SelectTrigger>
                          <SelectContent className="max-h-72">
                            <SelectItem value="__none__">
                              <span className="text-muted-foreground group-data-[highlighted]:text-white/80 italic font-normal">None / Unassigned</span>
                            </SelectItem>
                            {bankCashContacts.map((client) => (
                              <SelectItem key={client.id} value={String(client.id)}>
                                <div className="flex items-center gap-2 w-full">
                                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[10px] font-bold text-primary group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                    {(client.displayName || client.name || "C").charAt(0).toUpperCase()}
                                  </span>
                                  <span className="truncate">{client.displayName || client.name}</span>
                                  <span className="ml-auto text-[10px] font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors shrink-0">
                                    {client.dualRole ? "Customer & Vendor" : client.type === "vendor" ? "Vendor" : client.type === "client" ? "Customer" : client.type || "Customer"}
                                  </span>
                                </div>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </>
                  ) : bankForm.mode === "Credit" ? (
                    <>
                      <div className="space-y-1.5 text-sm md:col-span-4">
                        <Label className="text-xs font-semibold text-slate-700">Account Name *</Label>
                        <Select
                          value={bankForm.bankCashAccountId ? String(bankForm.bankCashAccountId) : ""}
                          onValueChange={(val) => setBankForm({ ...bankForm, bankCashAccountId: val })}
                        >
                          <SelectTrigger aria-label="Account Name" className="h-10 w-full bg-white font-medium shadow-sm">
                            <SelectValue placeholder="Account Name *" />
                          </SelectTrigger>
                          <SelectContent className="max-h-72">
                            {coa.filter((a) => a.isActive !== false).map((a: any) => (
                              <SelectItem key={a.id} value={String(a.id)}>
                                <div className="flex items-center gap-2">
                                  <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                    {a.accountCode}
                                  </span>
                                  <span className="truncate">{a.accountName}</span>
                                </div>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-1.5 text-sm md:col-span-4">
                        <Label className="text-xs font-semibold text-slate-700">Credit Name *</Label>
                        <Select
                          value={bankForm.creditContactId ? String(bankForm.creditContactId) : ""}
                          onValueChange={(val) => setBankForm({ ...bankForm, creditContactId: val })}
                        >
                          <SelectTrigger className="h-10 w-full bg-white font-medium shadow-sm">
                            <SelectValue placeholder="Select CRM contact *" />
                          </SelectTrigger>
                          <SelectContent className="max-h-72">
                            {bankCashContacts.map((client) => (
                              <SelectItem key={client.id} value={String(client.id)}>
                                <div className="flex items-center gap-2 w-full">
                                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[10px] font-bold text-primary group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                    {(client.displayName || client.name || "C").charAt(0).toUpperCase()}
                                  </span>
                                  <span className="truncate">{client.displayName || client.name}</span>
                                  <span className="ml-auto text-[10px] font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors shrink-0">
                                    {client.dualRole ? "Customer & Vendor" : client.type === "vendor" ? "Vendor" : client.type === "client" ? "Customer" : client.type || "Customer"}
                                  </span>
                                </div>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="space-y-1.5 text-sm md:col-span-4">
                        <Label className="text-xs font-semibold text-slate-700">Account Name *</Label>
                        <Select
                          value={bankForm.bankCashAccountId ? String(bankForm.bankCashAccountId) : ""}
                          onValueChange={(val) => setBankForm({ ...bankForm, bankCashAccountId: val })}
                        >
                          <SelectTrigger aria-label="Account Name" className="h-10 w-full bg-white font-medium shadow-sm">
                            <SelectValue placeholder="Account Name *" />
                          </SelectTrigger>
                          <SelectContent className="max-h-72">
                            {coa.filter((a) => a.isActive !== false).map((a: any) => (
                              <SelectItem key={a.id} value={String(a.id)}>
                                <div className="flex items-center gap-2">
                                  <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                    {a.accountCode}
                                  </span>
                                  <span className="truncate">{a.accountName}</span>
                                </div>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-1.5 text-sm md:col-span-4">
                        <Label className="text-xs font-semibold text-slate-700">Debit Name *</Label>
                        <Select
                          value={bankForm.debitContactId ? String(bankForm.debitContactId) : ""}
                          onValueChange={(val) => setBankForm({ ...bankForm, debitContactId: val })}
                        >
                          <SelectTrigger className="h-10 w-full bg-white font-medium shadow-sm">
                            <SelectValue placeholder="Select CRM contact *" />
                          </SelectTrigger>
                          <SelectContent className="max-h-72">
                            {bankCashContacts.map((client) => (
                              <SelectItem key={client.id} value={String(client.id)}>
                                <div className="flex items-center gap-2 w-full">
                                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[10px] font-bold text-primary group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                    {(client.displayName || client.name || "C").charAt(0).toUpperCase()}
                                  </span>
                                  <span className="truncate">{client.displayName || client.name}</span>
                                  <span className="ml-auto text-[10px] font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors shrink-0">
                                    {client.dualRole ? "Customer & Vendor" : client.type === "vendor" ? "Vendor" : client.type === "client" ? "Customer" : client.type || "Customer"}
                                  </span>
                                </div>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </>
                  )}
                  {bankForm.mode !== "Transfer" && (
                    <div className="space-y-1.5 text-sm md:col-span-6">
                      <Label className="text-xs font-semibold text-slate-700">
                        {bankForm.mode === "Credit" ? "Counter Account (money received from) *" : "Counter Account (money paid for) *"}
                      </Label>
                      <Select
                        value={bankForm.counterAccountId ? String(bankForm.counterAccountId) : ""}
                        onValueChange={(val) => setBankForm({ ...bankForm, counterAccountId: val })}
                      >
                        <SelectTrigger aria-label="Counter Account" className="h-10 w-full bg-white font-medium shadow-sm">
                          <SelectValue placeholder="Counter Account *" />
                        </SelectTrigger>
                        <SelectContent className="max-h-72">
                          {coa.filter((a) => a.isActive !== false && String(a.id) !== String(bankForm.bankCashAccountId)).map((a: any) => (
                            <SelectItem key={a.id} value={String(a.id)}>
                              <div className="flex items-center gap-2">
                                <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                  {a.accountCode}
                                </span>
                                <span className="truncate">{a.accountName}</span>
                              </div>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                  <div className={`space-y-1.5 text-sm ${bankForm.mode === "Transfer" ? "md:col-span-4" : "md:col-span-6"}`}>
                    <Label className="text-xs font-semibold text-slate-700">Group *</Label>
                    <Select
                      value={bankForm.groupId ? String(bankForm.groupId) : ""}
                      onValueChange={(val) => setBankForm({ ...bankForm, groupId: val })}
                    >
                      <SelectTrigger aria-label="Group" className="h-10 w-full bg-white font-medium shadow-sm">
                        <SelectValue placeholder={bankGroups.length ? "Select group *" : "No active groups: add one in Groups › Group Master"} />
                      </SelectTrigger>
                      <SelectContent className="max-h-72">
                        {bankGroups.map((g) => (
                          <SelectItem key={g.id} value={String(g.id)}>
                            <div className="flex w-full items-center gap-2">
                              <span className="truncate">{g.name}</span>
                              {g.statementHead && <span className="ml-auto pl-2 text-[10px] text-muted-foreground group-data-[highlighted]:text-white/80">{g.statementHead}</span>}
                            </div>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className={`space-y-1.5 text-sm block w-full ${bankForm.mode === "Transfer" ? "md:col-span-4" : "md:col-span-3"}`}>
                    <Label className="text-xs font-semibold text-slate-700">Total Payment *</Label>
                    <Input aria-label="Amount" type="number" min="0.01" step="0.01" placeholder="Amount" className="h-10 w-full bg-white shadow-sm" value={bankForm.amount} onChange={(e) => setBankForm({ ...bankForm, amount: e.target.value })} />
                  </div>
                  <div className={`space-y-1.5 text-sm block w-full ${bankForm.mode === "Transfer" ? "md:col-span-4" : "md:col-span-3"}`}>
                    <Label className="text-xs font-semibold text-slate-700">Payment Date *</Label>
                    <Input type="date" max={today} className="h-10 w-full bg-white shadow-sm" value={bankForm.transactionDate} onChange={(e) => setBankForm({ ...bankForm, transactionDate: e.target.value })} />
                  </div>
                  <div className={`space-y-1.5 text-sm block w-full ${bankForm.mode === "Transfer" ? "md:col-span-4" : "md:col-span-3"}`}>
                    <Label className="text-xs font-semibold text-slate-700">Payment Method</Label>
                    <Select
                      value={bankForm.paymentMethod || "Bank Transfer"}
                      onValueChange={(val) => setBankForm({ ...bankForm, paymentMethod: val })}
                    >
                      <SelectTrigger className="h-10 w-full bg-white font-medium shadow-sm">
                        <SelectValue placeholder="Payment Method" />
                      </SelectTrigger>
                      <SelectContent>
                        {paymentMethods.map((method) => (
                          <SelectItem key={method} value={method}>
                            <div className="flex items-center gap-2">
                              <CreditCard className="h-3.5 w-3.5 opacity-60 group-data-[highlighted]:text-white shrink-0" />
                              <span>{method}</span>
                            </div>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <label className={`space-y-1 text-sm block w-full ${bankForm.mode === "Transfer" ? "md:col-span-4" : "md:col-span-3"}`}>Reference ID / Invoice Number<Input className="h-10 w-full" value={bankForm.reference} onChange={(e) => setBankForm({ ...bankForm, reference: e.target.value })} /></label>
                  <label className={`space-y-1 text-sm block w-full ${bankForm.mode === "Transfer" ? "md:col-span-4" : "md:col-span-3"}`}>Period (optional)<Input className="h-10 w-full" value={bankForm.period} onChange={(e) => setBankForm({ ...bankForm, period: e.target.value })} /></label>
                  <label className={`space-y-1 text-sm block w-full ${bankForm.mode === "Transfer" ? "md:col-span-4" : "md:col-span-3"}`}>Bank Charges (optional)<Input type="number" min="0" step="0.01" className="h-10 w-full" value={bankForm.bankCharges} onChange={(e) => setBankForm({ ...bankForm, bankCharges: e.target.value })} /></label>
                  <div className={`w-full ${bankForm.mode === "Transfer" ? "md:col-span-4" : "md:col-span-3"}`}><ChargeAccountSelect label="Bank Charges Account" coa={coa} amount={numberValue(bankForm.bankCharges)} value={bankForm.bankChargesAccountId} exclude={[bankForm.bankCashAccountId, bankForm.transferToAccountId]} onChange={(id) => setBankForm({ ...bankForm, bankChargesAccountId: id })} /></div>
                  <label className={`space-y-1 text-sm block w-full ${bankForm.mode === "Transfer" ? "md:col-span-4" : "md:col-span-3"}`}>Transaction Fees (optional)<Input type="number" min="0" step="0.01" className="h-10 w-full" value={bankForm.transactionFees} onChange={(e) => setBankForm({ ...bankForm, transactionFees: e.target.value })} /><span className="text-xs text-muted-foreground block">Informational; does not change the posted amount.</span></label>
                  <label className={`space-y-1 text-sm block w-full ${bankForm.mode === "Transfer" ? "md:col-span-8" : "md:col-span-9"}`}>Notes<Input className="h-10 w-full" value={bankForm.remarks} onChange={(e) => setBankForm({ ...bankForm, remarks: e.target.value })} /></label>
                  <Button
                    className={`h-10 self-end m-0 ${bankForm.mode === "Transfer" ? "md:col-span-4" : "md:col-span-3"}`}
                    disabled={Boolean(actionLoadingId) || submitting || !can("accounts.bank_cash.create") || !bankForm.bankCashAccountId || !bankForm.amount || !bankForm.transactionDate || (bankForm.mode === "Credit" && !bankForm.creditContactId) || (bankForm.mode === "Debit" && !bankForm.debitContactId) || (bankForm.mode === "Transfer" && !bankForm.transferToAccountId) || (bankForm.mode !== "Transfer" && !bankForm.counterAccountId) || !bankForm.groupId || bankTransferSameAccount || Boolean(chargeAccountError("Bank Charges Account", numberValue(bankForm.bankCharges), bankForm.bankChargesAccountId))}
                    onClick={() => void submitBankCash()}
                  >
                    {actionLoadingId === "bank-cash-form-submit" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    {actionLoadingId === "bank-cash-form-submit" ? "Submitting..." : "Submit for Approval"}
                  </Button>
                </div>
                </DialogContent>
              </Dialog>
              <div className="flex flex-wrap justify-end gap-2">
                {can("accounts.bank_cash.create") && (
                  <Button onClick={() => { setError(""); setBankFormOpen(true); }}>
                    <Plus className="mr-2 h-4 w-4" />New Transaction
                  </Button>
                )}
                {can("accounts.bank_cash.import") && <ExcelIconButton action="import" onClick={() => openAccountImport("bankCash")} />}
                {can("accounts.bank_cash.export") && <ExcelIconButton action="export" loading={actionLoadingId === "export-bankCash"} onClick={() => void exportAccountXlsx("bankCash")} />}
              </div>
              <Table tableId="bank-cash" serverKey="bc" rows={bankCash} cols={[
                ["Payment Date", "transactionDate"], ["Party / Name", "clientName", (_: any, row: any) => row.mode === "Transfer"
                  ? (row.creditContactName || row.debitContactName
                    ? <div>{row.creditContactName && <div>Credit: {row.creditContactName}</div>}{row.debitContactName && <div>Debit: {row.debitContactName}</div>}</div>
                    : row.clientName || "—")
                  : row.creditContactName || row.debitContactName || row.clientName || "—"], ["Account Name", "accountName"],
                ["Counter Account", "counterAccountDisplay", (value: any, row: any) => row.mode === "Transfer" ? (row.counterAccountDisplay || "—") : (String(value || "").trim() || <span className="text-rose-600">Not set</span>)],
                ["Group", "groupName", (value: any) => String(value || "").trim() || <span className="italic text-muted-foreground">Ungrouped</span>], ["Payment Method", "paymentMethod", (value: any) => String(value || "").trim() || "—"], ["Reference ID / Invoice Number", "reference", (value: any) => String(value || "").trim() || "—"], ["Type", "transactionTypeName"], ["Credit/Debit", "mode"], ["Amount", "amount", inr], ["Period", "period", (value: any) => String(value || "").trim() || "—"], ["Bank Charges", "bankCharges", inr], ["Transaction Fees (informational)", "transactionFees", inr], ["Status", "approvalStatus", statusBadge],
                ["Actions", "id", (_: any, row: any) => {
                  const canClassify = can("accounts.bank_cash.update") && row.approvalStatus !== "Rejected";
                  const classifyButton = canClassify ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={submitting || Boolean(actionLoadingId)}
                      onClick={() => setClassifyRow({ row, groupId: row.groupId ? String(row.groupId) : "", counterAccountId: row.counterAccountId ? String(row.counterAccountId) : "" })}
                    >
                      <Tags className="mr-1.5 h-3.5 w-3.5" />Classify
                    </Button>
                  ) : null;
                  if (row.approvalStatus === "Approved") {
                    const canDeleteRow = can("accounts.bank_cash.delete");
                    return classifyButton || canDeleteRow ? (
                      <div className="flex gap-2">
                        {classifyButton}
                        {canDeleteRow && <DeleteButton onClick={() => requestDelete("bank_cash", row.id)} />}
                      </div>
                    ) : "—";
                  }
                  if (row.approvalStatus !== "Pending Approval" || !can("accounts.bank_cash.approve")) {
                    return classifyButton || "—";
                  }
                  const isApproving = actionLoadingId === `bank-cash-approve-${row.id}`;
                  const isRejecting = actionLoadingId === `bank-cash-reject-${row.id}`;
                  const isBusy = submitting || Boolean(actionLoadingId);
                  const missingCounter = row.mode !== "Transfer" && !row.counterAccountId;
                  return (
                    <div className="flex gap-2">
                      {classifyButton}
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={isBusy || missingCounter}
                        title={missingCounter ? "Set a Counter Account with Classify before approving" : undefined}
                        onClick={() => void bankCashDecision(row, "approve")}
                      >
                        {isApproving && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                        {isApproving ? "Approving..." : "Approve"}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={isBusy}
                        onClick={() => {
                          const tableEl = document.querySelector('[data-table-scroll="bank-cash"]') as HTMLDivElement | null;
                          if (tableEl) {
                            tableScrollPositions.set("bank-cash", { left: tableEl.scrollLeft, top: tableEl.scrollTop });
                          }
                          setBankDecision({ row, remarks: "" });
                        }}
                      >
                        {isRejecting && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                        Reject
                      </Button>
                    </div>
                  );
                }],
                ["Reject Remarks", "rejectionRemarks", (value: any) => String(value || "").trim() || "-"],
                ["Notes", "remarks", (value: any) => String(value || "").trim() || "—"],
              ]} />
            </TabsContent>
            {/* DISABLED: Masters module is not required for this phase */}
            {/* <TabsContent value="masters" className="space-y-3">
            <Table rows={f(masters.transactionTypes || [])} cols={[
              ["Code", "code"], ["Name", "name"], ["Direction", "direction"], ["Tally Voucher", "tallyVoucherType"], ["Active", "isActive", (v: any) => v === false ? "No" : "Yes"],
              ["Actions", "id", (_: any, row: any) => <Button size="sm" variant="outline" onClick={() => void saveTransactionType(row, { isActive: row.isActive === false })}>{row.isActive === false ? "Enable" : "Disable"}</Button>],
            ]} />
            <Card className="rounded-md border bg-white shadow-sm"><CardHeader><CardTitle className="text-base">Accounts Data Sources</CardTitle></CardHeader><CardContent className="grid gap-2 md:grid-cols-2">{Object.entries(masters.sourceRegistry || {}).map(([key, value]: any) => <div key={key} className="rounded border p-3"><p className="font-medium capitalize">{key.replace(/([A-Z])/g, " $1")}</p><p className="text-xs text-muted-foreground">{(value || []).join(", ")}</p></div>)}</CardContent></Card>
          </TabsContent> */}
            <TabsContent value="tally" className="space-y-3">
              <TallyExport request={api} can={can} />
              <Card className="rounded-md border bg-white shadow-sm">
                <CardHeader>
                  <CardTitle className="text-base">Tally Vouchers (TallyPrime import)</CardTitle>
                  <p className="text-xs text-muted-foreground">Ledger masters and posted vouchers in TallyPrime's import format.</p>
                </CardHeader>
                <CardContent className="flex flex-wrap gap-3">
                  {can("accounts.tally.export") ? (
                    <>
                      <Button variant="outline" disabled={Boolean(actionLoadingId) || submitting} onClick={() => void exportTallyFile("xml")}>
                        {actionLoadingId === "tally-xml" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                        Tally Vouchers XML
                      </Button>
                      <Button variant="outline" disabled={Boolean(actionLoadingId) || submitting} onClick={() => void exportTallyXlsx()}>
                        {actionLoadingId === "tally-xlsx" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                        Tally Vouchers XLSX
                      </Button>
                      <Button variant="outline" disabled={Boolean(actionLoadingId) || submitting} onClick={() => void exportTallyFile("csv")}>
                        {actionLoadingId === "tally-csv" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                        Tally Vouchers CSV
                      </Button>
                    </>
                  ) : (
                    <p className="text-sm text-muted-foreground">You need Tally export permission.</p>
                  )}
                </CardContent>
              </Card>
            </TabsContent>
            <TabsContent value="ap" className="space-y-3">
              <Tabs value={apSubTab} onValueChange={setApSubTab}>
                <TabsList className="mb-3 bg-slate-100">
                  <TabsTrigger value="bills">Pending Bills</TabsTrigger>
                  <TabsTrigger value="debit-notes">Debit Notes</TabsTrigger>
                </TabsList>
                <TabsContent value="bills" className="space-y-3">
                  <div className="flex flex-wrap justify-end gap-2">
                    {can("accounts.accounts_payable.import") && <ExcelIconButton action="import" onClick={() => openAccountImport("apBill")} />}
                    {can("accounts.accounts_payable.export") && <ExcelIconButton action="export" loading={actionLoadingId === "export-apBill"} onClick={() => void exportAccountXlsx("apBill")} />}
                    {can("accounts.accounts_payable.create") && <Button onClick={() => openPartyEntry("apBill")}><Plus className="mr-1.5 h-4 w-4" />Add Bill</Button>}
                    {can("accounts.accounts_payable.create") && <Button onClick={() => openPartyEntry("apDebitNote")}><Plus className="mr-1.5 h-4 w-4" />Add Debit Note</Button>}
                    {can("accounts.accounts_payable.edit") && bulkPayButton("vendor")}
                  </div>
                  <Table
                    tableId="ap-bills"
                    serverKey="ap"
                    rows={f(
                      ap.filter((entry) => entry.entryType !== "Debit Note"),
                    )}
                    cols={[
                      ...(can("accounts.accounts_payable.edit") ? [bulkSelectColumn("vendor")] : []),
                      ["Vendor", "vendorName"],
                      ["Bill #", "billNumber"],
                      ["Bill Date", "billDate"],
                      ["Due Date", "dueDate"],
                      ["Amount", "amount", inr],
                      [
                        "Paid",
                        "paidAmount",
                        (value) => (
                          <span className="font-medium text-emerald-600">
                            {inr(value)}
                          </span>
                        ),
                      ],
                      [
                        "Payment History",
                        "paymentHistory",
                        (_value: any, row: any) =>
                          row.paymentHistory?.length ? (
                            <button
                              type="button"
                              onClick={() =>
                                setHistoryModal({
                                  title: "Disbursement History",
                                  reference: row.billNumber,
                                  contactName: row.vendorName,
                                  payments: row.paymentHistory,
                                })
                              }
                              className="font-semibold text-xs text-primary hover:text-primary/80 transition-colors cursor-pointer whitespace-nowrap inline-flex items-center gap-1"
                            >
                              {row.paymentHistory.length}{" "}
                              {row.paymentHistory.length === 1
                                ? "disbursement"
                                : "disbursements"}
                            </button>
                          ) : (
                            "—"
                          ),
                      ],
                      [
                        "Adjustment",
                        "adjustedAmount",
                        (value) => (
                          <span className="font-medium text-sky-600">
                            {inr(value)}
                          </span>
                        ),
                      ],
                      [
                        "Balance",
                        "balance",
                        (_value, row) => (
                          <span className="font-medium text-red-500">
                            {inr(payableOutstanding(row))}
                          </span>
                        ),
                      ],
                      ["Status", "status", statusBadge],
                      [
                        "Actions",
                        "actions",
                        (_value, row) => {
                          const balance = payableOutstanding(row);
                          return (
                            <div className="flex items-center gap-2">
                              {balance > 0 &&
                                row.approvalStatus === "Approved" && (
                                  <Button
                                    size="icon"
                                    className="h-8 w-8"
                                    title="Record payment"
                                    aria-label={`Pay ${row.billNumber}`}
                                    onClick={() => openApPayment(row)}
                                    disabled={submitting}
                                  >
                                    <CreditCard className="h-4 w-4" />
                                  </Button>
                                )}
                              {row.approvalStatus === "Approved" && row.sourceType === "Manual" && can("accounts.accounts_payable.delete") && (
                                <DeleteButton onClick={() => requestDelete("ap_entry", row.id)} />
                              )}
                              {row.approvalStatus === "Pending Approval" && (() => {
                                const isApproving = actionLoadingId === `ap-approve-${row.id}`;
                                const isRejecting = actionLoadingId === `ap-reject-${row.id}`;
                                const isBusy = submitting || Boolean(actionLoadingId);
                                return (
                                  <>
                                    <Button
                                      size="sm"
                                      onClick={() => void reviewAp(row, "approve")}
                                      disabled={isBusy}
                                    >
                                      {isApproving && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                                      {isApproving ? "Approving..." : "Approve"}
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="destructive"
                                      onClick={() => void reviewAp(row, "reject")}
                                      disabled={isBusy}
                                    >
                                      {isRejecting && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                                      {isRejecting ? "Rejecting..." : "Reject"}
                                    </Button>
                                  </>
                                );
                              })()}
                            </div>
                          );
                        },
                      ],
                      ["Notes", "notes"],
                    ]}
                  />
                </TabsContent>
                <TabsContent value="debit-notes" className="space-y-3">
                  <div className="flex flex-wrap justify-end gap-2">
                    {can("accounts.accounts_payable.import") && <ExcelIconButton action="import" onClick={() => openAccountImport("apDebitNote")} />}
                    {can("accounts.accounts_payable.export") && <ExcelIconButton action="export" loading={actionLoadingId === "export-apDebitNote"} onClick={() => void exportAccountXlsx("apDebitNote")} />}
                    {can("accounts.accounts_payable.create") && <Button onClick={() => openPartyEntry("apBill")}><Plus className="mr-1.5 h-4 w-4" />Add Bill</Button>}
                    {can("accounts.accounts_payable.create") && <Button onClick={() => openPartyEntry("apDebitNote")}><Plus className="mr-1.5 h-4 w-4" />Add Debit Note</Button>}
                  </div>
                  <Table
                    tableId="ap-debit-notes"
                    serverKey="ap"
                    rows={f(
                      ap.filter((entry) => entry.entryType === "Debit Note"),
                    )}
                    cols={[
                      ["Vendor", "vendorName"],
                      ["Debit Note #", "billNumber"],
                      ["Against Bill", "againstBillNumber"],
                      ["Date", "billDate"],
                      ["Amount", "amount", inr],
                      ["Status", "status", statusBadge],
                      ["Notes", "notes"],
                    ]}
                  />
                </TabsContent>
              </Tabs>
            </TabsContent>
            <TabsContent value="ar" className="space-y-3">
              <Tabs value={arSubTab} onValueChange={setArSubTab} className="space-y-3">
                <TabsList>
                  <TabsTrigger value="invoices">Pending Invoices</TabsTrigger>
                  <TabsTrigger value="credit-notes">Credit Notes</TabsTrigger>
                </TabsList>
                <TabsContent value="invoices" className="space-y-3">
                  <div className="flex flex-wrap justify-end gap-2">
                    {can("accounts.accounts_receivable.import") && <ExcelIconButton action="import" onClick={() => openAccountImport("arInvoice")} />}
                    {can("accounts.accounts_receivable.export") && <ExcelIconButton action="export" loading={actionLoadingId === "export-arInvoice"} onClick={() => void exportAccountXlsx("arInvoice")} />}
                    {can("accounts.accounts_receivable.create") && <Button onClick={() => openPartyEntry("arInvoice")}><Plus className="mr-1.5 h-4 w-4" />Add Invoice</Button>}
                    {can("accounts.accounts_receivable.create") && <Button onClick={() => openPartyEntry("arCreditNote")}><Plus className="mr-1.5 h-4 w-4" />Add Credit Note</Button>}
                    {can("accounts.accounts_receivable.edit") && bulkPayButton("customer")}
                  </div>
                  <Table
                    tableId="ar-invoices"
                    serverKey="ar"
                    rows={f(ar.filter((row) => row.entryType !== "Credit Note"))}
                    cols={[
                      ...(can("accounts.accounts_receivable.edit") ? [bulkSelectColumn("customer")] : []),
                      ["Invoice", "invoiceNumber"],
                      ["Customer", "clientName"],
                      ["Invoice Date", "invoiceDate"],
                      ["Due", "dueDate"],
                      ["Amount", "amount", inr],
                      ["Received", "receivedAmount", inr],
                      [
                        "Payment History",
                        "paymentHistory",
                        (_value: any, row: any) =>
                          row.paymentHistory?.length ? (
                            <button
                              type="button"
                              onClick={() =>
                                setHistoryModal({
                                  title: "Receipt History",
                                  reference: row.invoiceNumber,
                                  contactName: row.clientName,
                                  payments: row.paymentHistory,
                                })
                              }
                              className="font-semibold text-xs text-primary hover:text-primary/80 transition-colors cursor-pointer whitespace-nowrap inline-flex items-center gap-1"
                            >
                              {row.paymentHistory.length}{" "}
                              {row.paymentHistory.length === 1
                                ? "receipt"
                                : "receipts"}
                            </button>
                          ) : (
                            "—"
                          ),
                      ],
                      ["Adjusted", "adjustedAmount", inr],
                      [
                        "Balance",
                        "balance",
                        (_value, row) => inr(outstanding(row)),
                      ],
                      ["Status", "status"],
                      [
                        "Actions",
                        "actions",
                        (_value, row) => (
                          <div className="flex items-center gap-2">
                            {row.approvalStatus === "Approved" &&
                              outstanding(row) > 0 && (
                                <Button
                                  size="icon"
                                  className="h-8 w-8"
                                  title="Record receipt"
                                  aria-label={`Record receipt for ${row.invoiceNumber}`}
                                  onClick={() => openPayment(row)}
                                  disabled={submitting}
                                >
                                  <CreditCard className="h-4 w-4" />
                                </Button>
                              )}
                            {row.approvalStatus === "Approved" && row.sourceType === "Manual" && can("accounts.accounts_receivable.delete") && (
                              <DeleteButton onClick={() => requestDelete("ar_entry", row.id)} />
                            )}
                            {row.approvalStatus === "Pending Approval" && (() => {
                              const isApproving = actionLoadingId === `ar-approve-${row.id}`;
                              const isRejecting = actionLoadingId === `ar-reject-${row.id}`;
                              const isBusy = submitting || Boolean(actionLoadingId);
                              return (
                                <>
                                  <Button
                                    size="sm"
                                    onClick={() => void reviewAr(row, "approve")}
                                    disabled={isBusy}
                                  >
                                    {isApproving && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                                    {isApproving ? "Approving..." : "Approve"}
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="destructive"
                                    onClick={() => void reviewAr(row, "reject")}
                                    disabled={isBusy}
                                  >
                                    {isRejecting && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                                    {isRejecting ? "Rejecting..." : "Reject"}
                                  </Button>
                                </>
                              );
                            })()}
                          </div>
                        ),
                      ],
                      ["Notes", "notes"],
                    ]}
                  />
                </TabsContent>
                <TabsContent value="credit-notes" className="space-y-3">
                  <div className="flex flex-wrap justify-end gap-2">
                    {can("accounts.accounts_receivable.import") && <ExcelIconButton action="import" onClick={() => openAccountImport("arCreditNote")} />}
                    {can("accounts.accounts_receivable.export") && <ExcelIconButton action="export" loading={actionLoadingId === "export-arCreditNote"} onClick={() => void exportAccountXlsx("arCreditNote")} />}
                    {can("accounts.accounts_receivable.create") && <Button onClick={() => openPartyEntry("arInvoice")}><Plus className="mr-1.5 h-4 w-4" />Add Invoice</Button>}
                    {can("accounts.accounts_receivable.create") && <Button onClick={() => openPartyEntry("arCreditNote")}><Plus className="mr-1.5 h-4 w-4" />Add Credit Note</Button>}
                  </div>
                  <Table
                    tableId="ar-credit-notes"
                    serverKey="ar"
                    rows={f(ar.filter((row) => row.entryType === "Credit Note"))}
                    cols={[
                      ["Credit Note", "creditNoteNumber"],
                      ["Original Invoice", "linkedInvoiceNumber"],
                      ["Customer", "clientName"],
                      ["Date", "invoiceDate"],
                      ["Credit Amount", "amount", inr],
                      ["Applied to Invoice", "adjustedAmount", inr],
                      [
                        "Customer Credit",
                        "creditBalance",
                        (_value, row) =>
                          inr(
                            Math.max(
                              0,
                              numberValue(row.amount) -
                              numberValue(row.adjustedAmount),
                            ),
                          ),
                      ],
                      ["Status", "status"],
                      ["Notes", "notes"],
                    ]}
                  />
                </TabsContent>
              </Tabs>
            </TabsContent>
            <TabsContent value="journals" className="space-y-3">
              <div className="flex flex-wrap justify-end gap-2">
                {can("accounts.journal_entries.import") && <ExcelIconButton action="import" onClick={() => openAccountImport("journal")} />}
                {can("accounts.journal_entries.export") && <ExcelIconButton action="export" loading={actionLoadingId === "export-journal"} onClick={() => void exportAccountXlsx("journal")} />}
                {can("accounts.journal_entries.create") && (
                  <Button onClick={() => openManual("journal")}>
                    <Plus className="mr-2 h-4 w-4" />
                    New Journal
                  </Button>
                )}
              </div>
              <Table
                tableId="journals"
                serverKey="j"
                rows={f(journals)}
                cols={[
                  ["Date", "entryDate"],
                  ["Reference", "reference", (value: any, row: any) => {
                    const docRef = row.metadata?.documentReference;
                    if (docRef && value && !String(value).includes(docRef)) {
                      return `${docRef} (${value})`;
                    }
                    return value || docRef || "—";
                  }],
                  ["Description", "description"],
                  ["Debit", "totalDebit", inr],
                  ["Credit", "totalCredit", inr],
                  ["Notes", "notes", (_value: any, row: any) => row.metadata?.notes || "—"],
                  ["Status", "reversedByEntryId", (_value: any, row: any) =>
                    row.reversedByEntryId ? <span className="rounded bg-red-50 px-1.5 py-0.5 text-[10px] font-semibold text-red-700">Reversed</span>
                      : row.reversalOfEntryId ? <span className="rounded bg-orange-50 px-1.5 py-0.5 text-[10px] font-semibold text-orange-700">Reversal</span>
                        : "Posted"],
                  ["Actions", "id", (_value: any, row: any) => {
                    const target = deleteTargetForJournal(row);
                    return target && can(target.permission) ? <DeleteButton label={target.label} onClick={() => requestDelete(target.type, target.id)} /> : "—";
                  }],
                ]}
              />
            </TabsContent>
            <TabsContent value="party" className="space-y-3">
              <PartyLedgerTab
                request={api}
                can={can}
                canExport={canPartyLedger("export")}
                canEditOpening={canPartyLedger("update")}
                refreshKey={`${deletionRefresh}:${partyRefresh}`}
                onDelete={(id) => requestDelete("bulk_payment", id)}
                onOpening={(party) => setOpeningParty(party)}
                onPayment={(party) => setLedgerPaymentParty({ ...party, source: "ledger" })}
              />
              <div className="grid gap-3 xl:grid-cols-2">
                {can("accounts.accounts_receivable.view") && (
                  <BulkPaymentsList partyType="customer" request={api} refreshKey={`${deletionRefresh}:${partyRefresh}`}
                    canDelete={can("accounts.accounts_receivable.delete")} onDelete={(id) => requestDelete("bulk_payment", id)} />
                )}
                {can("accounts.accounts_payable.view") && (
                  <BulkPaymentsList partyType="vendor" request={api} refreshKey={`${deletionRefresh}:${partyRefresh}`}
                    canDelete={can("accounts.accounts_payable.delete")} onDelete={(id) => requestDelete("bulk_payment", id)} />
                )}
              </div>
            </TabsContent>
            <TabsContent value="groups" className="space-y-3">
              <GroupsTab request={api} can={can} />
            </TabsContent>
            <TabsContent value="statements">
              <FinancialStatements request={api} can={can} />
            </TabsContent>
          </Tabs>
          {Boolean(manualType) && (
            <Dialog
              open={Boolean(manualType)}
              onOpenChange={(open) => {
                if (!open && !submitting) setManualType(null);
              }}
            >
              <DialogContent className="max-w-2xl">
                <DialogHeader>
                  <DialogTitle>
                    {manualType === "account"
                      ? manual.id
                        ? "Edit Ledger Account"
                        : "Add Ledger Account"
                      : "New Journal Entry"}
                  </DialogTitle>
                </DialogHeader>
                {manualType && (
                  <div className="grid gap-4 sm:grid-cols-2">
                    {error && (
                      <div className="sm:col-span-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
                        {error}
                      </div>
                    )}
                    {manualType === "account" && (
                      <>
                        <div className="space-y-1.5">
                          <Label>Account Code *</Label>
                          <Input
                            value={manual.accountCode || ""}
                            onChange={(e) =>
                              setManualField("accountCode", e.target.value)
                            }
                            placeholder="e.g. 6100"
                          />
                        </div>
                        <div className="space-y-1.5">
                          <Label>Account Name *</Label>
                          <Input
                            value={manual.accountName || ""}
                            onChange={(e) =>
                              setManualField("accountName", e.target.value)
                            }
                          />
                        </div>
                        <div className="space-y-1.5">
                          <Label>Account Type *</Label>
                          <Select
                            value={manual.accountType || "Asset"}
                            onValueChange={(val) => setManualField("accountType", val)}
                          >
                            <SelectTrigger className="h-10 w-full bg-white font-medium shadow-sm">
                              <SelectValue placeholder="Select type" />
                            </SelectTrigger>
                            <SelectContent>
                              {[
                                "Asset",
                                "Liability",
                                "Equity",
                                "Revenue",
                                "Expense",
                              ].map((x) => (
                                <SelectItem key={x} value={x}>
                                  {x}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="space-y-1.5">
                          <Label>Opening Balance *</Label>
                          <div className="flex gap-2">
                            <Input
                              type="number"
                              step="0.01"
                              min="0"
                              value={manual.openingBalance ?? manual.currentBalance ?? ""}
                              onChange={(e) =>
                                setManualField("openingBalance", e.target.value.replace("-", ""))
                              }
                            />
                            <Select value={manual.openingBalanceSide || "Dr"} onValueChange={(value) => setManualField("openingBalanceSide", value)}>
                              <SelectTrigger className="w-20" aria-label="Opening balance side"><SelectValue /></SelectTrigger>
                              <SelectContent>
                                <SelectItem value="Dr">Dr</SelectItem>
                                <SelectItem value="Cr">Cr</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                        </div>
                        <div className="space-y-1.5 sm:col-span-2">
                          <Label>Description</Label>
                          <Input
                            value={manual.description || ""}
                            onChange={(e) =>
                              setManualField("description", e.target.value)
                            }
                          />
                        </div>
                      </>
                    )}
                    {manualType === "journal" && (
                      <>
                        <div className="space-y-1.5">
                          <Label>Date *</Label>
                          <Input
                            type="date"
                            max={today}
                            value={manual.entryDate}
                            onChange={(e) =>
                              setManualField("entryDate", e.target.value)
                            }
                          />
                        </div>
                        <div className="space-y-1.5">
                          <Label>Reference *</Label>
                          <Input
                            value={manual.reference || ""}
                            onChange={(e) =>
                              setManualField("reference", e.target.value)
                            }
                          />
                        </div>
                        <div className="space-y-1.5 sm:col-span-2">
                          <Label>Description *</Label>
                          <Input
                            value={manual.description || ""}
                            onChange={(e) =>
                              setManualField("description", e.target.value)
                            }
                          />
                        </div>
                        <div className="space-y-1.5">
                          <Label>Debit Account *</Label>
                          <Select
                            value={manual.debitAccountId ? String(manual.debitAccountId) : ""}
                            onValueChange={(val) => setManualField("debitAccountId", val)}
                          >
                            <SelectTrigger className="h-10 w-full bg-white font-medium shadow-sm">
                              <SelectValue placeholder="Select account" />
                            </SelectTrigger>
                            <SelectContent className="max-h-72">
                              {coa.map((a: any) => (
                                <SelectItem key={a.id} value={String(a.id)}>
                                  <div className="flex items-center gap-2">
                                    <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                      {a.accountCode}
                                    </span>
                                    <span className="truncate">{a.accountName}</span>
                                  </div>
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="space-y-1.5">
                          <Label>Credit Account *</Label>
                          <Select
                            value={manual.creditAccountId ? String(manual.creditAccountId) : ""}
                            onValueChange={(val) => setManualField("creditAccountId", val)}
                          >
                            <SelectTrigger className="h-10 w-full bg-white font-medium shadow-sm">
                              <SelectValue placeholder="Select account" />
                            </SelectTrigger>
                            <SelectContent className="max-h-72">
                              {coa.map((a: any) => (
                                <SelectItem key={a.id} value={String(a.id)}>
                                  <div className="flex items-center gap-2">
                                    <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                      {a.accountCode}
                                    </span>
                                    <span className="truncate">{a.accountName}</span>
                                  </div>
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="space-y-1.5">
                          <Label>Amount *</Label>
                          <Input
                            type="number"
                            min="0.01"
                            step="0.01"
                            value={manual.amount || ""}
                            onChange={(e) => setManualField("amount", e.target.value)}
                          />
                        </div>
                        <div className="space-y-1.5">
                          <Label>Memo</Label>
                          <Input
                            value={manual.memo || ""}
                            onChange={(e) => setManualField("memo", e.target.value)}
                          />
                        </div>
                      </>
                    )}
                  </div>
                )}
                <DialogFooter>
                  <Button
                    variant="outline"
                    onClick={() => setManualType(null)}
                    disabled={submitting}
                  >
                    Cancel
                  </Button>
                  <Button
                    onClick={() => void submitManual()}
                    disabled={
                      submitting ||
                      (manualType === "account" &&
                        (!manual.accountCode?.trim() || !manual.accountName?.trim())) ||
                      (manualType === "journal" &&
                        (!manual.entryDate ||
                          !manual.reference?.trim() ||
                          !manual.description?.trim() ||
                          !manual.debitAccountId ||
                          !manual.creditAccountId ||
                          !manual.amount))
                    }
                  >
                    {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    {submitting ? "Saving..." : "Save Entry"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          )}
          {Boolean(partyEntry) && (() => {
            const isAr = partyEntry.kind.startsWith("ar");
            const isNote = partyEntry.kind.endsWith("CreditNote") || partyEntry.kind.endsWith("DebitNote");
            const title = isNote ? (isAr ? "Add Credit Note" : "Add Debit Note") : (isAr ? "Add Invoice" : "Add Bill");
            const parties = isAr ? crmClients : crmVendors;
            return (
              <Dialog open onOpenChange={(open) => { if (!open && !submitting) { setPartyEntry(null); setPartyEntryCandidates([]); setError(""); } }}>
                <DialogContent className="sm:max-w-2xl">
                  <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
                  <div className="grid grid-cols-1 gap-4 py-2 sm:grid-cols-2">
                    <div className="space-y-2">
                      <Label>Entry Type</Label>
                      <Input value={isNote ? (isAr ? "Credit Note" : "Debit Note") : (isAr ? "Invoice" : "Bill")} disabled />
                    </div>
                    <div className="space-y-2">
                      <Label>{isAr ? "Customer" : "Vendor"} *</Label>
                      <Select value={partyEntry.partyId} onValueChange={(value) => { setPartyEntry((current: any) => ({ ...current, partyId: value, linkedReference: "" })); setPartyEntryCandidates([]); setError(""); if (isNote) void loadPartyEntryCandidates(partyEntry.kind, value).catch((e) => setError(e.message)); }}>
                        <SelectTrigger><SelectValue placeholder={`Select ${isAr ? "customer" : "vendor"}`} /></SelectTrigger>
                        <SelectContent>{parties.map((party: any) => <SelectItem key={party.id} value={String(party.id)}>{party.displayName || party.name || party.clientName || party.vendorName}</SelectItem>)}</SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-2">
                      <Label>{isNote ? (isAr ? "Credit Note #" : "Debit Note #") : (isAr ? "Invoice #" : "Bill #")} *</Label>
                      <Input value={partyEntry.reference} onChange={(event) => setPartyEntryField("reference", event.target.value)} />
                    </div>
                    {isNote && <div className="space-y-2">
                      <Label>{isAr ? "Linked Invoice" : "Against Bill"} *</Label>
                      <Select value={partyEntry.linkedReference} disabled={!partyEntry.partyId} onValueChange={(value) => setPartyEntryField("linkedReference", value)}>
                        <SelectTrigger><SelectValue placeholder={partyEntry.partyId ? `Select ${isAr ? "invoice" : "bill"}` : `Select ${isAr ? "customer" : "vendor"} first`} /></SelectTrigger>
                        <SelectContent>{partyEntryCandidates.map((row: any) => <SelectItem key={row.id} value={String(isAr ? row.invoiceNumber : row.billNumber)}>{row.displayName || (isAr ? row.invoiceNumber : row.billNumber)}</SelectItem>)}</SelectContent>
                      </Select>
                    </div>}
                    <div className="space-y-2">
                      <Label>{isAr ? "Invoice Date" : "Bill Date"} *</Label>
                      <Input type="date" value={partyEntry.documentDate} onChange={(event) => setPartyEntryField("documentDate", event.target.value)} />
                    </div>
                    <div className="space-y-2">
                      <Label>Due Date *</Label>
                      <Input type="date" value={partyEntry.dueDate} onChange={(event) => setPartyEntryField("dueDate", event.target.value)} />
                    </div>
                    <div className="space-y-2">
                      <Label>Amount *</Label>
                      <Input type="number" min="0.01" step="0.01" value={partyEntry.amount} onChange={(event) => setPartyEntryField("amount", event.target.value)} />
                    </div>
                    <div className="space-y-2">
                      <Label>{isAr ? "Received Amount" : "Paid Amount"}</Label>
                      <Input type="number" min="0" step="0.01" value={partyEntry.settledAmount} onChange={(event) => setPartyEntryField("settledAmount", event.target.value)} />
                    </div>
                    {!isNote && <div className="space-y-2">
                      <Label>Adjusted Amount</Label>
                      <Input type="number" min="0" step="0.01" value={partyEntry.adjustedAmount} onChange={(event) => setPartyEntryField("adjustedAmount", event.target.value)} />
                    </div>}
                    {!isNote && numberValue(partyEntry.settledAmount) > 0 && (
                      <>
                        <div className="space-y-2">
                          <Label>From Account *</Label>
                          <Select
                            value={partyEntry.fromAccountId ? String(partyEntry.fromAccountId) : ""}
                            onValueChange={(value) => setPartyEntryField("fromAccountId", value)}
                          >
                            <SelectTrigger aria-label="From Account">
                              <SelectValue placeholder={isAr ? "Select AR account" : "Select disbursement account"} />
                            </SelectTrigger>
                            <SelectContent className="max-h-72">
                              {coa
                                .filter((account: any) => account.isActive !== false && (isAr ? account.accountCode === "1100" : account.accountCode !== "2100"))
                                .map((account: any) => (
                                  <SelectItem key={account.id} value={String(account.id)}>
                                    <div className="flex items-center gap-2">
                                      <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                        {account.accountCode}
                                      </span>
                                      <span className="truncate">{account.accountName}</span>
                                    </div>
                                  </SelectItem>
                                ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="space-y-2">
                          <Label>To Account *</Label>
                          <Select
                            value={partyEntry.toAccountId ? String(partyEntry.toAccountId) : ""}
                            onValueChange={(value) => setPartyEntryField("toAccountId", value)}
                          >
                            <SelectTrigger aria-label="To Account">
                              <SelectValue placeholder={isAr ? "Select settlement account" : "Select AP account"} />
                            </SelectTrigger>
                            <SelectContent className="max-h-72">
                              {coa
                                .filter((account: any) => account.isActive !== false && (isAr ? account.accountCode !== "1100" : account.accountCode === "2100"))
                                .map((account: any) => (
                                  <SelectItem key={account.id} value={String(account.id)}>
                                    <div className="flex items-center gap-2">
                                      <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                        {account.accountCode}
                                      </span>
                                      <span className="truncate">{account.accountName}</span>
                                    </div>
                                  </SelectItem>
                                ))}
                            </SelectContent>
                          </Select>
                        </div>
                      </>
                    )}
                    {isNote && <div className="space-y-2">
                      <Label>Account Name *</Label>
                      <Select value={partyEntry.accountId} onValueChange={(value) => setPartyEntryField("accountId", value)}>
                        <SelectTrigger><SelectValue placeholder="Select account" /></SelectTrigger>
                        <SelectContent>{coa.filter((account: any) => account.isActive !== false).map((account: any) => <SelectItem key={account.id} value={String(account.id)}>{account.accountCode} - {account.accountName}</SelectItem>)}</SelectContent>
                      </Select>
                    </div>}
                    <div className="space-y-2 sm:col-span-2">
                      <Label>Notes</Label>
                      <textarea className="flex min-h-20 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2" value={partyEntry.notes} onChange={(event) => setPartyEntryField("notes", event.target.value)} />
                    </div>
                  </div>
                  {error && <p className="text-sm text-destructive whitespace-pre-line">{error}</p>}
                  <DialogFooter>
                    <Button variant="outline" disabled={submitting} onClick={() => { setPartyEntry(null); setPartyEntryCandidates([]); setError(""); }}>Cancel</Button>
                    <Button disabled={submitting} onClick={() => void submitPartyEntry()}>{submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{submitting ? "Saving..." : "Save Entry"}</Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            );
          })()}
          {Boolean(accountImport) && (
            <Dialog
              open={Boolean(accountImport)}
              onOpenChange={(open) => {
                if (!open && !submitting) {
                  setAccountImport(null);
                  setAccountImportRows([]);
                  setAccountImportFile("");
                }
              }}
            >
              <DialogContent className="max-w-2xl">
                <DialogHeader>
                  <DialogTitle>{accountImport ? `Import ${accountImportConfig[accountImport].title}` : "Import Excel"}</DialogTitle>
                </DialogHeader>
                {accountImport && (
                  <div className="space-y-4">
                    <div className="flex flex-col gap-3 rounded-md border p-4 sm:flex-row sm:items-center sm:justify-between">
                      <div>
                        <p className="text-sm font-medium">Download template</p>
                        <p className="mt-1 text-xs text-muted-foreground">Use the exact headers and YYYY-MM-DD date format.</p>
                      </div>
                      <Button type="button" variant="outline" disabled={submitting} onClick={() => downloadAccountTemplate(accountImport)}>
                        <Download className="mr-2 h-4 w-4" /> Download Template
                      </Button>
                    </div>
                    <div className="rounded-md border p-4">
                      <Label className="text-sm">Upload .xlsx file</Label>
                      <Input className="mt-2" type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(event) => void parseAccountImportFile(event.target.files?.[0])} />
                      {accountImportFile && <p className="mt-2 text-xs text-muted-foreground">{accountImportFile} - {accountImportRows.length} row(s) ready</p>}
                      {error && <div className="mt-2 rounded border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">{error}</div>}
                    </div>
                  </div>
                )}
                <DialogFooter>
                  <Button variant="outline" disabled={submitting} onClick={() => setAccountImport(null)}>Cancel</Button>
                  <Button disabled={submitting || !accountImportRows.length} onClick={() => void submitAccountImport()}>
                    {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    {submitting ? "Importing..." : "Import"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          )}
          {classifyRow && (
            <Dialog open onOpenChange={(open) => { if (!open && !actionLoadingId) setClassifyRow(null); }}>
              <DialogContent className="sm:max-w-lg">
                <DialogHeader><DialogTitle>Classify Transaction</DialogTitle></DialogHeader>
                <div className="space-y-4 text-sm">
                  <div className="rounded-md border bg-muted/30 p-3">
                    <div className="font-medium">{classifyRow.row.reference || classifyRow.row.transactionTypeName}</div>
                    <div className="text-xs text-muted-foreground">
                      {String(classifyRow.row.transactionDate || "").slice(0, 10)} · {classifyRow.row.mode} · {inr(classifyRow.row.amount)} · {classifyRow.row.accountName}
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label className="text-xs font-semibold text-slate-700">Group *</Label>
                    <Select value={classifyRow.groupId || undefined} onValueChange={(val) => setClassifyRow({ ...classifyRow, groupId: val })}>
                      <SelectTrigger className="h-10 w-full bg-white"><SelectValue placeholder="Select group" /></SelectTrigger>
                      <SelectContent className="max-h-72">
                        {bankGroups.map((g) => <SelectItem key={g.id} value={String(g.id)}>{g.name}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                  {classifyRow.row.mode !== "Transfer" && (
                    <div className="space-y-1.5">
                      <Label className="text-xs font-semibold text-slate-700">Counter Account{classifyRow.row.approvalStatus === "Pending Approval" ? " *" : ""}</Label>
                      <Select
                        value={classifyRow.counterAccountId || undefined}
                        disabled={classifyRow.row.approvalStatus !== "Pending Approval"}
                        onValueChange={(val) => setClassifyRow({ ...classifyRow, counterAccountId: val })}
                      >
                        <SelectTrigger className="h-10 w-full bg-white"><SelectValue placeholder="Select counter account" /></SelectTrigger>
                        <SelectContent className="max-h-72">
                          {coa.filter((a) => a.isActive !== false && Number(a.id) !== Number(classifyRow.row.bankCashAccountId)).map((a: any) => (
                            <SelectItem key={a.id} value={String(a.id)}>{a.accountCode} - {a.accountName}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {classifyRow.row.approvalStatus !== "Pending Approval" && (
                        <p className="text-xs text-muted-foreground">Already posted: only the group can change. The counter account is fixed once posted.</p>
                      )}
                    </div>
                  )}
                </div>
                <DialogFooter>
                  <Button variant="outline" disabled={Boolean(actionLoadingId)} onClick={() => setClassifyRow(null)}>Cancel</Button>
                  <Button
                    disabled={Boolean(actionLoadingId) || !classifyRow.groupId || (classifyRow.row.mode !== "Transfer" && classifyRow.row.approvalStatus === "Pending Approval" && !classifyRow.counterAccountId)}
                    onClick={() => void saveClassification()}
                  >
                    {actionLoadingId === `bank-cash-classify-${classifyRow.row.id}` && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Save
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          )}
          {Boolean(bankDecision) && (
            <Dialog
              open={Boolean(bankDecision)}
              onOpenChange={(open) => {
                if (!open && !submitting) setBankDecision(null);
              }}
            >
              <DialogContent className="max-w-md rounded-md border bg-background shadow-xl">
                <DialogHeader>
                  <DialogTitle>Reject Bank & Cash Transaction</DialogTitle>
                </DialogHeader>
                <div className="space-y-3 py-2">
                  {bankDecision?.row && (
                    <div className="rounded-md border bg-muted/30 p-3 text-sm">
                      <div className="font-medium">{bankDecision.row.reference || bankDecision.row.transactionTypeName}</div>
                      <div className="mt-1 text-xs text-muted-foreground">
                        {String(bankDecision.row.transactionDate || "").slice(0, 10)} - {inr(bankDecision.row.amount)}
                      </div>
                    </div>
                  )}
                  <label className="space-y-1.5 text-sm">
                    <Label>Rejection Remarks *</Label>
                    <Input
                      value={bankDecision?.remarks || ""}
                      onChange={(event) =>
                        setBankDecision((current) =>
                          current ? { ...current, remarks: event.target.value } : current,
                        )
                      }
                      placeholder="Enter reason for rejection"
                    />
                  </label>
                </div>
                <DialogFooter>
                  <Button variant="outline" onClick={() => setBankDecision(null)} disabled={submitting}>
                    Cancel
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={submitting || !bankDecision?.remarks.trim()}
                    onClick={() => bankDecision && void bankCashDecision(bankDecision.row, "reject", bankDecision.remarks.trim())}
                  >
                    {submitting && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                    {submitting ? "Rejecting..." : "Reject"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          )}
          {settlement?.kind === "ap" && (
            <Dialog
              open={settlement?.kind === "ap"}
              onOpenChange={(open) => {
                if (!open && !submitting) {
                  setSettlement(null);
                  setSettlementAmount("");
                }
              }}
            >
              <DialogContent className="max-w-lg rounded-2xl p-6">
                <DialogHeader>
                  <DialogTitle className="flex items-center gap-3">
                    <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-red-50 text-red-500">
                      <DollarSign className="h-5 w-5" />
                    </span>
                    Record Payment
                  </DialogTitle>
                </DialogHeader>
                {settlement?.kind === "ap" && (
                  <div className="space-y-5 py-2">
                    {error && (
                      <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
                        {error}
                      </div>
                    )}
                    <div className="grid grid-cols-3 gap-3 rounded-xl bg-muted/45 p-4 text-center">
                      <div>
                        <p className="text-[10px] uppercase text-muted-foreground">
                          Total Amount
                        </p>
                        <p className="font-semibold">
                          {inr(settlement.row.amount)}
                        </p>
                      </div>
                      <div>
                        <p className="text-[10px] uppercase text-muted-foreground">
                          Already Paid
                        </p>
                        <p className="font-semibold text-emerald-600">
                          {inr(settlement.row.paidAmount)}
                        </p>
                      </div>
                      <div>
                        <p className="text-[10px] uppercase text-muted-foreground">
                          Balance
                        </p>
                        <p className="font-semibold text-red-500">
                          {inr(
                            Math.max(
                              0,
                              numberValue(settlement.row.amount) -
                              numberValue(settlement.row.paidAmount) -
                              numberValue(settlement.row.adjustedAmount),
                            ),
                          )}
                        </p>
                      </div>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="ap-payment-amount">Payment Amount</Label>
                      <Input
                        id="ap-payment-amount"
                        type="number"
                        min="0.01"
                        step="0.01"
                        value={settlementAmount}
                        onChange={(event) =>
                          setSettlementAmount(event.target.value)
                        }
                      />
                    </div>
                    {numberValue(settlementAmount) > 0 && (
                      <div className="space-y-3">
                        {settlement.kind === "ap" ? (
                          <>
                            <div className="space-y-1.5">
                              <Label htmlFor="ap-from-account">From Account *</Label>
                              <Select
                                value={apSettlementAccountId || undefined}
                                onValueChange={(val) => setApSettlementAccountId(val)}
                              >
                                <SelectTrigger id="ap-from-account" className="h-10 w-full bg-white font-medium shadow-sm">
                                  <SelectValue placeholder="Select disbursement account" />
                                </SelectTrigger>
                                <SelectContent className="max-h-72">
                                  {coa.filter((account) => account.isActive !== false && account.accountCode !== "2100").map((account) => (
                                    <SelectItem key={account.id} value={String(account.id)}>
                                      <div className="flex items-center gap-2">
                                        <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                          {account.accountCode}
                                        </span>
                                        <span className="truncate">{account.accountName}</span>
                                      </div>
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                            <div className="space-y-1.5">
                              <Label htmlFor="ap-to-account">To Account *</Label>
                              <Select
                                value={String(coa.find((a) => a.accountCode === "2100" && a.isActive !== false)?.id || "")}
                                disabled
                              >
                                <SelectTrigger id="ap-to-account" className="h-10 w-full bg-white font-medium shadow-sm">
                                  <SelectValue placeholder="2100 - Accounts Payable" />
                                </SelectTrigger>
                                <SelectContent className="max-h-72">
                                  {coa.filter((account) => account.accountCode === "2100" && account.isActive !== false).map((account) => (
                                    <SelectItem key={account.id} value={String(account.id)}>
                                      <div className="flex items-center gap-2">
                                        <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                          {account.accountCode}
                                        </span>
                                        <span className="truncate">{account.accountName}</span>
                                      </div>
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                          </>
                        ) : (
                          <>
                            <div className="space-y-1.5">
                              <Label htmlFor="ar-from-account">From Account *</Label>
                              <Select
                                value={String(coa.find((a) => a.accountCode === "1100" && a.isActive !== false)?.id || "")}
                                disabled
                              >
                                <SelectTrigger id="ar-from-account" className="h-10 w-full bg-white font-medium shadow-sm">
                                  <SelectValue placeholder="1100 - Accounts Receivable" />
                                </SelectTrigger>
                                <SelectContent className="max-h-72">
                                  {coa.filter((account) => account.accountCode === "1100" && account.isActive !== false).map((account) => (
                                    <SelectItem key={account.id} value={String(account.id)}>
                                      <div className="flex items-center gap-2">
                                        <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                          {account.accountCode}
                                        </span>
                                        <span className="truncate">{account.accountName}</span>
                                      </div>
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                            <div className="space-y-1.5">
                              <Label htmlFor="ar-to-account">To Account *</Label>
                              <Select
                                value={apSettlementAccountId || undefined}
                                onValueChange={(val) => setApSettlementAccountId(val)}
                              >
                                <SelectTrigger id="ar-to-account" className="h-10 w-full bg-white font-medium shadow-sm">
                                  <SelectValue placeholder="Select settlement account" />
                                </SelectTrigger>
                                <SelectContent className="max-h-72">
                                  {coa.filter((account) => account.isActive !== false && account.accountCode !== "1100").map((account) => (
                                    <SelectItem key={account.id} value={String(account.id)}>
                                      <div className="flex items-center gap-2">
                                        <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                          {account.accountCode}
                                        </span>
                                        <span className="truncate">{account.accountName}</span>
                                      </div>
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}
                <DialogFooter>
                  <Button
                    variant="outline"
                    onClick={() => setSettlement(null)}
                    disabled={submitting}
                  >
                    Cancel
                  </Button>
                  <Button
                    className="bg-red-500 hover:bg-red-600"
                    onClick={() => void saveSettlement()}
                    disabled={submitting || !settlementAmount || !apSettlementAccountId}
                  >
                    {submitting ? (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    ) : (
                      <Plus className="mr-2 h-4 w-4" />
                    )}
                    {submitting ? "Recording..." : "Record Payment"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          )}
          {Boolean(paymentAr) && (
            <Dialog
              open={Boolean(paymentAr)}
              onOpenChange={(open) => {
                if (!open && !submitting) setPaymentAr(null);
              }}
            >
              <DialogContent className="max-w-lg">
                <DialogHeader>
                  <DialogTitle>Receive Payment</DialogTitle>
                </DialogHeader>
                {paymentAr && (
                  <div className="space-y-5">
                    {error && (
                      <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
                        {error}
                      </div>
                    )}
                    <div className="grid grid-cols-3 gap-3 rounded-md bg-muted/45 p-4 text-center">
                      <div>
                        <p className="text-[10px] uppercase text-muted-foreground">
                          Total Amount
                        </p>
                        <p className="font-semibold">{inr(paymentAr.amount)}</p>
                      </div>
                      <div>
                        <p className="text-[10px] uppercase text-muted-foreground">
                          Already Paid
                        </p>
                        <p className="font-semibold text-primary">
                          {inr(paymentAr.receivedAmount)}
                        </p>
                      </div>
                      <div>
                        <p className="text-[10px] uppercase text-muted-foreground">
                          Balance
                        </p>
                        <p className="font-semibold">
                          {inr(outstanding(paymentAr))}
                        </p>
                      </div>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="payment-amount">Paid Amount *</Label>
                      <Input
                        id="payment-amount"
                        type="number"
                        min="0.01"
                        step="0.01"
                        max={outstanding(paymentAr)}
                        value={paymentAmount}
                        onChange={(event) => setPaymentAmount(event.target.value)}
                      />
                    </div>
                    {numberValue(paymentAmount) > 0 && (
                      <div className="space-y-1.5">
                        <Label htmlFor="from-account">From Account *</Label>
                        <Select
                          value={arPayment.fromAccountId || undefined}
                          onValueChange={(val) =>
                            setArPayment((value) => ({
                              ...value,
                              fromAccountId: val,
                            }))
                          }
                        >
                          <SelectTrigger id="from-account" className="h-10 w-full bg-white font-medium shadow-sm">
                            <SelectValue placeholder="Select account" />
                          </SelectTrigger>
                          <SelectContent className="max-h-72">
                            {coa.filter((account) => account.isActive !== false && account.accountCode === "1100").map((account) => (
                              <SelectItem key={account.id} value={String(account.id)}>
                                <div className="flex items-center gap-2">
                                  <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                    {account.accountCode}
                                  </span>
                                  <span className="truncate">{account.accountName}</span>
                                </div>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <Label htmlFor="settlement-account" className="pt-2 block">To Account *</Label>
                        <Select
                          value={arPayment.settlementAccountId || undefined}
                          onValueChange={(val) =>
                            setArPayment((value) => ({
                              ...value,
                              settlementAccountId: val,
                            }))
                          }
                        >
                          <SelectTrigger id="settlement-account" className="h-10 w-full bg-white font-medium shadow-sm">
                            <SelectValue placeholder="Select settlement account" />
                          </SelectTrigger>
                          <SelectContent className="max-h-72">
                            {coa.filter((account) => account.isActive !== false && account.accountCode !== "1100").map((account) => (
                              <SelectItem key={account.id} value={String(account.id)}>
                                <div className="flex items-center gap-2">
                                  <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                    {account.accountCode}
                                  </span>
                                  <span className="truncate">{account.accountName}</span>
                                </div>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    )}
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5 text-sm">
                        <Label>Payment Date *</Label>
                        <Input
                          type="date"
                          required
                          value={arPayment.paymentDate}
                          onChange={(e) =>
                            setArPayment((value) => ({
                              ...value,
                              paymentDate: e.target.value,
                            }))
                          }
                        />
                      </div>
                      <div className="space-y-1.5 text-sm">
                        <Label>Payment Method</Label>
                        <Select
                          value={arPayment.paymentMethod || "__none__"}
                          onValueChange={(val) =>
                            setArPayment((value) => ({
                              ...value,
                              paymentMethod: val === "__none__" ? "" : val,
                            }))
                          }
                        >
                          <SelectTrigger className="h-10 w-full bg-white font-medium shadow-sm">
                            <SelectValue placeholder="Not specified" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="__none__">
                              <span className="text-muted-foreground group-data-[highlighted]:text-white/80 italic font-normal">Not specified</span>
                            </SelectItem>
                            {paymentMethods.map((method) => (
                              <SelectItem key={method} value={method}>
                                <div className="flex items-center gap-2">
                                  <CreditCard className="h-3.5 w-3.5 opacity-60 group-data-[highlighted]:text-white shrink-0" />
                                  <span>{method}</span>
                                </div>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <label className="space-y-1.5 text-sm">
                        <Label>Bank Charges</Label>
                        <Input
                          type="number"
                          min="0"
                          step="0.01"
                          value={arPayment.bankCharges}
                          onChange={(e) =>
                            setArPayment((value) => ({
                              ...value,
                              bankCharges: e.target.value,
                            }))
                          }
                        />
                      </label>
                      {paymentAr.sourceType !== "Sales Invoice" && <>
                        <label className="space-y-1.5 text-sm">Period (optional)<Input value={arPayment.period} onChange={(e) => setArPayment((value) => ({ ...value, period: e.target.value }))} /></label>
                        <label className="space-y-1.5 text-sm">Transaction Fees (optional)<Input type="number" min="0" step="0.01" value={arPayment.transactionFees} onChange={(e) => setArPayment((value) => ({ ...value, transactionFees: e.target.value }))} /><span className="text-xs text-muted-foreground">Informational; does not change the posted amount.</span></label>
                      </>}
                      <label className="space-y-1.5 text-sm">
                        <Label>TDS Amount</Label>
                        <Input
                          type="number"
                          min="0"
                          step="0.01"
                          value={arPayment.tdsAmount}
                          onChange={(e) =>
                            setArPayment((value) => ({
                              ...value,
                              tdsAmount: e.target.value,
                            }))
                          }
                        />
                      </label>
                      <ChargeAccountSelect label="Bank Charges Account" coa={coa} amount={numberValue(arPayment.bankCharges)} value={arPayment.chargesAccountId} exclude={[arPayment.settlementAccountId, arPayment.fromAccountId]} onChange={(id) => setArPayment((value) => ({ ...value, chargesAccountId: id }))} />
                      <ChargeAccountSelect label="TDS Account" coa={coa} amount={numberValue(arPayment.tdsAmount)} value={arPayment.tdsAccountId} exclude={[arPayment.settlementAccountId, arPayment.fromAccountId]} onChange={(id) => setArPayment((value) => ({ ...value, tdsAccountId: id }))} />
                      <label className="space-y-1.5 text-sm sm:col-span-2">
                        <Label>Reference ID / Invoice Number</Label>
                        <Input
                          placeholder={paymentAr.invoiceNumber || paymentAr.reference || "Reference ID / Invoice Number"}
                          value={arPayment.reference}
                          onChange={(e) =>
                            setArPayment((value) => ({
                              ...value,
                              reference: e.target.value,
                            }))
                          }
                        />
                      </label>
                      <label className="space-y-1.5 text-sm sm:col-span-2">
                        <Label>Notes</Label>
                        <Input
                          value={arPayment.notes}
                          onChange={(e) =>
                            setArPayment((value) => ({
                              ...value,
                              notes: e.target.value,
                            }))
                          }
                        />
                      </label>
                    </div>
                  </div>
                )}
                <DialogFooter>
                  <Button
                    variant="outline"
                    onClick={() => setPaymentAr(null)}
                    disabled={submitting}
                  >
                    Cancel
                  </Button>
                  <Button
                    onClick={() => void receivePayment()}
                    disabled={submitting || !paymentAmount || !arPayment.settlementAccountId || !arPayment.fromAccountId || !arPayment.paymentDate}
                  >
                    {submitting ? (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    ) : (
                      <CreditCard className="mr-2 h-4 w-4" />
                    )}{" "}
                    {submitting ? "Receiving..." : "Receive Payment"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          )}
          {Boolean(paymentAp) && (
            <Dialog
              open={Boolean(paymentAp)}
              onOpenChange={(open) => {
                if (!open && !submitting) setPaymentAp(null);
              }}
            >
              <DialogContent className="max-w-lg">
                <DialogHeader>
                  <DialogTitle>Record Payment</DialogTitle>
                </DialogHeader>
                {paymentAp && (
                  <div className="space-y-5">
                    {error && (
                      <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
                        {error}
                      </div>
                    )}
                    <div className="grid grid-cols-3 gap-3 rounded-md bg-muted/45 p-4 text-center">
                      <div>
                        <p className="text-[10px] uppercase text-muted-foreground">
                          Total Amount
                        </p>
                        <p className="font-semibold">{inr(paymentAp.amount)}</p>
                      </div>
                      <div>
                        <p className="text-[10px] uppercase text-muted-foreground">
                          Already Paid
                        </p>
                        <p className="font-semibold text-primary">
                          {inr(paymentAp.paidAmount)}
                        </p>
                      </div>
                      <div>
                        <p className="text-[10px] uppercase text-muted-foreground">
                          Balance
                        </p>
                        <p className="font-semibold">
                          {inr(payableOutstanding(paymentAp))}
                        </p>
                      </div>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="ap-paid-amount">Payment Amount *</Label>
                      <Input
                        id="ap-paid-amount"
                        type="number"
                        min="0.01"
                        step="0.01"
                        max={payableOutstanding(paymentAp)}
                        value={paymentApAmount}
                        onChange={(event) => setPaymentApAmount(event.target.value)}
                      />
                    </div>
                    {numberValue(paymentApAmount) > 0 && (
                      <div className="space-y-1.5">
                        <Label htmlFor="ap-from-account">From Account *</Label>
                        <Select
                          value={apPaymentForm.fromAccountId || undefined}
                          onValueChange={(val) =>
                            setApPaymentForm((value) => ({
                              ...value,
                              fromAccountId: val,
                              settlementAccountId: val,
                            }))
                          }
                        >
                          <SelectTrigger id="ap-from-account" className="h-10 w-full bg-white font-medium shadow-sm">
                            <SelectValue placeholder="Select disbursement account" />
                          </SelectTrigger>
                          <SelectContent className="max-h-72">
                            {coa.filter((account) => account.isActive !== false && account.accountCode !== "2100").map((account) => (
                              <SelectItem key={account.id} value={String(account.id)}>
                                <div className="flex items-center gap-2">
                                  <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                    {account.accountCode}
                                  </span>
                                  <span className="truncate">{account.accountName}</span>
                                </div>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <Label htmlFor="ap-to-account" className="pt-2 block">To Account *</Label>
                        <Select
                          value={apPaymentForm.toAccountId || undefined}
                          onValueChange={(val) =>
                            setApPaymentForm((value) => ({
                              ...value,
                              toAccountId: val,
                            }))
                          }
                        >
                          <SelectTrigger id="ap-to-account" className="h-10 w-full bg-white font-medium shadow-sm">
                            <SelectValue placeholder="Select payable account" />
                          </SelectTrigger>
                          <SelectContent className="max-h-72">
                            {coa.filter((account) => account.accountCode === "2100" && account.isActive !== false).map((account) => (
                              <SelectItem key={account.id} value={String(account.id)}>
                                <div className="flex items-center gap-2">
                                  <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                                    {account.accountCode}
                                  </span>
                                  <span className="truncate">{account.accountName}</span>
                                </div>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    )}
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5 text-sm">
                        <Label>Payment Date *</Label>
                        <Input
                          type="date"
                          required
                          value={apPaymentForm.paymentDate}
                          onChange={(e) =>
                            setApPaymentForm((value) => ({
                              ...value,
                              paymentDate: e.target.value,
                            }))
                          }
                        />
                      </div>
                      <div className="space-y-1.5 text-sm">
                        <Label>Payment Method</Label>
                        <Select
                          value={apPaymentForm.paymentMethod || "__none__"}
                          onValueChange={(val) =>
                            setApPaymentForm((value) => ({
                              ...value,
                              paymentMethod: val === "__none__" ? "" : val,
                            }))
                          }
                        >
                          <SelectTrigger className="h-10 w-full bg-white font-medium shadow-sm">
                            <SelectValue placeholder="Not specified" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="__none__">
                              <span className="text-muted-foreground group-data-[highlighted]:text-white/80 italic font-normal">Not specified</span>
                            </SelectItem>
                            {paymentMethods.map((method) => (
                              <SelectItem key={method} value={method}>
                                <div className="flex items-center gap-2">
                                  <CreditCard className="h-3.5 w-3.5 opacity-60 group-data-[highlighted]:text-white shrink-0" />
                                  <span>{method}</span>
                                </div>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <label className="space-y-1.5 text-sm">
                        <Label>Bank Charges</Label>
                        <Input
                          type="number"
                          min="0"
                          step="0.01"
                          value={apPaymentForm.bankCharges}
                          onChange={(e) =>
                            setApPaymentForm((value) => ({
                              ...value,
                              bankCharges: e.target.value,
                            }))
                          }
                        />
                      </label>
                      {paymentAp.sourceType !== "Purchase Invoice" && <>
                        <label className="space-y-1.5 text-sm">Period (optional)<Input value={apPaymentForm.period} onChange={(e) => setApPaymentForm((value) => ({ ...value, period: e.target.value }))} /></label>
                        <label className="space-y-1.5 text-sm">Transaction Fees (optional)<Input type="number" min="0" step="0.01" value={apPaymentForm.transactionFees} onChange={(e) => setApPaymentForm((value) => ({ ...value, transactionFees: e.target.value }))} /><span className="text-xs text-muted-foreground">Informational; does not change the posted amount.</span></label>
                      </>}
                      <label className="space-y-1.5 text-sm">
                        <Label>TDS Amount</Label>
                        <Input
                          type="number"
                          min="0"
                          step="0.01"
                          value={apPaymentForm.tdsAmount}
                          onChange={(e) =>
                            setApPaymentForm((value) => ({
                              ...value,
                              tdsAmount: e.target.value,
                            }))
                          }
                        />
                      </label>
                      <ChargeAccountSelect label="Bank Charges Account" coa={coa} amount={numberValue(apPaymentForm.bankCharges)} value={apPaymentForm.chargesAccountId} exclude={[apPaymentForm.fromAccountId, apPaymentForm.toAccountId]} onChange={(id) => setApPaymentForm((value) => ({ ...value, chargesAccountId: id }))} />
                      <ChargeAccountSelect label="TDS Account" coa={coa} amount={numberValue(apPaymentForm.tdsAmount)} value={apPaymentForm.tdsAccountId} exclude={[apPaymentForm.fromAccountId, apPaymentForm.toAccountId]} onChange={(id) => setApPaymentForm((value) => ({ ...value, tdsAccountId: id }))} />
                      <label className="space-y-1.5 text-sm sm:col-span-2">
                        <Label>Reference ID / Bill Number</Label>
                        <Input
                          placeholder={paymentAp.billNumber || paymentAp.reference || "Reference ID / Bill Number"}
                          value={apPaymentForm.reference}
                          onChange={(e) =>
                            setApPaymentForm((value) => ({
                              ...value,
                              reference: e.target.value,
                            }))
                          }
                        />
                      </label>
                      <label className="space-y-1.5 text-sm sm:col-span-2">
                        <Label>Notes</Label>
                        <Input
                          value={apPaymentForm.notes}
                          onChange={(e) =>
                            setApPaymentForm((value) => ({
                              ...value,
                              notes: e.target.value,
                            }))
                          }
                        />
                      </label>
                    </div>
                  </div>
                )}
                <DialogFooter>
                  <Button
                    variant="outline"
                    onClick={() => setPaymentAp(null)}
                    disabled={submitting}
                  >
                    Cancel
                  </Button>
                  <Button
                    onClick={() => void recordApPayment()}
                    disabled={submitting || !paymentApAmount || !apPaymentForm.fromAccountId || !apPaymentForm.toAccountId || !apPaymentForm.paymentDate}
                  >
                    {submitting ? (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    ) : (
                      <CreditCard className="mr-2 h-4 w-4" />
                    )}{" "}
                    {submitting ? "Recording..." : "Record Payment"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          )}
          {openingParty && (
            <OpeningBalanceDialog
              party={openingParty}
              request={api}
              onClose={() => setOpeningParty(null)}
              onSaved={async () => {
                setPartyRefresh((value) => value + 1);
                await load();
              }}
            />
          )}
          {coaBulkKind && (
            <BulkPartyPicker
              kind={coaBulkKind}
              request={api}
              onClose={() => setCoaBulkKind(null)}
              onPick={(party) => {
                setCoaBulkKind(null);
                setLedgerPaymentParty({
                  kind: coaBulkKind,
                  id: party.id,
                  name: party.name,
                  settled: 0,
                  closing: 0,
                  preselectAll: true,
                  source: "coa",
                });
              }}
            />
          )}
          {ledgerPaymentParty && (
            <LedgerPaymentDialog
              party={ledgerPaymentParty}
              coa={coa}
              request={api}
              preselectIds={ledgerPaymentParty.preselectIds}
              preselectAll={ledgerPaymentParty.preselectAll}
              source={ledgerPaymentParty.source}
              onClose={() => setLedgerPaymentParty(null)}
              onPosted={async () => {
                setBulkSelection(null);
                setPartyRefresh((value) => value + 1);
                await load();
              }}
            />
          )}
          {Boolean(historyModal) && (
            <Dialog
              open={Boolean(historyModal)}
              onOpenChange={(open) => {
                if (!open) {
                  setHistoryModal(null);
                  setActiveHistoryIdx(0);
                  setCopiedRef(false);
                }
              }}
            >
              <DialogContent className="max-w-3xl sm:max-w-4xl max-h-[88vh] flex flex-col p-0 overflow-hidden rounded-3xl border border-slate-200/90 dark:border-slate-800 shadow-2xl bg-slate-50/90 dark:bg-slate-950 gap-0 backdrop-blur-md [&>button.absolute]:hidden">
                {/* Top Accent Ribbon */}
                <div className="h-1.5 w-full bg-gradient-to-r from-emerald-400 via-teal-500 to-cyan-500 shrink-0" />

                {/* Minimalist Top Bar (No X button) */}
                <div className="px-5 sm:px-6 py-3 flex items-center justify-between border-b border-slate-200/70 dark:border-slate-800 bg-white/70 dark:bg-slate-900/70 shrink-0">
                  <div className="flex items-center gap-2.5">
                    <div className="h-8 w-8 rounded-lg bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center font-bold shrink-0 ring-1 ring-emerald-500/20">
                      <Receipt className="h-4 w-4" />
                    </div>
                    <div>
                      <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                        {historyModal?.title || "Transaction Receipt"}
                      </h3>
                      <p className="text-[11px] text-muted-foreground leading-none mt-0.5">
                        {historyModal?.contactName || "Accounts Ledger Entry"}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 px-2.5 text-xs rounded-lg border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100"
                      onClick={() => {
                        const text = `Transaction Reference: ${historyModal?.reference || ""}\nParty: ${historyModal?.contactName || ""}\nAmount: ${historyModal?.payments?.[activeHistoryIdx]?.amount || ""}`;
                        navigator.clipboard.writeText(text);
                        setCopiedRef(true);
                        setTimeout(() => setCopiedRef(false), 1800);
                      }}
                    >
                      {copiedRef ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-600" />
                          <span className="text-emerald-600 font-semibold text-[11px]">Copied!</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3 text-slate-500" />
                          <span className="text-[11px]">Copy</span>
                        </>
                      )}
                    </Button>
                  </div>
                </div>

                {/* Segmented Tab Switcher (If multiple payments exist) */}
                {(historyModal?.payments?.length || 0) > 1 && (
                  <div className="flex items-center gap-1.5 overflow-x-auto px-5 sm:px-6 py-2 border-b border-slate-200/60 dark:border-slate-800/60 bg-slate-100/60 dark:bg-slate-900/40 shrink-0">
                    <span className="text-[10px] font-semibold text-muted-foreground mr-1 uppercase tracking-wider">
                      Records:
                    </span>
                    {historyModal?.payments.map((p: any, idx: number) => {
                      const amt = p.amount ?? p.paidAmount ?? p.credit ?? p.debit ?? 0;
                      const isActive = activeHistoryIdx === idx;
                      return (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => setActiveHistoryIdx(idx)}
                          className={`px-2.5 py-0.5 rounded-full text-xs font-semibold whitespace-nowrap transition-all cursor-pointer ${isActive
                            ? "bg-emerald-600 text-white shadow-xs font-bold ring-2 ring-emerald-500/20"
                            : "bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200/80 dark:border-slate-700 hover:bg-slate-50"
                            }`}
                        >
                          #{idx + 1} • {inr(amt)}
                        </button>
                      );
                    })}
                  </div>
                )}

                {/* Digital Voucher Body Area (Compact Landscape) */}
                <div className="flex-1 overflow-y-auto p-4 sm:p-5 flex flex-col items-center justify-center">
                  {(!historyModal?.payments || historyModal.payments.length === 0) ? (
                    <div className="text-center py-10 px-4 rounded-2xl border border-dashed border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 w-full max-w-md">
                      <div className="mx-auto h-10 w-10 rounded-full bg-muted flex items-center justify-center text-muted-foreground mb-2">
                        <Receipt className="h-5 w-5" />
                      </div>
                      <p className="font-semibold text-foreground text-xs">No transaction records</p>
                      <p className="text-[11px] text-muted-foreground mt-0.5">There are no recorded receipts for this entry.</p>
                    </div>
                  ) : (() => {
                    const payment = historyModal.payments[activeHistoryIdx] || historyModal.payments[0];
                    const pAmount =
                      payment.amount ??
                      payment.paidAmount ??
                      payment.credit ??
                      payment.debit ??
                      0;
                    const pDate =
                      payment.paymentDate ||
                      payment.entryDate ||
                      payment.date ||
                      payment.paidDate ||
                      "—";
                    const pMethod =
                      payment.paymentMethod ||
                      payment.paymentMode ||
                      payment.mode ||
                      "—";
                    const fromAcc =
                      payment.fromAccountName ||
                      payment.fromAccount ||
                      "—";
                    const toAcc =
                      payment.toAccountName ||
                      payment.toAccount ||
                      payment.accountName ||
                      "—";
                    const ref =
                      payment.reference ||
                      payment.receiptId ||
                      payment.paymentId ||
                      payment.metadata?.documentReference ||
                      historyModal.reference ||
                      "—";

                    const isCredit =
                      String(payment.mode || "").toLowerCase().includes("credit") ||
                      String(pMethod).toLowerCase().includes("credit") ||
                      historyModal?.title?.toLowerCase().includes("receipt");

                    return (
                      <div className="w-full bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/90 dark:border-slate-800 shadow-lg overflow-hidden relative">
                        {/* Top Accent Line */}
                        <div className="h-1 w-full bg-gradient-to-r from-emerald-500 via-teal-500 to-cyan-500" />

                        {/* Landscape 2-Column Grid */}
                        <div className="grid grid-cols-1 md:grid-cols-12 relative">
                          {/* Left Column: Hero Amount & Route (md:col-span-5) */}
                          <div className="md:col-span-5 p-4 sm:p-5 flex flex-col justify-between border-b md:border-b-0 md:border-r border-slate-100 dark:border-slate-800 bg-slate-50/40 dark:bg-slate-950/20">
                            <div>
                              <div className="flex items-center gap-2.5">
                                <div className="h-9 w-9 rounded-xl bg-emerald-500/10 dark:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 flex items-center justify-center ring-4 ring-emerald-500/5 shadow-inner shrink-0">
                                  <CheckCircle2 className="h-5 w-5" />
                                </div>
                                <div>
                                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-black tracking-wider uppercase bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300 border border-emerald-200/60 dark:border-emerald-800/60">
                                    <ShieldCheck className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                                    Reconciled & Posted
                                  </span>
                                  <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400 mt-0.5">
                                    {pDate} • {payment.mode || (isCredit ? "Credit" : "Debit")}
                                  </p>
                                </div>
                              </div>

                              {/* Grand Settled Amount */}
                              <div className="mt-4">
                                <span className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-wider block">
                                  Settled Amount
                                </span>
                                <div className="text-3xl sm:text-4xl font-black text-slate-900 dark:text-white tracking-tight mt-0.5">
                                  {inr(pAmount)}
                                </div>
                              </div>
                            </div>

                            {/* Transfer Route Visual Card */}
                            <div className="mt-4 rounded-xl border border-slate-200/70 dark:border-slate-800 bg-white dark:bg-slate-900 p-3 space-y-1">
                              <div className="flex items-center justify-between text-xs">
                                <div className="min-w-0 flex-1">
                                  <span className="text-[9px] font-bold text-slate-400 uppercase tracking-wider block">From</span>
                                  <span className="font-bold text-slate-800 dark:text-slate-200 truncate block text-xs mt-0.5" title={fromAcc}>
                                    {fromAcc}
                                  </span>
                                </div>
                                <div className="h-6 w-6 rounded-full bg-emerald-500/10 text-emerald-600 flex items-center justify-center shrink-0 mx-1.5">
                                  <ArrowRight className="h-3 w-3" />
                                </div>
                                <div className="min-w-0 flex-1 text-right">
                                  <span className="text-[9px] font-bold text-slate-400 uppercase tracking-wider block">To</span>
                                  <span className="font-bold text-slate-800 dark:text-slate-200 truncate block text-xs mt-0.5" title={toAcc}>
                                    {toAcc}
                                  </span>
                                </div>
                              </div>
                            </div>
                          </div>

                          {/* Right Column: Specification Matrix & Notes (md:col-span-7) */}
                          <div className="md:col-span-7 p-4 sm:p-5 flex flex-col justify-between">
                            <div className="space-y-2">
                              <div className="rounded-xl border border-slate-100 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                                {historyModal.contactName && (
                                  <div className="p-2 flex items-center justify-between bg-white dark:bg-slate-900">
                                    <span className="text-slate-500 font-medium text-[11px]">Party / Beneficiary</span>
                                    <span className="font-bold text-slate-900 dark:text-slate-100 truncate max-w-[200px]">
                                      {historyModal.contactName}
                                    </span>
                                  </div>
                                )}

                                <div className="p-2 flex items-center justify-between bg-slate-50/50 dark:bg-slate-800/20">
                                  <span className="text-slate-500 font-medium text-[11px]">Reference Number</span>
                                  <span className="font-mono font-bold text-slate-900 dark:text-slate-100 truncate max-w-[200px]">
                                    {ref}
                                  </span>
                                </div>

                                <div className="p-2 flex items-center justify-between bg-white dark:bg-slate-900">
                                  <span className="text-slate-500 font-medium text-[11px]">Payment Mode</span>
                                  <span className="inline-flex items-center gap-1 font-bold text-slate-900 dark:text-slate-100">
                                    <CreditCard className="h-3 w-3 text-slate-400" />
                                    {pMethod}
                                  </span>
                                </div>

                                <div className="p-2 flex items-center justify-between bg-slate-50/50 dark:bg-slate-800/20">
                                  <span className="text-slate-500 font-medium text-[11px]">Posting Date</span>
                                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                                    {pDate}
                                  </span>
                                </div>

                                {payment.period && (
                                  <div className="p-2 flex items-center justify-between bg-white dark:bg-slate-900">
                                    <span className="text-slate-500 font-medium text-[11px]">Accounting Period</span>
                                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                                      {payment.period}
                                    </span>
                                  </div>
                                )}

                                {Number(payment.bankCharges || 0) > 0 && (
                                  <div className="p-2 flex items-center justify-between bg-rose-50/50 dark:bg-rose-950/20">
                                    <span className="text-rose-600 font-medium text-[11px]">Bank Charges</span>
                                    <span className="font-bold text-rose-600 dark:text-rose-400">
                                      {inr(payment.bankCharges)}
                                    </span>
                                  </div>
                                )}

                                {Number(payment.tdsAmount || 0) > 0 && (
                                  <div className="p-2 flex items-center justify-between bg-amber-50/50 dark:bg-amber-950/20">
                                    <span className="text-amber-600 font-medium text-[11px]">TDS Deducted</span>
                                    <span className="font-bold text-amber-700 dark:text-amber-300">
                                      {inr(payment.tdsAmount)}
                                    </span>
                                  </div>
                                )}

                                {Number(payment.transactionFees || 0) > 0 && (
                                  <div className="p-2 flex items-center justify-between bg-white dark:bg-slate-900">
                                    <span className="text-slate-500 font-medium text-[11px]">Transaction Fees</span>
                                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                                      {inr(payment.transactionFees)}
                                    </span>
                                  </div>
                                )}
                              </div>

                              {/* Remarks / Memo Box */}
                              {payment.notes && (
                                <div className="rounded-xl bg-slate-50 dark:bg-slate-800/40 p-2 border border-slate-100 dark:border-slate-800 text-xs flex items-start gap-2 text-slate-600 dark:text-slate-300">
                                  <MessageSquare className="h-3 w-3 text-emerald-500 shrink-0 mt-0.5" />
                                  <div>
                                    <span className="font-bold text-slate-700 dark:text-slate-200 text-[11px]">Notes: </span>
                                    <span className="italic text-[11px]">{payment.notes}</span>
                                  </div>
                                </div>
                              )}
                            </div>

                            {/* Security Ledger Stamp */}
                            <div className="mt-3 pt-2 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-[10px] font-semibold text-slate-400 dark:text-slate-500">
                              <span className="inline-flex items-center gap-1">
                                <ShieldCheck className="h-3 w-3 text-emerald-500" />
                                Vidhai ERP Authenticated Voucher
                              </span>
                              <span>Entry #{activeHistoryIdx + 1}</span>
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })()}
                </div>

                {/* Minimalist Bottom Bar with GREEN Close Button */}
                <div className="px-5 sm:px-6 py-3 border-t border-slate-200/70 dark:border-slate-800 bg-white/70 dark:bg-slate-900/70 flex items-center justify-between shrink-0">
                  <div className="text-xs text-muted-foreground font-semibold">
                    {historyModal?.payments?.length || 0} Total Entry ({inr(
                      (historyModal?.payments || []).reduce(
                        (sum: number, p: any) =>
                          sum + Number(p.amount ?? p.paidAmount ?? p.credit ?? p.debit ?? 0),
                        0
                      )
                    )})
                  </div>
                  <div className="flex items-center gap-2">
                    {(() => {
                      const payment = historyModal?.payments?.[activeHistoryIdx] || historyModal?.payments?.[0];
                      const side = /disburse|payable|payment event/i.test(historyModal?.title || "") && !/receivable/i.test(historyModal?.title || "") ? "ap" : "ar";
                      const target = deleteTargetForPayment(payment, side);
                      return target && can(target.permission) ? (
                        <DeleteButton label={target.label} onClick={() => requestDelete(target.type, target.id)} />
                      ) : null;
                    })()}
                  <Button
                    type="button"
                    variant="default"
                    className="rounded-xl px-7 font-bold shadow-md bg-emerald-600 hover:bg-emerald-500 text-white shadow-emerald-600/20 transition-all cursor-pointer"
                    onClick={() => {
                      setHistoryModal(null);
                      setActiveHistoryIdx(0);
                    }}
                  >
                    Close
                  </Button>
                  </div>
                </div>
              </DialogContent>
            </Dialog>
          )}
        </div>
        {deleteDialog}
      </Shell>
    </AccountsTableContext.Provider>
  );
}
