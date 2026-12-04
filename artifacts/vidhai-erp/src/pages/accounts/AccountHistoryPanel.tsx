import { useMemo, useState, type ReactNode } from "react";
import { FileDown, FileSpreadsheet, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { exportReportExcel, exportReportPdf, type ReportColumn, type ReportRow } from "@/lib/reportExport";
import { useToast } from "@/hooks/use-toast";

const num = (value: any) => {
  const parsed = Number(value?.$numberDecimal ?? value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};
const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
const inr = (value: any) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(num(value));
// Balances are debit positive: shown as the amount with Dr / Cr.
const side = (value: any) => (num(value) < 0 ? "Cr" : num(value) > 0 ? "Dr" : "");
const balanceText = (value: any) => `${inr(Math.abs(num(value)))}${side(value) ? ` ${side(value)}` : ""}`;
const lineDate = (line: any) => String(line.paymentDate || line.entryDate || "").slice(0, 10);

const COLUMNS: ReportColumn[] = [
  { key: "date", label: "Date", width: 0.9 },
  { key: "source", label: "Source", width: 0.9 },
  { key: "party", label: "Customer/Vendor", width: 1.4 },
  { key: "reference", label: "Reference", width: 1.6 },
  { key: "account", label: "Counter / Account", width: 1.2 },
  { key: "method", label: "Method", width: 0.8 },
  { key: "group", label: "Group", width: 1 },
  { key: "notes", label: "Notes / Narration", width: 1.8 },
  { key: "debit", label: "Debit", money: true, width: 1 },
  { key: "credit", label: "Credit", money: true, width: 1 },
  { key: "balance", label: "Balance", money: true, width: 1.1 },
  { key: "side", label: "Dr/Cr", width: 0.4 },
];

// Expanded entry history of one Chart of Accounts account, with its own
// From/To filter. The period opens with the balance carried from earlier
// entries and closes with the balance at the To date; both export to Excel
// and PDF exactly as shown.
export function AccountHistoryPanel({
  account,
  organizationName,
  renderLineActions,
}: {
  account: any;
  organizationName?: string;
  renderLineActions?: (line: any) => ReactNode;
}) {
  const { toast } = useToast();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [exporting, setExporting] = useState<"" | "xlsx" | "pdf">("");
  const lines: any[] = account.lines || [];

  const view = useMemo(() => {
    // Lines carry the running balance in the account's own sign convention,
    // so the balance at any date is the last running balance up to it.
    const sorted = [...lines];
    const before = from ? sorted.filter((line) => lineDate(line) < from) : [];
    const inRange = sorted.filter((line) => (!from || lineDate(line) >= from) && (!to || lineDate(line) <= to));
    const opening = before.length ? num(before[before.length - 1].runningBalance) : num(account.openingBalance);
    const debit = round2(inRange.reduce((sum, line) => sum + num(line.debit), 0));
    const credit = round2(inRange.reduce((sum, line) => sum + num(line.credit), 0));
    const closing = inRange.length ? num(inRange[inRange.length - 1].runningBalance) : opening;
    return { inRange, opening: round2(opening), closing: round2(closing), debit, credit };
  }, [lines, from, to, account.openingBalance]);

  const invalidRange = Boolean(from && to && from > to);
  const periodLabel = from || to ? `Period: ${from || "beginning"} to ${to || "today"}` : "All entries";

  const reportRows = (): ReportRow[] => [
    { date: from || "", source: "", party: "", reference: "Opening Balance", account: "", method: "", group: "", notes: "", debit: "", credit: "", balance: Math.abs(view.opening), side: side(view.opening), _style: "heading" },
    ...view.inRange.map((line) => ({
      date: lineDate(line),
      source: line.reversal ? "Reversal" : line.source || line.sourceType || "Manual",
      party: line.partyName && line.partyName !== "N/A" ? line.partyName : "",
      reference: line.referenceId || line.reference || "",
      account: [line.fromAccountName, line.toAccountName].filter(Boolean).join(" → ") || line.accountName || "",
      method: line.paymentMethod || "",
      group: line.groupName || "",
      notes: line.notes || line.description || "",
      debit: num(line.debit) || "",
      credit: num(line.credit) || "",
      balance: Math.abs(num(line.runningBalance)),
      side: side(line.runningBalance),
    })),
    { date: "", source: "", party: "", reference: "Total", account: "", method: "", group: "", notes: "", debit: view.debit, credit: view.credit, balance: "", _style: "subtotal" },
    { date: to || "", source: "", party: "", reference: "Closing Balance", account: "", method: "", group: "", notes: "", debit: "", credit: "", balance: Math.abs(view.closing), side: side(view.closing), _style: "total" },
  ];
  const exportAs = async (format: "xlsx" | "pdf") => {
    if (invalidRange) return;
    setExporting(format);
    try {
      const doc = {
        title: `${account.accountCode} ${account.accountName} – Account History`,
        subtitle: `${periodLabel} · ${account.accountType || ""}`,
        organization: organizationName,
        sections: [{ name: String(account.accountCode || "Account"), columns: COLUMNS, rows: reportRows() }],
      };
      const fileName = `${account.accountCode}_${account.accountName}_history${from ? `_${from}` : ""}${to ? `_${to}` : ""}`;
      if (format === "xlsx") await exportReportExcel(doc, fileName);
      else await exportReportPdf(doc, fileName);
    } catch (error: any) {
      toast({ title: "Export failed", description: error?.message || "Unable to export", variant: "destructive" });
    } finally {
      setExporting("");
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-[11px] font-medium text-muted-foreground">
            From
            <Input type="date" className="h-8 w-36 text-xs" value={from} onChange={(event) => setFrom(event.target.value)} />
          </label>
          <label className="text-[11px] font-medium text-muted-foreground">
            To
            <Input type="date" className="h-8 w-36 text-xs" value={to} onChange={(event) => setTo(event.target.value)} />
          </label>
          {(from || to) && (
            <Button size="sm" variant="ghost" className="h-8 text-xs" onClick={() => { setFrom(""); setTo(""); }}>
              Clear
            </Button>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" className="h-8 text-xs" disabled={invalidRange || Boolean(exporting)} onClick={() => void exportAs("xlsx")}>
            {exporting === "xlsx" ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <FileSpreadsheet className="mr-1 h-3.5 w-3.5" />}
            Excel
          </Button>
          <Button size="sm" variant="outline" className="h-8 text-xs" disabled={invalidRange || Boolean(exporting)} onClick={() => void exportAs("pdf")}>
            {exporting === "pdf" ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <FileDown className="mr-1 h-3.5 w-3.5" />}
            PDF
          </Button>
        </div>
      </div>
      {invalidRange ? (
        <p className="text-xs text-destructive">From date must be on or before To date.</p>
      ) : (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {[
            ["Opening", view.opening],
            ["Total Debit", view.debit],
            ["Total Credit", view.credit],
            ["Closing", view.closing],
          ].map(([label, value]) => (
            <div key={String(label)} className="rounded-md border bg-background px-3 py-1.5">
              <p className="text-[10px] uppercase text-muted-foreground">{label}</p>
              <p className="font-mono text-xs font-semibold">{label === "Opening" || label === "Closing" ? balanceText(value) : inr(value)}</p>
            </div>
          ))}
        </div>
      )}
      <div className="max-h-96 overflow-auto rounded-md border bg-background accounts-scroll">
        <table className="w-full text-xs">
          <thead className="sticky top-0 z-20 bg-slate-100 dark:bg-muted font-semibold text-muted-foreground shadow-sm">
            <tr>
              <th className="px-3 py-2 text-left border-b">Date</th>
              <th className="px-3 py-2 text-left border-b">Source</th>
              <th className="px-3 py-2 text-left border-b">Customer/Vendor</th>
              <th className="px-3 py-2 text-left border-b">Customer/Vendor ID</th>
              <th className="px-3 py-2 text-left border-b">Reference ID</th>
              <th className="px-3 py-2 text-left border-b">Account Name</th>
              <th className="px-3 py-2 text-left border-b">Payment Method</th>
              <th className="px-3 py-2 text-left border-b">Group</th>
              <th className="px-3 py-2 text-left border-b">Notes</th>
              <th className="px-3 py-2 text-left border-b">Description</th>
              <th className="px-3 py-2 text-right border-b">Debit</th>
              <th className="px-3 py-2 text-right border-b">Credit</th>
              <th className="px-3 py-2 text-right border-b">Running Balance (₹)</th>
              {renderLineActions && <th className="px-3 py-2 text-left border-b">Actions</th>}
            </tr>
          </thead>
          <tbody className="divide-y">
            <tr className="bg-muted/30 font-semibold">
              <td className="px-3 py-1.5 font-mono">{from || "—"}</td>
              <td colSpan={11} className="px-3 py-1.5">Opening Balance</td>
              <td className="px-3 py-1.5 text-right font-mono">{balanceText(view.opening)}</td>
              {renderLineActions && <td />}
            </tr>
            {!view.inRange.length && (
              <tr>
                <td colSpan={renderLineActions ? 14 : 13} className="px-3 py-3 text-center text-muted-foreground">
                  No entries {from || to ? "in this period" : "recorded for this account"}.
                </td>
              </tr>
            )}
            {view.inRange.map((line: any, index: number) => (
              <tr key={line.id || index} className={line.reversed ? "text-muted-foreground" : "hover:bg-muted/10"}>
                <td className="px-3 py-1.5 font-mono text-muted-foreground align-top">{lineDate(line) || "—"}</td>
                <td className="px-3 py-1.5 font-medium align-top">
                  {line.source || line.sourceType || "Manual"}
                  {line.bulkPaymentId && !line.reversal && <span className="ml-1 rounded bg-sky-100 px-1 text-[10px] text-sky-700">Bulk</span>}
                  {line.reversal && <span className="ml-1 rounded bg-amber-100 px-1 text-[10px] text-amber-800">Reversal</span>}
                  {line.reversed && <span className="ml-1 rounded bg-slate-200 px-1 text-[10px] text-slate-700">Reversed</span>}
                </td>
                <td className="px-3 py-1.5 max-w-[150px] break-words align-top">{line.partyName || "N/A"}</td>
                <td className="px-3 py-1.5 font-mono text-muted-foreground align-top">{line.partyId || "N/A"}</td>
                <td className="px-3 py-1.5 font-mono max-w-[200px] break-words align-top">{line.referenceId || line.reference || line.sourceId || "—"}</td>
                <td className="px-3 py-1.5 max-w-[140px] break-words align-top">{line.accountName || account.accountName}</td>
                <td className="px-3 py-1.5 align-top">{line.paymentMethod || "—"}</td>
                <td className="px-3 py-1.5 max-w-[140px] break-words align-top">{line.groupName || "—"}</td>
                <td className="px-3 py-1.5 max-w-[180px] break-words align-top">{line.notes || "—"}</td>
                <td className="px-3 py-1.5 max-w-[150px] break-words text-muted-foreground align-top">{line.description || "—"}</td>
                <td className="px-3 py-1.5 text-right font-mono text-emerald-600 font-semibold align-top">{num(line.debit) ? inr(line.debit) : "—"}</td>
                <td className="px-3 py-1.5 text-right font-mono text-blue-600 font-semibold align-top">{num(line.credit) ? inr(line.credit) : "—"}</td>
                <td className="px-3 py-1.5 text-right font-mono font-bold align-top">{balanceText(line.runningBalance)}</td>
                {renderLineActions && <td className="px-3 py-1.5 align-top">{renderLineActions(line)}</td>}
              </tr>
            ))}
            <tr className="bg-muted/30 font-semibold">
              <td className="px-3 py-1.5" />
              <td colSpan={9} className="px-3 py-1.5">Total</td>
              <td className="px-3 py-1.5 text-right font-mono">{inr(view.debit)}</td>
              <td className="px-3 py-1.5 text-right font-mono">{inr(view.credit)}</td>
              <td />
              {renderLineActions && <td />}
            </tr>
            <tr className="bg-muted/50 font-bold">
              <td className="px-3 py-1.5 font-mono">{to || "—"}</td>
              <td colSpan={11} className="px-3 py-1.5">Closing Balance</td>
              <td className="px-3 py-1.5 text-right font-mono">{balanceText(view.closing)}</td>
              {renderLineActions && <td />}
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
