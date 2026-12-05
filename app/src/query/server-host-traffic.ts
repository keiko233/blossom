import type { AgentWsV2HostTrafficReportPayload } from "@blossom/contracts/agent-ws-v2";
import {
  evaluateQuota,
  type ExhaustedAction,
} from "@blossom/domain/server-traffic";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { createHash, randomUUID } from "node:crypto";

import { type Database, db } from "@/db";
import { adminAuditLog } from "@/db/admin-audit-schema";
import { server } from "@/db/proxy-schema";
import { serverHostTrafficReport } from "@/db/server-traffic-schema";
import type { AdminAuditAction } from "@/lib/admin-audit";
import {
  applyServerTrafficSuspensionChange,
  type ApplyServerTrafficSuspensionChangeInput,
  type ApplyServerTrafficSuspensionChangeResult,
} from "@/query/server-traffic-state";
import {
  billedUsageSql,
  rollServerTrafficPeriodIfDue,
} from "@/query/server-traffic-store";

/*
 * Server-only ingestion for `host_traffic.report`. Imported by the agent
 * WebSocket v2 store adapter and the maintenance route; never by browser code.
 */

type DbHandle = Database;

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const BIGINT_MAX = "9223372036854775807";

/** Raw ledger retention. It outlives the agent's 7-day retry window. */
export const SERVER_HOST_TRAFFIC_REPORT_RETENTION_DAYS = 30;
/** Daily totals survive long enough to chart several quota cycles. */
export const SERVER_HOST_TRAFFIC_DAILY_RETENTION_DAYS = 400;

/** One host traffic report's durable outcome. */
export type HostTrafficResult =
  | "applied"
  | "duplicate"
  | "conflict"
  | "fenced"
  | "no_quota";

export interface HostTrafficOutcome {
  result: HostTrafficResult;
  /** Effective billed usage after this report, when it was applied. */
  usedBytes?: number;
  quotaBytes?: number;
  /** True when this statement changed the suspension to quota_exhausted. */
  suspendedNow?: boolean;
  /** Highest warning threshold newly reached, or null. */
  crossedThreshold?: number | null;
  /** A due quota period was rolled over before ingesting this report. */
  resumed?: boolean;
}

export interface RecordHostTrafficInput {
  serverId: string;
  /** The exact session that submitted the report. */
  wsSessionId: string;
  /**
   * The credential half of the session fence, from
   * `currentAgentCredentialSql()`. The statement also checks the exact
   * `server.ws_session_id` and that the server is enabled.
   */
  credentialFence: SQL;
  report: AgentWsV2HostTrafficReportPayload;
  now: Date;
}

export type ServerTrafficTransition = (
  input: ApplyServerTrafficSuspensionChangeInput,
) => Promise<ApplyServerTrafficSuspensionChangeResult>;

export interface RecordHostTrafficOptions {
  /**
   * Test seam for the post-commit suspension/resume bookkeeping. Defaults to
   * the real publish-gate transition.
   */
  transition?: ServerTrafficTransition;
}

interface HostTrafficRow {
  fenced: number;
  quota_exists: number;
  claimed: number;
  existing_hash: string | null;
  used: string | number | null;
  quota_bytes: string | number | null;
  warning_thresholds: unknown;
  last_alert_threshold: number | null;
  exhausted_action: ExhaustedAction | null;
  bypass_until_period_end: boolean | null;
  suspended_now: boolean | null;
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

function numeric(value: unknown, fallback = 0): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function warningThresholds(value: unknown): number[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is number => typeof entry === "number");
  }
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed)
        ? parsed.filter((entry): entry is number => typeof entry === "number")
        : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Canonical digest of the report content. Timestamps are normalized and the
 * interface list is sorted, so a byte-for-byte resend always matches while a
 * reused id with different traffic is a conflict. The billed selection is not
 * part of the digest: it is policy, not report content, and may change between
 * a report and its retry.
 */
function computeHostTrafficReportHash(
  report: AgentWsV2HostTrafficReportPayload,
): string {
  const interfaces = [...report.interfaces]
    .sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    )
    .map(({ name, rxBytes, txBytes, isDefaultPhysical }) => ({
      name,
      rxBytes,
      txBytes,
      isDefaultPhysical,
    }));
  return createHash("sha256")
    .update(
      JSON.stringify({
        bootId: report.bootId,
        windowStartedAt: new Date(report.windowStartedAt).toISOString(),
        windowEndedAt: new Date(report.windowEndedAt).toISOString(),
        interfaces,
      }),
    )
    .digest("hex");
}

function reportDay(windowEndedAt: string): string {
  return new Date(windowEndedAt).toISOString().slice(0, 10);
}

/**
 * Applies one fenced host traffic report. A due quota period is rolled over
 * first so an agent that reports after `current_period_end` starts the new
 * cycle instead of crediting the archived one. A resumed rollover and a new
 * suspension each record their publish-gate transition after the committed
 * statement; those follow-ups can never change the ingest outcome.
 *
 * Everything that changes quota state, the idempotency ledger and the daily
 * totals is ONE data-modifying statement, so it is atomic on `node-postgres`
 * and `neon-http` without an interactive transaction. Threshold alerts and
 * suspension audit rows are written after the commit, in separate statements
 * whose failure can never change the ingest result.
 */
export async function recordHostTraffic(
  input: RecordHostTrafficInput,
  database: DbHandle = db,
  options: RecordHostTrafficOptions = {},
): Promise<HostTrafficOutcome> {
  const { serverId, wsSessionId, report, now } = input;
  const transition = options.transition ?? applyServerTrafficSuspensionChange;
  const nowIso = now.toISOString();
  const contentHash = computeHostTrafficReportHash(report);
  const interfacesJson = JSON.stringify(
    report.interfaces.map((entry) => ({
      name: entry.name,
      rx_bytes: entry.rxBytes,
      tx_bytes: entry.txBytes,
      is_default_physical: entry.isDefaultPhysical,
    })),
  );
  const observedJson = JSON.stringify(
    report.interfaces.map((entry) => ({
      name: entry.name,
      rxBytes: entry.rxBytes,
      txBytes: entry.txBytes,
      isDefaultPhysical: entry.isDefaultPhysical,
    })),
  );
  const day = reportDay(report.windowEndedAt);

  const rolled = await rollServerTrafficPeriodIfDue(serverId, now, database);
  const resumed = rolled.resumed;

  const statement = sql`
    WITH fence AS (
      SELECT 1 FROM ${server}
      WHERE ${server.id} = ${serverId}::text
        AND ${server.wsSessionId} = ${wsSessionId}::text
        AND ${server.enabled} = true
        AND ${input.credentialFence}
      FOR SHARE
    ),
    quota AS MATERIALIZED (
      SELECT * FROM server_traffic_quota
      WHERE server_id = ${serverId}::text
        AND EXISTS (SELECT 1 FROM fence)
      FOR UPDATE
    ),
    incoming AS (
      SELECT * FROM jsonb_to_recordset(${interfacesJson}::jsonb)
        AS entry(name text, rx_bytes bigint, tx_bytes bigint,
                 is_default_physical boolean)
    ),
    billed AS (
      SELECT
        COALESCE(SUM(entry.rx_bytes), 0)::bigint AS sum_rx,
        COALESCE(SUM(entry.tx_bytes), 0)::bigint AS sum_tx
      FROM incoming entry
      CROSS JOIN quota
      WHERE (quota.interface_mode = 'auto' AND entry.is_default_physical)
         OR (
           quota.interface_mode = 'explicit'
           AND EXISTS (
             SELECT 1
             FROM jsonb_array_elements_text(quota.monitored_interfaces)
               AS monitored(name)
             WHERE monitored.name = entry.name
           )
         )
    ),
    candidate AS (
      SELECT
        quota.server_id,
        quota.quota_bytes,
        quota.billing_mode,
        quota.multiplier,
        quota.adjustment_bytes,
        quota.exhausted_action,
        quota.bypass_until_period_end,
        quota.suspended_at,
        quota.suspend_reason,
        quota.warning_thresholds,
        quota.last_alert_threshold,
        billed.sum_rx,
        billed.sum_tx,
        LEAST(
          quota.period_rx_bytes::numeric + billed.sum_rx::numeric,
          ${BIGINT_MAX}::numeric
        )::bigint AS new_rx,
        LEAST(
          quota.period_tx_bytes::numeric + billed.sum_tx::numeric,
          ${BIGINT_MAX}::numeric
        )::bigint AS new_tx
      FROM quota CROSS JOIN billed
    ),
    target AS MATERIALIZED (
      SELECT
        candidate.*,
        ${billedUsageSql({
          billingMode: sql`candidate.billing_mode`,
          rxBytes: sql`candidate.new_rx`,
          txBytes: sql`candidate.new_tx`,
          multiplier: sql`candidate.multiplier`,
          adjustmentBytes: sql`candidate.adjustment_bytes`,
        })} AS used
      FROM candidate
    ),
    decision AS MATERIALIZED (
      SELECT
        target.*,
        (
          target.used >= target.quota_bytes
          AND target.exhausted_action = 'suspend'
          AND NOT target.bypass_until_period_end
          AND target.suspended_at IS NULL
        ) AS should_suspend
      FROM target
    ),
    claim AS (
      INSERT INTO server_host_traffic_report (
        server_id, report_id, content_hash, rx_bytes, tx_bytes, created_at
      )
      SELECT
        decision.server_id,
        ${report.reportId}::text,
        ${contentHash}::text,
        decision.sum_rx,
        decision.sum_tx,
        ${nowIso}::timestamp
      FROM decision
      ON CONFLICT (server_id, report_id) DO NOTHING
      RETURNING 1
    ),
    quota_update AS (
      UPDATE server_traffic_quota
      SET
        period_rx_bytes = decision.new_rx,
        period_tx_bytes = decision.new_tx,
        last_reported_at = ${nowIso}::timestamp,
        observed_interfaces = ${observedJson}::jsonb,
        updated_at = ${nowIso}::timestamp,
        suspended_at = CASE
          WHEN decision.should_suspend THEN ${nowIso}::timestamp
          ELSE server_traffic_quota.suspended_at
        END,
        suspend_reason = CASE
          WHEN decision.should_suspend THEN 'quota_exhausted'
          ELSE server_traffic_quota.suspend_reason
        END
      FROM decision
      WHERE server_traffic_quota.server_id = decision.server_id
        AND EXISTS (SELECT 1 FROM claim)
      RETURNING
        decision.used AS used,
        decision.quota_bytes AS quota_bytes,
        decision.warning_thresholds AS warning_thresholds,
        decision.last_alert_threshold AS last_alert_threshold,
        decision.exhausted_action AS exhausted_action,
        decision.bypass_until_period_end AS bypass_until_period_end,
        decision.should_suspend AS suspended_now
    ),
    daily AS (
      INSERT INTO server_host_traffic_daily (
        server_id, day, rx_bytes, tx_bytes, updated_at
      )
      SELECT
        decision.server_id,
        ${day}::date,
        decision.sum_rx,
        decision.sum_tx,
        ${nowIso}::timestamp
      FROM decision
      WHERE EXISTS (SELECT 1 FROM claim)
      ON CONFLICT (server_id, day) DO UPDATE SET
        rx_bytes = LEAST(
          server_host_traffic_daily.rx_bytes::numeric
            + EXCLUDED.rx_bytes::numeric,
          ${BIGINT_MAX}::numeric
        )::bigint,
        tx_bytes = LEAST(
          server_host_traffic_daily.tx_bytes::numeric
            + EXCLUDED.tx_bytes::numeric,
          ${BIGINT_MAX}::numeric
        )::bigint,
        updated_at = EXCLUDED.updated_at
      RETURNING 1
    ),
    existing AS (
      SELECT content_hash FROM server_host_traffic_report
      WHERE server_id = ${serverId}::text
        AND report_id = ${report.reportId}::text
    )
    SELECT
      (SELECT count(*)::int FROM fence) AS fenced,
      (SELECT count(*)::int FROM quota) AS quota_exists,
      (SELECT count(*)::int FROM claim) AS claimed,
      (SELECT count(*)::int FROM daily) AS daily_rows,
      (SELECT content_hash FROM existing) AS existing_hash,
      (SELECT used FROM quota_update) AS used,
      (SELECT quota_bytes FROM quota_update) AS quota_bytes,
      (SELECT warning_thresholds FROM quota_update) AS warning_thresholds,
      (SELECT last_alert_threshold FROM quota_update) AS last_alert_threshold,
      (SELECT exhausted_action FROM quota_update) AS exhausted_action,
      (SELECT bypass_until_period_end FROM quota_update)
        AS bypass_until_period_end,
      (SELECT suspended_now FROM quota_update) AS suspended_now
  `;

  // A pruned ledger row, or a concurrent claim that committed after this
  // statement's snapshot was taken, can make the conflict lookup see nothing;
  // one more attempt then applies or reports the now-visible replay.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const [row] = await executeRows<HostTrafficRow>(database, statement);
    if (!row) {
      throw new Error("host traffic statement returned no row");
    }
    if (resumed) {
      await runTrafficTransition(transition, database, serverId, "resumed");
    }
    if (Number(row.fenced) === 0) {
      return { result: "fenced", resumed };
    }
    if (Number(row.quota_exists) === 0) {
      return { result: "no_quota", resumed };
    }

    if (Number(row.claimed) > 0) {
      const usedBytes = numeric(row.used, -1);
      const quotaBytes = numeric(row.quota_bytes, -1);
      let crossedThreshold: number | null = null;
      const suspendedNow = Boolean(row.suspended_now);
      // Values beyond Number.MAX_SAFE_INTEGER committed but cannot be
      // evaluated safely; the report is already durable, so only the
      // advisory work is skipped.
      const evaluable =
        Number.isSafeInteger(usedBytes) &&
        Number.isSafeInteger(quotaBytes) &&
        usedBytes >= 0 &&
        quotaBytes > 0;
      if (evaluable) {
        const evaluation = evaluateQuota({
          usedBytes,
          quotaBytes,
          warningThresholds: warningThresholds(row.warning_thresholds),
          lastAlertThreshold: row.last_alert_threshold,
          exhaustedAction: row.exhausted_action ?? "suspend",
          bypassUntilPeriodEnd: Boolean(row.bypass_until_period_end),
          suspendedAt: suspendedNow ? now : null,
          suspendReason: suspendedNow ? ("quota_exhausted" as const) : null,
        });
        crossedThreshold = evaluation.crossedThreshold;
      }

      await postCommit(
        database,
        serverId,
        crossedThreshold,
        usedBytes,
        quotaBytes,
        suspendedNow,
        transition,
      );

      return {
        result: "applied",
        usedBytes,
        quotaBytes,
        suspendedNow,
        crossedThreshold,
        resumed,
      };
    }

    let existingHash = row.existing_hash;
    if (existingHash === null) {
      const [existing] = await database
        .select({ contentHash: serverHostTrafficReport.contentHash })
        .from(serverHostTrafficReport)
        .where(
          and(
            eq(serverHostTrafficReport.serverId, serverId),
            eq(serverHostTrafficReport.reportId, report.reportId),
          ),
        );
      existingHash = existing?.contentHash ?? null;
      if (existingHash === null) continue;
    }
    return {
      result: existingHash === contentHash ? "duplicate" : "conflict",
      resumed,
    };
  }
  throw new Error("host traffic report could not be recorded");
}

/**
 * Best-effort follow-ups for one applied report. Each step is isolated: a
 * failed advisory write is logged and never changes the already-committed
 * ingest result or the agent's acknowledgement.
 */
async function postCommit(
  database: DbHandle,
  serverId: string,
  crossedThreshold: number | null,
  usedBytes: number,
  quotaBytes: number,
  suspendedNow: boolean,
  transition: ServerTrafficTransition,
): Promise<void> {
  if (crossedThreshold !== null) {
    try {
      await recordThresholdAudit(
        database,
        serverId,
        crossedThreshold,
        usedBytes,
        quotaBytes,
      );
    } catch (error) {
      logAuditFailure("threshold", serverId, error);
    }
  }
  if (!suspendedNow) return;
  try {
    await recordSystemAudit(database, "server.traffic_suspend", serverId, {
      serverId,
      threshold: 100,
      usedBytes,
      quotaBytes,
    });
  } catch (error) {
    logAuditFailure("suspend", serverId, error);
  }
  await runTrafficTransition(transition, database, serverId, "suspended");
}

/**
 * Records a committed quota transition and pushes `config.notify` to every
 * affected server. The transition helper only ever reads the already
 * committed quota row; a failure here is logged with the server id and a
 * bounded message and can never change the ingest result or the ack.
 */
async function runTrafficTransition(
  transition: ServerTrafficTransition,
  database: DbHandle,
  serverId: string,
  change: "suspended" | "resumed",
): Promise<void> {
  try {
    await transition({
      serverId,
      change,
      reason: "quota_exhausted",
      database,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message.slice(0, 200) : "unknown error";
    console.warn(
      `[server-host-traffic] ${change} transition failed for ${serverId}: ${message}`,
    );
  }
}

/**
 * Advances `last_alert_threshold` monotonically and audits the crossing only
 * when this call won the conditional update, so concurrent reports never
 * duplicate the row. Failures are logged and swallowed.
 */
async function recordThresholdAudit(
  database: DbHandle,
  serverId: string,
  threshold: number,
  usedBytes: number,
  quotaBytes: number,
): Promise<void> {
  const rows = await executeRows<{ last_alert_threshold: number }>(
    database,
    sql`
      UPDATE server_traffic_quota
      SET last_alert_threshold = ${threshold}
      WHERE server_id = ${serverId}::text
        AND (
          last_alert_threshold IS NULL
          OR last_alert_threshold < ${threshold}
        )
      RETURNING last_alert_threshold
    `,
  );
  if (rows.length === 0) return;
  await recordSystemAudit(database, "server.traffic_threshold", serverId, {
    serverId,
    threshold,
    usedBytes,
    quotaBytes,
  });
}

/** A system-written audit row has no admin actor and carries no secrets. */
export async function recordSystemAudit(
  database: DbHandle,
  action: AdminAuditAction,
  serverId: string,
  input: {
    serverId: string;
    threshold: number;
    usedBytes: number;
    quotaBytes: number;
  },
): Promise<void> {
  try {
    await database.insert(adminAuditLog).values({
      id: randomUUID(),
      actorUserId: null,
      actorEmail: null,
      action,
      targetType: "server",
      targetId: serverId,
      status: "success",
      input,
      metadata: null,
      durationMs: 0,
    });
  } catch (error) {
    logAuditFailure(action, serverId, error);
  }
}

function logAuditFailure(
  operation: string,
  serverId: string,
  error: unknown,
): void {
  const message =
    error instanceof Error ? error.message.slice(0, 200) : "unknown error";
  console.warn(
    `[server-host-traffic] ${operation} audit failed for ${serverId}: ${message}`,
  );
}

/**
 * Removes expired report ledger rows (30 days) and daily totals (400 days),
 * oldest first, in at most `maxBatches` batches of `batchSize` rows per table.
 * The returned count is the total removed. The report index and the daily day
 * index serve the scans; the bounds cap the work and locks of one call.
 */
export async function pruneServerHostTrafficLedger(
  options: { now: Date; batchSize: number; maxBatches: number },
  database: DbHandle = db,
): Promise<number> {
  const { now, batchSize, maxBatches } = options;
  if (!Number.isFinite(now.getTime())) {
    throw new RangeError("now must be a valid Date");
  }
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new RangeError("batchSize must be a positive safe integer");
  }
  if (!Number.isSafeInteger(maxBatches) || maxBatches <= 0) {
    throw new RangeError("maxBatches must be a positive safe integer");
  }

  const reportCutoff = new Date(
    now.getTime() - SERVER_HOST_TRAFFIC_REPORT_RETENTION_DAYS * MS_PER_DAY,
  ).toISOString();
  const dailyCutoff = new Date(
    now.getTime() - SERVER_HOST_TRAFFIC_DAILY_RETENTION_DAYS * MS_PER_DAY,
  )
    .toISOString()
    .slice(0, 10);

  let removed = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const rows = await executeRows<{ n: number }>(
      database,
      sql`
        WITH expired AS (
          SELECT server_id, report_id
          FROM server_host_traffic_report
          WHERE created_at < ${reportCutoff}::timestamp
          ORDER BY created_at
          LIMIT ${batchSize}::int
        ),
        deleted AS (
          DELETE FROM server_host_traffic_report report
          USING expired
          WHERE report.server_id = expired.server_id
            AND report.report_id = expired.report_id
          RETURNING 1
        )
        SELECT count(*)::int AS n FROM deleted
      `,
    );
    const count = Number(rows[0]?.n ?? 0);
    removed += count;
    if (count < batchSize) break;
  }

  for (let batch = 0; batch < maxBatches; batch += 1) {
    const rows = await executeRows<{ n: number }>(
      database,
      sql`
        WITH expired AS (
          SELECT server_id, day
          FROM server_host_traffic_daily
          WHERE day < ${dailyCutoff}::date
          ORDER BY day
          LIMIT ${batchSize}::int
        ),
        deleted AS (
          DELETE FROM server_host_traffic_daily daily
          USING expired
          WHERE daily.server_id = expired.server_id
            AND daily.day = expired.day
          RETURNING 1
        )
        SELECT count(*)::int AS n FROM deleted
      `,
    );
    const count = Number(rows[0]?.n ?? 0);
    removed += count;
    if (count < batchSize) break;
  }

  return removed;
}
