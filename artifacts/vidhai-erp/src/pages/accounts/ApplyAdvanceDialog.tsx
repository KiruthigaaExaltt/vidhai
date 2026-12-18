import { useEffect, useMemo, useState } from "react";
import { Link2, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";

// documentId: open with this invoice/bill (its AR/AP row id) already selected.
export type ApplyAdvanceParty = { kind: "customer" | "vendor"; id: number; name: string; documentId?: number };
type Request = (path: string, options?: RequestInit) => Promise<any>;
type Advance = { id: number; entryDate: string; reference: string; amount: number };
type OpenItem = { id: number; documentNumber: string; documentDate: string; amount: number; outstanding: number; isOpening?: boolean };

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
// Oldest advance first, up to the document's outstanding.
function oldestFirst(advances: Advance[], outstanding: number) {
  let remaining = outstanding;
  const next: Record<number, string> = {};
  for (const row of advances) {
    if (remaining <= 0.009) break;
    const share = round2(Math.min(row.amount, remaining));
    next[row.id] = String(share);
    remaining = round2(remaining - share);
  }
  return next;
}
const num = (value: any) => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};
const inr = (value: any) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(num(value));

// Apply advances already received from / paid to a party against one of its
// open invoices or bills. The advance stays on its own payment date in the
// bank and party ledger; the application only settles the document (like a
// part payment) and posts no money.
export function ApplyAdvanceDialog({
  party,
  request,
  onClose,
  onApplied,
}: {
  party: ApplyAdvanceParty;
  request: Request;
  onClose: () => void;
  onApplied: () => Promise<void> | void;
}) {
  const { toast } = useToast();
  const isCustomer = party.kind === "customer";
  const docLabel = isCustomer ? "Invoice" : "Bill";
  const base = `/${isCustomer ? "customer" : "vendor"}-ledger/${party.id}`;
  const [advances, setAdvances] = useState<Advance[]>([]);
  const [items, setItems] = useState<OpenItem[]>([]);
  const [documentId, setDocumentId] = useState("");
  const [amounts, setAmounts] = useState<Record<number, string>>({});
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());

  const load = async () => {
    setLoading(true);
    try {
      const [advanceRows, itemRows] = await Promise.all([request(`${base}/advances`), request(`${base}/open-items`)]);
      setAdvances(advanceRows);
      setItems(itemRows);
      // Opened from a bill/invoice: select it and fill from the oldest advance.
      const wanted = itemRows.find((item: OpenItem) => party.documentId !== undefined && Number(item.id) === Number(party.documentId));
      setAmounts(wanted ? oldestFirst(advanceRows, wanted.outstanding) : {});
      setDocumentId((current) => (wanted ? String(wanted.id) : itemRows.some((item: OpenItem) => String(item.id) === current) ? current : ""));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void load();
  }, [party.kind, party.id, party.documentId]);

  const document = items.find((item) => String(item.id) === documentId);
  const total = useMemo(() => round2(advances.reduce((sum, row) => sum + num(amounts[row.id]), 0)), [advances, amounts]);
  const available = round2(advances.reduce((sum, row) => sum + row.amount, 0));

    const fillOldestFirst = (target: OpenItem | undefined = document) => {
    if (!target) return;
    setAmounts(oldestFirst(advances, target.outstanding));
  };

  const validationError = (() => {
    if (!document) return `Select the ${docLabel.toLowerCase()} to apply the advance to.`;
    for (const row of advances) {
      const value = num(amounts[row.id]);
      if (value < 0) return `${row.reference}: amount cannot be negative.`;
      if (value > row.amount + 0.009) return `${row.reference}: only ${inr(row.amount)} is available.`;
    }
    if (!(total > 0)) return "Enter the amount to apply from at least one advance.";
    if (total > document.outstanding + 0.009) return `Total ${inr(total)} exceeds the ${docLabel.toLowerCase()}'s outstanding ${inr(document.outstanding)}.`;
    return "";
  })();

  const submit = async () => {
    if (validationError || !document) return;
    setSubmitting(true);
    setError("");
    try {
      const result = await request("/advance-applications", {
        method: "POST",
        body: JSON.stringify({
          partyType: party.kind,
          partyId: party.id,
          documentId: document.id,
          expectedOutstanding: document.outstanding,
          requestId,
          applications: advances
            .filter((row) => num(amounts[row.id]) > 0)
            .map((row) => ({ advanceEntryId: row.id, amount: round2(num(amounts[row.id])) })),
        }),
      });
      toast({
        title: "Advance applied",
        description: `${inr(result.applied ?? total)} applied to ${document.documentNumber}${result.outstanding !== undefined ? `; outstanding now ${inr(result.outstanding)}` : ""}.`,
      });
      await onApplied();
      onClose();
    } catch (e: any) {
      setError(`Nothing was applied. ${e.message}`);
      if (/changed|no longer|reload/i.test(String(e.message))) {
        setRequestId(crypto.randomUUID());
        await load();
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !submitting) onClose(); }}>
      <DialogContent className="grid-cols-[minmax(0,1fr)] max-w-3xl">
        <DialogHeader>
          <DialogTitle>Apply Advance</DialogTitle>
          <DialogDescription>
            {party.name} · settles part or all of a {docLabel.toLowerCase()} from advances already {isCustomer ? "received" : "paid"}.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          {error && <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">{error}</div>}
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading advances...
            </div>
          ) : !advances.length ? (
            <div className="rounded-md border p-4 text-center text-sm text-muted-foreground">
              No unapplied advances for this {party.kind}. Record one with "Record Advance" first.
            </div>
          ) : !items.length ? (
            <div className="rounded-md border p-4 text-center text-sm text-muted-foreground">
              No approved outstanding {docLabel.toLowerCase()}s for this {party.kind}. Create and approve the {docLabel.toLowerCase()} first;
              the advance ({inr(available)}) stays available.
            </div>
          ) : (
            <>
              <div className="space-y-1.5">
                <Label>{docLabel} *</Label>
                <Select
                  value={documentId || undefined}
                  onValueChange={(value) => {
                    setDocumentId(value);
                    fillOldestFirst(items.find((item) => String(item.id) === value));
                  }}
                >
                  <SelectTrigger className="h-10 w-full bg-white font-medium shadow-sm">
                    <SelectValue placeholder={`Select ${docLabel.toLowerCase()}`} />
                  </SelectTrigger>
                  <SelectContent className="max-h-72">
                    {items.map((item) => (
                      <SelectItem key={item.id} value={String(item.id)}>
                        {item.documentNumber}{item.isOpening ? " (Opening)" : ""} · {item.documentDate} · outstanding {inr(item.outstanding)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="rounded-md border overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-slate-100 dark:bg-muted text-xs uppercase tracking-wider text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 text-left">Advance</th>
                      <th className="px-3 py-2 text-left">Paid On</th>
                      <th className="px-3 py-2 text-right">Available</th>
                      <th className="px-3 py-2 text-right">Apply</th>
                      <th className="px-3 py-2 text-right">Left After</th>
                    </tr>
                  </thead>
                  <tbody>
                    {advances.map((row) => (
                      <tr key={row.id} className="border-t">
                        <td className="px-3 py-2 font-medium">{row.reference || `Advance #${row.id}`}</td>
                        <td className="px-3 py-2 whitespace-nowrap">{row.entryDate}</td>
                        <td className="px-3 py-2 text-right">{inr(row.amount)}</td>
                        <td className="px-3 py-2 text-right">
                          <Input
                            type="number"
                            min="0"
                            step="0.01"
                            max={row.amount}
                            disabled={!document}
                            value={amounts[row.id] ?? ""}
                            onChange={(event) => setAmounts((current) => ({ ...current, [row.id]: event.target.value }))}
                            className="h-8 w-28 ml-auto text-right"
                            aria-label={`Amount from ${row.reference}`}
                          />
                        </td>
                        <td className="px-3 py-2 text-right">{inr(Math.max(0, row.amount - num(amounts[row.id])))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <Button type="button" variant="outline" size="sm" disabled={!document} onClick={() => fillOldestFirst()}>
                  Apply oldest first
                </Button>
                {document && (
                  <span>
                    Applying <span className="font-semibold">{inr(total)}</span> · {docLabel} outstanding after{" "}
                    <span className="font-semibold">{inr(Math.max(0, document.outstanding - total))}</span>
                  </span>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                The bank/cash entry stays on the advance's own date. The {docLabel.toLowerCase()} is settled on the later of the advance
                date and the {docLabel.toLowerCase()} date; any balance left can be {isCustomer ? "received" : "paid"} as usual.
              </p>
              {document && validationError && <p className="text-xs text-destructive">{validationError}</p>}
            </>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={submitting}>Cancel</Button>
          <Button onClick={() => void submit()} disabled={submitting || loading || Boolean(validationError)}>
            {submitting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Link2 className="mr-2 h-4 w-4" />}
            {submitting ? "Applying..." : "Apply Advance"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
