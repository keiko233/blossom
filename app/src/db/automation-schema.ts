import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { user } from "./auth-schema";
import { server } from "./proxy-schema";
import type { JsonValue } from "@/orpc/proxy/schema";

export const AUTOMATION_PLAYBOOK_SOURCES = ["builtin", "custom"] as const;
export type AutomationPlaybookSource =
  (typeof AUTOMATION_PLAYBOOK_SOURCES)[number];

export const AUTOMATION_JOB_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type AutomationJobStatus = (typeof AUTOMATION_JOB_STATUSES)[number];

export const AUTOMATION_JOB_HOST_STATUSES = [
  "pending",
  "running",
  "ok",
  "changed",
  "failed",
  "unreachable",
  "skipped",
] as const;
export type AutomationJobHostStatus =
  (typeof AUTOMATION_JOB_HOST_STATUSES)[number];

export const automationPlaybook = pgTable(
  "automation_playbook",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    source: text("source")
      .$type<AutomationPlaybookSource>()
      .notNull()
      .default("custom"),
    /** Relative playbook path inside worker/playbooks/ for builtin playbooks. */
    playbookFile: text("playbook_file"),
    /** Inline YAML content for custom playbooks. */
    yamlContent: text("yaml_content"),
    /** JSON Schema / UI form descriptor for extra_vars. */
    varsSchemaJson: jsonb("vars_schema_json")
      .$type<Record<string, JsonValue>>()
      .notNull()
      .default({}),
    requiresStepUp: boolean("requires_step_up").notNull().default(true),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [uniqueIndex("automation_playbook_slug_idx").on(table.slug)],
);

export const automationJob = pgTable(
  "automation_job",
  {
    id: text("id").primaryKey(),
    playbookId: text("playbook_id").references(() => automationPlaybook.id, {
      onDelete: "set null",
    }),
    playbookSlug: text("playbook_slug").notNull(),
    status: text("status")
      .$type<AutomationJobStatus>()
      .notNull()
      .default("queued"),
    targetGroupIds: jsonb("target_group_ids")
      .$type<string[]>()
      .notNull()
      .default([]),
    targetServerIds: jsonb("target_server_ids")
      .$type<string[]>()
      .notNull()
      .default([]),
    extraVarsJson: jsonb("extra_vars_json")
      .$type<Record<string, JsonValue>>()
      .notNull()
      .default({}),
    checkMode: boolean("check_mode").notNull().default(false),
    triggeredByUserId: text("triggered_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    pgBossJobId: text("pg_boss_job_id"),
    summaryMessage: text("summary_message"),
    startedAt: timestamp("started_at"),
    finishedAt: timestamp("finished_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("automation_job_status_idx").on(table.status),
    index("automation_job_created_at_idx").on(table.createdAt),
  ],
);

export const automationJobHost = pgTable(
  "automation_job_host",
  {
    id: text("id").primaryKey(),
    jobId: text("job_id")
      .notNull()
      .references(() => automationJob.id, { onDelete: "cascade" }),
    serverId: text("server_id")
      .notNull()
      .references(() => server.id, { onDelete: "cascade" }),
    hostLabel: text("host_label").notNull(),
    status: text("status")
      .$type<AutomationJobHostStatus>()
      .notNull()
      .default("pending"),
    okCount: integer("ok_count").notNull().default(0),
    changedCount: integer("changed_count").notNull().default(0),
    failedCount: integer("failed_count").notNull().default(0),
    unreachableCount: integer("unreachable_count").notNull().default(0),
    lastTaskName: text("last_task_name"),
    lastError: text("last_error"),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("automation_job_host_job_server_idx").on(
      table.jobId,
      table.serverId,
    ),
    index("automation_job_host_job_id_idx").on(table.jobId),
  ],
);

export const automationJobEvent = pgTable(
  "automation_job_event",
  {
    id: serial("id").primaryKey(),
    jobId: text("job_id")
      .notNull()
      .references(() => automationJob.id, { onDelete: "cascade" }),
    serverId: text("server_id"),
    seq: integer("seq").notNull(),
    eventType: text("event_type").notNull(),
    taskName: text("task_name"),
    stdout: text("stdout").notNull().default(""),
    payloadJson: jsonb("payload_json").$type<Record<string, JsonValue>>(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("automation_job_event_job_seq_idx").on(table.jobId, table.seq),
    index("automation_job_event_created_at_idx").on(table.createdAt),
  ],
);

export const automationSchedule = pgTable(
  "automation_schedule",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    playbookSlug: text("playbook_slug").notNull(),
    cronExpression: text("cron_expression").notNull(),
    targetGroupIds: jsonb("target_group_ids")
      .$type<string[]>()
      .notNull()
      .default([]),
    targetServerIds: jsonb("target_server_ids")
      .$type<string[]>()
      .notNull()
      .default([]),
    extraVarsJson: jsonb("extra_vars_json")
      .$type<Record<string, JsonValue>>()
      .notNull()
      .default({}),
    enabled: boolean("enabled").notNull().default(true),
    lastRunAt: timestamp("last_run_at"),
    createdByUserId: text("created_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index("automation_schedule_enabled_idx").on(table.enabled)],
);

export type AutomationPlaybook = typeof automationPlaybook.$inferSelect;
export type AutomationJob = typeof automationJob.$inferSelect;
export type AutomationJobHost = typeof automationJobHost.$inferSelect;
export type AutomationJobEvent = typeof automationJobEvent.$inferSelect;
export type AutomationSchedule = typeof automationSchedule.$inferSelect;
