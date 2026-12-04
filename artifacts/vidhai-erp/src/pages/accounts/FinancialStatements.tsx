// Financial Statements: Profit & Loss (period), Balance Sheet (as of To) and
// Trial Balance (opening, period Dr/Cr, closing) from posted entries only.
// Amounts are grouped under Tally statement heads; grouped Bank & Cash
// amounts use their group's head. Every head has a supporting schedule that
// exports to Excel / PDF with the lines behind each amount.
import { Fragment, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AlertCircle, Calendar, CheckCircle2, ChevronDown, ChevronRight, FileSpreadsheet, FileText, Loader2, Scale, TrendingDown, TrendingUp } from "lucide-react";
import { toast } from "sonner";
import { exportReportExcel, exportReportPdf, type ReportDocument, type ReportRow, type ReportSection } from "@/lib/reportExport";

type Line = { date: string; reference: string; description: string; sourceType: string; debit: number; credit: number };
type ScheduleRow = {
  accountId: number;
  accountCode: string;
  accountName: string;
  accountType: string;
  groupName: string;
  opening: number;
  debit: number;
  credit: number;
  closing: number;
  amount: number;
  lines?: Line[];
};
type Head = { head: string; side: "Asset" | "Liability" | "Income" | "Expense"; trading: boolean; amount: number; rows: ScheduleRow[] };
type TrialRow = {
  accountId: number;
  accountCode: string;
  accountName: string;
  accountType: string;
  statementHead: string;
  openingDebit: number;
  openingCredit: number;
  debit: number;
  credit: number;
  closingDebit: number;
  closingCredit: number;
};
type Statements = {
  dateFrom: string | null;
  dateTo: string | null;
  trialBalance: {
    rows: TrialRow[];
    totals: Omit<TrialRow, "accountId" | "accountCode" | "accountName" | "accountType" | "statementHead">;
    difference: { opening: number; period: number; closing: number };
  };
  profitLoss: {
    heads: Head[];
    tradingIncome: number;
    tradingExpense: number;
    grossProfit: number;
    indirectIncome: number;
    indirectExpense: number;
    totalIncome: number;
    totalExpense: number;
    netProfit: number;
  };
  balanceSheet: {
    heads: Head[];
    profitAndLoss: { broughtForward: number; currentPeriod: number; total: number };
    openingDifference: { side: "Asset" | "Liability"; amount: number } | null;
    totalAssets: number;
    totalLiabilities: number;
    difference: number;
  };
};

const num = (value: unknown) => {
  const parsed = Number((value as any)?.$numberDecimal ?? value ?? 0);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : 0;
};
const money = (value: unknown) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(num(value));
const blank = (value: number) => (num(value) ? money(value) : "");
const drCr = (value: number) => (num(value) ? `${money(Math.abs(value))} ${value < 0 ? "Cr" : "Dr"}` : "");

const REPORTS = { "profit-loss": "Profit & Loss", "balance-sheet": "Balance Sheet", "trial-balance": "Trial Balance" } as const;
type ReportKey = keyof typeof REPORTS;

// One head with its accounts, expandable.
function HeadBlock({ head, negativeTone }: { head: Head; negativeTone?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-b border-slate-100 dark:border-slate-800 last:border-b-0">
      <button type="button" className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm hover:bg-slate-50 dark:hover:bg-slate-800/40" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown className="h-4 w-4 text-slate-400" /> : <ChevronRight className="h-4 w-4 text-slate-400" />}
        <span className="flex-1 font-semibold">{head.head}</span>
        <span className="text-xs text-muted-foreground">{head.rows.length} account{head.rows.length === 1 ? "" : "s"}</span>
        <span className={`w-36 text-right font-mono font-semibold tabular-nums ${negativeTone && head.amount < 0 ? "text-rose-600" : ""}`}>{money(head.amount)}</span>
      </button>
      {open && (
        <div className="bg-slate-50/60 pb-2 dark:bg-slate-900/40">
          {head.rows.map((row) => (
            <div key={`${row.accountId}-${row.groupName}`} className="grid grid-cols-[70px_1fr_auto] items-center gap-3 px-10 py-1.5 text-xs">
              <span className="font-mono text-slate-500">{row.accountCode}</span>
              <span className="truncate" title={row.accountName}>
                {row.accountName}
                {row.groupName && <span className="ml-2 rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] text-indigo-700">Group: {row.groupName}</span>}
              </span>
              <span className={`w-32 text-right font-mono tabular-nums ${row.amount < 0 ? "text-rose-600" : ""}`}>{money(row.amount)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Side({ title, heads, total, extra, icon: Icon }: { title: string; heads: Head[]; total: number; extra?: React.ReactNode; icon: any }) {
  return (
    <Card className="flex flex-col overflow-hidden rounded-2xl border border-slate-200/90 shadow-sm dark:border-slate-800">
      <div className="flex items-center gap-2 border-b bg-slate-50/70 px-4 py-3 dark:bg-slate-900/50">
        <Icon className="h-4 w-4 text-slate-600" />
        <h3 className="text-base font-bold">{title}</h3>
      </div>
      <div className="flex-1">
        {heads.length ? heads.map((head) => <HeadBlock key={head.head} head={head} negativeTone />) : <p className="px-4 py-6 text-center text-xs text-muted-foreground">Nothing posted.</p>}
        {extra}
      </div>
      <div className="flex items-center justify-between border-t bg-slate-50/90 px-4 py-3 dark:bg-slate-800/60">
        <span className="text-xs font-bold uppercase tracking-wider text-slate-500">Total {title}</span>
        <span className="font-mono text-lg font-black tabular-nums">{money(total)}</span>
      </div>
    </Card>
  );
}

// Opening balances post no counter entry (Tally style); what they leave
// unbalanced is shown on the side that balances the sheet.
function OpeningDifference({ value }: { value: number }) {
  return (
    <div className="flex items-center justify-between border-t px-4 py-2.5 text-sm font-semibold text-amber-800" title="Opening balances that don't balance each other (no counter entry is posted for openings)">
      <span>Difference in Opening Balances</span>
      <span className="font-mono tabular-nums">{money(value)}</span>
    </div>
  );
}

function Summary({ label, value, tone }: { label: string; value: number; tone?: "good" | "bad" }) {
  return (
    <div className="flex items-center justify-between px-4 py-2.5 text-sm font-semibold">
      <span>{label}</span>
      <span className={`font-mono tabular-nums ${tone === "good" ? "text-emerald-700" : tone === "bad" ? "text-rose-600" : ""}`}>{money(value)}</span>
    </div>
  );
}

// ---- Exports ----------------------------------------------------------------
const headColumns = [
  { key: "head", label: "Statement Head", width: 1.6 },
  { key: "code", label: "Code", width: 0.7 },
  { key: "account", label: "Account", width: 2 },
  { key: "type", label: "Type", width: 0.8 },
  { key: "group", label: "Group", width: 1.3 },
  { key: "opening", label: "Opening (Dr+/Cr-)", money: true },
  { key: "debit", label: "Debit", money: true },
  { key: "credit", label: "Credit", money: true },
  { key: "amount", label: "Amount", money: true },
];
function headRows(heads: Head[], showOpening: boolean): ReportRow[] {
  return heads.flatMap((head) => [
    ...head.rows.map((row) => ({
      head: head.head,
      code: row.accountCode,
      account: row.accountName,
      type: row.accountType,
      group: row.groupName,
      opening: showOpening ? row.opening : "",
      debit: row.debit,
      credit: row.credit,
      amount: row.amount,
    })),
    { _style: "subtotal" as const, head: `Total ${head.head}`, amount: head.amount },
  ]);
}

function summaryDocument(report: ReportKey, data: Statements, period: string): ReportDocument {
  if (report === "trial-balance") {
    const t = data.trialBalance;
    return {
      title: "Trial Balance",
      subtitle: period,
      landscape: true,
      sections: [{
        name: "Trial Balance",
        columns: [
          { key: "accountCode", label: "Code", width: 0.7 },
          { key: "accountName", label: "Account", width: 2 },
          { key: "accountType", label: "Type", width: 0.8 },
          { key: "statementHead", label: "Statement Head", width: 1.4 },
          { key: "openingDebit", label: "Opening Dr", money: true },
          { key: "openingCredit", label: "Opening Cr", money: true },
          { key: "debit", label: "Debit", money: true },
          { key: "credit", label: "Credit", money: true },
          { key: "closingDebit", label: "Closing Dr", money: true },
          { key: "closingCredit", label: "Closing Cr", money: true },
        ],
        rows: [...t.rows, { _style: "total", accountName: "Total", ...t.totals }, { accountName: "Difference (Dr - Cr)", openingDebit: t.difference.opening, debit: t.difference.period, closingDebit: t.difference.closing }],
      }],
    };
  }
  if (report === "profit-loss") {
    const p = data.profitLoss;
    const pick = (side: Head["side"], trading: boolean) => p.heads.filter((head) => head.side === side && head.trading === trading);
    const columns = headColumns.filter((column) => column.key !== "opening");
    return {
      title: "Profit & Loss",
      subtitle: period,
      landscape: true,
      sections: [
        { name: "Trading", title: "Trading Account", columns, rows: [...headRows(pick("Income", true), false), ...headRows(pick("Expense", true), false), { _style: "total", head: p.grossProfit >= 0 ? "Gross Profit" : "Gross Loss", amount: p.grossProfit }] },
        { name: "Profit and Loss", title: "Profit & Loss Account", columns, rows: [...headRows(pick("Income", false), false), ...headRows(pick("Expense", false), false), { _style: "total", head: p.netProfit >= 0 ? "Net Profit" : "Net Loss", amount: p.netProfit }] },
      ],
    };
  }
  const b = data.balanceSheet;
  return {
    title: "Balance Sheet",
    subtitle: period,
    landscape: true,
    sections: [
      {
        name: "Liabilities",
        columns: headColumns,
        rows: [
          ...headRows(b.heads.filter((head) => head.side === "Liability"), true),
          { _style: "heading", head: "Profit & Loss A/c" },
          { head: "Profit & Loss A/c", account: "Opening balance (brought forward)", amount: b.profitAndLoss.broughtForward },
          { head: "Profit & Loss A/c", account: "Current period", amount: b.profitAndLoss.currentPeriod },
          { _style: "subtotal", head: "Total Profit & Loss A/c", amount: b.profitAndLoss.total },
          ...(b.openingDifference?.side === "Liability" ? [{ head: "Difference in Opening Balances", amount: b.openingDifference.amount }] : []),
          { _style: "total", head: "Total Liabilities", amount: b.totalLiabilities },
        ],
      },
      { name: "Assets", columns: headColumns, rows: [...headRows(b.heads.filter((head) => head.side === "Asset"), true), ...(b.openingDifference?.side === "Asset" ? [{ head: "Difference in Opening Balances", amount: b.openingDifference.amount }] : []), { _style: "total", head: "Total Assets", amount: b.totalAssets }] },
      { name: "Check", columns: [{ key: "label", label: "Check", width: 2 }, { key: "amount", label: "Amount", money: true }], rows: [{ label: "Assets - Liabilities (should be 0)", amount: b.difference }] },
    ],
  };
}

// Supporting schedules: one section per head, every line behind its amounts.
function scheduleDocument(report: ReportKey, data: Statements, period: string): ReportDocument {
  const heads = report === "profit-loss" ? data.profitLoss.heads : data.balanceSheet.heads;
  const showOpening = report === "balance-sheet";
  const sections: ReportSection[] = heads.map((head) => ({
    name: head.head,
    title: `Schedule: ${head.head}`,
    columns: [
      { key: "code", label: "Code", width: 0.6 },
      { key: "account", label: "Account", width: 1.6 },
      { key: "group", label: "Group", width: 1.1 },
      { key: "date", label: "Date", width: 0.8 },
      { key: "reference", label: "Reference", width: 1.2 },
      { key: "description", label: "Description", width: 2 },
      { key: "sourceType", label: "Source", width: 1 },
      { key: "debit", label: "Debit", money: true },
      { key: "credit", label: "Credit", money: true },
      { key: "balance", label: "Amount", money: true },
    ],
    rows: [
      ...head.rows.flatMap((row): ReportRow[] => [
        { _style: "heading", code: row.accountCode, account: row.accountName, group: row.groupName },
        ...(showOpening && row.opening ? [{ code: row.accountCode, account: row.accountName, description: "Opening balance", debit: row.opening > 0 ? row.opening : "", credit: row.opening < 0 ? -row.opening : "" }] : []),
        ...(row.lines || []).map((line) => ({ code: row.accountCode, account: row.accountName, group: row.groupName, ...line })),
        { _style: "subtotal", account: `Total ${row.accountName}`, debit: row.debit + (showOpening && row.opening > 0 ? row.opening : 0), credit: row.credit + (showOpening && row.opening < 0 ? -row.opening : 0), balance: row.amount },
      ]),
      { _style: "total", account: `Total ${head.head}`, balance: head.amount },
    ],
  }));
  return { title: `${REPORTS[report]} - Supporting Schedules`, subtitle: period, landscape: true, sections };
}

export function FinancialStatements({
  request,
  can,
}: {
  request: (path: string, options?: RequestInit) => Promise<any>;
  can: (permission: string) => boolean;
}) {
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [report, setReport] = useState<ReportKey>("profit-loss");
  const [data, setData] = useState<Statements | null>(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState("");
  const [error, setError] = useState("");

  const query = useMemo(() => {
    const params = new URLSearchParams();
    if (dateFrom) params.set("dateFrom", dateFrom);
    if (dateTo) params.set("dateTo", dateTo);
    return params.toString();
  }, [dateFrom, dateTo]);

  const applyPreset = (preset: "this-month" | "this-fy" | "all") => {
    const now = new Date();
    const year = now.getFullYear();
    if (preset === "this-month") {
      const month = String(now.getMonth() + 1).padStart(2, "0");
      setDateFrom(`${year}-${month}-01`);
      setDateTo(`${year}-${month}-${String(new Date(year, now.getMonth() + 1, 0).getDate()).padStart(2, "0")}`);
    } else if (preset === "this-fy") {
      const start = now.getMonth() >= 3 ? year : year - 1;
      setDateFrom(`${start}-04-01`);
      setDateTo(`${start + 1}-03-31`);
    } else {
      setDateFrom("");
      setDateTo("");
    }
  };

  useEffect(() => {
    if (!can("accounts.financial_statements.view")) return;
    if (dateFrom && dateTo && dateFrom > dateTo) {
      setError("From date must be on or before To date.");
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setError("");
    request(`/financial-statements${query ? `?${query}` : ""}`)
      .then((result) => active && setData(result?.trialBalance ? result : null))
      .catch((reason) => active && setError(reason?.message || "Unable to load financial statements."))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [can, dateFrom, dateTo, query, request]);

  const period =
    report === "balance-sheet"
      ? `As of ${dateTo || new Date().toISOString().slice(0, 10)}${dateFrom ? ` (profit for ${dateFrom} to ${dateTo || "today"})` : ""}`
      : dateFrom && dateTo
        ? `Period: ${dateFrom} to ${dateTo}`
        : dateFrom
          ? `Period: from ${dateFrom}`
          : dateTo
            ? `Period: up to ${dateTo}`
            : "Period: all posted entries";

  const runExport = async (kind: "excel" | "pdf", schedules: boolean) => {
    const permission = kind === "excel" ? "export" : "download";
    setExporting(`${kind}-${schedules}`);
    try {
      // The export/download routes check the permission and return the data.
      const params = new URLSearchParams(query);
      if (schedules) params.set("detail", "1");
      const fresh: Statements = await request(`/financial-statements/${permission}?${params}`);
      const doc = schedules && report !== "trial-balance" ? scheduleDocument(report, fresh, period) : summaryDocument(report, fresh, period);
      const file = `${doc.title}_${dateFrom || "start"}_${dateTo || "today"}`;
      if (kind === "excel") await exportReportExcel(doc, file);
      else await exportReportPdf(doc, file);
    } catch (reason: any) {
      toast.error(reason?.message || "Unable to export report.");
    } finally {
      setExporting("");
    }
  };

  if (!can("accounts.financial_statements.view")) {
    return (
      <Card>
        <CardContent className="p-8 text-center">
          <h3 className="font-semibold">Access Denied</h3>
          <p className="mt-1 text-sm text-muted-foreground">You do not have permission to view Financial Statements.</p>
        </CardContent>
      </Card>
    );
  }

  const exportButton = (kind: "excel" | "pdf", schedules: boolean) => {
    const allowed = can(kind === "excel" ? "accounts.financial_statements.export" : "accounts.financial_statements.download");
    if (!allowed || (schedules && report === "trial-balance")) return null;
    const busy = exporting === `${kind}-${schedules}`;
    const Icon = kind === "excel" ? FileSpreadsheet : FileText;
    return (
      <Button key={`${kind}-${schedules}`} type="button" size="sm" variant="outline" className="h-8 rounded-lg text-xs font-semibold" disabled={loading || Boolean(exporting)} onClick={() => void runExport(kind, schedules)}>
        {busy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Icon className="mr-1.5 h-3.5 w-3.5" />}
        {schedules ? `Schedules ${kind === "excel" ? "Excel" : "PDF"}` : kind === "excel" ? "Excel" : "PDF"}
      </Button>
    );
  };

  const p = data?.profitLoss;
  const b = data?.balanceSheet;
  const t = data?.trialBalance;
  const pick = (heads: Head[] | undefined, side: Head["side"], trading?: boolean) =>
    (heads || []).filter((head) => head.side === side && (trading === undefined || head.trading === trading));

  return (
    <div className="space-y-5">
      <div className="space-y-3 rounded-2xl border border-slate-200/90 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900 sm:p-5">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <span className="mr-1 flex items-center gap-1 text-xs font-bold uppercase tracking-wider text-slate-500">
              <Calendar className="h-3.5 w-3.5 text-slate-400" /> Presets:
            </span>
            <Button type="button" size="sm" variant="outline" className="h-8 rounded-lg text-xs font-semibold" onClick={() => applyPreset("this-month")}>This Month</Button>
            <Button type="button" size="sm" variant="outline" className="h-8 rounded-lg text-xs font-semibold" onClick={() => applyPreset("this-fy")}>Current FY</Button>
            <Button type="button" size="sm" variant="outline" className="h-8 rounded-lg text-xs font-semibold" onClick={() => applyPreset("all")}>All Time</Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {exportButton("excel", false)}
            {exportButton("pdf", false)}
            {exportButton("excel", true)}
            {exportButton("pdf", true)}
          </div>
        </div>
        <div className="grid gap-3 border-t border-slate-100 pt-3 dark:border-slate-800 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="statement-from" className="text-xs font-semibold text-slate-600">From Date</Label>
            <Input id="statement-from" type="date" className="h-9 rounded-lg" value={dateFrom} max={dateTo || undefined} onChange={(event) => setDateFrom(event.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="statement-to" className="text-xs font-semibold text-slate-600">To Date</Label>
            <Input id="statement-to" type="date" className="h-9 rounded-lg" value={dateTo} min={dateFrom || undefined} onChange={(event) => setDateTo(event.target.value)} />
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          Posted entries only. The Balance Sheet is the position as of the To date; the period's profit is carried to the Profit &amp; Loss A/c. Grouped Bank &amp; Cash amounts appear under their group's statement head.
        </p>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm font-medium text-destructive">
          <AlertCircle className="h-4 w-4 shrink-0" /> {error}
        </div>
      )}

      {loading || !data ? (
        <div className="flex min-h-64 items-center justify-center rounded-2xl border bg-white text-muted-foreground dark:bg-slate-900">
          {loading ? <><Loader2 className="mr-2 h-5 w-5 animate-spin text-primary" /> Calculating financial statements...</> : "No data."}
        </div>
      ) : (
        <Tabs value={report} onValueChange={(value) => setReport(value as ReportKey)} className="space-y-5">
          <TabsList className="grid h-11 w-full grid-cols-3 rounded-2xl bg-slate-100/90 p-1.5 dark:bg-slate-800/80">
            {(Object.keys(REPORTS) as ReportKey[]).map((key) => (
              <TabsTrigger key={key} value={key} className="rounded-xl text-xs font-semibold sm:text-sm">{REPORTS[key]}</TabsTrigger>
            ))}
          </TabsList>
          <p className="text-xs font-medium text-muted-foreground">{period}</p>

          <TabsContent value="profit-loss" className="mt-0 space-y-4">
            <div className="grid gap-4 lg:grid-cols-2">
              <Side title="Income" icon={TrendingUp} heads={pick(p!.heads, "Income")} total={p!.totalIncome} />
              <Side title="Expenses" icon={TrendingDown} heads={pick(p!.heads, "Expense")} total={p!.totalExpense} />
            </div>
            <Card className="divide-y rounded-2xl">
              <Summary label="Trading income (Sales + Direct Incomes)" value={p!.tradingIncome} />
              <Summary label="Trading expenses (Purchases + Direct Expenses)" value={p!.tradingExpense} />
              <Summary label={p!.grossProfit >= 0 ? "Gross Profit" : "Gross Loss"} value={p!.grossProfit} tone={p!.grossProfit >= 0 ? "good" : "bad"} />
              <Summary label="Indirect Incomes" value={p!.indirectIncome} />
              <Summary label="Indirect Expenses" value={p!.indirectExpense} />
              <Summary label={p!.netProfit >= 0 ? "Net Profit" : "Net Loss"} value={p!.netProfit} tone={p!.netProfit >= 0 ? "good" : "bad"} />
            </Card>
          </TabsContent>

          <TabsContent value="balance-sheet" className="mt-0 space-y-4">
            <div className="grid gap-4 lg:grid-cols-2">
              <Side
                title="Liabilities"
                icon={Scale}
                heads={pick(b!.heads, "Liability")}
                total={b!.totalLiabilities}
                extra={
                  <div className="border-t px-4 py-2.5 text-sm">
                    <div className="flex items-center justify-between font-semibold">
                      <span>Profit &amp; Loss A/c</span>
                      <span className={`font-mono tabular-nums ${b!.profitAndLoss.total < 0 ? "text-rose-600" : ""}`}>{money(b!.profitAndLoss.total)}</span>
                    </div>
                    <div className="mt-1 space-y-0.5 pl-6 text-xs text-muted-foreground">
                      <div className="flex justify-between"><span>Opening balance</span><span className="font-mono">{money(b!.profitAndLoss.broughtForward)}</span></div>
                      <div className="flex justify-between"><span>Current period</span><span className="font-mono">{money(b!.profitAndLoss.currentPeriod)}</span></div>
                    </div>
                    {b!.openingDifference?.side === "Liability" && <OpeningDifference value={b!.openingDifference.amount} />}
                  </div>
                }
              />
              <Side title="Assets" icon={Scale} heads={pick(b!.heads, "Asset")} total={b!.totalAssets}
                extra={b!.openingDifference?.side === "Asset" ? <OpeningDifference value={b!.openingDifference.amount} /> : undefined} />
            </div>
            <div className={`flex items-center gap-2 rounded-xl border p-3 text-sm font-medium ${b!.difference ? "border-rose-300 bg-rose-50 text-rose-700" : "border-emerald-300 bg-emerald-50 text-emerald-700"}`}>
              {b!.difference ? <AlertCircle className="h-4 w-4" /> : <CheckCircle2 className="h-4 w-4" />}
              {b!.difference ? `Assets and liabilities differ by ${money(b!.difference)}. Check the Trial Balance difference.` : "Balance Sheet tallies."}
            </div>
          </TabsContent>

          <TabsContent value="trial-balance" className="mt-0 space-y-4">
            <Card className="overflow-hidden rounded-2xl">
              <div className="max-h-[65vh] overflow-auto">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 z-10 bg-slate-100 text-xs uppercase text-slate-600 dark:bg-slate-800">
                    <tr>
                      <th className="px-3 py-2 text-left" rowSpan={2}>Code</th>
                      <th className="px-3 py-2 text-left" rowSpan={2}>Account</th>
                      <th className="px-3 py-2 text-left" rowSpan={2}>Statement Head</th>
                      <th className="px-3 py-1 text-center" colSpan={2}>Opening</th>
                      <th className="px-3 py-1 text-center" colSpan={2}>Transactions</th>
                      <th className="px-3 py-1 text-center" colSpan={2}>Closing</th>
                    </tr>
                    <tr>
                      {["Dr", "Cr", "Dr", "Cr", "Dr", "Cr"].map((label, index) => <th key={index} className="px-3 py-1 text-right">{label}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {t!.rows.map((row) => (
                      <tr key={`${row.accountId}-${row.accountName}`} className="border-t hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="px-3 py-1.5 font-mono text-xs">{row.accountCode}</td>
                        <td className="px-3 py-1.5">{row.accountName} <span className="text-xs text-muted-foreground">({row.accountType})</span></td>
                        <td className="px-3 py-1.5 text-xs">{row.statementHead}</td>
                        {(["openingDebit", "openingCredit", "debit", "credit", "closingDebit", "closingCredit"] as const).map((key) => (
                          <td key={key} className="px-3 py-1.5 text-right font-mono tabular-nums">{blank(row[key])}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="sticky bottom-0 bg-slate-100 font-bold dark:bg-slate-800">
                    <tr className="border-t-2">
                      <td className="px-3 py-2" colSpan={3}>Total</td>
                      {(["openingDebit", "openingCredit", "debit", "credit", "closingDebit", "closingCredit"] as const).map((key) => (
                        <td key={key} className="px-3 py-2 text-right font-mono tabular-nums">{money(t!.totals[key])}</td>
                      ))}
                    </tr>
                  </tfoot>
                </table>
              </div>
            </Card>
            <div className={`flex flex-wrap items-center gap-3 rounded-xl border p-3 text-sm font-medium ${t!.difference.closing || t!.difference.period ? "border-rose-300 bg-rose-50 text-rose-700" : "border-emerald-300 bg-emerald-50 text-emerald-700"}`}>
              {t!.difference.closing || t!.difference.period ? <AlertCircle className="h-4 w-4" /> : <CheckCircle2 className="h-4 w-4" />}
              {[["Opening", t!.difference.opening], ["Transactions", t!.difference.period], ["Closing", t!.difference.closing]].map(([label, value]) => (
                <Fragment key={label as string}><span>{label} difference: {drCr(value as number) || "nil"}</span></Fragment>
              ))}
            </div>
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}
