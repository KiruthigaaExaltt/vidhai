import { mongoTable, serial, integer, text, timestamp } from "./dsl";

// One row per user action (create/update/delete, workflow step, login/logout,
// export/download). `changes` holds the JSON list of rows the action changed
// with their before/after values, captured by the query layer.
export const auditLogsTable = mongoTable("audit_logs", {
  organizationId: integer("organization_id").notNull().default(1),
  id: serial("id").primaryKey(),
  userId: integer("user_id"),
  userName: text("user_name"),
  employeeId: integer("employee_id"),
  employeeName: text("employee_name"),
  employeeCode: text("employee_code"),
  moduleKey: text("module_key").notNull(),
  moduleName: text("module_name").notNull(),
  actionType: text("action_type").notNull(),
  entityType: text("entity_type"),
  entityId: integer("entity_id"),
  recordLabel: text("record_label"),
  description: text("description").notNull(),
  method: text("method"),
  path: text("path"),
  statusCode: integer("status_code"),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  changeCount: integer("change_count").notNull().default(0),
  changes: text("changes").notNull().default("[]"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
