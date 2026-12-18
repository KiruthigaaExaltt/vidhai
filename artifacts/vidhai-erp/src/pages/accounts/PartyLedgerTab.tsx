// Party Ledger: a party's customer ledger and vendor ledger side by side as
// one statement with the net position, and a Set-off that settles invoices
// against bills (Dr Payable / Cr Receivable, no bank line). Shows contacts
// marked "Customer and vendor" by default; the role filter widens it to all
// customers, all vendors or both. Paged on the server; exports cover every
// party that matches the filters, not just the page shown.
import { Fragment, useEffect, useState } from "react";
import { ArrowLeftRight, ChevronDown, ChevronRight, CreditCard, FileSpreadsheet, FileText, Link2, Loader2, PencilLine, RefreshCw, Wallet } from "lucide-react";
import type { OpeningBalanceParty } from "./OpeningBalanceDialog";
import type { LedgerPaymentParty } from "./LedgerPaymentDialog";
import type { ApplyAdvanceParty } from "./ApplyAdvanceDialog";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DataPagination } from "@/components/ui/data-pagination";
import { DeleteButton } from "@/components/DeleteDocumentDialog";
import { useToast } from "@/hooks/use-toast";
import { exportReportExcel, exportReportPdf, type ReportDocument, type ReportRow } from "@/lib/reportExport";

type Request = (path: string, options?: RequestInit) => Promise<any>;
type OpenItem = { id: number; documentNumber: string; documentDate: string; outstanding: number; isOpening?: boolean };
type PartyRole = "both" | "customer" | "vendor" | "all";
const ROLE_LABELS: Record<PartyRole, string> = {
  both: "Customer and vendor",
  customer: "All customers",
  vendor: "All vendors",
  all: "All customers and vendors",
};
type StatementLine = { date: string; document: string; particulars: string; side: "Customer" | "Vendor" | ""; debit: number; credit: number; balance: number };

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
const num = (value: unknown) => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};
const inr = (value: unknown) => `₹${Math.abs(num(value)).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// Net is "party owes us" positive: Dr. Negative: we owe the party, Cr.
const drCr = (value: number) => (Math.abs(value) < 0.005 ? "" : value > 0 ? " Dr" : " Cr");
const day = (value: unknown) => String(value || "").slice(0, 10);
const today = () => new Date().toISOString().slice(0, 10);

// One statement from both ledgers, debit = the party owes us more.
export function partyStatement(party: any): StatementLine[] {
  const raw: Omit<StatementLine, "balance">[] = [];
  const push = (line: Omit<StatementLine, "balance">) => {
    if (round2(line.debit) > 0 || round2(line.credit) > 0) raw.push({ ...line, debit: round2(line.debit), credit: round2(line.credit) });
  };
  // An advance applied to a document was already counted on the date it was
  // paid (its own "Advance applied to ..." line); the document shows it as a
  // note so the history reads clearly without counting it twice.
  const adjustmentNote = (payment: any, doc: string, side: "Customer" | "Vendor") =>
    raw.push({ date: day(payment.paymentDate), document: doc, particulars: `Advance of ${inr(num(payment.amount))} adjusted${payment.reference ? ` (${payment.reference})` : ""}`, side, debit: 0, credit: 0 });
  for (const record of party.customer?.records || []) {
    const doc = String(record.invoiceNumber || "");
    if (!record.isOpening && num(record.invoicedAmount) > 0)
      push({ date: day(record.invoiceDate), document: doc, particulars: "Sales invoice", side: "Customer", debit: num(record.invoicedAmount), credit: 0 });
    const payments: any[] = record.payments || [];
    for (const payment of payments)
      if (payment.advanceAdjustment) adjustmentNote(payment, doc, "Customer");
      else push({ date: day(payment.paymentDate), document: doc, particulars: `Receipt${payment.toAccountName ? ` to ${payment.toAccountName}` : ""}${payment.reference ? ` (${payment.reference})` : ""}`, side: "Customer", debit: 0, credit: num(payment.amount) });
    const unlisted = num(record.receivedAmount) - payments.reduce((sum, payment) => sum + num(payment.amount), 0);
    if (unlisted > 0.009)
      push({ date: day(record.paidDate && record.paidDate !== "Partial" ? record.paidDate : record.invoiceDate), document: doc, particulars: String(record.status || "Receipt"), side: "Customer", debit: 0, credit: unlisted });
    const notes: any[] = record.creditNotes || [];
    for (const note of notes) push({ date: day(note.date), document: String(note.creditNoteNumber || doc), particulars: "Credit note", side: "Customer", debit: 0, credit: num(note.amount) });
    if (!notes.length && num(record.credits) > 0) push({ date: day(record.invoiceDate), document: doc, particulars: "Credit note", side: "Customer", debit: 0, credit: num(record.credits) });
  }
  for (const record of party.vendor?.records || []) {
    const doc = String(record.billNumber || "");
    if (!record.isOpening && num(record.billedAmount) > 0)
      push({ date: day(record.billedDate), document: doc, particulars: "Purchase bill", side: "Vendor", debit: 0, credit: num(record.billedAmount) });
    const payments: any[] = record.payments || [];
    for (const payment of payments)
      if (payment.advanceAdjustment) adjustmentNote(payment, doc, "Vendor");
      else push({ date: day(payment.paymentDate), document: doc, particulars: `Payment${payment.fromAccountName ? ` from ${payment.fromAccountName}` : ""}${payment.reference ? ` (${payment.reference})` : ""}`, side: "Vendor", debit: num(payment.amount), credit: 0 });
    const unlisted = num(record.paidAmount) - payments.reduce((sum, payment) => sum + num(payment.amount), 0);
    if (unlisted > 0.009)
      push({ date: day(record.paidDate && record.paidDate !== "Partial" ? record.paidDate : record.billedDate), document: doc, particulars: String(record.status || "Payment"), side: "Vendor", debit: unlisted, credit: 0 });
    const notes: any[] = record.debitNotes || [];
    for (const note of notes) push({ date: day(note.date), document: String(note.debitNoteNumber || doc), particulars: "Debit note", side: "Vendor", debit: num(note.amount), credit: 0 });
    if (!notes.length && num(record.debitNote) > 0) push({ date: day(record.billedDate), document: doc, particulars: "Debit note", side: "Vendor", debit: num(record.debitNote), credit: 0 });
  }
  raw.sort((a, b) => a.date.localeCompare(b.date) || a.document.localeCompare(b.document));
  const opening = round2(num(party.receivableOpening) - num(party.payableOpening));
  let balance = opening;
  const lines: StatementLine[] = [{ date: "", document: "", particulars: "Opening balance (customer less vendor)", side: "", debit: opening > 0 ? opening : 0, credit: opening < 0 ? -opening : 0, balance }];
  for (const line of raw) {
    balance = round2(balance + line.debit - line.credit);
    lines.push({ ...line, balance });
  }
  // Ledger entries that carry no document (older manual entries) still count
  // in the two ledgers' closing balances; show them so the statement tallies.
  const difference = round2(num(party.net) - balance);
  if (Math.abs(difference) > 0.009) {
    balance = round2(balance + difference);
    lines.push({ date: "", document: "", particulars: "Other ledger entries (no document)", side: "", debit: difference > 0 ? difference : 0, credit: difference < 0 ? -difference : 0, balance });
  }
  return lines;
}

const roleLabel = (party: any) => (party.dualRole ? "Customer & vendor" : party.isVendor ? "Vendor" : "Customer");

function partyReport(parties: any[], dateFrom: string, dateTo: string, role: PartyRole): ReportDocument {
  const summary: ReportRow[] = parties.map((party) => ({
    name: party.display, role: roleLabel(party), receivable: party.receivable, payable: party.payable, net: Math.abs(party.net), side: drCr(party.net).trim(),
  }));
  return {
    title: parties.length === 1 ? `Party Ledger - ${parties[0].display}` : "Party Ledger",
    subtitle: `${parties.length === 1 ? "" : `${ROLE_LABELS[role]} · `}Period: ${dateFrom || "start"} to ${dateTo || "today"} · Dr = the party owes us, Cr = we owe the party`,
    landscape: true,
    sections: [
      {
        name: "Summary",
        columns: [
          { key: "name", label: "Party", width: 2 },
        { key: "role", label: "Role", width: 1 },
          { key: "receivable", label: "Receivable (customer ledger)", money: true },
          { key: "payable", label: "Payable (vendor ledger)", money: true },
          { key: "net", label: "Net", money: true },
          { key: "side", label: "Dr/Cr", width: 0.5 },
        ],
        rows: summary,
      },
      ...parties.map((party, index) => ({
        name: `${index + 1} ${String(party.name).replace(/[\/?*[\]:]/g, " ")}`.slice(0, 28),
        title: party.display,
        columns: [
          { key: "date", label: "Date", width: 0.8 },
          { key: "document", label: "Document", width: 1.1 },
          { key: "particulars", label: "Particulars", width: 2.2 },
          { key: "side", label: "Ledger", width: 0.7 },
          { key: "debit", label: "Debit", money: true },
          { key: "credit", label: "Credit", money: true },
          { key: "balance", label: "Balance", money: true },
          { key: "balanceSide", label: "Dr/Cr", width: 0.5 },
        ],
        rows: partyStatement(party).map((line) => ({ ...line, balance: Math.abs(line.balance), balanceSide: drCr(line.balance).trim() })),
      })),
    ],
  } as ReportDocument;
}

const customerParty = (party: any): LedgerPaymentParty => ({
  kind: "customer",
  id: Number(party.contactId),
  name: party.display,
  settled: num(party.customer?.received) + num(party.customer?.credited),
  closing: num(party.customer?.closingBalance),
});
// Advances already applied to an invoice/bill, from both sides of the party.
const appliedAdvances = (party: any) => [
  ...(party.customer?.records || []).filter((record: any) => record.sourceType === "Advance Applied")
    .map((record: any) => ({ kind: "customer" as const, id: Number(record.sourceId), reference: String(record.invoiceNumber || ""), date: day(record.invoiceDate), status: String(record.status || ""), amount: num(record.receivedAmount) })),
  ...(party.vendor?.records || []).filter((record: any) => record.sourceType === "Advance Applied")
    .map((record: any) => ({ kind: "vendor" as const, id: Number(record.sourceId), reference: String(record.billNumber || ""), date: day(record.billedDate), status: String(record.status || ""), amount: num(record.paidAmount) })),
];
const vendorParty = (party: any): LedgerPaymentParty => ({
  kind: "vendor",
  id: Number(party.contactId),
  name: party.display,
  settled: num(party.vendor?.paid) + num(party.vendor?.credited),
  closing: num(party.vendor?.closingBalance),
});

export function PartyLedgerTab({
  request,
  can,
  canExport,
  canEditOpening,
  onDelete,
  onOpening,
  onPayment,
  onApplyAdvance,
  onUndoAdvance,
  refreshKey,
}: {
  request: Request;
  can: (permission: string) => boolean;
  canExport: boolean;
  canEditOpening: boolean;
  onDelete: (bulkId: number) => void;
  onOpening: (party: OpeningBalanceParty) => void;
  // mode "advance" records an advance only; it is applied to a document later.
  onPayment: (party: LedgerPaymentParty, mode?: "payment" | "advance") => void;
  onApplyAdvance?: (party: ApplyAdvanceParty) => void;
  // Undo an advance application (the advance's ledger entry id).
  onUndoAdvance?: (entryId: number) => void;
  refreshKey?: unknown;
}) {
  const [rows, setRows] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [role, setRole] = useState<PartyRole>("all");
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [meta, setMeta] = useState({ totalCount: 0, totalPages: 0 });
  const [totals, setTotals] = useState({ receivable: 0, payable: 0, net: 0 });
  const [exporting, setExporting] = useState("");
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const [setOffParty, setSetOffParty] = useState<any | null>(null);
  const canSetOff = can("accounts.accounts_receivable.edit") && can("accounts.accounts_payable.edit");
  const canDelete = can("accounts.accounts_payable.delete");

  // Filters shared by the page request and the whole export.
  const filterQuery = () => {
    const query = new URLSearchParams({ role });
    if (dateFrom) query.set("dateFrom", dateFrom);
    if (dateTo) query.set("dateTo", dateTo);
    if (appliedSearch) query.set("search", appliedSearch);
    return query;
  };
  const load = async () => {
    setLoading(true);
    setError("");
    try {
      const query = filterQuery();
      query.set("page", String(page));
      query.set("pageSize", String(pageSize));
      const data = await request(`/party-ledger?${query}`);
      setRows(Array.isArray(data?.items) ? data.items : []);
      setMeta({ totalCount: num(data?.totalCount), totalPages: num(data?.totalPages) });
      setTotals({ receivable: num(data?.totals?.receivable), payable: num(data?.totals?.payable), net: num(data?.totals?.net) });
    } catch (e: any) {
      setError(e.message || "Unable to load the party ledger");
      setRows([]);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void load();
  }, [dateFrom, dateTo, role, appliedSearch, page, pageSize, refreshKey]);
  // Search goes to the server once typing pauses.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setAppliedSearch(search.trim());
      setPage(1);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [search]);

  // parties given: export just those (one party's row). Otherwise every party
  // matching the filters, fetched in full, not only the page on screen.
  const exportAs = async (kind: "excel" | "pdf", parties?: any[]) => {
    const key = `${kind}:${parties?.length === 1 ? parties[0].contactId : "all"}`;
    setExporting(key);
    setError("");
    try {
      const list = parties ?? (await request(`/party-ledger?${filterQuery()}`));
      if (!Array.isArray(list) || !list.length) throw new Error("No party matches the filters to export");
      const doc = partyReport(list, dateFrom, dateTo, role);
      const file = list.length === 1 ? `party-ledger-${String(list[0].name).replace(/[^a-z0-9]+/gi, "-")}` : `party-ledger-${role}`;
      if (kind === "excel") await exportReportExcel(doc, file);
      else await exportReportPdf(doc, file);
    } catch (e: any) {
      setError(e.message || "Unable to export the party ledger");
    } finally {
      setExporting("");
    }
  };

  return (
    <div className="space-y-3">
      <Card className="rounded-md border bg-white p-4 shadow-sm">
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1 text-sm">
            <Label>From</Label>
            <Input type="date" className="h-9 w-40" value={dateFrom} onChange={(event) => setDateFrom(event.target.value)} />
          </div>
          <div className="space-y-1 text-sm">
            <Label>To</Label>
            <Input type="date" className="h-9 w-40" value={dateTo} onChange={(event) => setDateTo(event.target.value)} />
          </div>
          <div className="space-y-1 text-sm">
            <Label>Parties</Label>
            <Select value={role} onValueChange={(value) => { setRole(value as PartyRole); setPage(1); }}>
              <SelectTrigger className="h-9 w-56"><SelectValue /></SelectTrigger>
              <SelectContent>
                {(Object.keys(ROLE_LABELS) as PartyRole[]).map((key) => <SelectItem key={key} value={key}>{ROLE_LABELS[key]}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1 text-sm">
            <Label>Search</Label>
            <Input className="h-9 w-56" value={search} placeholder="Party, code or document" onChange={(event) => setSearch(event.target.value)} />
          </div>
          <Button variant="outline" size="sm" className="h-9" onClick={() => void load()}>
            <RefreshCw className="mr-1 h-4 w-4" /> Refresh
          </Button>
          {canExport && <div className="ml-auto flex gap-2">
            <Button variant="outline" size="sm" className="h-9" disabled={!meta.totalCount || Boolean(exporting)} title="Every party matching the filters" onClick={() => void exportAs("excel")}>
              {exporting === "excel:all" ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <FileSpreadsheet className="mr-1 h-4 w-4" />} Export all (Excel)
            </Button>
            <Button variant="outline" size="sm" className="h-9" disabled={!meta.totalCount || Boolean(exporting)} title="Every party matching the filters" onClick={() => void exportAs("pdf")}>
              {exporting === "pdf:all" ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <FileText className="mr-1 h-4 w-4" />} Export all (PDF)
            </Button>
          </div>}
        </div>
        <p className="mt-3 text-xs text-muted-foreground">
          Receivable is the party's customer ledger closing, payable their vendor ledger closing;
          net <b>Dr</b> means the party owes us, <b>Cr</b> that we owe the party. A set-off settles their bills against their invoices without moving money
          (only for contacts marked <b>Customer and vendor</b> in CRM).
        </p>
      </Card>

      {error && <Card className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</Card>}
      {loading ? (
        <Card className="flex items-center justify-center rounded-md border bg-white p-10 text-sm text-muted-foreground">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading party ledger…
        </Card>
      ) : !rows.length ? (
        <Card className="rounded-md border bg-white p-10 text-center text-sm text-muted-foreground">
          {appliedSearch
            ? "No party matches the search."
            : role === "both"
              ? <>No contact is marked as both customer and vendor. Tick <b>Customer and vendor</b> on the contact in CRM, or choose another Parties filter.</>
              : "No parties found."}
        </Card>
      ) : (
        <Card className="overflow-auto rounded-md border bg-white shadow-sm">
          <table className="w-full text-sm">
            <thead className="bg-slate-100 text-xs uppercase text-muted-foreground">
              <tr>
                <th className="w-8 px-3 py-2" />
                <th className="px-3 py-2 text-left">Party</th>
                <th className="px-3 py-2 text-right">Receivable</th>
                <th className="px-3 py-2 text-right">Payable</th>
                <th className="px-3 py-2 text-right">Net</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {rows.map((party) => {
                const open = expanded[party.contactId];
                const statement = open ? partyStatement(party) : [];
                const liveSetOffs = (party.setOffs || []).filter((row: any) => row.status !== "Reversed");
                return (
                  <Fragment key={party.contactId}>
                    <tr className="border-t hover:bg-slate-50">
                      <td className="px-3 py-2">
                        <button type="button" onClick={() => setExpanded((value) => ({ ...value, [party.contactId]: !open }))}>
                          {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                        </button>
                      </td>
                      <td className="px-3 py-2 font-medium">
                        {party.display}
                        <span className="ml-2 rounded border px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">{roleLabel(party)}</span>
                      </td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">{inr(party.receivable)}{drCr(party.receivable)}</td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">{inr(party.payable)}{party.payable < 0 ? " Dr" : party.payable > 0 ? " Cr" : ""}</td>
                      <td className={`px-3 py-2 text-right font-semibold whitespace-nowrap ${party.net > 0 ? "text-emerald-700" : party.net < 0 ? "text-rose-700" : ""}`}>
                        {inr(party.net)}{drCr(party.net)}
                      </td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">
                        {canSetOff && party.dualRole && (
                          <Button size="sm" variant="outline" className="h-7" disabled={!(party.receivable > 0 && party.payable > 0)} title={party.receivable > 0 && party.payable > 0 ? "" : "Needs both an open invoice and an open bill"} onClick={() => setSetOffParty(party)}>
                            <ArrowLeftRight className="mr-1 h-3.5 w-3.5" /> Set off
                          </Button>
                        )}
                        {party.isCustomer && can("accounts.accounts_receivable.edit") && (
                          <Button size="sm" variant="ghost" className="ml-1 h-7" title="Receive payment from this customer" aria-label="Receive payment"
                            onClick={() => onPayment(customerParty(party))}>
                            <CreditCard className="h-3.5 w-3.5 text-emerald-700" />
                          </Button>
                        )}
                        {party.isCustomer && can("accounts.accounts_receivable.edit") && (
                          <Button size="sm" variant="ghost" className="h-7" title="Record advance received from this customer" aria-label="Record customer advance"
                            onClick={() => onPayment(customerParty(party), "advance")}>
                            <Wallet className="h-3.5 w-3.5 text-emerald-700" />
                          </Button>
                        )}
                        {party.isCustomer && onApplyAdvance && can("accounts.accounts_receivable.edit") && (
                          <Button size="sm" variant="ghost" className="h-7" title="Apply this customer's advance to an invoice" aria-label="Apply customer advance"
                            onClick={() => onApplyAdvance({ kind: "customer", id: Number(party.contactId), name: party.display })}>
                            <Link2 className="h-3.5 w-3.5 text-emerald-700" />
                          </Button>
                        )}
                        {party.isVendor && can("accounts.accounts_payable.edit") && (
                          <Button size="sm" variant="ghost" className="h-7" title="Pay this vendor" aria-label="Pay vendor"
                            onClick={() => onPayment(vendorParty(party))}>
                            <CreditCard className="h-3.5 w-3.5 text-rose-700" />
                          </Button>
                        )}
                        {party.isVendor && can("accounts.accounts_payable.edit") && (
                          <Button size="sm" variant="ghost" className="h-7" title="Record advance paid to this vendor" aria-label="Record vendor advance"
                            onClick={() => onPayment(vendorParty(party), "advance")}>
                            <Wallet className="h-3.5 w-3.5 text-rose-700" />
                          </Button>
                        )}
                        {party.isVendor && onApplyAdvance && can("accounts.accounts_payable.edit") && (
                          <Button size="sm" variant="ghost" className="h-7" title="Apply this vendor's advance to a bill" aria-label="Apply vendor advance"
                            onClick={() => onApplyAdvance({ kind: "vendor", id: Number(party.contactId), name: party.display })}>
                            <Link2 className="h-3.5 w-3.5 text-rose-700" />
                          </Button>
                        )}
                        {canExport && <>
                        <Button size="sm" variant="ghost" className="ml-1 h-7" title="Export this party (Excel)" aria-label="Export this party to Excel" disabled={Boolean(exporting)} onClick={() => void exportAs("excel", [party])}>
                          {exporting === `excel:${party.contactId}` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FileSpreadsheet className="h-3.5 w-3.5" />}
                        </Button>
                        <Button size="sm" variant="ghost" className="h-7" title="Export this party (PDF)" aria-label="Export this party to PDF" disabled={Boolean(exporting)} onClick={() => void exportAs("pdf", [party])}>
                          {exporting === `pdf:${party.contactId}` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FileText className="h-3.5 w-3.5" />}
                        </Button>
                        </>}
                      </td>
                    </tr>
                    {open && (
                      <tr className="border-t bg-slate-50/60">
                        <td />
                        <td colSpan={5} className="px-3 py-3">
                          {canEditOpening && (
                            <div className="mb-2 flex flex-wrap gap-2">
                              {(["customer", "vendor"] as const)
                                .filter((kind) => (kind === "customer" ? party.isCustomer : party.isVendor))
                                .map((kind) => {
                                  const side = kind === "customer" ? party.customer : party.vendor;
                                  return (
                                    <Button key={kind} size="sm" variant="outline" className="h-7 text-xs"
                                      onClick={() => onOpening({ kind, id: Number(party.contactId), name: party.display, openingBalance: side?.openingBalance, openingDate: side?.openingDate, openingDirection: side?.openingDirection, openingNotes: side?.openingNotes })}>
                                      <PencilLine className="mr-1 h-3.5 w-3.5" /> Opening balance ({kind === "customer" ? "customer side" : "vendor side"})
                                    </Button>
                                  );
                                })}
                            </div>
                          )}
                          <table className="w-full text-xs">
                            <thead className="text-muted-foreground">
                              <tr>
                                <th className="py-1 text-left">Date</th>
                                <th className="py-1 text-left">Document</th>
                                <th className="py-1 text-left">Particulars</th>
                                <th className="py-1 text-left">Ledger</th>
                                <th className="py-1 text-right">Debit</th>
                                <th className="py-1 text-right">Credit</th>
                                <th className="py-1 text-right">Balance</th>
                              </tr>
                            </thead>
                            <tbody>
                              {statement.map((line, index) => (
                                <tr key={index} className="border-t border-slate-200">
                                  <td className="py-1 whitespace-nowrap">{line.date}</td>
                                  <td className="py-1">{line.document}</td>
                                  <td className="py-1">{line.particulars}</td>
                                  <td className="py-1">{line.side}</td>
                                  <td className="py-1 text-right">{line.debit ? inr(line.debit) : ""}</td>
                                  <td className="py-1 text-right">{line.credit ? inr(line.credit) : ""}</td>
                                  <td className="py-1 text-right whitespace-nowrap">{inr(line.balance)}{drCr(line.balance)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                          {(party.setOffs || []).length > 0 && (
                            <div className="mt-3">
                              <div className="mb-1 text-xs font-semibold">Set-offs</div>
                              <table className="w-full text-xs">
                                <tbody>
                                  {party.setOffs.map((row: any) => (
                                    <tr key={row.id} className="border-t border-slate-200">
                                      <td className="py-1 font-medium">{row.bulkNumber}</td>
                                      <td className="py-1">{row.paymentDate}</td>
                                      <td className="py-1">{(row.allocations || []).map((item: any) => item.documentNumber).join(", ")}</td>
                                      <td className="py-1 text-right">{inr(row.totalAmount)}</td>
                                      <td className="py-1">{row.status === "Reversed" ? <span className="text-red-700">Deleted</span> : row.status}</td>
                                      <td className="py-1 text-right">{canDelete && row.status !== "Reversed" && <DeleteButton onClick={() => onDelete(Number(row.id))} />}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                              {!liveSetOffs.length && <p className="mt-1 text-[11px] text-muted-foreground">All set-offs for this party are deleted.</p>}
                            </div>
                          )}
                          {appliedAdvances(party).length > 0 && (
                            <div className="mt-3">
                              <div className="mb-1 text-xs font-semibold">Applied advances</div>
                              <table className="w-full text-xs">
                                <tbody>
                                  {appliedAdvances(party).map((row) => (
                                    <tr key={`${row.kind}-${row.id}`} className="border-t border-slate-200">
                                      <td className="py-1 font-medium">{row.reference || `Advance #${row.id}`}</td>
                                      <td className="py-1">{row.date}</td>
                                      <td className="py-1">{row.status}</td>
                                      <td className="py-1">{row.kind === "customer" ? "Customer" : "Vendor"}</td>
                                      <td className="py-1 text-right">{inr(row.amount)}</td>
                                      <td className="py-1 text-right">
                                        {onUndoAdvance && can(row.kind === "customer" ? "accounts.customer_ledger.delete" : "accounts.vendor_ledger.delete") && (
                                          <DeleteButton label="Undo" onClick={() => onUndoAdvance(row.id)} />
                                        )}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
              <tr className="border-t bg-slate-100 font-semibold">
                <td />
                <td className="px-3 py-2" title="All parties matching the filters, every page">Total ({meta.totalCount} parties)</td>
                <td className="px-3 py-2 text-right">{inr(totals.receivable)}</td>
                <td className="px-3 py-2 text-right">{inr(totals.payable)}</td>
                <td className="px-3 py-2 text-right">{inr(totals.net)}{drCr(totals.net)}</td>
                <td />
              </tr>
            </tbody>
          </table>
          <DataPagination
            currentPage={page}
            pageSize={pageSize}
            totalCount={meta.totalCount}
            totalPages={meta.totalPages}
            pageSizeOptions={[10, 25, 50, 100]}
            onPageChange={setPage}
            onPageSizeChange={(size) => { setPageSize(size); setPage(1); }}
            loading={loading}
          />
        </Card>
      )}
      {setOffParty && (
        <SetOffDialog
          party={setOffParty}
          request={request}
          onClose={() => setSetOffParty(null)}
          onPosted={async () => {
            setSetOffParty(null);
            await load();
          }}
        />
      )}
    </div>
  );
}

// FIFO: fill each document's outstanding until the amount is used.
const fifo = (items: OpenItem[], amount: number) => {
  let left = round2(amount);
  const out: Record<number, string> = {};
  for (const item of items) {
    if (left <= 0) break;
    const take = round2(Math.min(left, item.outstanding));
    if (take > 0) out[item.id] = String(take);
    left = round2(left - take);
  }
  return out;
};

function SetOffDialog({ party, request, onClose, onPosted }: { party: any; request: Request; onClose: () => void; onPosted: () => Promise<void> }) {
  const { toast } = useToast();
  const [invoices, setInvoices] = useState<OpenItem[]>([]);
  const [bills, setBills] = useState<OpenItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [invoiceAmounts, setInvoiceAmounts] = useState<Record<number, string>>({});
  const [billAmounts, setBillAmounts] = useState<Record<number, string>>({});
  const [entryDate, setEntryDate] = useState(today());
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [requestId] = useState(() => crypto.randomUUID());

  useEffect(() => {
    Promise.all([request(`/customer-ledger/${party.contactId}/open-items`), request(`/vendor-ledger/${party.contactId}/open-items`)])
      .then(([customerItems, vendorItems]) => {
        const a: OpenItem[] = Array.isArray(customerItems) ? customerItems : [];
        const b: OpenItem[] = Array.isArray(vendorItems) ? vendorItems : [];
        setInvoices(a);
        setBills(b);
        const amount = Math.min(a.reduce((sum, item) => sum + item.outstanding, 0), b.reduce((sum, item) => sum + item.outstanding, 0));
        setInvoiceAmounts(fifo(a, amount));
        setBillAmounts(fifo(b, amount));
      })
      .catch((e) => setError(e.message || "Unable to load open documents"))
      .finally(() => setLoading(false));
  }, [party.contactId]);

  const invoiceTotal = round2(invoices.reduce((sum, item) => sum + num(invoiceAmounts[item.id]), 0));
  const billTotal = round2(bills.reduce((sum, item) => sum + num(billAmounts[item.id]), 0));
  const validation = (() => {
    for (const [items, amounts, label] of [[invoices, invoiceAmounts, "Invoice"], [bills, billAmounts, "Bill"]] as const) {
      for (const item of items) {
        const value = num(amounts[item.id]);
        if (value < 0) return `${label} ${item.documentNumber}: amount cannot be negative.`;
        if (value > item.outstanding + 0.009) return `${label} ${item.documentNumber}: cannot exceed its outstanding ${inr(item.outstanding)}.`;
        if (value > 0 && item.documentDate && entryDate < item.documentDate) return `Set-off date cannot be earlier than ${item.documentNumber} (${item.documentDate}).`;
      }
    }
    if (!(invoiceTotal > 0)) return "Enter the amount to set off against at least one invoice and one bill.";
    if (Math.abs(invoiceTotal - billTotal) > 0.009) return `Invoices (${inr(invoiceTotal)}) and bills (${inr(billTotal)}) must total the same amount.`;
    return "";
  })();
  const autoFill = (amount: number) => {
    setInvoiceAmounts(fifo(invoices, amount));
    setBillAmounts(fifo(bills, amount));
  };
  const submit = async () => {
    if (validation || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      const pick = (items: OpenItem[], amounts: Record<number, string>) =>
        items.filter((item) => num(amounts[item.id]) > 0).map((item) => ({ itemId: item.id, amount: round2(num(amounts[item.id])), expectedOutstanding: item.outstanding }));
      const result = await request("/set-offs", {
        method: "POST",
        body: JSON.stringify({ contactId: party.contactId, requestId, entryDate, reference, notes, receivables: pick(invoices, invoiceAmounts), payables: pick(bills, billAmounts) }),
      });
      toast({ title: "Set-off posted", description: `${result?.bulkNumber || "Set-off"} · ${inr(invoiceTotal)}` });
      await onPosted();
    } catch (e: any) {
      setError(e.message || "Unable to post the set-off");
    } finally {
      setSubmitting(false);
    }
  };

  const table = (label: string, items: OpenItem[], amounts: Record<number, string>, setAmounts: (next: Record<number, string>) => void, total: number) => (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-sm font-semibold">
        <span>{label}</span>
        <span>{inr(total)}</span>
      </div>
      <div className="max-h-56 overflow-auto rounded border">
        <table className="w-full text-xs">
          <thead className="sticky top-0 bg-slate-100 text-muted-foreground">
            <tr>
              <th className="px-2 py-1 text-left">Document</th>
              <th className="px-2 py-1 text-left">Date</th>
              <th className="px-2 py-1 text-right">Outstanding</th>
              <th className="px-2 py-1 text-right">Set off</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id} className="border-t">
                <td className="px-2 py-1">{item.documentNumber}{item.isOpening ? " (opening)" : ""}</td>
                <td className="px-2 py-1">{item.documentDate}</td>
                <td className="px-2 py-1 text-right">{inr(item.outstanding)}</td>
                <td className="px-2 py-1 text-right">
                  <Input type="number" min="0" step="0.01" className="ml-auto h-7 w-28 text-right" value={amounts[item.id] || ""}
                    onChange={(event) => setAmounts({ ...amounts, [item.id]: event.target.value })} />
                </td>
              </tr>
            ))}
            {!items.length && (
              <tr>
                <td colSpan={4} className="px-2 py-3 text-center text-muted-foreground">Nothing open</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );

  return (
    <Dialog open onOpenChange={(value) => !value && onClose()}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>Set off – {party.display}</DialogTitle>
          <DialogDescription>
            Settle what we owe {party.name} on bills against what they owe us on invoices. Posts one journal: Dr Accounts Payable / Cr Accounts Receivable. No money moves.
          </DialogDescription>
        </DialogHeader>
        {loading ? (
          <div className="flex items-center justify-center py-10 text-sm text-muted-foreground">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading open documents…
          </div>
        ) : (
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1 text-sm">
                <Label>Set-off Date *</Label>
                <Input type="date" value={entryDate} onChange={(event) => setEntryDate(event.target.value)} />
              </div>
              <div className="space-y-1 text-sm">
                <Label>Reference</Label>
                <Input value={reference} onChange={(event) => setReference(event.target.value)} placeholder="Optional" />
              </div>
              <div className="space-y-1 text-sm">
                <Label>Notes</Label>
                <Input value={notes} onChange={(event) => setNotes(event.target.value)} placeholder="Optional" />
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-muted-foreground">Fill oldest first:</span>
              <Button size="sm" variant="outline" className="h-7" onClick={() => autoFill(Math.min(invoices.reduce((s, i) => s + i.outstanding, 0), bills.reduce((s, i) => s + i.outstanding, 0)))}>
                Largest possible
              </Button>
              <Button size="sm" variant="ghost" className="h-7" onClick={() => autoFill(0)}>
                Clear
              </Button>
            </div>
            <div className="grid gap-4 md:grid-cols-2">
              {table("Their invoices (we receive)", invoices, invoiceAmounts, setInvoiceAmounts, invoiceTotal)}
              {table("Their bills (we pay)", bills, billAmounts, setBillAmounts, billTotal)}
            </div>
            {(validation || error) && <p className="text-sm text-red-600">{error || validation}</p>}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={loading || submitting || Boolean(validation)} onClick={() => void submit()}>
            {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />} Post set-off {invoiceTotal > 0 ? inr(invoiceTotal) : ""}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
