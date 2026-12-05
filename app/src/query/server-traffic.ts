import {
  alignAdjustmentBytes,
  effectiveUsedBytes,
  evaluateQuota,
  resolvePeriod,
  type ResetConfig,
} from "@blossom/domain/server-traffic";
import { createServerFn } from "@tanstack/react-start";
import { and, asc, desc, eq, gte, inArray, sql, type SQL } from "drizzle-orm";
import { randomUUID } from "node:crypto";

import { type Database, db } from "@/db";
import { server } from "@/db/proxy-schema";
import {
  serverHostTrafficDaily,
  type ServerTrafficQuota,
  serverTrafficCycle,
  serverTrafficQuota,
} from "@/db/server-traffic-schema";
import { fromInput } from "@/lib/admin-audit";
import { adminAudit } from "@/lib/admin-audit-middleware";
import { ensureAdmin } from "@/lib/ensure-admin";
import {
  alignServerTrafficUsageSchema,
  type ServerTrafficDTO,
  type ServerTrafficQuotaInput,
  type ServerTrafficSummaryDTO,
  serverTrafficQuotaInputSchema,
  serverTrafficServerIdSchema,
  resetServerTrafficPeriodSchema,
  setServerTrafficBypassSchema,
} from "@/lib/server-traffic-schema";
import {
  buildServerTrafficSummary,
  buildServerTrafficView,
} from "@/lib/server-traffic-view";
import {
  recordSystemAudit,
  type ServerTrafficTransition,
} from "@/query/server-host-traffic";
import {
  applyServerTrafficSuspensionChange,
  type ServerTrafficSuspensionChange,
} from "@/query/server-traffic-state";
import {
  billedUsageSql,
  rollServerTrafficPeriodIfDue,
} from "@/query/server-traffic-store";

/*
 * Admin API for per-server host traffic quotas. The mutation bodies are
 * exported as `*Impl` helpers so the disposable-database suite can exercise
 * them without the server-function transport; the exported `createServerFn`
 * values stay thin and authenticate with `ensureAdmin()` before any work.
 */

type DbHandle = Database;

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const SUM_WINDOW_DAYS = 7;

/** TanStack Query key for the per-server traffic detail. */
export const SERVER_TRAFFIC_QUERY_KEY = ["admin", "server-traffic"] as const;

export interface ServerTrafficReadDeps {
  database?: DbHandle;
  now?: Date;
}

export interface ServerTrafficMutationDeps extends ServerTrafficReadDeps {
  /** Test seam; defaults to the real publish-gate transition. */
  transition?: ServerTrafficTransition;
}

export type ServerTrafficMutationFailureReason = "no_quota" | "conflict";

export type ServerTrafficMutationResult =
  | {
      ok: true;
      traffic: ServerTrafficDTO;
      /** Set by a manual resume that had to bypass an exhausted quota. */
      bypassed?: boolean;
    }
  | { ok: false; reason: ServerTrafficMutationFailureReason };

export type DeleteServerTrafficQuotaResult =
  | { ok: true; deleted: true }
  | { ok: false; reason: "no_quota" };

function executeRows<T>(database: DbHandle, query: SQL): Promise<T[]> {
  const executor = database as unknown as {
    execute: (statement: SQL) => Promise<{ rows: unknown[] }>;
  };
  return executor.execute(query).then((result) => result.rows as T[]);
}

function numeric(value: unknown, fallback = 0): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function resetConfigOf(
  row: Pick<ServerTrafficQuota, "resetPeriod" | "resetDay" | "resetTimezone">,
): ResetConfig {
  return {
    resetPeriod: row.resetPeriod,
    resetDay: row.resetDay,
    resetTimezone: row.resetTimezone,
  };
}

function usedBytesOf(row: ServerTrafficQuota): number {
  return effectiveUsedBytes({
    rxBytes: row.periodRxBytes,
    txBytes: row.periodTxBytes,
    billingMode: row.billingMode,
    multiplier: row.multiplier,
    adjustmentBytes: row.adjustmentBytes,
  });
}

/** Exported for the unit test of the schedule-change rule. */
export function resolveSavePeriod(
  input: ServerTrafficQuotaInput,
  existing: ServerTrafficQuota | null,
  now: Date,
): { start: Date; end: Date | null } {
  const config: ResetConfig = {
    resetPeriod: input.resetPeriod,
    resetDay: input.resetDay,
    resetTimezone: input.resetTimezone,
  };
  if (!existing) {
    const resolved = resolvePeriod(config, now, now);
    return { start: resolved.start, end: resolved.end };
  }
  const scheduleChanged =
    input.resetPeriod !== existing.resetPeriod ||
    input.resetDay !== existing.resetDay ||
    input.resetTimezone !== existing.resetTimezone;
  if (!scheduleChanged) {
    return {
      start: existing.currentPeriodStart,
      end: existing.currentPeriodEnd,
    };
  }
  // Keep the stored start so the counters (and their billing) stay attached to
  // the period they were accumulated in. The new end is the next boundary
  // after `now` under the new schedule; when the new schedule no longer
  // contains the old start, `resolvePeriod` still returns the boundary ending
  // the period that contains `now`, so the window is never empty or backwards.
  const resolved = resolvePeriod(config, now, existing.currentPeriodStart);
  return { start: existing.currentPeriodStart, end: resolved.end };
}

function boundedError(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : "unknown error";
}

/**
 * Best-effort post-commit transition, mirroring the ingest path: a failed
 * publish-gate record or push is logged and never changes the mutation result.
 */
async function runTransition(
  transition: ServerTrafficTransition,
  database: DbHandle,
  serverId: string,
  change: ServerTrafficSuspensionChange,
  reason: "quota_exhausted" | "manual",
): Promise<void> {
  try {
    await transition({ serverId, change, reason, database });
  } catch (error) {
    console.warn(
      `[server-traffic] ${change} transition failed for ${serverId}: ${boundedError(error)}`,
    );
  }
}

async function loadQuota(
  serverId: string,
  database: DbHandle,
): Promise<ServerTrafficQuota | null> {
  const [row] = await database
    .select()
    .from(serverTrafficQuota)
    .where(eq(serverTrafficQuota.serverId, serverId));
  return row ?? null;
}

async function readServerTrafficDetail(
  serverId: string,
  now: Date,
  database: DbHandle,
): Promise<ServerTrafficDTO | null> {
  const [quota, daily, cycles] = await Promise.all([
    loadQuota(serverId, database),
    database
      .select()
      .from(serverHostTrafficDaily)
      .where(eq(serverHostTrafficDaily.serverId, serverId))
      .orderBy(desc(serverHostTrafficDaily.day))
      .limit(30),
    database
      .select()
      .from(serverTrafficCycle)
      .where(eq(serverTrafficCycle.serverId, serverId))
      .orderBy(desc(serverTrafficCycle.periodStart))
      .limit(12),
  ]);
  if (!quota) return null;
  return buildServerTrafficView({ quota, daily, cycles, now });
}

async function freshTraffic(
  serverId: string,
  now: Date,
  database: DbHandle,
): Promise<ServerTrafficDTO> {
  const detail = await readServerTrafficDetail(serverId, now, database);
  if (!detail) {
    throw new Error("Not found");
  }
  return detail;
}

async function requireServer(serverId: string, database: DbHandle) {
  const [row] = await database
    .select({ id: server.id })
    .from(server)
    .where(eq(server.id, serverId));
  if (!row) {
    throw new Error("Not found");
  }
}

/**
 * Admin read. Rolls a due period first, records the matching resume
 * transition when the roll cleared a quota suspension, then returns the last
 * 30 UTC days and 12 archived cycles.
 */
export async function getServerTrafficImpl(
  input: { serverId: string },
  deps: ServerTrafficMutationDeps = {},
): Promise<ServerTrafficDTO | null> {
  const database = deps.database ?? db;
  const now = deps.now ?? new Date();
  const transition = deps.transition ?? applyServerTrafficSuspensionChange;

  const rolled = await rollServerTrafficPeriodIfDue(
    input.serverId,
    now,
    database,
  );
  if (rolled.resumed) {
    await runTransition(
      transition,
      database,
      input.serverId,
      "resumed",
      "quota_exhausted",
    );
  }
  return readServerTrafficDetail(input.serverId, now, database);
}

/**
 * Read-only list for the servers table and overview card. Two statements
 * total regardless of server count: all quota rows, then the daily rows for
 * the projection window.
 */
export async function listServerTrafficSummariesImpl(
  deps: ServerTrafficReadDeps = {},
): Promise<ServerTrafficSummaryDTO[]> {
  const database = deps.database ?? db;
  const now = deps.now ?? new Date();
  const quotas = await database
    .select()
    .from(serverTrafficQuota)
    .orderBy(asc(serverTrafficQuota.serverId));
  if (quotas.length === 0) return [];

  const cutoff = new Date(now.getTime() - SUM_WINDOW_DAYS * MS_PER_DAY)
    .toISOString()
    .slice(0, 10);
  const daily = await database
    .select()
    .from(serverHostTrafficDaily)
    .where(
      and(
        inArray(
          serverHostTrafficDaily.serverId,
          quotas.map((row) => row.serverId),
        ),
        gte(serverHostTrafficDaily.day, cutoff),
      ),
    );
  const dailyByServer = new Map<string, typeof daily>();
  for (const row of daily) {
    const rows = dailyByServer.get(row.serverId) ?? [];
    rows.push(row);
    dailyByServer.set(row.serverId, rows);
  }

  return quotas.map((quota) =>
    buildServerTrafficSummary({
      quota,
      daily: dailyByServer.get(quota.serverId) ?? [],
      now,
    }),
  );
}

/** Saves the policy and recomputes the current period when its schedule moved. */
export async function saveServerTrafficQuotaImpl(
  input: ServerTrafficQuotaInput,
  deps: ServerTrafficMutationDeps = {},
): Promise<ServerTrafficMutationResult> {
  const database = deps.database ?? db;
  const now = deps.now ?? new Date();
  const transition = deps.transition ?? applyServerTrafficSuspensionChange;

  await requireServer(input.serverId, database);
  const existing = await loadQuota(input.serverId, database);
  const period = resolveSavePeriod(input, existing, now);
  const config = {
    quotaBytes: input.quotaBytes,
    billingMode: input.billingMode,
    multiplier: input.multiplier,
    interfaceMode: input.interfaceMode,
    monitoredInterfaces: input.monitoredInterfaces,
    resetPeriod: input.resetPeriod,
    resetDay: input.resetDay,
    resetTimezone: input.resetTimezone,
    exhaustedAction: input.exhaustedAction,
    autoResumeOnReset: input.autoResumeOnReset,
    warningThresholds: input.warningThresholds,
    currentPeriodStart: period.start,
    currentPeriodEnd: period.end,
    updatedAt: now,
  };

  await database
    .insert(serverTrafficQuota)
    .values({ serverId: input.serverId, ...config })
    .onConflictDoUpdate({
      target: serverTrafficQuota.serverId,
      set: config,
    });

  await reconcileServerTrafficSuspension(input.serverId, now, {
    database,
    transition,
  });
  return {
    ok: true,
    traffic: await freshTraffic(input.serverId, now, database),
  };
}

/**
 * Deletes the quota row. Any suspension is cleared first so the resume
 * transition can observe the committed no-suspension state; archived cycles
 * stay attached to the server.
 */
export async function deleteServerTrafficQuotaImpl(
  input: { serverId: string },
  deps: ServerTrafficMutationDeps = {},
): Promise<DeleteServerTrafficQuotaResult> {
  const database = deps.database ?? db;
  const now = deps.now ?? new Date();
  const transition = deps.transition ?? applyServerTrafficSuspensionChange;

  const quota = await loadQuota(input.serverId, database);
  if (!quota) return { ok: false, reason: "no_quota" };

  if (quota.suspendedAt !== null) {
    const reason = quota.suspendReason ?? "manual";
    const cleared = await executeRows<{ cleared: number }>(
      database,
      sql`
        UPDATE server_traffic_quota
        SET suspended_at = null,
            suspend_reason = null,
            updated_at = ${now.toISOString()}::timestamp
        WHERE server_id = ${input.serverId}::text
          AND suspended_at IS NOT NULL
        RETURNING 1 AS cleared
      `,
    );
    if (cleared.length > 0) {
      // Unlike the reconcile hook, a failed gate record must surface here:
      // the subscription may otherwise advertise a server whose agent still
      // serves the suspended (empty) config. The quota row stays intact so a
      // retry can complete the delete.
      await transition({
        serverId: input.serverId,
        change: "resumed",
        reason,
        database,
      });
    }
  }

  await database
    .delete(serverTrafficQuota)
    .where(eq(serverTrafficQuota.serverId, input.serverId));
  return { ok: true, deleted: true };
}

/** Stores the provider-aligned adjustment and re-evaluates the suspension. */
export async function alignServerTrafficUsageImpl(
  input: { serverId: string; providerUsedBytes: number },
  deps: ServerTrafficMutationDeps = {},
): Promise<ServerTrafficMutationResult> {
  const database = deps.database ?? db;
  const now = deps.now ?? new Date();
  const transition = deps.transition ?? applyServerTrafficSuspensionChange;

  const quota = await loadQuota(input.serverId, database);
  if (!quota) return { ok: false, reason: "no_quota" };
  const adjustmentBytes = alignAdjustmentBytes({
    rxBytes: quota.periodRxBytes,
    txBytes: quota.periodTxBytes,
    billingMode: quota.billingMode,
    multiplier: quota.multiplier,
    providerUsedBytes: input.providerUsedBytes,
  });
  await database
    .update(serverTrafficQuota)
    .set({ adjustmentBytes, updatedAt: now })
    .where(eq(serverTrafficQuota.serverId, input.serverId));

  await reconcileServerTrafficSuspension(input.serverId, now, {
    database,
    transition,
  });
  return {
    ok: true,
    traffic: await freshTraffic(input.serverId, now, database),
  };
}

/** Stores the bypass flag, then resumes or re-suspends an exhausted quota. */
export async function setServerTrafficBypassImpl(
  input: { serverId: string; bypass: boolean },
  deps: ServerTrafficMutationDeps = {},
): Promise<ServerTrafficMutationResult> {
  const database = deps.database ?? db;
  const now = deps.now ?? new Date();
  const transition = deps.transition ?? applyServerTrafficSuspensionChange;

  const quota = await loadQuota(input.serverId, database);
  if (!quota) return { ok: false, reason: "no_quota" };
  await database
    .update(serverTrafficQuota)
    .set({ bypassUntilPeriodEnd: input.bypass, updatedAt: now })
    .where(eq(serverTrafficQuota.serverId, input.serverId));

  await reconcileServerTrafficSuspension(input.serverId, now, {
    database,
    transition,
  });
  return {
    ok: true,
    traffic: await freshTraffic(input.serverId, now, database),
  };
}

/**
 * Manual suspension never overwrites an existing suspension reason: a
 * quota-exhausted suspension stays that way until the quota policy resumes.
 */
export async function suspendServerTrafficImpl(
  input: { serverId: string },
  deps: ServerTrafficMutationDeps = {},
): Promise<ServerTrafficMutationResult> {
  const database = deps.database ?? db;
  const now = deps.now ?? new Date();
  const transition = deps.transition ?? applyServerTrafficSuspensionChange;

  const quota = await loadQuota(input.serverId, database);
  if (!quota) return { ok: false, reason: "no_quota" };
  const rows = await executeRows<{ suspended: number }>(
    database,
    sql`
      UPDATE server_traffic_quota
      SET suspended_at = ${now.toISOString()}::timestamp,
          suspend_reason = 'manual',
          updated_at = ${now.toISOString()}::timestamp
      WHERE server_id = ${input.serverId}::text
        AND suspended_at IS NULL
      RETURNING 1 AS suspended
    `,
  );
  if (rows.length > 0) {
    await transition({
      serverId: input.serverId,
      change: "suspended",
      reason: "manual",
      database,
    });
  }
  return {
    ok: true,
    traffic: await freshTraffic(input.serverId, now, database),
  };
}

/**
 * Manual resume clears any suspension. An exhausted `suspend` policy would
 * re-suspend on the next report, so the same statement turns on the bypass to
 * make the administrator's intent deterministic until the period resets.
 */
export async function resumeServerTrafficImpl(
  input: { serverId: string },
  deps: ServerTrafficMutationDeps = {},
): Promise<ServerTrafficMutationResult> {
  const database = deps.database ?? db;
  const now = deps.now ?? new Date();
  const transition = deps.transition ?? applyServerTrafficSuspensionChange;

  const quota = await loadQuota(input.serverId, database);
  if (!quota) return { ok: false, reason: "no_quota" };
  const usedBytes = usedBytesOf(quota);
  const bypassed =
    usedBytes >= quota.quotaBytes && quota.exhaustedAction === "suspend";
  const needsBypass = bypassed && !quota.bypassUntilPeriodEnd;
  const wasSuspended = quota.suspendedAt !== null;

  await database
    .update(serverTrafficQuota)
    .set({
      suspendedAt: null,
      suspendReason: null,
      ...(needsBypass ? { bypassUntilPeriodEnd: true } : {}),
      updatedAt: now,
    })
    .where(eq(serverTrafficQuota.serverId, input.serverId));

  if (wasSuspended) {
    await transition({
      serverId: input.serverId,
      change: "resumed",
      reason: "manual",
      database,
    });
  }
  return {
    ok: true,
    bypassed,
    traffic: await freshTraffic(input.serverId, now, database),
  };
}

/**
 * Manual period reset: one guarded data-modifying CTE archives the partial
 * period (`manual_reset`, end = now) and starts a fresh period at now. The
 * unique `(server_id, period_start)` cycle key makes a retry of a reset that
 * already committed a conflict instead of overwriting history.
 */
export async function resetServerTrafficPeriodImpl(
  input: { serverId: string; keepAdjustment: boolean },
  deps: ServerTrafficMutationDeps = {},
): Promise<ServerTrafficMutationResult> {
  const database = deps.database ?? db;
  const now = deps.now ?? new Date();
  const transition = deps.transition ?? applyServerTrafficSuspensionChange;

  const quota = await loadQuota(input.serverId, database);
  if (!quota) return { ok: false, reason: "no_quota" };
  const nowIso = now.toISOString();
  const next = resolvePeriod(resetConfigOf(quota), now, now);
  const cycleId = randomUUID();

  const billedSql = billedUsageSql({
    billingMode: sql`due.billing_mode`,
    rxBytes: sql`due.period_rx_bytes`,
    txBytes: sql`due.period_tx_bytes`,
    multiplier: sql`due.multiplier`,
    adjustmentBytes: sql`due.adjustment_bytes`,
  });
  const rows = await executeRows<{
    found: number;
    reset: number;
    resumed: boolean;
  }>(
    database,
    sql`
      WITH due AS MATERIALIZED (
        SELECT * FROM server_traffic_quota
        WHERE server_id = ${input.serverId}::text
          AND current_period_start < ${nowIso}::timestamp
        FOR UPDATE
      ),
      billed AS (
        SELECT due.*, ${billedSql} AS billed_bytes
        FROM due
      ),
      archived AS (
        INSERT INTO server_traffic_cycle (
          id, server_id, period_start, period_end, rx_bytes, tx_bytes,
          adjustment_bytes, billed_bytes, quota_bytes, billing_mode,
          multiplier, exhausted, close_reason
        )
        SELECT
          ${cycleId}::text,
          billed.server_id,
          billed.current_period_start,
          ${nowIso}::timestamp,
          billed.period_rx_bytes,
          billed.period_tx_bytes,
          billed.adjustment_bytes,
          billed.billed_bytes,
          billed.quota_bytes,
          billed.billing_mode,
          billed.multiplier,
          billed.billed_bytes >= billed.quota_bytes,
          'manual_reset'
        FROM billed
        ON CONFLICT (server_id, period_start) DO NOTHING
        RETURNING 1
      ),
      updated AS (
        UPDATE server_traffic_quota q
        SET
          current_period_start = ${nowIso}::timestamp,
          current_period_end = ${next.end?.toISOString() ?? null}::timestamp,
          period_rx_bytes = 0,
          period_tx_bytes = 0,
          adjustment_bytes = CASE
            WHEN ${input.keepAdjustment}::boolean THEN q.adjustment_bytes
            ELSE 0
          END,
          bypass_until_period_end = false,
          last_alert_threshold = null,
          suspended_at = CASE
            WHEN q.suspend_reason = 'quota_exhausted' THEN null
            ELSE q.suspended_at
          END,
          suspend_reason = CASE
            WHEN q.suspend_reason = 'quota_exhausted' THEN null
            ELSE q.suspend_reason
          END,
          updated_at = ${nowIso}::timestamp
        FROM archived
        WHERE q.server_id = ${input.serverId}::text
        RETURNING 1
      )
      SELECT
        (SELECT count(*)::int FROM due) AS found,
        (SELECT count(*)::int FROM updated) AS reset,
        COALESCE((SELECT suspend_reason = 'quota_exhausted' FROM due), false)
          AS resumed
    `,
  );

  const outcome = rows[0];
  // The quota was read before this statement, so an empty `due` set means the
  // stored period already starts at this exact instant: a second reset of the
  // same period is a conflict, never an empty archive.
  if (
    !outcome ||
    numeric(outcome.found) === 0 ||
    numeric(outcome.reset) === 0
  ) {
    return { ok: false, reason: "conflict" };
  }
  if (outcome.resumed) {
    await transition({
      serverId: input.serverId,
      change: "resumed",
      reason: "quota_exhausted",
      database,
    });
  }
  return {
    ok: true,
    traffic: await freshTraffic(input.serverId, now, database),
  };
}

/**
 * Applies the quota policy to the committed suspension state with one guarded
 * UPDATE per direction, so a concurrent ingest or administrator cannot be
 * overwritten. The transition (and its resume audit) runs only when this call
 * won the guard, and its failure is logged without changing the mutation.
 */
export async function reconcileServerTrafficSuspension(
  serverId: string,
  now: Date,
  deps: {
    database?: DbHandle;
    transition?: ServerTrafficTransition;
  } = {},
): Promise<{ suspendedNow: boolean; resumedNow: boolean }> {
  const database = deps.database ?? db;
  const transition = deps.transition ?? applyServerTrafficSuspensionChange;
  const quota = await loadQuota(serverId, database);
  if (!quota) return { suspendedNow: false, resumedNow: false };

  const usedBytes = usedBytesOf(quota);
  const evaluation = evaluateQuota({
    usedBytes,
    quotaBytes: quota.quotaBytes,
    warningThresholds: quota.warningThresholds,
    lastAlertThreshold: quota.lastAlertThreshold,
    exhaustedAction: quota.exhaustedAction,
    bypassUntilPeriodEnd: quota.bypassUntilPeriodEnd,
    suspendedAt: quota.suspendedAt,
    suspendReason: quota.suspendReason,
  });
  const nowIso = now.toISOString();

  if (evaluation.shouldSuspend) {
    const rows = await executeRows<{ suspended: number }>(
      database,
      sql`
        UPDATE server_traffic_quota
        SET suspended_at = ${nowIso}::timestamp,
            suspend_reason = 'quota_exhausted',
            updated_at = ${nowIso}::timestamp
        WHERE server_id = ${serverId}::text
          AND suspended_at IS NULL
        RETURNING 1 AS suspended
      `,
    );
    if (rows.length === 0) return { suspendedNow: false, resumedNow: false };
    try {
      await recordSystemAudit(database, "server.traffic_suspend", serverId, {
        serverId,
        threshold: 100,
        usedBytes,
        quotaBytes: quota.quotaBytes,
      });
    } catch (error) {
      console.warn(
        `[server-traffic] suspend audit failed for ${serverId}: ${boundedError(error)}`,
      );
    }
    await runTransition(
      transition,
      database,
      serverId,
      "suspended",
      "quota_exhausted",
    );
    return { suspendedNow: true, resumedNow: false };
  }

  if (evaluation.shouldResume) {
    const rows = await executeRows<{ resumed: number }>(
      database,
      sql`
        UPDATE server_traffic_quota
        SET suspended_at = null,
            suspend_reason = null,
            updated_at = ${nowIso}::timestamp
        WHERE server_id = ${serverId}::text
          AND suspended_at IS NOT NULL
          AND suspend_reason = 'quota_exhausted'
        RETURNING 1 AS resumed
      `,
    );
    if (rows.length === 0) return { suspendedNow: false, resumedNow: false };
    await runTransition(
      transition,
      database,
      serverId,
      "resumed",
      "quota_exhausted",
    );
    return { suspendedNow: false, resumedNow: true };
  }
  return { suspendedNow: false, resumedNow: false };
}

export const getServerTraffic = createServerFn({ method: "GET" })
  .validator(serverTrafficServerIdSchema)
  .handler(async ({ data }): Promise<ServerTrafficDTO | null> => {
    await ensureAdmin();
    return getServerTrafficImpl({ serverId: data.serverId });
  });

export const listServerTrafficSummaries = createServerFn({
  method: "GET",
}).handler(async (): Promise<ServerTrafficSummaryDTO[]> => {
  await ensureAdmin();
  return listServerTrafficSummariesImpl();
});

export const saveServerTrafficQuota = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("server.traffic_save", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(serverTrafficQuotaInputSchema)
  .handler(async ({ data }): Promise<ServerTrafficMutationResult> => {
    await ensureAdmin();
    return saveServerTrafficQuotaImpl(data);
  });

export const deleteServerTrafficQuota = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("server.traffic_delete", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(serverTrafficServerIdSchema)
  .handler(async ({ data }): Promise<DeleteServerTrafficQuotaResult> => {
    await ensureAdmin();
    return deleteServerTrafficQuotaImpl(data);
  });

export const alignServerTrafficUsage = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("server.traffic_align", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(alignServerTrafficUsageSchema)
  .handler(async ({ data }): Promise<ServerTrafficMutationResult> => {
    await ensureAdmin();
    return alignServerTrafficUsageImpl(data);
  });

export const setServerTrafficBypass = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("server.traffic_bypass", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(setServerTrafficBypassSchema)
  .handler(async ({ data }): Promise<ServerTrafficMutationResult> => {
    await ensureAdmin();
    return setServerTrafficBypassImpl(data);
  });

export const suspendServerTraffic = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("server.traffic_suspend_admin", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(serverTrafficServerIdSchema)
  .handler(async ({ data }): Promise<ServerTrafficMutationResult> => {
    await ensureAdmin();
    return suspendServerTrafficImpl(data);
  });

export const resumeServerTraffic = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("server.traffic_resume_admin", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(serverTrafficServerIdSchema)
  .handler(async ({ data }): Promise<ServerTrafficMutationResult> => {
    await ensureAdmin();
    return resumeServerTrafficImpl(data);
  });

export const resetServerTrafficPeriod = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("server.traffic_period_reset", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(resetServerTrafficPeriodSchema)
  .handler(async ({ data }): Promise<ServerTrafficMutationResult> => {
    await ensureAdmin();
    return resetServerTrafficPeriodImpl(data);
  });
