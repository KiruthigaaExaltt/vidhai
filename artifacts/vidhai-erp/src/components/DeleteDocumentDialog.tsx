// "Delete" for posted documents. Deleting posts the reverse of the document
// (reversing journal, stock moved back, linked records reopened) after a
// user with "Delete Approve" (the requester too) approves it; a super admin's delete runs
// at once. The user retypes the document number and gives a reason.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, Loader2, Trash2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";

export type DeletableDocumentType =
  | "bulk_payment"
  | "journal_entry"
  | "manual_ar_receipt"
  | "manual_ap_payment"
  | "ar_entry"
  | "ap_entry"
  | "ledger_advance"
  | "advance_application"
  | "bank_cash"
  | "sales_invoice"
  | "sales_payment"
  | "receivable_adjustment"
  | "sales_return"
  | "delivery_challan"
  | "goods_receipt"
  | "purchase_invoice"
  | "vendor_payment"
  | "purchase_return"
  | "inventory_adjustment"
  | "inventory_transfer";

const base = import.meta.env.BASE_URL?.replace(/\/$/, "") ?? "";
export async function deletionApi(path: string, init?: RequestInit) {
  const response = await fetch(`${base}/api/deletion-requests${path}`, {
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  const body = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(body?.error || "Request failed"), { blockers: body?.blockers || [] });
  return body;
}

type Preview = {
  documentNumber: string;
  label: string;
  summary: string;
  effects: string[];
  blockers: string[];
  executesImmediately: boolean;
  pendingRequest: { id: number; requestedAt: string; reason: string } | null;
};

export function DeleteDocumentDialog({
  target,
  onClose,
  onDone,
}: {
  target: { type: DeletableDocumentType; id: number } | null;
  onClose: () => void;
  onDone?: (result: { executed: boolean }) => void;
}) {
  const { toast } = useToast();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setPreview(null);
    setError("");
    setConfirmation("");
    setReason("");
    if (!target) return;
    setLoading(true);
    deletionApi(`/preview?type=${target.type}&id=${target.id}`)
      .then(setPreview)
      .catch((reason: Error) => setError(reason.message))
      .finally(() => setLoading(false));
  }, [target?.type, target?.id]);

  const matches = Boolean(preview) && confirmation.trim().toLowerCase() === String(preview?.documentNumber || "").trim().toLowerCase();
  const blocked = Boolean(preview?.blockers.length) || Boolean(preview?.pendingRequest);
  const submit = async () => {
    if (!target || !preview || !matches || !reason.trim() || blocked) return;
    setSubmitting(true);
    try {
      const request = await deletionApi("", {
        method: "POST",
        body: JSON.stringify({ documentType: target.type, documentId: target.id, confirmation: confirmation.trim(), reason: reason.trim() }),
      });
      const executed = request?.status === "Completed";
      toast({
        title: executed ? `${preview.documentNumber} deleted` : "Deletion requested",
        description: executed
          ? "The reversing entries are posted."
          : "It will be deleted once a user with Delete Approve approves it.",
      });
      onDone?.({ executed });
      onClose();
    } catch (reason: any) {
      setError(reason.message);
      if (reason.blockers?.length) setPreview((current) => (current ? { ...current, blockers: reason.blockers } : current));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={Boolean(target)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Trash2 className="h-5 w-5 text-destructive" />
            Delete {preview?.label || "document"} {preview?.documentNumber || ""}
          </DialogTitle>
          <DialogDescription>{preview?.summary || "Checking what this deletion will do…"}</DialogDescription>
        </DialogHeader>
        {loading && (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Checking linked records…
          </div>
        )}
        {preview && (
          <div className="space-y-4 text-sm">
            {preview.blockers.length > 0 && (
              <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3">
                <div className="mb-1 flex items-center gap-2 font-medium text-destructive">
                  <AlertTriangle className="h-4 w-4" /> This cannot be deleted yet
                </div>
                <ul className="list-disc space-y-1 pl-5">
                  {preview.blockers.map((line) => <li key={line}>{line}</li>)}
                </ul>
              </div>
            )}
            {preview.pendingRequest && (
              <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-amber-900">
                A deletion request is already waiting for approval (reason: {preview.pendingRequest.reason}).
              </div>
            )}
            {!blocked && (
              <>
                <div>
                  <div className="mb-1 font-medium">Deleting will:</div>
                  <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
                    {preview.effects.map((line) => <li key={line}>{line}</li>)}
                  </ul>
                  <p className="mt-2 text-xs text-muted-foreground">
                    Nothing is erased: the original entries stay and are netted by reversing entries dated the day the deletion runs.
                    {preview.executesImmediately ? " As super admin, your deletion runs immediately." : " A user with Delete Approve must approve it before anything changes."}
                  </p>
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium" htmlFor="delete-reason">Reason</label>
                  <Textarea id="delete-reason" value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Why is this being deleted?" rows={2} />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium" htmlFor="delete-confirmation">
                    Type <span className="font-mono font-semibold">{preview.documentNumber}</span> to confirm
                  </label>
                  <Input id="delete-confirmation" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} autoComplete="off" />
                </div>
              </>
            )}
          </div>
        )}
        {error && !preview?.blockers.length && <p className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Close</Button>
          {preview && !blocked && (
            <Button variant="destructive" disabled={!matches || !reason.trim() || submitting} onClick={() => void submit()}>
              {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {preview.executesImmediately ? "Delete" : "Request Delete"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// One dialog per screen: const { requestDelete, deleteDialog } = useDeleteDocument(reload);
export function useDeleteDocument(onDone?: () => void): {
  requestDelete: (type: DeletableDocumentType, id: number | string) => void;
  deleteDialog: ReactNode;
} {
  const [target, setTarget] = useState<{ type: DeletableDocumentType; id: number } | null>(null);
  const requestDelete = useCallback((type: DeletableDocumentType, id: number | string) => {
    const numeric = Number(String(id).replace(/^\D+-/, ""));
    if (Number.isFinite(numeric) && numeric > 0) setTarget({ type, id: numeric });
  }, []);
  return {
    requestDelete,
    deleteDialog: <DeleteDocumentDialog target={target} onClose={() => setTarget(null)} onDone={() => onDone?.()} />,
  };
}

// A compact red "Delete" button for table rows.
export function DeleteButton({ onClick, label = "Delete", disabled }: { onClick: () => void; label?: string; disabled?: boolean }) {
  return (
    <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-destructive hover:bg-destructive/10 hover:text-destructive" disabled={disabled} onClick={(event) => { event.stopPropagation(); onClick(); }}>
      <Trash2 className="mr-1 h-3.5 w-3.5" /> {label}
    </Button>
  );
}
