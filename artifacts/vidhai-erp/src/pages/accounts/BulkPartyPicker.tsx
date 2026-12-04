import { useEffect, useMemo, useState } from "react";
import { Loader2, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

type Party = { id: number; name: string; openCount: number; outstanding: number };
const inr = (value: number) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(value || 0);

// Starting a bulk receipt/payment from the Accounts Receivable / Payable
// control account: choose the party, then all its open documents are
// selected in the payment dialog.
export function BulkPartyPicker({
  kind,
  request,
  onClose,
  onPick,
}: {
  kind: "customer" | "vendor";
  request: (path: string, options?: RequestInit) => Promise<any>;
  onClose: () => void;
  onPick: (party: Party) => void;
}) {
  const [parties, setParties] = useState<Party[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    let active = true;
    request(`/bulk-payments/parties?partyType=${kind}`)
      .then((rows) => active && setParties(rows))
      .catch((e) => active && setError(e.message))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [kind]);
  const shown = useMemo(
    () => parties.filter((party) => party.name.toLowerCase().includes(search.trim().toLowerCase())),
    [parties, search],
  );
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{kind === "customer" ? "Bulk Receive" : "Bulk Pay"}</DialogTitle>
          <DialogDescription>
            Choose the {kind === "customer" ? "customer" : "vendor"}. All of their pending {kind === "customer" ? "invoices" : "bills"} will be selected; you can untick any before posting.
          </DialogDescription>
        </DialogHeader>
        <div className="relative">
          <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input className="pl-8" placeholder="Search" value={search} onChange={(event) => setSearch(event.target.value)} />
        </div>
        {error && <p className="text-sm text-destructive">{error}</p>}
        <div className="max-h-80 overflow-y-auto rounded-md border divide-y">
          {loading ? (
            <div className="flex items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading...
            </div>
          ) : !shown.length ? (
            <p className="p-6 text-center text-sm text-muted-foreground">No {kind === "customer" ? "customers" : "vendors"} with pending documents.</p>
          ) : (
            shown.map((party) => (
              <div key={party.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                <div>
                  <p className="font-medium">{party.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {party.openCount} pending · {inr(party.outstanding)}
                  </p>
                </div>
                <Button size="sm" onClick={() => onPick(party)}>
                  Select
                </Button>
              </div>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
