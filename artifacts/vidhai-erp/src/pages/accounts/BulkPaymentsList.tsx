// Bulk receipts (customers) / bulk payments (vendors): one row per
// submission, with the documents it settled. Deleting one reverses its single
// journal and reopens every document (with Delete Approve).
import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Layers } from "lucide-react";
import { Card } from "@/components/ui/card";
import { DeleteButton } from "@/components/DeleteDocumentDialog";

const inr = (value: unknown) => `₹${Number(value || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function BulkPaymentsList({
  partyType,
  request,
  canDelete,
  onDelete,
  refreshKey,
}: {
  partyType: "customer" | "vendor";
  request: (path: string) => Promise<any>;
  canDelete: boolean;
  onDelete: (id: number) => void;
  refreshKey?: unknown;
}) {
  const [rows, setRows] = useState<any[]>([]);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    request(`/bulk-payments?partyType=${partyType}`).then((data) => setRows(Array.isArray(data) ? data : [])).catch(() => setRows([]));
  }, [partyType, refreshKey]);
  if (!rows.length) return null;
  const live = rows.filter((row) => row.status !== "Reversed").length;
  return (
    <Card className="rounded-md border bg-white shadow-sm">
      <button type="button" className="flex w-full items-center gap-2 px-4 py-3 text-left text-sm font-semibold" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        <Layers className="h-4 w-4 text-primary" />
        {partyType === "customer" ? "Bulk Receipts" : "Bulk Payments"}
        <span className="text-xs font-normal text-muted-foreground">({live} posted, {rows.length - live} deleted)</span>
      </button>
      {open && (
        <div className="max-h-80 overflow-auto border-t">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-slate-100 text-xs uppercase text-muted-foreground">
              <tr>
                <th className="px-3 py-2 text-left">Number</th>
                <th className="px-3 py-2 text-left">Date</th>
                <th className="px-3 py-2 text-left">{partyType === "customer" ? "Customer" : "Vendor"}</th>
                <th className="px-3 py-2 text-left">Documents</th>
                <th className="px-3 py-2 text-left">Bank / Cash</th>
                <th className="px-3 py-2 text-right">Total</th>
                <th className="px-3 py-2 text-right">Net</th>
                <th className="px-3 py-2 text-left">Status</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="border-t">
                  <td className="px-3 py-2 font-medium whitespace-nowrap">{row.bulkNumber}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{row.paymentDate}</td>
                  <td className="px-3 py-2">{row.partyName}</td>
                  <td className="px-3 py-2 text-xs">
                    {(Array.isArray(row.allocations) ? row.allocations : []).map((item: any) => item.documentNumber).concat(Number(row.advanceAmount) > 0 ? ["Advance"] : []).join(", ")}
                  </td>
                  <td className="px-3 py-2 text-xs">{row.settlementAccountName}</td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">{inr(row.totalAmount)}</td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">{inr(row.netAmount)}</td>
                  <td className="px-3 py-2">
                    <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${row.status === "Reversed" ? "bg-red-50 text-red-700" : "bg-emerald-50 text-emerald-700"}`}>
                      {row.status === "Reversed" ? "Deleted" : row.status}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-right">
                    {canDelete && row.status !== "Reversed" && <DeleteButton onClick={() => onDelete(Number(row.id))} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
