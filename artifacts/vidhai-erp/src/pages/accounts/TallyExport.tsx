// Tally Export: pick a report, filter it, preview the Dr/Cr register (Opening
// and Closing rows last) and download it as Excel, CSV or XML. Posted entries
// only. "Tally Groups" here are the statement heads; custom groups (Group
// Master) are a separate filter.
import { useEffect, useMemo, useState } from "react";
import { FileCode2, FileSpreadsheet, FileText, Filter, Loader2, Search } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { exportReportExcel } from "@/lib/reportExport";

type Request = (path: string, options?: RequestInit) => Promise<any>;
type Options = {
  reports: { key: string; label: string }[];
  accounts: { id: number; accountCode: string; accountName: string; accountType: string; isBankCash: boolean; isActive: boolean }[];
  groups: { id: number; name: string; statementHead: string; isActive: boolean }[];
  statementHeads: string[];
};
type Row = {
  kind: "line" | "total" | "opening" | "closing";
  date: string; voucherType: string; reference: string; accountCode: string; accountName: string; party: string;
  particulars: string; groupName: string; statementHead: string; debit: number; credit: number;
};
type Report = { report: string; title: string; rows: Row[]; notes: string[] };

const base = import.meta.env.BASE_URL?.replace(/\/$/, "") ?? "";
const money = (value: number) => (value ? new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value) : "");

function MultiPick({ label, options, selected, onChange }: { label: string; options: { key: string; name: string }[]; selected: string[]; onChange: (next: string[]) => void }) {
  const [search, setSearch] = useState("");
  const shown = options.filter((option) => option.name.toLowerCase().includes(search.toLowerCase()));
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" className="h-10 w-full justify-start truncate font-normal">
          <Filter className="mr-2 h-4 w-4 shrink-0" />
          {selected.length ? `${label} (${selected.length})` : `${label}: All`}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 p-0">
        <div className="flex items-center gap-2 border-b px-3 py-2">
          <Search className="h-3.5 w-3.5 text-muted-foreground" />
          <input className="flex-1 bg-transparent text-sm outline-none" placeholder="Search" value={search} onChange={(event) => setSearch(event.target.value)} />
          <button type="button" className="text-xs text-primary hover:underline" onClick={() => onChange([])}>All</button>
        </div>
        <div className="max-h-72 space-y-0.5 overflow-y-auto p-2">
          {shown.map((option) => (
            <label key={option.key} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted">
              <Checkbox checked={selected.includes(option.key)} onCheckedChange={(checked) => onChange(checked ? [...selected, option.key] : selected.filter((key) => key !== option.key))} />
              <span className="truncate">{option.name}</span>
            </label>
          ))}
          {!shown.length && <p className="px-2 py-3 text-xs text-muted-foreground">No match.</p>}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function TallyExport({ request, can }: { request: Request; can: (permission: string) => boolean }) {
  const [options, setOptions] = useState<Options | null>(null);
  const [reportKey, setReportKey] = useState("coa");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [accountIds, setAccountIds] = useState<string[]>([]);
  const [groupIds, setGroupIds] = useState<string[]>([]);
  const [heads, setHeads] = useState<string[]>([]);
  const [side, setSide] = useState("all");
  const [report, setReport] = useState<Report | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState("");

  useEffect(() => {
    request("/tally/options").then(setOptions).catch((error: Error) => toast.error(error.message));
  }, [request]);

  const query = useMemo(() => {
    const params = new URLSearchParams({ report: reportKey });
    if (dateFrom) params.set("dateFrom", dateFrom);
    if (dateTo) params.set("dateTo", dateTo);
    if (accountIds.length) params.set("accountIds", accountIds.join(","));
    if (groupIds.length) params.set("groupIds", groupIds.join(","));
    if (heads.length) params.set("heads", heads.join(","));
    if (side !== "all") params.set("side", side);
    return params.toString();
  }, [reportKey, dateFrom, dateTo, accountIds, groupIds, heads, side]);

  useEffect(() => {
    if (!can("accounts.tally.export")) return;
    if (dateFrom && dateTo && dateFrom > dateTo) return;
    let active = true;
    setLoading(true);
    request(`/tally/export?format=json&${query}`)
      .then((data) => active && setReport(data))
      .catch((error: Error) => active && toast.error(error.message))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [query, request, dateFrom, dateTo]); // eslint-disable-line react-hooks/exhaustive-deps

  const accountOptions = useMemo(() => {
    const accounts = options?.accounts || [];
    const scoped = reportKey === "bank_cash" ? accounts.filter((account) => account.isBankCash)
      : reportKey === "customer_ledger" || reportKey === "receivables" ? accounts.filter((account) => account.accountCode === "1100")
      : reportKey === "vendor_ledger" || reportKey === "payables" ? accounts.filter((account) => account.accountCode === "2100")
      : accounts;
    return scoped.map((account) => ({ key: String(account.id), name: `${account.accountCode} · ${account.accountName}${account.isActive ? "" : " (inactive)"}` }));
  }, [options, reportKey]);
  const documentReport = reportKey === "payables" || reportKey === "receivables";

  const download = async (format: "excel" | "csv" | "xml") => {
    if (!report) return;
    setBusy(format);
    try {
      const fileName = `${report.title.replace(/[^A-Za-z]+/g, "_")}_${dateFrom || "start"}_${dateTo || "today"}`;
      if (format === "excel") {
        await exportReportExcel({
          title: `${report.title} (Tally Export)`,
          subtitle: `Period: ${dateFrom || "start"} to ${dateTo || "today"}. ${report.notes.join(" ")}`,
          sections: [{
            name: report.title,
            columns: [
              { key: "date", label: "Date" }, { key: "voucherType", label: "Voucher Type" }, { key: "reference", label: "Reference" },
              { key: "accountCode", label: "Account Code" }, { key: "accountName", label: "Account" }, { key: "party", label: "Party" },
              { key: "particulars", label: "Particulars", width: 2 }, { key: "groupName", label: "Group" }, { key: "statementHead", label: "Statement Head" },
              { key: "debit", label: "Debit", money: true }, { key: "credit", label: "Credit", money: true },
            ],
            rows: report.rows.map((row) => ({ ...row, _style: row.kind === "line" ? undefined : row.kind === "total" ? "subtotal" : "total" })),
          }],
        }, fileName);
      } else {
        const response = await fetch(`${base}/api/accounts/tally/export?format=${format}&${query}`, { credentials: "include" });
        if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || "Download failed");
        const link = document.createElement("a");
        link.href = URL.createObjectURL(await response.blob());
        link.download = `${fileName}.${format}`;
        link.click();
        URL.revokeObjectURL(link.href);
      }
    } catch (error: any) {
      toast.error(error.message || "Download failed");
    } finally {
      setBusy("");
    }
  };

  if (!can("accounts.tally.export")) return <p className="text-sm text-muted-foreground">You need Tally export permission.</p>;
  const lines = report?.rows.filter((row) => row.kind === "line") || [];
  const tail = report?.rows.filter((row) => row.kind !== "line") || [];

  return (
    <Card className="rounded-md border bg-white shadow-sm">
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Tally Export Reports</CardTitle>
        <p className="text-xs text-muted-foreground">Posted entries only. Statement heads are the Tally groups; custom groups come from the Group Master.</p>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="grid gap-3 md:grid-cols-3 lg:grid-cols-4">
          <div className="space-y-1">
            <Label className="text-xs font-semibold">Report</Label>
            <Select value={reportKey} onValueChange={(value) => { setReportKey(value); setAccountIds([]); }}>
              <SelectTrigger className="h-10"><SelectValue /></SelectTrigger>
              <SelectContent>
                {(options?.reports || []).map((item) => <SelectItem key={item.key} value={item.key}>{item.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label className="text-xs font-semibold">From</Label>
            <Input type="date" className="h-10" value={dateFrom} max={dateTo || undefined} onChange={(event) => setDateFrom(event.target.value)} />
          </div>
          <div className="space-y-1">
            <Label className="text-xs font-semibold">To</Label>
            <Input type="date" className="h-10" value={dateTo} min={dateFrom || undefined} onChange={(event) => setDateTo(event.target.value)} />
          </div>
          <div className="space-y-1">
            <Label className="text-xs font-semibold">Credit / Debit</Label>
            <Select value={side} onValueChange={setSide}>
              <SelectTrigger className="h-10"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Debit and Credit</SelectItem>
                <SelectItem value="debit">Debit only</SelectItem>
                <SelectItem value="credit">Credit only</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {!documentReport && (
            <div className="space-y-1">
              <Label className="text-xs font-semibold">COA Account</Label>
              <MultiPick label="Accounts" options={accountOptions} selected={accountIds} onChange={setAccountIds} />
            </div>
          )}
          <div className="space-y-1">
            <Label className="text-xs font-semibold">Group</Label>
            <MultiPick
              label="Groups"
              options={[...(options?.groups || []).map((group) => ({ key: String(group.id), name: `${group.name}${group.isActive ? "" : " (inactive)"}` })), { key: "ungrouped", name: "Ungrouped" }]}
              selected={groupIds}
              onChange={setGroupIds}
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs font-semibold">Statement Head (Tally group)</Label>
            <MultiPick label="Heads" options={(options?.statementHeads || []).map((head) => ({ key: head, name: head }))} selected={heads} onChange={setHeads} />
          </div>
        </div>

        {report?.notes.length ? <p className="text-xs text-muted-foreground">{report.notes.join(" ")}</p> : null}
        <div className="max-h-[55vh] overflow-auto rounded-md border">
          {loading ? (
            <div className="flex justify-center py-10"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
          ) : (
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-slate-100 text-left font-semibold text-muted-foreground">
                <tr>
                  {["Date", "Voucher", "Reference", "Account", "Party", "Particulars", "Group", "Statement Head"].map((label) => <th key={label} className="whitespace-nowrap px-3 py-2">{label}</th>)}
                  <th className="px-3 py-2 text-right">Debit</th>
                  <th className="px-3 py-2 text-right">Credit</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {lines.map((row, index) => (
                  <tr key={index}>
                    <td className="whitespace-nowrap px-3 py-1.5 font-mono">{row.date}</td>
                    <td className="px-3 py-1.5">{row.voucherType}</td>
                    <td className="px-3 py-1.5 font-mono">{row.reference}</td>
                    <td className="px-3 py-1.5">{row.accountCode} {row.accountName}</td>
                    <td className="px-3 py-1.5">{row.party}</td>
                    <td className="max-w-[18rem] break-words px-3 py-1.5">{row.particulars}</td>
                    <td className="px-3 py-1.5">{row.groupName}</td>
                    <td className="px-3 py-1.5">{row.statementHead}</td>
                    <td className="px-3 py-1.5 text-right font-mono">{money(row.debit)}</td>
                    <td className="px-3 py-1.5 text-right font-mono">{money(row.credit)}</td>
                  </tr>
                ))}
                {!lines.length && <tr><td colSpan={10} className="py-6 text-center text-muted-foreground">No entries for these filters.</td></tr>}
              </tbody>
              <tfoot className="sticky bottom-0 bg-slate-50 font-semibold">
                {tail.map((row) => (
                  <tr key={row.kind} className="border-t">
                    <td className="px-3 py-1.5 font-mono">{row.date}</td>
                    <td colSpan={7} className="px-3 py-1.5">{row.particulars}</td>
                    <td className="px-3 py-1.5 text-right font-mono">{money(row.debit) || (row.kind === "total" ? "0.00" : "")}</td>
                    <td className="px-3 py-1.5 text-right font-mono">{money(row.credit) || (row.kind === "total" ? "0.00" : "")}</td>
                  </tr>
                ))}
              </tfoot>
            </table>
          )}
        </div>
        <div className="flex flex-wrap justify-end gap-2 border-t pt-3">
          {([["excel", "Excel", FileSpreadsheet], ["csv", "CSV", FileText], ["xml", "XML", FileCode2]] as const).map(([format, label, Icon]) => (
            <Button key={format} variant="outline" disabled={!report || loading || Boolean(busy)} onClick={() => void download(format)}>
              {busy === format ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Icon className="mr-2 h-4 w-4" />}
              {label}
            </Button>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
