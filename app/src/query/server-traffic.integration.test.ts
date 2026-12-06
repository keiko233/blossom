/**
 * Admin traffic quota server functions against a real PostgreSQL.
 *
 * Skipped unless `BLOSSOM_TEST_DATABASE_URL` points at a DISPOSABLE database
 * with the migrations applied. This suite deletes rows from the server,
 * quota, cycle, daily, config-change and audit tables. Its database name must
 * begin with `blossom_test`, and `BLOSSOM_TEST_CONFIRM_DISPOSABLE` must be
 * `yes`. See docs/development/testing.md for the throwaway-cluster recipe.
 */
import pg from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { Database } from "@/db";

const pgUrl = process.env.BLOSSOM_TEST_DATABASE_URL;

if (pgUrl) {
  if (process.env.BLOSSOM_TEST_CONFIRM_DISPOSABLE !== "yes") {
    throw new Error(
      "Server traffic admin integration tests require explicit disposable database confirmation",
    );
  }
  if (
    !decodeURIComponent(new URL(pgUrl).pathname.slice(1)).startsWith(
      "blossom_test",
    )
  ) {
    throw new Error(
      "Server traffic admin integration tests require a database named blossom_test*",
    );
  }
}

const hoisted = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({
  get db() {
    return hoisted.db;
  },
}));
vi.mock("@tanstack/react-start", () => ({
  createServerOnlyFn: (fn: unknown) => fn,
  createServerFn: () => {
    const builder = {
      middleware: () => builder,
      validator: () => builder,
      handler: (fn: unknown) => fn,
    };
    return builder;
  },
}));
vi.mock("@/lib/admin-audit-middleware", () => ({
  adminAudit: () => async (context: unknown) => context,
}));
vi.mock("@/lib/ensure-admin", () => ({ ensureAdmin: vi.fn() }));

import { summarizeTrafficAlerts } from "@/lib/admin-overview";
import type { ServerTrafficQuotaInput } from "@/lib/server-traffic-schema";

import { getAdminOverview } from "./admin-overview";
import type { ServerTrafficTransition } from "./server-host-traffic";
import {
  alignServerTrafficUsageImpl,
  deleteServerTrafficQuotaImpl,
  getServerTrafficImpl,
  listServerTrafficSummariesImpl,
  resetServerTrafficPeriodImpl,
  resumeServerTrafficImpl,
  saveServerTrafficQuotaImpl,
  setServerTrafficBypassImpl,
  suspendServerTrafficImpl,
} from "./server-traffic-service";
import { applyServerTrafficSuspensionChange } from "./server-traffic-state";

const admin = new pg.Pool({ connectionString: pgUrl, max: 4 });

const NOW = new Date("2026-12-05T12:00:00.000Z");
const LATER = new Date("2026-12-05T13:00:00.000Z");
const PERIOD_START = "2026-12-01T00:00:00.000Z";
const PERIOD_END = "2027-01-01T00:00:00.000Z";

let database: Database;

function input(
  overrides: Partial<ServerTrafficQuotaInput> = {},
): ServerTrafficQuotaInput {
  return {
    serverId: "srv-admin-traffic",
    quotaBytes: 1_000,
    billingMode: "bidirectional",
    multiplier: 1,
    interfaceMode: "auto",
    monitoredInterfaces: [],
    resetPeriod: "monthly",
    resetDay: 1,
    resetTimezone: "UTC",
    exhaustedAction: "suspend",
    autoResumeOnReset: true,
    warningThresholds: [80, 95],
    ...overrides,
  };
}

async function seedServer(serverId: string) {
  await admin.query(
    `insert into server (id, name, address) values ($1, $1, '192.0.2.20')`,
    [serverId],
  );
}

/** The transition seam: records the effect, never touches the database. */
function transitions(): {
  calls: Array<{ serverId: string; change: string; reason: string }>;
  fn: ServerTrafficTransition;
} {
  const calls: Array<{ serverId: string; change: string; reason: string }> = [];
  return {
    calls,
    fn: async (entry) => {
      calls.push({
        serverId: entry.serverId,
        change: entry.change,
        reason: entry.reason,
      });
      return { notifiedServerIds: [entry.serverId] };
    },
  };
}

/** Tracks calls and delegates to the real transition with a no-op notifier. */
function realTransitions(): {
  calls: Array<{ serverId: string; change: string; reason: string }>;
  fn: ServerTrafficTransition;
} {
  const tracked = transitions();
  return {
    calls: tracked.calls,
    fn: async (entry) => {
      await tracked.fn(entry);
      return applyServerTrafficSuspensionChange(entry, {
        notify: async () => {},
      });
    },
  };
}

interface QuotaRow {
  quota_bytes: string;
  billing_mode: string;
  multiplier: number;
  reset_period: string;
  reset_day: number;
  reset_timezone: string;
  current_period_start: Date;
  current_period_end: Date | null;
  rx: string;
  tx: string;
  adjustment: string;
  suspended_at: Date | null;
  suspend_reason: string | null;
  bypass_until_period_end: boolean;
  last_alert_threshold: number | null;
}

async function quotaRow(serverId: string): Promise<QuotaRow | undefined> {
  const { rows } = await admin.query(
    `select
       quota_bytes::text as quota_bytes, billing_mode,
       multiplier::float8 as multiplier, reset_period, reset_day,
       reset_timezone, current_period_start, current_period_end,
       period_rx_bytes::text as rx, period_tx_bytes::text as tx,
       adjustment_bytes::text as adjustment, suspended_at, suspend_reason,
       bypass_until_period_end, last_alert_threshold
     from server_traffic_quota where server_id = $1`,
    [serverId],
  );
  return rows[0] as QuotaRow | undefined;
}

async function cycles(serverId: string) {
  const { rows } = await admin.query(
    `select
       period_start, period_end, rx_bytes::text as rx, tx_bytes::text as tx,
       adjustment_bytes::text as adjustment, billed_bytes::text as billed,
       close_reason
     from server_traffic_cycle
     where server_id = $1
     order by period_start`,
    [serverId],
  );
  return rows as Array<{
    period_start: Date;
    period_end: Date | null;
    rx: string;
    tx: string;
    adjustment: string;
    billed: string;
    close_reason: string;
  }>;
}

async function audits(action: string) {
  const { rows } = await admin.query(
    `select 1 from admin_audit_log where action = $1`,
    [action],
  );
  return rows.length;
}

async function resetData() {
  await admin.query(`
    delete from admin_audit_log;
    delete from config_change;
    delete from node;
    delete from server;
  `);
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

describe.skipIf(!pgUrl)("server traffic admin functions", () => {
  let close: () => Promise<unknown>;

  beforeAll(async () => {
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const pool = new pg.Pool({ connectionString: pgUrl, max: 16 });
    hoisted.db = drizzle({ client: pool });
    database = hoisted.db as Database;
    close = () => pool.end();
  });

  afterAll(async () => {
    await resetData();
    await close();
    await admin.end();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(resetData);

  it("creates a quota with the period containing now", async () => {
    await seedServer("srv-admin-traffic");
    const result = await saveServerTrafficQuotaImpl(input(), {
      database,
      now: NOW,
      transition: transitions().fn,
    });

    expect(result.ok).toBe(true);
    const row = await quotaRow("srv-admin-traffic");
    expect(row).toMatchObject({
      quota_bytes: "1000",
      reset_period: "monthly",
      reset_day: 1,
      reset_timezone: "UTC",
    });
    expect(iso(row!.current_period_start)).toBe(PERIOD_START);
    expect(iso(row!.current_period_end)).toBe(PERIOD_END);
    expect(result.ok && result.traffic.state).toBe("ok");
  });

  it("keeps counters and recomputes the end when the schedule changes", async () => {
    await seedServer("srv-admin-traffic");
    await saveServerTrafficQuotaImpl(input(), { database, now: NOW });
    await admin.query(
      `update server_traffic_quota
       set period_rx_bytes = 50, period_tx_bytes = 10, adjustment_bytes = 5
       where server_id = $1`,
      ["srv-admin-traffic"],
    );

    const result = await saveServerTrafficQuotaImpl(input({ resetDay: 15 }), {
      database,
      now: NOW,
    });
    const row = await quotaRow("srv-admin-traffic");
    expect(Number(row!.rx)).toBe(50);
    expect(Number(row!.tx)).toBe(10);
    expect(Number(row!.adjustment)).toBe(5);
    expect(iso(row!.current_period_start)).toBe(PERIOD_START);
    expect(iso(row!.current_period_end)).toBe("2026-12-15T00:00:00.000Z");
    expect(result.ok).toBe(true);
  });

  it("clears the end for a never-resetting schedule", async () => {
    await seedServer("srv-admin-traffic");
    await saveServerTrafficQuotaImpl(input(), { database, now: NOW });
    await saveServerTrafficQuotaImpl(input({ resetPeriod: "none" }), {
      database,
      now: NOW,
    });
    const row = await quotaRow("srv-admin-traffic");
    expect(row!.current_period_end).toBeNull();
  });

  it("suspends when usage reaches the quota and resumes when it is raised", async () => {
    await seedServer("srv-admin-traffic");
    const transition = realTransitions();
    await saveServerTrafficQuotaImpl(input({ quotaBytes: 100 }), {
      database,
      now: NOW,
      transition: transition.fn,
    });
    await admin.query(
      `update server_traffic_quota set period_rx_bytes = 100
       where server_id = $1`,
      ["srv-admin-traffic"],
    );

    await saveServerTrafficQuotaImpl(input({ quotaBytes: 100 }), {
      database,
      now: NOW,
      transition: transition.fn,
    });
    let row = await quotaRow("srv-admin-traffic");
    expect(row!.suspend_reason).toBe("quota_exhausted");
    expect(iso(row!.suspended_at)).toBe(NOW.toISOString());
    expect(transition.calls).toContainEqual({
      serverId: "srv-admin-traffic",
      change: "suspended",
      reason: "quota_exhausted",
    });
    expect(await audits("server.traffic_suspend")).toBe(1);

    await saveServerTrafficQuotaImpl(input({ quotaBytes: 200 }), {
      database,
      now: LATER,
      transition: transition.fn,
    });
    row = await quotaRow("srv-admin-traffic");
    expect(row!.suspended_at).toBeNull();
    expect(row!.suspend_reason).toBeNull();
    expect(transition.calls).toContainEqual({
      serverId: "srv-admin-traffic",
      change: "resumed",
      reason: "quota_exhausted",
    });
    expect(await audits("server.traffic_resume")).toBe(1);
  });

  it("never suspends a notify-only policy and never resumes a manual suspension", async () => {
    await seedServer("srv-admin-traffic");
    const transition = transitions();
    await saveServerTrafficQuotaImpl(
      input({ quotaBytes: 100, exhaustedAction: "notify_only" }),
      { database, now: NOW, transition: transition.fn },
    );
    await admin.query(
      `update server_traffic_quota set period_rx_bytes = 100
       where server_id = $1`,
      ["srv-admin-traffic"],
    );
    await saveServerTrafficQuotaImpl(
      input({ quotaBytes: 100, exhaustedAction: "notify_only" }),
      { database, now: NOW, transition: transition.fn },
    );
    expect((await quotaRow("srv-admin-traffic"))!.suspended_at).toBeNull();

    await admin.query(
      `update server_traffic_quota
       set suspended_at = $2::timestamp, suspend_reason = 'manual'
       where server_id = $1`,
      ["srv-admin-traffic", NOW.toISOString()],
    );
    await saveServerTrafficQuotaImpl(
      input({ quotaBytes: 1_000, exhaustedAction: "suspend" }),
      { database, now: NOW, transition: transition.fn },
    );
    const row = await quotaRow("srv-admin-traffic");
    expect(row!.suspend_reason).toBe("manual");
    expect(iso(row!.suspended_at)).toBe(NOW.toISOString());
  });

  it("suspends when the quota is lowered below current usage", async () => {
    await seedServer("srv-admin-traffic");
    const transition = transitions();
    await saveServerTrafficQuotaImpl(input({ quotaBytes: 500 }), {
      database,
      now: NOW,
      transition: transition.fn,
    });
    await admin.query(
      `update server_traffic_quota set period_rx_bytes = 300
       where server_id = $1`,
      ["srv-admin-traffic"],
    );

    await saveServerTrafficQuotaImpl(input({ quotaBytes: 200 }), {
      database,
      now: LATER,
      transition: transition.fn,
    });
    const row = await quotaRow("srv-admin-traffic");
    expect(row!.suspend_reason).toBe("quota_exhausted");
    expect(iso(row!.suspended_at)).toBe(LATER.toISOString());
    expect(transition.calls.at(-1)).toEqual({
      serverId: "srv-admin-traffic",
      change: "suspended",
      reason: "quota_exhausted",
    });
  });

  it("bypasses and un-bypasses an exhausted quota", async () => {
    await seedServer("srv-admin-traffic");
    const transition = transitions();
    await saveServerTrafficQuotaImpl(input({ quotaBytes: 100 }), {
      database,
      now: NOW,
      transition: transition.fn,
    });
    await admin.query(
      `update server_traffic_quota set period_rx_bytes = 100
       where server_id = $1`,
      ["srv-admin-traffic"],
    );
    await saveServerTrafficQuotaImpl(input({ quotaBytes: 100 }), {
      database,
      now: NOW,
      transition: transition.fn,
    });

    await setServerTrafficBypassImpl(
      { serverId: "srv-admin-traffic", bypass: true },
      { database, now: NOW, transition: transition.fn },
    );
    expect((await quotaRow("srv-admin-traffic"))!.suspended_at).toBeNull();
    expect(transition.calls.at(-1)).toEqual({
      serverId: "srv-admin-traffic",
      change: "resumed",
      reason: "quota_exhausted",
    });

    await setServerTrafficBypassImpl(
      { serverId: "srv-admin-traffic", bypass: false },
      { database, now: NOW, transition: transition.fn },
    );
    expect((await quotaRow("srv-admin-traffic"))!.suspend_reason).toBe(
      "quota_exhausted",
    );
    expect(transition.calls.at(-1)).toEqual({
      serverId: "srv-admin-traffic",
      change: "suspended",
      reason: "quota_exhausted",
    });
  });

  it("aligns usage to the provider number and re-evaluates", async () => {
    await seedServer("srv-admin-traffic");
    await saveServerTrafficQuotaImpl(input({ quotaBytes: 250 }), {
      database,
      now: NOW,
    });
    await admin.query(
      `update server_traffic_quota set period_rx_bytes = 100
       where server_id = $1`,
      ["srv-admin-traffic"],
    );

    const result = await alignServerTrafficUsageImpl(
      { serverId: "srv-admin-traffic", providerUsedBytes: 250 },
      { database, now: NOW },
    );
    expect((await quotaRow("srv-admin-traffic"))!.suspended_at).not.toBeNull();
    expect(result.ok && result.traffic.period).toMatchObject({
      adjustmentBytes: 150,
      usedBytes: 250,
    });
  });

  it("manual suspend does not overwrite a quota suspension", async () => {
    await seedServer("srv-admin-traffic");
    const transition = transitions();
    await saveServerTrafficQuotaImpl(input({ quotaBytes: 100 }), {
      database,
      now: NOW,
      transition: transition.fn,
    });
    await admin.query(
      `update server_traffic_quota set period_rx_bytes = 100
       where server_id = $1`,
      ["srv-admin-traffic"],
    );
    await saveServerTrafficQuotaImpl(input({ quotaBytes: 100 }), {
      database,
      now: NOW,
      transition: transition.fn,
    });
    const suspendedAt = (await quotaRow("srv-admin-traffic"))!.suspended_at;

    await suspendServerTrafficImpl(
      { serverId: "srv-admin-traffic" },
      { database, now: NOW, transition: transition.fn },
    );
    const row = await quotaRow("srv-admin-traffic");
    expect(row!.suspend_reason).toBe("quota_exhausted");
    expect(row!.suspended_at).toEqual(suspendedAt);
  });

  it("manual suspend from serving records a manual suspension", async () => {
    await seedServer("srv-admin-traffic");
    const transition = transitions();
    await saveServerTrafficQuotaImpl(input(), {
      database,
      now: NOW,
      transition: transition.fn,
    });

    await suspendServerTrafficImpl(
      { serverId: "srv-admin-traffic" },
      { database, now: NOW, transition: transition.fn },
    );
    const row = await quotaRow("srv-admin-traffic");
    expect(row!.suspend_reason).toBe("manual");
    expect(iso(row!.suspended_at)).toBe(NOW.toISOString());
    expect(transition.calls.at(-1)).toEqual({
      serverId: "srv-admin-traffic",
      change: "suspended",
      reason: "manual",
    });

    const resumed = await resumeServerTrafficImpl(
      { serverId: "srv-admin-traffic" },
      { database, now: NOW, transition: transition.fn },
    );
    expect(resumed).toMatchObject({ ok: true, bypassed: false });
    expect((await quotaRow("srv-admin-traffic"))!.suspended_at).toBeNull();
    expect(transition.calls.at(-1)).toEqual({
      serverId: "srv-admin-traffic",
      change: "resumed",
      reason: "manual",
    });
  });

  it("manual resume clears any suspension and bypasses a still-exhausted quota", async () => {
    await seedServer("srv-admin-traffic");
    await saveServerTrafficQuotaImpl(input({ quotaBytes: 100 }), {
      database,
      now: NOW,
    });
    await admin.query(
      `update server_traffic_quota set period_rx_bytes = 100
       where server_id = $1`,
      ["srv-admin-traffic"],
    );

    const result = await resumeServerTrafficImpl(
      { serverId: "srv-admin-traffic" },
      { database, now: NOW },
    );
    expect(result).toMatchObject({ ok: true, bypassed: true });
    const row = await quotaRow("srv-admin-traffic");
    expect(row!.suspended_at).toBeNull();
    expect(row!.bypass_until_period_end).toBe(true);
  });

  it("manual reset archives the partial period and starts a new one", async () => {
    await seedServer("srv-admin-traffic");
    const transition = transitions();
    await saveServerTrafficQuotaImpl(input({ quotaBytes: 100 }), {
      database,
      now: NOW,
      transition: transition.fn,
    });
    await admin.query(
      `update server_traffic_quota
       set period_rx_bytes = 200, period_tx_bytes = 50,
           adjustment_bytes = -20, bypass_until_period_end = true,
           suspended_at = $2::timestamp, suspend_reason = 'quota_exhausted'
       where server_id = $1`,
      ["srv-admin-traffic", NOW.toISOString()],
    );

    const result = await resetServerTrafficPeriodImpl(
      { serverId: "srv-admin-traffic", keepAdjustment: false },
      { database, now: NOW, transition: transition.fn },
    );
    expect(result.ok).toBe(true);
    const archived = await cycles("srv-admin-traffic");
    expect(archived).toHaveLength(1);
    expect(archived[0]).toMatchObject({
      close_reason: "manual_reset",
      adjustment: "-20",
      billed: "230",
    });
    expect(iso(archived[0]!.period_end)).toBe(NOW.toISOString());
    const row = await quotaRow("srv-admin-traffic");
    expect(Number(row!.rx)).toBe(0);
    expect(Number(row!.tx)).toBe(0);
    expect(Number(row!.adjustment)).toBe(0);
    expect(row!.bypass_until_period_end).toBe(false);
    expect(row!.suspended_at).toBeNull();
    expect(iso(row!.current_period_start)).toBe(NOW.toISOString());
    expect(transition.calls.at(-1)).toEqual({
      serverId: "srv-admin-traffic",
      change: "resumed",
      reason: "quota_exhausted",
    });
  });

  it("keeps the adjustment when asked and returns a conflict on a repeat reset", async () => {
    await seedServer("srv-admin-traffic");
    await saveServerTrafficQuotaImpl(input(), { database, now: NOW });
    await admin.query(
      `update server_traffic_quota set adjustment_bytes = 7
       where server_id = $1`,
      ["srv-admin-traffic"],
    );
    await resetServerTrafficPeriodImpl(
      { serverId: "srv-admin-traffic", keepAdjustment: true },
      { database, now: NOW },
    );
    expect((await quotaRow("srv-admin-traffic"))!.adjustment).toBe("7");

    const repeat = await resetServerTrafficPeriodImpl(
      { serverId: "srv-admin-traffic", keepAdjustment: false },
      { database, now: NOW },
    );
    expect(repeat).toEqual({ ok: false, reason: "conflict" });
  });

  it("manual reset of a never-resetting quota leaves no period end", async () => {
    await seedServer("srv-admin-traffic");
    await saveServerTrafficQuotaImpl(input({ resetPeriod: "none" }), {
      database,
      now: NOW,
    });
    await admin.query(
      `update server_traffic_quota set period_rx_bytes = 10
       where server_id = $1`,
      ["srv-admin-traffic"],
    );

    const result = await resetServerTrafficPeriodImpl(
      { serverId: "srv-admin-traffic", keepAdjustment: false },
      { database, now: LATER },
    );
    expect(result.ok).toBe(true);
    const row = await quotaRow("srv-admin-traffic");
    expect(row!.current_period_end).toBeNull();
    expect(iso(row!.current_period_start)).toBe(LATER.toISOString());
  });

  it("deletes the quota and resumes a suspended server first", async () => {
    await seedServer("srv-admin-traffic");
    const transition = transitions();
    await saveServerTrafficQuotaImpl(input(), {
      database,
      now: NOW,
      transition: transition.fn,
    });
    await admin.query(
      `update server_traffic_quota
       set suspended_at = $2::timestamp, suspend_reason = 'manual'
       where server_id = $1`,
      ["srv-admin-traffic", NOW.toISOString()],
    );

    const result = await deleteServerTrafficQuotaImpl(
      { serverId: "srv-admin-traffic" },
      { database, now: NOW, transition: transition.fn },
    );
    expect(result).toEqual({ ok: true, deleted: true });
    expect(await quotaRow("srv-admin-traffic")).toBeUndefined();
    expect(transition.calls.at(-1)).toEqual({
      serverId: "srv-admin-traffic",
      change: "resumed",
      reason: "manual",
    });
  });

  it("lazily rolls a due period on read", async () => {
    await seedServer("srv-admin-traffic");
    const transition = transitions();
    await admin.query(
      `insert into server_traffic_quota (
         server_id, quota_bytes, reset_period, reset_day, reset_timezone,
         current_period_start, current_period_end, period_rx_bytes,
         period_tx_bytes, suspended_at, suspend_reason
       ) values ($1, 1000, 'monthly', 1, 'UTC',
         '2026-11-01'::timestamp, '2026-12-01'::timestamp, 500, 0,
         $2::timestamp, 'quota_exhausted')`,
      ["srv-admin-traffic", NOW.toISOString()],
    );

    const detail = await getServerTrafficImpl(
      { serverId: "srv-admin-traffic" },
      { database, now: NOW, transition: transition.fn },
    );
    expect(detail).not.toBeNull();
    expect((await quotaRow("srv-admin-traffic"))!.suspended_at).toBeNull();
    expect((await cycles("srv-admin-traffic"))[0]?.close_reason).toBe(
      "rollover",
    );
    expect(transition.calls).toEqual([
      {
        serverId: "srv-admin-traffic",
        change: "resumed",
        reason: "quota_exhausted",
      },
    ]);
  });

  it("lists one summary per quota in server id order", async () => {
    await seedServer("srv-a");
    await seedServer("srv-b");
    await saveServerTrafficQuotaImpl(input({ serverId: "srv-a" }), {
      database,
      now: NOW,
    });
    await saveServerTrafficQuotaImpl(input({ serverId: "srv-b" }), {
      database,
      now: NOW,
    });

    const summaries = await listServerTrafficSummariesImpl({
      database,
      now: NOW,
    });
    expect(summaries.map((row) => row.serverId)).toEqual(["srv-a", "srv-b"]);

    const alerts = summarizeTrafficAlerts(summaries);
    expect(alerts.count).toBe(0);
  });

  it("never rolls a due period from the read-only summary path", async () => {
    await seedServer("srv-admin-traffic");
    await admin.query(
      `insert into server_traffic_quota (
         server_id, quota_bytes, reset_period, reset_day, reset_timezone,
         current_period_start, current_period_end,
         period_rx_bytes, period_tx_bytes, suspended_at, suspend_reason
       ) values ($1, 1000, 'monthly', 1, 'UTC',
         '2026-11-01'::timestamp, '2026-12-01'::timestamp, 500, 0,
         $2::timestamp, 'quota_exhausted')`,
      ["srv-admin-traffic", NOW.toISOString()],
    );

    await listServerTrafficSummariesImpl({ database, now: NOW });

    const row = await quotaRow("srv-admin-traffic");
    expect(iso(row!.current_period_start)).toBe("2026-11-01T00:00:00.000Z");
    expect(row!.suspend_reason).toBe("quota_exhausted");
    expect(await cycles("srv-admin-traffic")).toHaveLength(0);
  });

  it("extends the admin overview with traffic alerts", async () => {
    await seedServer("srv-admin-traffic");
    await saveServerTrafficQuotaImpl(input({ quotaBytes: 100 }), {
      database,
      now: NOW,
    });
    await admin.query(
      `update server_traffic_quota set period_rx_bytes = 100
       where server_id = $1`,
      ["srv-admin-traffic"],
    );

    const overview = await getAdminOverview();
    expect(overview.servers.trafficAlerts).toBe(1);
    expect(overview.servers.trafficQuotaTotal).toBe(1);
    expect(overview.trafficServers).toHaveLength(1);
    expect(overview.trafficServers[0]).toMatchObject({
      serverId: "srv-admin-traffic",
      serverName: "srv-admin-traffic",
      state: "exhausted",
    });
  });

  it("reads summaries with exactly two batched statements", async () => {
    await seedServer("srv-budget-a");
    await seedServer("srv-budget-b");
    await saveServerTrafficQuotaImpl(input({ serverId: "srv-budget-a" }), {
      database,
      now: NOW,
    });
    await saveServerTrafficQuotaImpl(input({ serverId: "srv-budget-b" }), {
      database,
      now: NOW,
    });

    const counts = countQueries(database);
    await listServerTrafficSummariesImpl({
      database: counts.database,
      now: NOW,
    });
    // One quota SELECT plus one daily aggregate SELECT, independent of the
    // server count; no per-server reads.
    expect(counts.byMethod).toEqual({ select: 2, execute: 0 });
  });
});

/** Wraps a Drizzle handle and counts its top-level query entry points. */
function countQueries(inner: Database): {
  database: Database;
  byMethod: { select: number; execute: number };
} {
  const byMethod = { select: 0, execute: 0 };
  const database = new Proxy(inner, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property !== "select" && property !== "execute") {
        return value.bind(target);
      }
      return (...args: unknown[]) => {
        byMethod[property] += 1;
        return (value as (...rest: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as Database;
  return { database, byMethod };
}
