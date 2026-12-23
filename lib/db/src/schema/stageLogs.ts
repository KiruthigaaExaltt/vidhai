import {
  mongoTable,
  serial,
  integer,
  text,
  numeric,
  timestamp,
  createInsertSchema,
} from "./dsl";
import { z } from "zod/v4";
import { batchesTable } from "./batches";
import { usersTable } from "./users";
import { chambersTable } from "./chambers";

export const stageLogsTable = mongoTable("stage_logs", {
  id: serial("id").primaryKey(),
  batchId: integer("batch_id")
    .notNull()
    .references(() => batchesTable.id, { onDelete: "cascade" }),
  stage: text("stage").notNull(),
  enteredAt: timestamp("entered_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  exitedAt: timestamp("exited_at", { withTimezone: true }),
  enteredByUserId: integer("entered_by_user_id").references(
    () => usersTable.id,
  ),
  completedByUserId: integer("completed_by_user_id").references(
    () => usersTable.id,
  ),
  chamberId: integer("chamber_id").references(() => chambersTable.id),
  chamberNameSnapshot: text("chamber_name_snapshot"),
  chamberTypeSnapshot: text("chamber_type_snapshot"),
  notes: text("notes"),
  nh3Ppm: numeric("nh3_ppm", { precision: 8, scale: 4 }),
  temperatureCelsius: numeric("temperature_celsius", {
    precision: 6,
    scale: 2,
  }),
  // Recorded with the Quality Check step, alongside nh3Ppm and temperatureCelsius.
  co2Percent: numeric("co2_percent", { precision: 6, scale: 3 }),
  moisturePercent: numeric("moisture_percent", { precision: 6, scale: 2 }),
  // Optional compost analysis, also recorded with the Quality Check step.
  h2oPercent: numeric("h2o_percent", { precision: 8, scale: 4 }),
  ph: numeric("ph", { precision: 6, scale: 3 }),
  n2Percent: numeric("n2_percent", { precision: 8, scale: 4 }),
  ashPercent: numeric("ash_percent", { precision: 8, scale: 4 }),
  verificationImages: text("verification_images"), // JSON array of stored file URLs
});

export const insertStageLogSchema = createInsertSchema(stageLogsTable).omit({
  id: true,
});
export type InsertStageLog = z.infer<typeof insertStageLogSchema>;
export type StageLog = typeof stageLogsTable.$inferSelect;
