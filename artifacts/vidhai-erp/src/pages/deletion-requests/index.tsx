// Deletion requests for posted documents: approvers (Delete Approve) approve
// or reject them here; requesters follow their own requests.
import { useEffect, useMemo, useState } from "react";
import { Check, Loader2, RefreshCw, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { Shell } from "@/components/layout/Shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { deletionApi } from "@/components/DeleteDocumentDialog";

type DeletionRequest = {
  id: number;
  label: string;
  moduleName: string;
  documentType: string;
  documentNumber: string;
  summary: string;
  reason: string;
  status: string;
  requestedAt: string;
  requestedByName: string;
  reviewedAt?: string;
  reviewedByName: string;
  reviewRemarks?: string;
  canApprove: boolean;
  approveBlockedReason?: string;
  result?: { effects?: string[]; description?: string; details?: string[] };
  error?: string;
};

const STATUSES = ["Pending Approval", "Completed", "Rejected", ""] as const;
const TONE: Record<string, string> = {
  "Pending Approval": "bg-amber-100 text-amber-800",
  Completed: "bg-red-100 text-red-800",
  Rejected: "bg-slate-100 text-slate-700",
};
const when = (value?: string) => (value ? new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value)) : "");

export default function DeletionRequestsPage() {
  const [status, setStatus] = useState<string>("Pending Approval");
  const [rows, setRows] = useState<DeletionRequest[]>([]);
  const [loading, setLoading] = useState(false);
  const [review, setReview] = useState<{ row: DeletionRequest; action: "approve" | "reject" } | null>(null);
  const [remarks, setRemarks] = useState("");
  const [busy, setBusy] = useState(false);
  const [blockers, setBlockers] = useState<string[]>([]);

  const load = async () => {
    setLoading(true);
    try {
      setRows(await deletionApi(status ? `?status=${encodeURIComponent(status)}` : ""));
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(); }, [status]);

  const decide = async () => {
    if (!review) return;
    if (review.action === "reject" && !remarks.trim()) return;
    setBusy(true);
    setBlockers([]);
    try {
      await deletionApi(`/${review.row.id}/${review.action}`, { method: "POST", body: JSON.stringify({ remarks: remarks.trim() }) });
      toast.success(review.action === "approve" ? `${review.row.documentNumber} deleted; reversing entries posted` : "Deletion request rejected");
      setReview(null);
      setRemarks("");
      await load();
    } catch (error: any) {
      setBlockers(error.blockers?.length ? error.blockers : [error.message]);
    } finally {
      setBusy(false);
    }
  };
  const counts = useMemo(() => rows.length, [rows]);

  return (
    <Shell>
      <div className="mx-auto w-full max-w-6xl p-4 sm:p-6 lg:p-8">
        <div className="mb-6 flex flex-wrap items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-destructive/10 text-destructive">
            <Trash2 className="h-5 w-5" />
          </span>
          <div className="flex-1">
            <h1 className="text-2xl font-bold">Deletion Requests</h1>
            <p className="text-sm text-muted-foreground">
              Posted documents are deleted by reversal once a user with Delete Approve approves the request.
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={`mr-2 h-4 w-4 ${loading ? "animate-spin" : ""}`} /> Refresh
          </Button>
        </div>
        <div className="mb-4 flex flex-wrap gap-2">
          {STATUSES.map((value) => (
            <Button key={value || "all"} size="sm" variant={status === value ? "default" : "outline"} onClick={() => setStatus(value)}>
              {value || "All"}
            </Button>
          ))}
          <span className="ml-auto self-center text-sm text-muted-foreground">{counts} request{counts === 1 ? "" : "s"}</span>
        </div>
        {loading && !rows.length ? (
          <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</div>
        ) : !rows.length ? (
          <Card><CardContent className="py-10 text-center text-sm text-muted-foreground">No deletion requests.</CardContent></Card>
        ) : (
          <div className="space-y-3">
            {rows.map((row) => (
              <Card key={row.id}>
                <CardContent className="space-y-2 p-4">
                  <div className="flex flex-wrap items-start gap-2">
                    <div className="flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold">{row.label} {row.documentNumber}</span>
                        <Badge variant="outline">{row.moduleName}</Badge>
                        <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${TONE[row.status] || "bg-muted"}`}>{row.status === "Completed" ? "Deleted" : row.status}</span>
                      </div>
                      <p className="text-sm text-muted-foreground">{row.summary}</p>
                    </div>
                    {row.canApprove && (
                      <div className="flex gap-2">
                        <Button size="sm" variant="destructive" onClick={() => { setReview({ row, action: "approve" }); setRemarks(""); setBlockers([]); }}>
                          <Check className="mr-1 h-4 w-4" /> Approve Delete
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => { setReview({ row, action: "reject" }); setRemarks(""); setBlockers([]); }}>
                          <X className="mr-1 h-4 w-4" /> Reject
                        </Button>
                      </div>
                    )}
                    {!row.canApprove && row.approveBlockedReason && (
                      <p className="max-w-xs text-right text-xs text-muted-foreground">{row.approveBlockedReason}</p>
                    )}
                  </div>
                  <div className="grid gap-1 text-sm sm:grid-cols-2">
                    <div><span className="text-muted-foreground">Requested by </span>{row.requestedByName || "—"} · {when(row.requestedAt)}</div>
                    <div><span className="text-muted-foreground">Reason: </span>{row.reason}</div>
                    {row.reviewedByName && (
                      <div><span className="text-muted-foreground">{row.status === "Rejected" ? "Rejected" : "Approved"} by </span>{row.reviewedByName} · {when(row.reviewedAt)}</div>
                    )}
                    {row.reviewRemarks && <div><span className="text-muted-foreground">Remarks: </span>{row.reviewRemarks}</div>}
                  </div>
                  {row.status === "Pending Approval" && row.result?.effects?.length ? (
                    <ul className="list-disc pl-5 text-xs text-muted-foreground">
                      {row.result.effects.map((line) => <li key={line}>{line}</li>)}
                    </ul>
                  ) : null}
                  {row.status === "Completed" && row.result?.details?.length ? (
                    <ul className="list-disc pl-5 text-xs text-muted-foreground">
                      {row.result.details.map((line) => <li key={line}>{line}</li>)}
                    </ul>
                  ) : null}
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </div>
      <Dialog open={Boolean(review)} onOpenChange={(open) => !open && setReview(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{review?.action === "approve" ? "Approve deletion" : "Reject deletion"} of {review?.row.label} {review?.row.documentNumber}</DialogTitle>
            <DialogDescription>
              {review?.action === "approve"
                ? "Approving posts the reversing entries now, dated today. This cannot be undone except by entering the document again."
                : "The document stays as it is. Tell the requester why."}
            </DialogDescription>
          </DialogHeader>
          {review?.action === "approve" && review.row.result?.effects?.length ? (
            <ul className="list-disc pl-5 text-sm text-muted-foreground">
              {review.row.result.effects.map((line) => <li key={line}>{line}</li>)}
            </ul>
          ) : null}
          <Textarea value={remarks} onChange={(event) => setRemarks(event.target.value)} rows={3}
            placeholder={review?.action === "reject" ? "Remarks (required)" : "Remarks (optional)"} />
          {blockers.length > 0 && (
            <ul className="list-disc rounded-md border border-destructive/40 bg-destructive/5 p-3 pl-7 text-sm text-destructive">
              {blockers.map((line) => <li key={line}>{line}</li>)}
            </ul>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setReview(null)}>Close</Button>
            <Button variant={review?.action === "approve" ? "destructive" : "default"} disabled={busy || (review?.action === "reject" && !remarks.trim())} onClick={() => void decide()}>
              {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {review?.action === "approve" ? "Approve Delete" : "Reject"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Shell>
  );
}
