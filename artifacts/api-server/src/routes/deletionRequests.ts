// Delete-with-approval for posted documents.
//
//  GET  /deletion-requests/preview?type=&id=   what deleting it would do, and what blocks it
//  POST /deletion-requests                     request it (delete permission); the user retypes
//                                              the document number and gives a reason. A super
//                                              admin's request executes at once.
//  GET  /deletion-requests?status=             requests the user may see
//  POST /deletion-requests/:id/approve         "Delete Approve" permission (the requester too,
//                                              if they hold it): executes the reversal
//  POST /deletion-requests/:id/reject          "Delete Approve" permission, remarks required
//
// Every step writes a descriptive audit log entry.
import { Router, type Request, type Response } from "express";
import { db, deletionRequestsTable, eq, and, desc, usersTable } from "@workspace/db";
import { effectivePermissions, getAuthUser, organizationId } from "../lib/access";
import { executeReversal, reversalHandlers } from "../lib/documentReversals";
import { permissionCatalog } from "../lib/permissionCatalog";

const router = Router();
const today = () => {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};
const sameNumber = (left: unknown, right: unknown) =>
  String(left ?? "").trim().toLowerCase() === String(right ?? "").trim().toLowerCase();

async function actor(req: Request) {
  const user = await getAuthUser(req);
  if (!user) return null;
  (req as any).authUser = user;
  const permissions = await effectivePermissions(user);
  const has = (key: string) => permissions.includes("*") || permissions.includes(key);
  return { user, permissions, has, isSuperAdmin: permissions.includes("*"), org: organizationId(req) };
}

function audit(req: Request, res: Response, scope: string, action: string, description: string) {
  (req as any).auditScope = scope;
  res.locals.auditAction = action;
  res.locals.auditDescription = description;
}

async function loadDocument(org: number, type: string, id: number) {
  const handler = reversalHandlers[type];
  if (!handler) return { error: "Unknown document type", status: 400 } as const;
  const doc = await handler.load(db, org, id);
  if (!doc) return { error: `${handler.label} not found`, status: 404 } as const;
  return { handler, doc, scope: handler.scope(doc) } as const;
}

router.get("/types", (_req, res) => {
  res.json(Object.entries(reversalHandlers).map(([type, handler]) => ({ type, label: handler.label, moduleName: handler.moduleName })));
});

router.get("/preview", async (req, res) => {
  const who = await actor(req);
  if (!who) return res.status(401).json({ error: "Authentication required" });
  const type = String(req.query.type || "");
  const id = Number(req.query.id);
  const found = await loadDocument(who.org, type, id);
  if (!("handler" in found) || !found.handler) return res.status(Number((found as any).status) || 400).json({ error: (found as any).error });
  if (!who.has(`${found.scope}.delete`) && !who.has(`${found.scope}.delete_approve`))
    return res.status(403).json({ error: "Access denied", permission: `${found.scope}.delete` });
  try {
    const preview = await found.handler.preview(db, who.org, found.doc);
    const pending = (await db.select().from(deletionRequestsTable).where(eq(deletionRequestsTable.organizationId, who.org)))
      .find((row: any) => row.documentType === type && Number(row.documentId) === id && row.status === "Pending Approval");
    return res.json({
      documentType: type, documentId: id, label: found.handler.label, moduleName: found.handler.moduleName, scope: found.scope,
      ...preview,
      executesImmediately: who.isSuperAdmin,
      pendingRequest: pending || null,
    });
  } catch (error: any) {
    return res.status(error?.status || 500).json({ error: error?.message || "Unable to check the document" });
  }
});

async function runDeletion(request: any, ctx: { org: number; userId: number; reason: string }) {
  try {
    const result = await executeReversal(request.documentType, Number(request.documentId), { ...ctx, date: today() });
    const [updated] = await db.update(deletionRequestsTable).set({
      status: "Completed", reviewedByUserId: ctx.userId, reviewedAt: new Date(),
      result: { description: result.description, reversalJournalIds: result.reversalJournalIds, details: result.details },
      error: "",
    }).where(eq(deletionRequestsTable.id, request.id)).returning();
    return { ok: true as const, request: updated, result };
  } catch (error: any) {
    return { ok: false as const, status: Number(error?.status) || 500, error: error?.message || "Deletion failed", blockers: error?.blockers || [] };
  }
}

router.post("/", async (req, res) => {
  const who = await actor(req);
  if (!who) return res.status(401).json({ error: "Authentication required" });
  const type = String(req.body?.documentType || "");
  const id = Number(req.body?.documentId);
  const reason = String(req.body?.reason || "").trim();
  const found = await loadDocument(who.org, type, id);
  if (!("handler" in found) || !found.handler) return res.status(Number((found as any).status) || 400).json({ error: (found as any).error });
  if (!who.has(`${found.scope}.delete`)) return res.status(403).json({ error: "Access denied", permission: `${found.scope}.delete` });
  if (!reason) return res.status(400).json({ error: "Give a reason for the deletion" });
  const preview = await found.handler.preview(db, who.org, found.doc);
  if (!sameNumber(req.body?.confirmation, preview.documentNumber))
    return res.status(400).json({ error: `Type the document number ${preview.documentNumber} exactly to confirm` });
  if (preview.blockers.length) return res.status(409).json({ error: "This document cannot be deleted yet", blockers: preview.blockers });
  const existing = (await db.select().from(deletionRequestsTable).where(eq(deletionRequestsTable.organizationId, who.org)))
    .find((row: any) => row.documentType === type && Number(row.documentId) === id && row.status === "Pending Approval");
  if (existing) return res.status(409).json({ error: `A deletion request for ${preview.documentNumber} is already waiting for approval` });
  const userId = Number(who.user.id);
  const [request] = await db.insert(deletionRequestsTable).values({
    organizationId: who.org, documentType: type, documentId: id, documentNumber: preview.documentNumber,
    permissionScope: found.scope, moduleName: found.handler.moduleName, summary: preview.summary, reason,
    status: "Pending Approval", requestedByUserId: userId, requestedAt: new Date(),
    result: { effects: preview.effects },
  }).returning();
  if (!who.isSuperAdmin) {
    audit(req, res, found.scope, "delete_request",
      `requested deletion of ${found.handler.label} ${preview.documentNumber} (${preview.summary}). Reason: ${reason}. Awaiting Delete Approve.`);
    return res.status(201).json(request);
  }
  // Super admin overrides the approval step.
  const outcome = await runDeletion(request, { org: who.org, userId, reason });
  if (!outcome.ok) {
    await db.delete(deletionRequestsTable).where(eq(deletionRequestsTable.id, request.id));
    return res.status(outcome.status).json({ error: outcome.error, blockers: outcome.blockers });
  }
  audit(req, res, found.scope, "delete",
    `deleted ${outcome.result.description} as super admin (approval overridden). Reason: ${reason}. ${outcome.result.details.join("; ")}`);
  return res.status(201).json(outcome.request);
});

router.get("/", async (req, res) => {
  const who = await actor(req);
  if (!who) return res.status(401).json({ error: "Authentication required" });
  const status = String(req.query.status || "");
  const [rows, users] = await Promise.all([
    db.select().from(deletionRequestsTable).where(eq(deletionRequestsTable.organizationId, who.org)).orderBy(desc(deletionRequestsTable.requestedAt)),
    db.select().from(usersTable),
  ]);
  const names = new Map((users as any[]).map((user) => [Number(user.id), user.displayName || user.username || `User ${user.id}`]));
  const userId = Number(who.user.id);
  const visible = (rows as any[])
    .filter((row) => !status || row.status === status)
    .filter((row) => who.isSuperAdmin || Number(row.requestedByUserId) === userId
      || who.has(`${row.permissionScope}.delete_approve`) || who.has(`${row.permissionScope}.delete`))
    .map((row) => {
      const pending = row.status === "Pending Approval";
      const hasApprove = who.has(`${row.permissionScope}.delete_approve`);
      const scopeName = permissionCatalog.find((entry) => entry.key === row.permissionScope)?.module || row.permissionScope;
      return {
        ...row,
        label: reversalHandlers[row.documentType]?.label || row.documentType,
        requestedByName: names.get(Number(row.requestedByUserId)) || "",
        reviewedByName: names.get(Number(row.reviewedByUserId)) || "",
        canApprove: pending && hasApprove,
        // Why the Approve/Reject buttons are missing, shown on the request.
        approveBlockedReason: !pending ? ""
          : !hasApprove ? `Approving needs Delete Approve on ${scopeName}.`
          : "",
      };
    });
  return res.json(visible);
});

async function reviewable(req: Request, res: Response) {
  const who = await actor(req);
  if (!who) { res.status(401).json({ error: "Authentication required" }); return null; }
  const [request] = await db.select().from(deletionRequestsTable)
    .where(and(eq(deletionRequestsTable.organizationId, who.org), eq(deletionRequestsTable.id, Number(req.params.id)))).limit(1);
  if (!request) { res.status(404).json({ error: "Deletion request not found" }); return null; }
  if (!who.has(`${request.permissionScope}.delete_approve`)) {
    res.status(403).json({ error: "Access denied", permission: `${request.permissionScope}.delete_approve` });
    return null;
  }
  if (request.status !== "Pending Approval") { res.status(409).json({ error: `This request is already ${request.status}` }); return null; }
  return { who, request };
}

router.post("/:id/approve", async (req, res) => {
  const context = await reviewable(req, res);
  if (!context) return;
  const { who, request } = context;
  const remarks = String(req.body?.remarks || "").trim();
  const label = reversalHandlers[request.documentType]?.label || request.documentType;
  const outcome = await runDeletion(request, { org: who.org, userId: Number(who.user.id), reason: request.reason });
  if (!outcome.ok) {
    // Something changed since the request (for example a payment was
    // recorded): keep the request pending so it can be retried or rejected.
    return res.status(outcome.status).json({ error: outcome.error, blockers: outcome.blockers });
  }
  await db.update(deletionRequestsTable).set({ reviewRemarks: remarks }).where(eq(deletionRequestsTable.id, request.id));
  audit(req, res, request.permissionScope, "delete_approve",
    `approved deletion of ${label} ${request.documentNumber} and deleted ${outcome.result.description}. Requested reason: ${request.reason}.${remarks ? ` Remarks: ${remarks}.` : ""} ${outcome.result.details.join("; ")}`);
  return res.json({ ...outcome.request, reviewRemarks: remarks });
});

router.post("/:id/reject", async (req, res) => {
  const context = await reviewable(req, res);
  if (!context) return;
  const { who, request } = context;
  const remarks = String(req.body?.remarks || "").trim();
  if (!remarks) return res.status(400).json({ error: "Rejection remarks are required" });
  const [updated] = await db.update(deletionRequestsTable).set({
    status: "Rejected", reviewedByUserId: Number(who.user.id), reviewedAt: new Date(), reviewRemarks: remarks,
  }).where(eq(deletionRequestsTable.id, request.id)).returning();
  const label = reversalHandlers[request.documentType]?.label || request.documentType;
  audit(req, res, request.permissionScope, "reject",
    `rejected the deletion request for ${label} ${request.documentNumber}. Remarks: ${remarks}`);
  return res.json(updated);
});

export default router;
