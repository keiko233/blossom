import {
  isPeriodElapsed,
  resolvePeriod,
  type ResetConfig,
} from "@blossom/domain/server-traffic";
import { and, asc, eq, isNotNull, lte, type SQL, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";

import { type Database, db } from "@/db";
import { serverTrafficQuota } from "@/db/server-traffic-schema";
import {
  applyServerTrafficSuspensionChange,
  type ApplyServerTrafficSuspensionChangeInput,
  type ApplyServerTrafficSuspensionChangeResult,
} from "@/query/server-traffic-state";

/*
 * Server-only storage for per-server host traffic quota periods. Imported by
 * the maintenance route, never by browser code.
 */

type DbHandle = Database;

/**
 * The one SQL definition of effective billed usage: bill by mode, apply the
 * multiplier, round to the nearest integer, add the signed adjustment, then
 * floor at zero. The result is clamped at the PostgreSQL `bigint` maximum so a
 * pathological multiplier or counter sum can never overflow a stored total.
 * `server-traffic-store.ts` (archived cycles) and host-traffic ingestion (live
 * exhaustion decisions) share it, so they can never disagree.
 */
export function billedUsageSql(parts: {
  billingMode: SQL;
  rxBytes: SQL;
  txBytes: SQL;
  multiplier: SQL;
  adjustmentBytes: SQL;
}): SQL {
  return sql`GREATEST(
    0,
    LEAST(
      ROUND(
        (CASE ${parts.billingMode}
          WHEN 'outbound' THEN ${parts.txBytes}
          WHEN 'inbound' THEN ${parts.rxBytes}
          WHEN 'max_direction' THEN GREATEST(${parts.rxBytes}, ${parts.txBytes})
          ELSE ${parts.rxBytes} + ${parts.txBytes}
        END)::numeric * ${parts.multiplier}::numeric
      )::numeric + ${parts.adjustmentBytes}::numeric,
      9223372036854775807::numeric
    )
  )::bigint`;
}

/**
 * Runs one raw statement and returns its rows. The two drivers share the
 * `rows` result shape, but their typed `execute` overloads do not unify.
 */
async function executeRows<T>(database: DbHandle, query: SQL): Promise<T[]> {
  const executor = database as unknown as {
    execute: (statement: SQL) => Promise<{ rows: unknown[] }>;
  };
  const result = await executor.execute(query);
  return result.rows as T[];
}

/** Outcome of one guarded period rollover attempt. */
export interface RollResult {
  status: "not_due" | "rolled" | "missing" | "conflict";
  resumed: boolean;
}

export type ServerTrafficTransition = (
  input: ApplyServerTrafficSuspensionChangeInput,
) => Promise<ApplyServerTrafficSuspensionChangeResult>;

/** Bounded scheduler sweep outcome. */
export interface ServerTrafficSweepResult {
  scanned: number;
  rolled: number;
  resumedServerIds: string[];
  /**
   * Servers whose resume transition was recorded and pushed, including
   * transit servers linked to a resumed exit. Callers dedupe before exposing
   * a count; server ids never leave the server.
   */
  notifiedServerIds: string[];
  errors: number;
}

/**
 * Archives and resets one server's quota period when its stored end has
 * elapsed. The guarded data-modifying CTE is the entire rollover, so it is
 * atomic on both `node-postgres` and `neon-http`; a concurrent roller that
 * loses the guard archives and resets nothing.
 */
export async function rollServerTrafficPeriodIfDue(
  serverId: string,
  now: Date,
  database: DbHandle = db,
): Promise<RollResult> {
  const [observed] = await database
    .select({
      resetPeriod: serverTrafficQuota.resetPeriod,
      resetDay: serverTrafficQuota.resetDay,
      resetTimezone: serverTrafficQuota.resetTimezone,
      currentPeriodStart: serverTrafficQuota.currentPeriodStart,
      currentPeriodEnd: serverTrafficQuota.currentPeriodEnd,
    })
    .from(serverTrafficQuota)
    .where(eq(serverTrafficQuota.serverId, serverId));

  if (!observed) return { status: "missing", resumed: false };
  if (!isPeriodElapsed(observed.currentPeriodEnd, now)) {
    return { status: "not_due", resumed: false };
  }

  const config: ResetConfig = {
    resetPeriod: observed.resetPeriod,
    resetDay: observed.resetDay,
    resetTimezone: observed.resetTimezone,
  };
  // Resolving at `now` jumps an offline agent straight to the period that
  // contains it; only the single stored period is archived, never empty ones.
  const next = resolvePeriod(config, now, observed.currentPeriodStart);
  if (next.end === null) return { status: "not_due", resumed: false };

  const observedStart = observed.currentPeriodStart.toISOString();
  const nextStart = next.start.toISOString();
  const nextEnd = next.end.toISOString();
  const nowIso = now.toISOString();
  const cycleId = randomUUID();

  const billedSql = billedUsageSql({
    billingMode: sql`q.billing_mode`,
    rxBytes: sql`q.period_rx_bytes`,
    txBytes: sql`q.period_tx_bytes`,
    multiplier: sql`q.multiplier`,
    adjustmentBytes: sql`q.adjustment_bytes`,
  });

  const rows = await executeRows<{ rolled: number; resumed: boolean }>(
    database,
    sql`
      WITH due AS (
        SELECT
          q.server_id,
          q.current_period_start,
          q.current_period_end,
          q.quota_bytes,
          q.billing_mode,
          q.multiplier,
          q.period_rx_bytes,
          q.period_tx_bytes,
          q.adjustment_bytes,
          q.auto_resume_on_reset,
          q.suspend_reason,
          ${billedSql} AS billed_bytes
        FROM server_traffic_quota q
        WHERE q.server_id = ${serverId}::text
          AND q.current_period_start = ${observedStart}::timestamp
          AND q.current_period_end IS NOT NULL
          AND q.current_period_end <= ${nowIso}::timestamp
        FOR UPDATE
      ),
      archived AS (
        INSERT INTO server_traffic_cycle (
          id, server_id, period_start, period_end, rx_bytes, tx_bytes,
          adjustment_bytes, billed_bytes, quota_bytes, billing_mode,
          multiplier, exhausted, close_reason
        )
        SELECT
          ${cycleId}::text,
          due.server_id,
          due.current_period_start,
          due.current_period_end,
          due.period_rx_bytes,
          due.period_tx_bytes,
          due.adjustment_bytes,
          due.billed_bytes,
          due.quota_bytes,
          due.billing_mode,
          due.multiplier,
          due.billed_bytes >= due.quota_bytes,
          'rollover'
        FROM due
        ON CONFLICT (server_id, period_start) DO NOTHING
        RETURNING 1
      ),
      updated AS (
        UPDATE server_traffic_quota q
        SET
          current_period_start = ${nextStart}::timestamp,
          current_period_end = ${nextEnd}::timestamp,
          period_rx_bytes = 0,
          period_tx_bytes = 0,
          adjustment_bytes = 0,
          bypass_until_period_end = false,
          last_alert_threshold = null,
          suspended_at = CASE
            WHEN q.suspend_reason = 'quota_exhausted'
              AND q.auto_resume_on_reset
            THEN null
            ELSE q.suspended_at
          END,
          suspend_reason = CASE
            WHEN q.suspend_reason = 'quota_exhausted'
              AND q.auto_resume_on_reset
            THEN null
            ELSE q.suspend_reason
          END,
          updated_at = ${nowIso}::timestamp
        FROM due
        WHERE q.server_id = due.server_id
        RETURNING (
          due.suspend_reason = 'quota_exhausted'
          AND due.auto_resume_on_reset
        ) AS resumed
      )
      SELECT
        (SELECT count(*)::int FROM updated) AS rolled,
        COALESCE((SELECT bool_or(resumed) FROM updated), false) AS resumed
    `,
  );

  const outcome = rows[0];
  if (!outcome || Number(outcome.rolled) === 0) {
    return { status: "conflict", resumed: false };
  }
  return { status: "rolled", resumed: Boolean(outcome.resumed) };
}

/**
 * Rolls up to `limit` elapsed quota periods, oldest end first, one server at
 * a time. A failure on one server is logged and counted without aborting the
 * sweep. A resumed server's publish-gate transition and `config.notify` run
 * after that rollover has committed; a transition failure is logged and never
 * fails the sweep or changes the rollover result.
 */
export async function sweepServerTrafficPeriods(
  options: {
    limit: number;
    now: Date;
    /** Test seam; defaults to the real publish-gate transition. */
    transition?: ServerTrafficTransition;
  },
  database: DbHandle = db,
): Promise<ServerTrafficSweepResult> {
  const transition = options.transition ?? applyServerTrafficSuspensionChange;
  const due = await database
    .select({ serverId: serverTrafficQuota.serverId })
    .from(serverTrafficQuota)
    .where(
      and(
        isNotNull(serverTrafficQuota.currentPeriodEnd),
        lte(serverTrafficQuota.currentPeriodEnd, options.now),
      ),
    )
    .orderBy(asc(serverTrafficQuota.currentPeriodEnd))
    .limit(options.limit);

  const result: ServerTrafficSweepResult = {
    scanned: due.length,
    rolled: 0,
    resumedServerIds: [],
    notifiedServerIds: [],
    errors: 0,
  };

  for (const { serverId } of due) {
    try {
      const outcome = await rollServerTrafficPeriodIfDue(
        serverId,
        options.now,
        database,
      );
      if (outcome.status === "rolled") {
        result.rolled += 1;
        if (outcome.resumed) {
          result.resumedServerIds.push(serverId);
          try {
            const changed = await transition({
              serverId,
              change: "resumed",
              reason: "quota_exhausted",
              database,
            });
            result.notifiedServerIds.push(...changed.notifiedServerIds);
          } catch (error) {
            console.warn(
              `[server-traffic] resume transition failed for ${serverId}: ${
                error instanceof Error ? error.message : "unknown error"
              }`,
            );
          }
        }
      }
    } catch (error) {
      result.errors += 1;
      // The server id and bounded error message only: no query, stack,
      // credential, or traffic payload.
      console.error(
        `[server-traffic] rollover failed for ${serverId}: ${
          error instanceof Error ? error.message : "unknown error"
        }`,
      );
    }
  }

  return result;
}
