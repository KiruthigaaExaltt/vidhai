import { useState } from "react";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const accountRow = (a: any) => (
  <div className="flex items-center gap-2">
    <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold shrink-0 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
      {a.accountCode}
    </span>
    <span className="truncate">{a.accountName}</span>
  </div>
);

// The bank or cash account of a Bank & Cash entry. Lists the COA accounts
// marked "Bank / Cash account" (KVB, Canara, Cash Annur...); "Show all
// accounts" lists the whole Chart of Accounts.
export function BankCashAccountSelect({
  label,
  coa,
  value,
  onChange,
  exclude = [],
}: {
  label: string;
  coa: any[];
  value: string;
  onChange: (value: string) => void;
  exclude?: (string | number)[];
}) {
  const skip = new Set(exclude.filter(Boolean).map(String));
  // System ledgers (e.g. the group clearing ledger) are never chosen here.
  const active = coa.filter((a) => a.isActive !== false && !a.systemRole && !skip.has(String(a.id)));
  const flagged = active.filter((a) => a.isBankCash);
  // A chosen account outside the bank/cash list keeps the full list open.
  const chosenOutside = Boolean(value) && !flagged.some((a) => String(a.id) === String(value));
  const [showAll, setShowAll] = useState(false);
  const listAll = showAll || chosenOutside || flagged.length === 0;
  const accounts = (listAll ? active : flagged).sort((a, b) => String(a.accountCode).localeCompare(String(b.accountCode)));
  return (
    <div className="space-y-1.5 text-sm">
      <Label className="text-xs font-semibold text-slate-700">{label} *</Label>
      <Select value={value ? String(value) : ""} onValueChange={onChange}>
        <SelectTrigger aria-label={label} className="h-10 w-full bg-white font-medium shadow-sm">
          <SelectValue placeholder={`${label} *`} />
        </SelectTrigger>
        <SelectContent className="max-h-72">
          {accounts.map((a) => (
            <SelectItem key={a.id} value={String(a.id)}>{accountRow(a)}</SelectItem>
          ))}
        </SelectContent>
      </Select>
      {flagged.length === 0 ? (
        <p className="text-[11px] text-amber-700">No account is marked "Bank / Cash" in the Chart of Accounts: showing all accounts.</p>
      ) : (
        <button
          type="button"
          className="text-[11px] font-medium text-primary hover:underline disabled:text-muted-foreground disabled:no-underline"
          disabled={chosenOutside}
          onClick={() => setShowAll((v) => !v)}
        >
          {listAll ? "Show bank & cash accounts only" : `Show all accounts (${active.length})`}
        </button>
      )}
    </div>
  );
}

// Optional Credit/Debit Name: any CRM contact (customer, vendor or other).
export function ContactSelect({
  label,
  contacts,
  value,
  onChange,
}: {
  label: string;
  contacts: any[];
  value: string;
  onChange: (value: string) => void;
}) {
  const role = (c: any) =>
    c.dualRole ? "Customer & Vendor" : c.type === "vendor" ? "Vendor" : c.type === "client" ? "Customer" : c.type === "other" ? "Other" : c.type || "Contact";
  return (
    <div className="space-y-1.5 text-sm">
      <Label className="text-xs font-semibold text-slate-700">{label} (optional)</Label>
      <Select value={value ? String(value) : "__none__"} onValueChange={(val) => onChange(val === "__none__" ? "" : val)}>
        <SelectTrigger className="h-10 w-full bg-white font-medium shadow-sm">
          <SelectValue placeholder="Select contact (optional)" />
        </SelectTrigger>
        <SelectContent className="max-h-72">
          <SelectItem value="__none__">
            <span className="text-muted-foreground group-data-[highlighted]:text-white/80 italic font-normal">None</span>
          </SelectItem>
          {contacts.map((c) => (
            <SelectItem key={c.id} value={String(c.id)}>
              <div className="flex items-center gap-2 w-full">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[10px] font-bold text-primary group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors">
                  {(c.displayName || c.name || "C").charAt(0).toUpperCase()}
                </span>
                <span className="truncate">{c.displayName || c.name}</span>
                <span className="ml-auto text-[10px] font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-white transition-colors shrink-0">
                  {role(c)}
                </span>
              </div>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
