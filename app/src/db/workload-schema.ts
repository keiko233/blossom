import type {
  WorkloadEngine,
  WorkloadReconciler,
  WorkloadReconcileState,
  WorkloadRuntimeState,
} from "@blossom/domain/host-workloads";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";

import type { JsonValue } from "@/orpc/proxy/schema";

import { automationJob } from "./automation-schema";
import { server } from "./proxy-schema";

/**
 * Pluggable runtime / workload instance bound to a physical or virtual host
 * (`server.id`). Decouples host operations from individual network engines
 * (`sing-box`, `gost-v3`, and future extension engines) while tracking desired
 * vs. applied config hashes and systemd/agent convergence state.
 */
export const hostWorkload = pgTable(
  "host_workload",
  {
    id: text("id").primaryKey(),
    serverId: text("server_id")
      .notNull()
      .references(() => server.id, { onDelete: "cascade" }),
    engine: text("engine").$type<WorkloadEngine>().notNull(),
    instanceKey: text("instance_key").default("default").notNull(),
    reconciler: text("reconciler").$type<WorkloadReconciler>().notNull(),
    enabled: boolean("enabled").default(true).notNull(),
    desiredVersion: text("desired_version"),
    installedVersion: text("installed_version"),
    desiredConfigHash: text("desired_config_hash"),
    appliedConfigHash: text("applied_config_hash"),
    runtimeState: text("runtime_state")
      .$type<WorkloadRuntimeState>()
      .default("unknown")
      .notNull(),
    reconcileState: text("reconcile_state")
      .$type<WorkloadReconcileState>()
      .default("pending")
      .notNull(),
    systemdUnit: text("systemd_unit").notNull(),
    configPath: text("config_path").notNull(),
    lastReconciledAt: timestamp("last_reconciled_at"),
    lastJobId: text("last_job_id").references(() => automationJob.id, {
      onDelete: "set null",
    }),
    lastError: text("last_error"),
    metadataJson: jsonb("metadata_json")
      .$type<Record<string, JsonValue>>()
      .default({})
      .notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    unique("host_workload_server_engine_instance_unique").on(
      table.serverId,
      table.engine,
      table.instanceKey,
    ),
    index("host_workload_server_idx").on(table.serverId),
    index("host_workload_engine_idx").on(table.engine),
    check(
      "host_workload_reconciler",
      sql`${table.reconciler} IN ('server-agent', 'ansible-systemd', 'ssh-systemd')`,
    ),
    check(
      "host_workload_runtime_state",
      sql`${table.runtimeState} IN ('unknown', 'installing', 'starting', 'running', 'stopped', 'degraded', 'failed', 'crash_loop')`,
    ),
    check(
      "host_workload_reconcile_state",
      sql`${table.reconcileState} IN ('synced', 'pending', 'applying', 'failed')`,
    ),
  ],
);

export type HostWorkload = typeof hostWorkload.$inferSelect;
export type NewHostWorkload = typeof hostWorkload.$inferInsert;
