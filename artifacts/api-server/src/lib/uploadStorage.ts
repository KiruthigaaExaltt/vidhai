import { RequestError } from "./requestError";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { access, mkdir, unlink, writeFile } from "node:fs/promises";

const DEFAULT_UPLOAD_ROOT = "./uploads";
export function getUploadRoot(): string {
  const supplied = String(process.env.UPLOAD_ROOT || "").trim();
  if (process.env.NODE_ENV === "production" && !supplied)
    throw new Error("UPLOAD_ROOT is required when NODE_ENV=production");
  const configured = supplied || DEFAULT_UPLOAD_ROOT;
  if (!configured) throw new Error("UPLOAD_ROOT must not be empty");
  return path.normalize(
    path.isAbsolute(configured)
      ? configured
      : path.resolve(process.cwd(), configured),
  );
}
const safeSegment = (segment: string) => {
  const value = String(segment).trim();
  if (
    !value ||
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("\\") ||
    path.isAbsolute(value)
  )
    throw new Error(`Invalid upload path segment: ${segment}`);
  return value;
};
export function resolveUploadPath(...segments: string[]): string {
  const root = getUploadRoot();
  const target = path.resolve(root, ...segments.map(safeSegment));
  if (target !== root && !target.startsWith(`${root}${path.sep}`))
    throw new Error("Upload path escapes UPLOAD_ROOT");
  return target;
}
// ── Folder layout ───────────────────────────────────────────────────────────
// Every upload is stored at UPLOAD_ROOT/<module>/<submodule>/<file>:
//   accounts/<source type>            Bank & Cash documents
//   crew/{employee-photos,attendance/punch-in,attendance/punch-out,claims}
//   inventory/{materials,assets}
//   procurement/{purchase-requests,purchase-orders,goods-receipts,
//                purchase-invoices,purchase-returns,vendor-payments}
//   production/{annur,coimbatore,lab,ooty,legacy}/stage-verification
//   settings/{user-avatars,company-profile/<logo|watermark|payment-qr>}
// Files are named <time>-<uuid>.<ext>, so folders need no organization level;
// the routes that serve them check access against the owning record.
//
// Older releases used the folders below. Reads fall back to them, and
// `pnpm --filter @workspace/scripts run uploads:move` moves the files across.
// ":org" stands for an organization id folder, ":name" for any folder name.
export const LEGACY_UPLOAD_MOVES: { from: string[]; to: string[] }[] = [
  { from: ["accounts", ":org", ":name"], to: ["accounts", ":name"] },
  { from: ["company-profile", ":org", ":name"], to: ["settings", "company-profile", ":name"] },
  { from: ["users", "avatars"], to: ["settings", "user-avatars"] },
  { from: ["crew", "employees"], to: ["crew", "employee-photos"] },
];

// The first of the candidate paths that exists, else the first (new) one.
export async function firstExistingPath(candidates: string[]): Promise<string> {
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // try the next location
    }
  }
  return candidates[0];
}

export const crewUploadFolder = {
  employees: ["crew", "employee-photos"],
  attendance: ["crew", "attendance"],
  "attendance-punch-in": ["crew", "attendance", "punch-in"],
  "attendance-punch-out": ["crew", "attendance", "punch-out"],
  claims: ["crew", "claims"],
} as const;
export type CrewUploadFolder = keyof typeof crewUploadFolder;
export function resolveCrewUploadPath(
  folder: CrewUploadFolder,
  fileName?: string,
): string {
  return resolveUploadPath(
    ...crewUploadFolder[folder],
    ...(fileName ? [path.basename(fileName)] : []),
  );
}

export const storedUploadFolder = {
  avatars: ["settings", "user-avatars"],
  "ooty-verification": ["production", "ooty", "stage-verification"],
  "coimbatore-verification": ["production", "coimbatore", "stage-verification"],
  "lab-verification": ["production", "lab", "stage-verification"],
  "legacy-production-verification": [
    "production",
    "legacy",
    "stage-verification",
  ],
  "material-images": ["inventory", "materials"],
  "asset-images": ["inventory", "assets"],
} as const;
export type StoredUploadArea = keyof typeof storedUploadFolder;

// Where files of an area were kept before the current layout.
const storedUploadLegacy: Partial<Record<StoredUploadArea, string[]>> = {
  avatars: ["users", "avatars"],
};
export async function findStoredUpload(area: StoredUploadArea, fileName: string): Promise<string> {
  const legacy = storedUploadLegacy[area];
  return firstExistingPath([
    resolveStoredUploadPath(area, fileName),
    ...(legacy ? [resolveUploadPath(...legacy, path.basename(fileName))] : []),
  ]);
}

export function resolveStoredUploadPath(
  area: StoredUploadArea,
  fileName?: string,
): string {
  return resolveUploadPath(
    ...storedUploadFolder[area],
    ...(fileName ? [path.basename(fileName)] : []),
  );
}

export async function saveImageDataUrl(
  value: unknown,
  area: StoredUploadArea,
  maxBytes = 5 * 1024 * 1024,
): Promise<string> {
  if (typeof value !== "string") throw new RequestError("Uploaded image is invalid");
  if (value.startsWith(`/api/stored-files/${area}/`)) return value;
  const match = value.match(
    /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\r\n]+)$/s,
  );
  if (!match) throw new RequestError("Image must be JPG, PNG or WEBP");
  const buffer = Buffer.from(match[2].replace(/\s/g, ""), "base64");
  if (!buffer.length) throw new RequestError("Uploaded image data is malformed");
  if (buffer.length > maxBytes)
    throw new RequestError(
      `Uploaded image must not exceed ${Math.floor(maxBytes / 1024 / 1024)} MB`,
    );
  const extension =
    match[1] === "png" ? "png" : match[1] === "webp" ? "webp" : "jpg";
  const directory = resolveStoredUploadPath(area);
  await mkdir(directory, { recursive: true });
  const fileName = `${Date.now()}-${randomUUID()}.${extension}`;
  await writeFile(path.join(directory, fileName), buffer);
  return `/api/stored-files/${area}/${fileName}`;
}

export async function deleteStoredUpload(value: unknown): Promise<void> {
  if (typeof value !== "string") return;
  const match = value.match(/^\/api\/stored-files\/([^/]+)\/([^/]+)$/);
  if (!match || !(match[1] in storedUploadFolder)) return;
  await unlink(
    await findStoredUpload(match[1] as StoredUploadArea, match[2]),
  ).catch((error: any) => {
    if (error?.code !== "ENOENT") throw error;
  });
}

// ── Documents (procurement attachments) ─────────────────────────────────────
export const procurementUploadFolder = {
  "purchase-requests": ["procurement", "purchase-requests"],
  "purchase-orders": ["procurement", "purchase-orders"],
  "goods-receipts": ["procurement", "goods-receipts"],
  "purchase-invoices": ["procurement", "purchase-invoices"],
  "purchase-returns": ["procurement", "purchase-returns"],
  "vendor-payments": ["procurement", "vendor-payments"],
} as const;
export type ProcurementUploadArea = keyof typeof procurementUploadFolder;

const DOCUMENT_TYPES: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "text/csv": "csv",
};
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

export function resolveProcurementUploadPath(area: ProcurementUploadArea, fileName?: string): string {
  return resolveUploadPath(...procurementUploadFolder[area], ...(fileName ? [path.basename(fileName)] : []));
}

export type SavedDocument = { url: string; name: string; mimeType: string; size: number };

// Saves a document sent as a data URL ({ name, content }) under
// procurement/<area>/ and returns its served URL. PDF, images, Excel, Word
// and CSV up to 10 MB.
export async function saveProcurementDocument(
  value: { name?: unknown; content?: unknown },
  area: ProcurementUploadArea,
): Promise<SavedDocument> {
  const content = String(value?.content ?? "");
  const match = content.match(/^data:([\w/+.-]+);base64,([A-Za-z0-9+/=\r\n]+)$/s);
  if (!match) throw new RequestError("Attachment is not a valid file");
  const mimeType = match[1].toLowerCase();
  const extension = DOCUMENT_TYPES[mimeType];
  if (!extension) throw new RequestError("Attachment must be a PDF, image, Excel, Word or CSV file");
  const buffer = Buffer.from(match[2].replace(/\s/g, ""), "base64");
  if (!buffer.length) throw new RequestError("Attachment is empty");
  if (buffer.length > MAX_DOCUMENT_BYTES) throw new RequestError("Attachment must not exceed 10 MB");
  const directory = resolveProcurementUploadPath(area);
  await mkdir(directory, { recursive: true });
  const fileName = `${Date.now()}-${randomUUID()}.${extension}`;
  await writeFile(path.join(directory, fileName), buffer);
  const name = path.basename(String(value?.name || `attachment.${extension}`)).slice(0, 200);
  return { url: `/api/flex/attachments/${area}/${fileName}`, name, mimeType, size: buffer.length };
}

export async function deleteProcurementDocument(url: unknown): Promise<void> {
  const match = String(url ?? "").match(/^\/api\/flex\/attachments\/([^/]+)\/([^/]+)$/);
  if (!match || !(match[1] in procurementUploadFolder)) return;
  await unlink(resolveProcurementUploadPath(match[1] as ProcurementUploadArea, match[2])).catch((error: any) => {
    if (error?.code !== "ENOENT") throw error;
  });
}
