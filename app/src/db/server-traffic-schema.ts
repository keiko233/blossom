import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";

import { server } from "./proxy-schema.ts";

// The literal unions below mirror `@blossom/domain/server-traffic`. They are
// redeclared here because the db layer must not import the domain package.
type ServerTrafficBillingMode =
  | "bidirectional"
  | "outbound"
  | "inbound"
  | "max_direction";
type ServerTrafficInterfaceMode = "auto" | "explicit";
type ServerTrafficResetPeriod = "monthly" | "weekly" | "fixed_days" | "none";
type ServerTrafficExhaustedAction = "suspend" | "notify_only";
type ServerTrafficSuspendReason = "quota_exhausted" | "manual";
type ServerTrafficCycleCloseReason = "rollover" | "manual_reset";

/** One interface snapshot taken when the server interface mode is `auto`. */
export type ServerTrafficObservedInterface = {
  name: string;
  rxBytes: number;
  txBytes: number;
  isDefaultPhysical: boolean;
};

/**
 * Per-server traffic quota: one row per server, keyed by `serverId`. Period
 * counters are reset in place when a period rolls over; archived periods move
 * to `serverTrafficCycle`. A null `currentPeriodEnd` is only valid for the
 * `none` reset period, which never rolls over automatically.
 */
export const serverTrafficQuota = pgTable(
  "server_traffic_quota",
  {
    serverId: text("server_id")
      .primaryKey()
      .references(() => server.id, { onDelete: "cascade" }),
    quotaBytes: bigint("quota_bytes", { mode: "number" }).notNull(),
    billingMode: text("billing_mode")
      .$type<ServerTrafficBillingMode>()
      .default("bidirectional")
      .notNull(),
    multiplier: doublePrecision("multiplier").default(1).notNull(),
    interfaceMode: text("interface_mode")
      .$type<ServerTrafficInterfaceMode>()
      .default("auto")
      .notNull(),
    monitoredInterfaces: jsonb("monitored_interfaces")
      .$type<string[]>()
      .default([])
      .notNull(),
    observedInterfaces: jsonb("observed_interfaces")
      .$type<ServerTrafficObservedInterface[]>()
      .default([])
      .notNull(),
    resetPeriod: text("reset_period")
      .$type<ServerTrafficResetPeriod>()
      .default("monthly")
      .notNull(),
    resetDay: integer("reset_day").default(1).notNull(),
    resetTimezone: text("reset_timezone").default("UTC").notNull(),
    currentPeriodStart: timestamp("current_period_start").notNull(),
    currentPeriodEnd: timestamp("current_period_end"),
    periodRxBytes: bigint("period_rx_bytes", { mode: "number" })
      .default(0)
      .notNull(),
    periodTxBytes: bigint("period_tx_bytes", { mode: "number" })
      .default(0)
      .notNull(),
    // Signed delta applied to the billed total for this period.
    adjustmentBytes: bigint("adjustment_bytes", { mode: "number" })
      .default(0)
      .notNull(),
    exhaustedAction: text("exhausted_action")
      .$type<ServerTrafficExhaustedAction>()
      .default("suspend")
      .notNull(),
    autoResumeOnReset: boolean("auto_resume_on_reset").default(true).notNull(),
    suspendedAt: timestamp("suspended_at"),
    suspendReason: text("suspend_reason").$type<ServerTrafficSuspendReason>(),
    bypassUntilPeriodEnd: boolean("bypass_until_period_end")
      .default(false)
      .notNull(),
    warningThresholds: jsonb("warning_thresholds")
      .$type<number[]>()
      .default([80, 95])
      .notNull(),
    lastAlertThreshold: integer("last_alert_threshold"),
    lastReportedAt: timestamp("last_reported_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    // Serves the maintenance sweep that finds due period rollovers.
    index("server_traffic_quota_current_period_end_idx").on(
      table.currentPeriodEnd,
    ),
    index("server_traffic_quota_suspended_at_idx").on(table.suspendedAt),
    check(
      "server_traffic_quota_quota_bytes_check",
      sql`${table.quotaBytes} > 0`,
    ),
    check(
      "server_traffic_quota_billing_mode_check",
      sql`${table.billingMode} in ('bidirectional', 'outbound', 'inbound', 'max_direction')`,
    ),
    check(
      "server_traffic_quota_multiplier_check",
      sql`${table.multiplier} > 0`,
    ),
    check(
      "server_traffic_quota_interface_mode_check",
      sql`${table.interfaceMode} in ('auto', 'explicit')`,
    ),
    check(
      "server_traffic_quota_reset_period_check",
      sql`${table.resetPeriod} in ('monthly', 'weekly', 'fixed_days', 'none')`,
    ),
    check(
      "server_traffic_quota_reset_day_check",
      sql`${table.resetDay} between 1 and 366`,
    ),
    check(
      "server_traffic_quota_period_end_check",
      sql`(${table.resetPeriod} = 'none') = (${table.currentPeriodEnd} is null)`,
    ),
    check(
      "server_traffic_quota_period_rx_bytes_check",
      sql`${table.periodRxBytes} >= 0`,
    ),
    check(
      "server_traffic_quota_period_tx_bytes_check",
      sql`${table.periodTxBytes} >= 0`,
    ),
    check(
      "server_traffic_quota_exhausted_action_check",
      sql`${table.exhaustedAction} in ('suspend', 'notify_only')`,
    ),
    check(
      "server_traffic_quota_suspend_reason_check",
      sql`${table.suspendReason} is null or ${table.suspendReason} in ('quota_exhausted', 'manual')`,
    ),
    check(
      "server_traffic_quota_suspend_pair_check",
      sql`(${table.suspendedAt} is null) = (${table.suspendReason} is null)`,
    ),
  ],
);

/**
 * One archived quota period. `billedBytes` is the effective billed total
 * including `adjustmentBytes` and is never negative; the raw counters are kept
 * so history stays auditable after the live quota row resets.
 */
export const serverTrafficCycle = pgTable(
  "server_traffic_cycle",
  {
    id: text("id").primaryKey(),
    serverId: text("server_id")
      .notNull()
      .references(() => server.id, { onDelete: "cascade" }),
    periodStart: timestamp("period_start").notNull(),
    periodEnd: timestamp("period_end"),
    rxBytes: bigint("rx_bytes", { mode: "number" }).notNull(),
    txBytes: bigint("tx_bytes", { mode: "number" }).notNull(),
    adjustmentBytes: bigint("adjustment_bytes", { mode: "number" }).notNull(),
    billedBytes: bigint("billed_bytes", { mode: "number" }).notNull(),
    quotaBytes: bigint("quota_bytes", { mode: "number" }).notNull(),
    billingMode: text("billing_mode")
      .$type<ServerTrafficBillingMode>()
      .notNull(),
    multiplier: doublePrecision("multiplier").notNull(),
    exhausted: boolean("exhausted").notNull(),
    closeReason: text("close_reason")
      .$type<ServerTrafficCycleCloseReason>()
      .notNull(),
    archivedAt: timestamp("archived_at").defaultNow().notNull(),
  },
  (table) => [
    unique("server_traffic_cycle_server_period_unique").on(
      table.serverId,
      table.periodStart,
    ),
    index("server_traffic_cycle_server_period_idx").on(
      table.serverId,
      table.periodStart,
    ),
    check(
      "server_traffic_cycle_billed_bytes_check",
      sql`${table.billedBytes} >= 0`,
    ),
    check(
      "server_traffic_cycle_close_reason_check",
      sql`${table.closeReason} in ('rollover', 'manual_reset')`,
    ),
  ],
);

/**
 * Idempotency ledger for host traffic reports. `(serverId, reportId)` is the
 * identity because report ids are owned by the agent and only unique per
 * server; `contentHash` rejects a replay with the same id but different
 * content. Rows are pruned by age.
 */
export const serverHostTrafficReport = pgTable(
  "server_host_traffic_report",
  {
    serverId: text("server_id")
      .notNull()
      .references(() => server.id, { onDelete: "cascade" }),
    reportId: text("report_id").notNull(),
    contentHash: text("content_hash").notNull(),
    // Billed-delta totals of the report.
    rxBytes: bigint("rx_bytes", { mode: "number" }).notNull(),
    txBytes: bigint("tx_bytes", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.serverId, table.reportId] }),
    // Serves the retention prune.
    index("server_host_traffic_report_created_idx").on(table.createdAt),
  ],
);

/**
 * UTC calendar-day host traffic totals, kept for long-range charts after the
 * raw report ledger is pruned.
 */
export const serverHostTrafficDaily = pgTable(
  "server_host_traffic_daily",
  {
    serverId: text("server_id")
      .notNull()
      .references(() => server.id, { onDelete: "cascade" }),
    day: date("day", { mode: "string" }).notNull(),
    rxBytes: bigint("rx_bytes", { mode: "number" }).default(0).notNull(),
    txBytes: bigint("tx_bytes", { mode: "number" }).default(0).notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.serverId, table.day] }),
    // Serves the retention delete.
    index("server_host_traffic_daily_day_idx").on(table.day),
  ],
);

export type ServerTrafficQuota = typeof serverTrafficQuota.$inferSelect;
export type NewServerTrafficQuota = typeof serverTrafficQuota.$inferInsert;
export type ServerTrafficCycle = typeof serverTrafficCycle.$inferSelect;
export type NewServerTrafficCycle = typeof serverTrafficCycle.$inferInsert;
export type ServerHostTrafficReport =
  typeof serverHostTrafficReport.$inferSelect;
export type NewServerHostTrafficReport =
  typeof serverHostTrafficReport.$inferInsert;
export type ServerHostTrafficDaily = typeof serverHostTrafficDaily.$inferSelect;
export type NewServerHostTrafficDaily =
  typeof serverHostTrafficDaily.$inferInsert;
