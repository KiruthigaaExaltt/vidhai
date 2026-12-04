// One document attached to a procurement entry: choose a file in the form,
// and once saved, preview it (images and PDFs) or download it. Files are
// fetched through the authenticated API, so previews work with the bearer
// token as well as with cookies.
import { useEffect, useRef, useState } from "react";
import { Download, Eye, FileText, Loader2, Paperclip, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export type StoredAttachment = { name?: string; url?: string; mimeType?: string };
// What the form sends: a new file, null to remove the stored one, or
// undefined to leave it unchanged.
export type AttachmentUpload = { name: string; content: string } | null | undefined;

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const ATTACHMENT_ACCEPT = ".pdf,.jpg,.jpeg,.png,.webp,.xls,.xlsx,.doc,.docx,.csv";

const base = import.meta.env.BASE_URL?.replace(/\/$/, "") ?? "";
const readAsDataUrl = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error || new Error("Unable to read the file"));
    reader.readAsDataURL(file);
  });

async function fetchAttachment(url: string): Promise<Blob> {
  const response = await fetch(`${base}${url}`, { credentials: "include" });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body?.error || "Unable to open the attachment");
  }
  return response.blob();
}

export async function downloadAttachment(attachment: StoredAttachment) {
  if (!attachment.url) return;
  const blob = await fetchAttachment(attachment.url);
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = attachment.name || "attachment";
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

const previewable = (mimeType = "", name = "") =>
  mimeType.startsWith("image/") || mimeType === "application/pdf" || /\.(pdf|png|jpe?g|webp)$/i.test(name);

export function AttachmentPreviewDialog({ attachment, onClose }: { attachment: StoredAttachment | null; onClose: () => void }) {
  const [objectUrl, setObjectUrl] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!attachment?.url) return;
    let revoked = false;
    let href = "";
    setObjectUrl("");
    setError("");
    fetchAttachment(attachment.url)
      .then((blob) => {
        href = URL.createObjectURL(blob);
        if (revoked) URL.revokeObjectURL(href);
        else setObjectUrl(href);
      })
      .catch((e) => setError(e.message));
    return () => {
      revoked = true;
      if (href) URL.revokeObjectURL(href);
    };
  }, [attachment?.url]);
  const isImage = String(attachment?.mimeType || "").startsWith("image/") || /\.(png|jpe?g|webp)$/i.test(String(attachment?.name || ""));
  return (
    <Dialog open={Boolean(attachment)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle className="flex items-center justify-between gap-3 pr-6">
            <span className="truncate">{attachment?.name || "Attachment"}</span>
            {attachment && (
              <Button size="sm" variant="outline" onClick={() => void downloadAttachment(attachment).catch((e) => setError(e.message))}>
                <Download className="mr-1 h-4 w-4" /> Download
              </Button>
            )}
          </DialogTitle>
        </DialogHeader>
        {error ? (
          <p className="py-10 text-center text-sm text-red-600">{error}</p>
        ) : !objectUrl ? (
          <div className="flex items-center justify-center py-16 text-sm text-muted-foreground">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading…
          </div>
        ) : isImage ? (
          <img src={objectUrl} alt={attachment?.name || "Attachment"} className="mx-auto max-h-[70vh] object-contain" />
        ) : (
          <iframe src={objectUrl} title={attachment?.name || "Attachment"} className="h-[70vh] w-full rounded border" />
        )}
      </DialogContent>
    </Dialog>
  );
}

// Preview / Download buttons for a stored attachment (lists and view dialogs).
export function AttachmentActions({ attachment, compact }: { attachment: StoredAttachment; compact?: boolean }) {
  const [preview, setPreview] = useState<StoredAttachment | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!attachment.url) return attachment.name ? <span className="text-xs text-muted-foreground" title="Saved before files were uploaded: only the name was kept">{attachment.name} (file not stored)</span> : null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {!compact && (
        <span className="inline-flex items-center gap-1 text-xs font-medium">
          <FileText className="h-3.5 w-3.5 text-muted-foreground" />
          <span className="max-w-[220px] truncate" title={attachment.name}>{attachment.name || "Attachment"}</span>
        </span>
      )}
      {previewable(attachment.mimeType, attachment.name) && (
        <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => setPreview(attachment)}>
          <Eye className="mr-1 h-3.5 w-3.5" /> Preview
        </Button>
      )}
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-7 px-2 text-xs"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError("");
          try {
            await downloadAttachment(attachment);
          } catch (e: any) {
            setError(e.message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Download className="mr-1 h-3.5 w-3.5" />} Download
      </Button>
      {error && <span className="text-xs text-red-600">{error}</span>}
      <AttachmentPreviewDialog attachment={preview} onClose={() => setPreview(null)} />
    </span>
  );
}

// Form field: shows the stored file (with Preview / Download), lets the user
// pick a new one or remove it. `upload` is what to send as `attachment`.
export function AttachmentField({
  stored,
  upload,
  onChange,
  disabled,
  inputId,
}: {
  stored?: StoredAttachment;
  upload: AttachmentUpload;
  onChange: (next: AttachmentUpload) => void;
  disabled?: boolean;
  inputId?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const removed = upload === null;
  const showStored = upload === undefined && stored?.url;
  const pick = async (file?: File) => {
    setError("");
    if (!file) return;
    if (file.size > MAX_ATTACHMENT_BYTES) {
      setError("File must not exceed 10 MB");
      return;
    }
    setReading(true);
    try {
      onChange({ name: file.name, content: await readAsDataUrl(file) });
    } catch (e: any) {
      setError(e.message);
    } finally {
      setReading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  };
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        {showStored ? (
          <AttachmentActions attachment={stored!} />
        ) : upload ? (
          <span className="inline-flex items-center gap-1 rounded-md border bg-emerald-50 px-2 py-1 text-xs text-emerald-800">
            <Paperclip className="h-3.5 w-3.5" /> {upload.name} <span className="text-emerald-600">(uploads on save)</span>
          </span>
        ) : removed && stored?.url ? (
          <span className="text-xs text-amber-700">{stored.name} will be removed on save</span>
        ) : stored?.name && !stored?.url ? (
          <AttachmentActions attachment={stored} />
        ) : (
          <span className="text-xs text-muted-foreground">No file attached</span>
        )}
        {!disabled && (
          <>
            <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={reading} onClick={() => inputRef.current?.click()}>
              {reading ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Paperclip className="mr-1 h-3.5 w-3.5" />}
              {stored?.url || upload ? "Replace file" : "Choose file"}
            </Button>
            {(upload || (stored?.url && !removed)) && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs text-muted-foreground"
                onClick={() => onChange(upload ? undefined : null)}
                title={upload ? "Discard the chosen file" : "Remove the stored file"}
              >
                <X className="mr-1 h-3.5 w-3.5" /> {upload ? "Discard" : "Remove"}
              </Button>
            )}
            {removed && (
              <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => onChange(undefined)}>
                Undo
              </Button>
            )}
          </>
        )}
        <input
          ref={inputRef}
          id={inputId}
          type="file"
          accept={ATTACHMENT_ACCEPT}
          className="hidden"
          onChange={(event) => void pick(event.target.files?.[0])}
        />
      </div>
      {error && <p className="text-xs text-red-600">{error}</p>}
      <p className="text-[11px] text-muted-foreground">PDF, image, Excel, Word or CSV, up to 10 MB.</p>
    </div>
  );
}
