import { Router } from "express";
import { auditLogsTable, modelFor } from "@workspace/db";
import { organizationId, requirePermission } from "../lib/access";
import { AUDIT_ACTION_TYPES } from "../lib/auditTrail";

// Read-only Audit Log API. Super admins always pass (their permission set is
// "*"); everyone else needs settings.audit_logs.view.
const router = Router();
router.use(requirePermission("settings.audit_logs.view"));

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const validDate = (value: unknown) => {
  if (!value) return null;
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
};

router.get("/", async (req, res) => {
  const org = organizationId(req);
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(200, Math.max(10, Number(req.query.limit) || 50));
  const filter: Record<string, any> = { organizationId: org };
  // `from`/`to` are ISO instants: the client sends its local day boundaries.
  const from = validDate(req.query.from),
    to = validDate(req.query.to);
  if (from || to)
    filter.createdAt = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  const modules = String(req.query.module || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (modules.length) filter.moduleKey = { $in: modules };
  const action = String(req.query.action || "").trim();
  if (action) filter.actionType = action;
  const userId = Number(req.query.userId || 0);
  if (userId) filter.userId = userId;
  const search = String(req.query.search || "").trim().slice(0, 100);
  if (search) {
    const pattern = { $regex: escapeRegex(search), $options: "i" };
    filter.$or = [
      { description: pattern },
      { employeeCode: pattern },
      { employeeName: pattern },
      { userName: pattern },
      { recordLabel: pattern },
    ];
  }
  const Model = modelFor(auditLogsTable);
  const [total, rows] = await Promise.all([
    Model.countDocuments(filter),
    Model.find(filter)
      .sort({ createdAt: -1, id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
  ]);
  const items = rows.map(({ _id, __v, changes, ...row }: any) => {
    let parsed: unknown[] = [];
    try {
      parsed = JSON.parse(changes || "[]");
    } catch {
      parsed = [];
    }
    return { ...row, changes: parsed };
  });
  return res.json({ items, total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) });
});

router.get("/filters", async (req, res) => {
  const org = organizationId(req);
  const Model = modelFor(auditLogsTable);
  const modules = await Model.aggregate([
    { $match: { organizationId: org } },
    { $group: { _id: "$moduleKey", name: { $last: "$moduleName" } } },
    { $sort: { name: 1 } },
  ]);
  const users = await Model.aggregate([
    { $match: { organizationId: org, userId: { $ne: null } } },
    {
      $group: {
        _id: "$userId",
        userName: { $last: "$userName" },
        employeeName: { $last: "$employeeName" },
        employeeCode: { $last: "$employeeCode" },
      },
    },
    { $sort: { userName: 1 } },
  ]);
  return res.json({
    modules: modules.map((m: any) => ({ key: m._id, name: m.name })),
    users: users.map((u: any) => ({
      id: u._id,
      name: u.employeeName || u.userName,
      employeeCode: u.employeeCode,
    })),
    actions: AUDIT_ACTION_TYPES,
  });
});

export default router;
