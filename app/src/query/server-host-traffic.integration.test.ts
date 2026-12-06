/**
 * Host traffic ingestion against a real PostgreSQL.
 *
 * Skipped unless `BLOSSOM_TEST_DATABASE_URL` points at a DISPOSABLE database
 * with the migrations applied. This suite deletes rows from the server,
 * quota, cycle, host-traffic and audit tables. Its database name must begin
 * with `blossom_test`, and `BLOSSOM_TEST_CONFIRM_DISPOSABLE` must be `yes`.
 * The neon-http driver runs as well when `BLOSSOM_TEST_NEON_HTTP_URL` and
 * `BLOSSOM_TEST_NEON_HTTP_ENDPOINT` point at a `/sql` proxy in front of the
 * same database; see docs/development/testing.md.
 */
import type {
  BillingMode,
  ExhaustedAction,
} from "@blossom/domain/server-traffic";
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

const pgUrl = process.env.BLOSSOM_TEST_DATABASE_URL;
const neonUrl = process.env.BLOSSOM_TEST_NEON_HTTP_URL;
const neonEndpoint = process.env.BLOSSOM_TEST_NEON_HTTP_ENDPOINT;

if (pgUrl || neonUrl || neonEndpoint) {
  if (process.env.BLOSSOM_TEST_CONFIRM_DISPOSABLE !== "yes") {
    throw new Error(
      "Host traffic integration tests require explicit disposable database confirmation",
    );
  }
  for (const url of [pgUrl, neonUrl]) {
    if (
      url &&
      !decodeURIComponent(new URL(url).pathname.slice(1)).startsWith(
        "blossom_test",
      )
    ) {
      throw new Error(
        "Host traffic integration tests require a database named blossom_test*",
      );
    }
  }
}

const hoisted = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({
  get db() {
    return hoisted.db;
  },
}));

import type { AgentWsV2HostTrafficReportPayload } from "@blossom/contracts/agent-ws-v2";

import { currentAgentCredentialSql } from "./agent";
import {
  pruneServerHostTrafficLedger,
  recordHostTraffic,
  SERVER_HOST_TRAFFIC_DAILY_RETENTION_DAYS,
  SERVER_HOST_TRAFFIC_REPORT_RETENTION_DAYS,
  type HostTrafficOutcome,
  type ServerTrafficTransition,
} from "./server-host-traffic";
import type { ApplyServerTrafficSuspensionChangeInput } from "./server-traffic-state";

type Driver = "node-postgres" | "neon-http";
const drivers: Driver[] = ["node-postgres"];
if (pgUrl && neonUrl && neonEndpoint) drivers.push("neon-http");

const admin = new pg.Pool({ connectionString: pgUrl, max: 4 });

const SESSION = "session-0001";
const NOW = new Date("2026-12-05T12:00:00.000Z");
const PERIOD_START = "2026-12-01T00:00:00.000Z";
const PERIOD_END = "2027-01-01T00:00:00.000Z";

async function useDriver(driver: Driver) {
  if (driver === "node-postgres") {
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const pool = new pg.Pool({ connectionString: pgUrl, max: 16 });
    hoisted.db = drizzle({ client: pool });
    return () => pool.end();
  }
  const { neon, neonConfig } = await import("@neondatabase/serverless");
  const { drizzle } = await import("drizzle-orm/neon-http");
  neonConfig.fetchEndpoint = () => neonEndpoint!;
  hoisted.db = drizzle({ client: neon(neonUrl!) });
  return async () => {};
}

interface QuotaSeed {
  serverId: string;
  quotaBytes?: number;
  billingMode?: BillingMode;
  multiplier?: number;
  interfaceMode?: "auto" | "explicit";
  monitoredInterfaces?: string[];
  rx?: number;
  tx?: number;
  adjustment?: number;
  exhaustedAction?: ExhaustedAction;
  bypassUntilPeriodEnd?: boolean;
  suspendedAt?: string | null;
  suspendReason?: "quota_exhausted" | "manual" | null;
  warningThresholds?: number[];
  lastAlertThreshold?: number | null;
  currentStart?: string;
  currentEnd?: string | null;
}

async function seedServer(serverId: string, session = SESSION, enabled = true) {
  await admin.query(
    `insert into server (
       id, name, address, agent_token_hash, ws_session_id, enabled
     ) values ($1, $1, '192.0.2.1', $1 || '-hash', $2, $3)`,
    [serverId, session, enabled],
  );
}

async function seedQuota(seed: QuotaSeed) {
  await admin.query(
    `insert into server_traffic_quota (
       server_id, quota_bytes, billing_mode, multiplier, interface_mode,
       monitored_interfaces, reset_period, reset_day, reset_timezone,
       current_period_start, current_period_end,
       period_rx_bytes, period_tx_bytes, adjustment_bytes,
       exhausted_action, bypass_until_period_end, suspended_at,
       suspend_reason, warning_thresholds, last_alert_threshold
     ) values (
       $1, $2, $3, $4, $5, $6::jsonb, 'monthly', 1, 'UTC',
       $7::timestamp, $8::timestamp, $9, $10, $11,
       $12, $13, $14::timestamp, $15, $16::jsonb, $17
     )`,
    [
      seed.serverId,
      seed.quotaBytes ?? 1_000,
      seed.billingMode ?? "bidirectional",
      seed.multiplier ?? 1,
      seed.interfaceMode ?? "auto",
      JSON.stringify(seed.monitoredInterfaces ?? []),
      seed.currentStart ?? PERIOD_START,
      seed.currentEnd === undefined ? PERIOD_END : seed.currentEnd,
      seed.rx ?? 0,
      seed.tx ?? 0,
      seed.adjustment ?? 0,
      seed.exhaustedAction ?? "suspend",
      seed.bypassUntilPeriodEnd ?? false,
      seed.suspendedAt ?? null,
      seed.suspendReason ?? null,
      JSON.stringify(seed.warningThresholds ?? [80, 95]),
      seed.lastAlertThreshold ?? null,
    ],
  );
}

function report(
  reportId: string,
  interfaces: AgentWsV2HostTrafficReportPayload["interfaces"],
  windowEndedAt = "2026-12-05T10:01:00.000Z",
  start = "2026-12-05T10:00:00.000Z",
): AgentWsV2HostTrafficReportPayload {
  return {
    reportId,
    bootId: "6f1c-boot",
    windowStartedAt: start,
    windowEndedAt,
    interfaces,
  };
}

function iface(
  name: string,
  rxBytes: number,
  txBytes: number,
  isDefaultPhysical = false,
): AgentWsV2HostTrafficReportPayload["interfaces"][number] {
  return { name, rxBytes, txBytes, isDefaultPhysical };
}

function record(
  serverId: string,
  value: AgentWsV2HostTrafficReportPayload,
  options: {
    session?: string;
    now?: Date;
    database?: unknown;
    transition?: ServerTrafficTransition;
  } = {},
): Promise<HostTrafficOutcome> {
  return recordHostTraffic(
    {
      serverId,
      wsSessionId: options.session ?? SESSION,
      credentialFence: currentAgentCredentialSql(),
      report: value,
      now: options.now ?? NOW,
    },
    (options.database ?? hoisted.db) as Parameters<typeof recordHostTraffic>[1],
    {
      transition:
        options.transition ?? (async () => ({ notifiedServerIds: [] })),
    },
  );
}

interface QuotaRow {
  period_rx_bytes: string;
  period_tx_bytes: string;
  adjustment_bytes: string;
  observed_interfaces: unknown;
  last_alert_threshold: number | null;
  suspended_at: Date | null;
  suspend_reason: string | null;
  current_period_start: Date;
  current_period_end: Date | null;
  last_reported_at: Date | null;
}

async function quotaRow(serverId: string): Promise<QuotaRow> {
  const { rows } = await admin.query(
    `select
       period_rx_bytes::text, period_tx_bytes::text, adjustment_bytes::text,
       observed_interfaces, last_alert_threshold, suspended_at,
       suspend_reason, current_period_start, current_period_end,
       last_reported_at
     from server_traffic_quota where server_id = $1`,
    [serverId],
  );
  return rows[0] as QuotaRow;
}

async function dailyRows(serverId: string) {
  const { rows } = await admin.query(
    `select day::text, rx_bytes::text, tx_bytes::text
     from server_host_traffic_daily where server_id = $1 order by day`,
    [serverId],
  );
  return rows as { day: string; rx_bytes: string; tx_bytes: string }[];
}

async function cycleRows(serverId: string) {
  const { rows } = await admin.query(
    `select period_start, period_end, rx_bytes::text as rx,
       tx_bytes::text as tx, billed_bytes::text as billed, exhausted
     from server_traffic_cycle where server_id = $1 order by period_start`,
    [serverId],
  );
  return rows as {
    period_start: Date;
    period_end: Date;
    rx: string;
    tx: string;
    billed: string;
    exhausted: boolean;
  }[];
}

async function ledgerCount(serverId: string) {
  const { rows } = await admin.query(
    `select count(*)::int as n from server_host_traffic_report
     where server_id = $1`,
    [serverId],
  );
  return rows[0].n as number;
}

async function auditThresholds(serverId: string) {
  const { rows } = await admin.query(
    `select (input->>'threshold')::int as threshold
     from admin_audit_log
     where action = 'server.traffic_threshold' and target_id = $1
     order by created_at, threshold`,
    [serverId],
  );
  return rows.map((row) => row.threshold as number);
}

async function auditCount(action: string, serverId: string) {
  const { rows } = await admin.query(
    `select count(*)::int as n from admin_audit_log
     where action = $1 and target_id = $2`,
    [action, serverId],
  );
  return rows[0].n as number;
}

async function resetData() {
  await admin.query("delete from admin_audit_log; delete from server;");
}

describe.skipIf(!pgUrl).each(drivers)("recordHostTraffic on %s", (driver) => {
  let close: () => Promise<unknown>;

  beforeAll(async () => {
    close = await useDriver(driver);
  });

  afterAll(async () => {
    await close();
    if (driver === drivers[drivers.length - 1]) await admin.end();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(resetData);

  it("bills only default-physical interfaces in auto mode", async () => {
    await seedServer("srv-auto");
    await seedQuota({ serverId: "srv-auto" });

    const outcome = await record(
      "srv-auto",
      report("ht-auto-0001", [
        iface("eth0", 100, 10, true),
        iface("eth1", 200, 20),
        iface("docker0", 300, 30),
      ]),
    );

    expect(outcome).toMatchObject({
      result: "applied",
      usedBytes: 110,
      quotaBytes: 1_000,
      suspendedNow: false,
    });
    const row = await quotaRow("srv-auto");
    expect([Number(row.period_rx_bytes), Number(row.period_tx_bytes)]).toEqual([
      100, 10,
    ]);
    expect(row.observed_interfaces).toEqual([
      iface("eth0", 100, 10, true),
      iface("eth1", 200, 20),
      iface("docker0", 300, 30),
    ]);
    expect(await dailyRows("srv-auto")).toEqual([
      { day: "2026-12-05", rx_bytes: "100", tx_bytes: "10" },
    ]);
  });

  it("bills only monitored interfaces in explicit mode", async () => {
    await seedServer("srv-explicit");
    await seedQuota({
      serverId: "srv-explicit",
      interfaceMode: "explicit",
      monitoredInterfaces: ["eth1", "docker0", "missing0"],
    });

    const outcome = await record(
      "srv-explicit",
      report("ht-explicit-0001", [
        iface("eth0", 100, 10, true),
        iface("eth1", 200, 20),
        iface("docker0", 300, 30),
      ]),
    );

    expect(outcome).toMatchObject({ result: "applied", usedBytes: 550 });
    const row = await quotaRow("srv-explicit");
    expect([Number(row.period_rx_bytes), Number(row.period_tx_bytes)]).toEqual([
      500, 50,
    ]);
  });

  it.each([
    {
      label: "bidirectional",
      billingMode: "bidirectional" as const,
      quota: 200,
      rx: 100,
      tx: 50,
      multiplier: 1.5,
      adjustment: -30,
      used: 195,
      suspended: false,
    },
    {
      label: "outbound",
      billingMode: "outbound" as const,
      quota: 53,
      rx: 100,
      tx: 50,
      multiplier: 1.25,
      adjustment: -10,
      used: 53,
      suspended: true,
    },
    {
      label: "inbound",
      billingMode: "inbound" as const,
      quota: 125,
      rx: 100,
      tx: 50,
      multiplier: 1.25,
      adjustment: 0,
      used: 125,
      suspended: true,
    },
    {
      label: "max_direction",
      billingMode: "max_direction" as const,
      quota: 1,
      rx: 100,
      tx: 50,
      multiplier: 1.5,
      adjustment: -1_000,
      used: 0,
      suspended: false,
    },
  ])(
    "applies $label billing through the exhaustion decision",
    async (testCase) => {
      const serverId = `srv-${testCase.label}`;
      await seedServer(serverId);
      await seedQuota({
        serverId,
        billingMode: testCase.billingMode,
        quotaBytes: testCase.quota,
        multiplier: testCase.multiplier,
        adjustment: testCase.adjustment,
      });

      const outcome = await record(
        serverId,
        report(`ht-${testCase.label}-0001`, [
          iface("eth0", testCase.rx, testCase.tx, true),
        ]),
      );

      expect(outcome).toMatchObject({
        result: "applied",
        usedBytes: testCase.used,
        suspendedNow: testCase.suspended,
      });
      const row = await quotaRow(serverId);
      expect(Boolean(row.suspended_at)).toBe(testCase.suspended);
      expect(row.suspend_reason).toBe(
        testCase.suspended ? "quota_exhausted" : null,
      );
    },
  );

  it("suspends exactly at the quota and audits both events", async () => {
    await seedServer("srv-exact");
    await seedQuota({ serverId: "srv-exact", quotaBytes: 100 });

    const outcome = await record(
      "srv-exact",
      report("ht-exact-0001", [iface("eth0", 80, 20, true)]),
    );

    expect(outcome).toMatchObject({
      result: "applied",
      usedBytes: 100,
      quotaBytes: 100,
      suspendedNow: true,
      crossedThreshold: 100,
    });
    expect(await auditThresholds("srv-exact")).toEqual([100]);
    expect(await auditCount("server.traffic_suspend", "srv-exact")).toBe(1);
    expect((await quotaRow("srv-exact")).last_alert_threshold).toBe(100);
  });

  it("advances warning thresholds monotonically and audits each crossing once", async () => {
    await seedServer("srv-warn");
    await seedQuota({ serverId: "srv-warn", quotaBytes: 1_000 });

    await record(
      "srv-warn",
      report("ht-warn-0001", [iface("eth0", 810, 0, true)]),
    );
    expect(await auditThresholds("srv-warn")).toEqual([80]);

    await record(
      "srv-warn",
      report("ht-warn-0002", [iface("eth0", 100, 0, true)]),
    );
    expect(await auditThresholds("srv-warn")).toEqual([80]);

    await record(
      "srv-warn",
      report("ht-warn-0003", [iface("eth0", 60, 0, true)]),
    );
    expect(await auditThresholds("srv-warn")).toEqual([80, 95]);

    await record(
      "srv-warn",
      report("ht-warn-0004", [iface("eth0", 30, 0, true)]),
    );
    expect(await auditThresholds("srv-warn")).toEqual([80, 95, 100]);
    expect((await quotaRow("srv-warn")).last_alert_threshold).toBe(100);
  });

  it("suspends only once and keeps accruing after exhaustion", async () => {
    await seedServer("srv-once");
    await seedQuota({ serverId: "srv-once", quotaBytes: 100 });

    await record(
      "srv-once",
      report("ht-once-0001", [iface("eth0", 100, 0, true)]),
      { now: new Date("2026-12-05T10:01:00.000Z") },
    );
    const first = await quotaRow("srv-once");

    const second = await record(
      "srv-once",
      report(
        "ht-once-0002",
        [iface("eth0", 50, 0, true)],
        "2026-12-05T10:02:00.000Z",
        "2026-12-05T10:01:00.000Z",
      ),
      { now: new Date("2026-12-05T10:03:00.000Z") },
    );

    expect(second).toMatchObject({ result: "applied", suspendedNow: false });
    expect(Number((await quotaRow("srv-once")).period_rx_bytes)).toBe(150);
    expect((await quotaRow("srv-once")).suspended_at).toEqual(
      first.suspended_at,
    );
    expect(await auditCount("server.traffic_suspend", "srv-once")).toBe(1);
  });

  it("calls the suspension transition after the ingest commits", async () => {
    await seedServer("srv-hook");
    await seedQuota({ serverId: "srv-hook", quotaBytes: 100 });
    const calls: ApplyServerTrafficSuspensionChangeInput[] = [];

    const outcome = await record(
      "srv-hook",
      report("ht-hook-0001", [iface("eth0", 100, 0, true)]),
      {
        transition: async (input) => {
          calls.push(input);
          return { notifiedServerIds: [input.serverId] };
        },
      },
    );

    expect(outcome).toMatchObject({
      result: "applied",
      suspendedNow: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      serverId: "srv-hook",
      change: "suspended",
      reason: "quota_exhausted",
    });
    expect(calls[0]!.database).toBeDefined();
  });

  it("keeps the ingest ack when the suspension transition throws", async () => {
    await seedServer("srv-hook-fail");
    await seedQuota({ serverId: "srv-hook-fail", quotaBytes: 100 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const outcome = await record(
      "srv-hook-fail",
      report("ht-hook-fail-0001", [iface("eth0", 100, 0, true)]),
      {
        transition: async () => {
          throw new Error("transition down");
        },
      },
    );

    expect(outcome).toMatchObject({
      result: "applied",
      usedBytes: 100,
      suspendedNow: true,
    });
    expect(await auditCount("server.traffic_suspend", "srv-hook-fail")).toBe(1);
    const logged = warn.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toContain("srv-hook-fail");
    expect(logged).toContain("transition down");
  });

  it("calls the resume transition after a committed rollover", async () => {
    await seedServer("srv-resume-hook");
    await seedQuota({
      serverId: "srv-resume-hook",
      quotaBytes: 1_000,
      currentStart: "2026-11-01T00:00:00.000Z",
      currentEnd: "2026-12-01T00:00:00.000Z",
      suspendedAt: "2026-11-20T00:00:00.000Z",
      suspendReason: "quota_exhausted",
    });
    const calls: ApplyServerTrafficSuspensionChangeInput[] = [];

    const outcome = await record(
      "srv-resume-hook",
      report("ht-resume-hook-0001", [iface("eth0", 10, 0, true)]),
      {
        transition: async (input) => {
          calls.push(input);
          return { notifiedServerIds: [input.serverId] };
        },
      },
    );

    expect(outcome).toMatchObject({
      result: "applied",
      resumed: true,
      suspendedNow: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      serverId: "srv-resume-hook",
      change: "resumed",
      reason: "quota_exhausted",
    });
  });

  it("keeps the ingest ack when the resume transition throws", async () => {
    await seedServer("srv-resume-fail");
    await seedQuota({
      serverId: "srv-resume-fail",
      quotaBytes: 1_000,
      currentStart: "2026-11-01T00:00:00.000Z",
      currentEnd: "2026-12-01T00:00:00.000Z",
      suspendedAt: "2026-11-20T00:00:00.000Z",
      suspendReason: "quota_exhausted",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const outcome = await record(
      "srv-resume-fail",
      report("ht-resume-fail-0001", [iface("eth0", 10, 0, true)]),
      {
        transition: async () => {
          throw new Error("resume transition down");
        },
      },
    );

    expect(outcome).toMatchObject({
      result: "applied",
      resumed: true,
      suspendedNow: false,
    });
    const logged = warn.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toContain("srv-resume-fail");
    expect(logged).toContain("resume transition down");
  });

  it("never suspends notify_only or bypassed servers", async () => {
    await seedServer("srv-notify");
    await seedQuota({
      serverId: "srv-notify",
      quotaBytes: 10,
      exhaustedAction: "notify_only",
    });
    await seedServer("srv-bypass");
    await seedQuota({
      serverId: "srv-bypass",
      quotaBytes: 10,
      bypassUntilPeriodEnd: true,
    });

    for (const serverId of ["srv-notify", "srv-bypass"]) {
      const outcome = await record(
        serverId,
        report(`ht-${serverId}-0001`, [iface("eth0", 20, 0, true)]),
      );
      expect(outcome).toMatchObject({
        result: "applied",
        suspendedNow: false,
        crossedThreshold: 100,
      });
      expect((await quotaRow(serverId)).suspended_at).toBeNull();
    }
    expect(await auditCount("server.traffic_suspend", "srv-notify")).toBe(0);
  });

  it("leaves a manual suspension untouched", async () => {
    await seedServer("srv-manual");
    await seedQuota({
      serverId: "srv-manual",
      quotaBytes: 10,
      suspendedAt: "2026-12-03T00:00:00.000Z",
      suspendReason: "manual",
    });

    const outcome = await record(
      "srv-manual",
      report("ht-manual-0001", [iface("eth0", 20, 0, true)]),
    );

    expect(outcome).toMatchObject({ result: "applied", suspendedNow: false });
    const row = await quotaRow("srv-manual");
    expect(row.suspended_at?.toISOString()).toBe("2026-12-03T00:00:00.000Z");
    expect(row.suspend_reason).toBe("manual");
  });

  it("applies an identical replay once and rejects a conflicting one", async () => {
    await seedServer("srv-replay");
    await seedQuota({ serverId: "srv-replay" });
    const first = report("ht-replay-0001", [iface("eth0", 100, 0, true)]);

    await expect(record("srv-replay", first)).resolves.toMatchObject({
      result: "applied",
      usedBytes: 100,
    });
    await expect(record("srv-replay", first)).resolves.toMatchObject({
      result: "duplicate",
    });
    expect(Number((await quotaRow("srv-replay")).period_rx_bytes)).toBe(100);
    expect(await ledgerCount("srv-replay")).toBe(1);
    expect(await dailyRows("srv-replay")).toEqual([
      { day: "2026-12-05", rx_bytes: "100", tx_bytes: "0" },
    ]);

    const conflict = report("ht-replay-0001", [iface("eth0", 999, 0, true)]);
    await expect(record("srv-replay", conflict)).resolves.toMatchObject({
      result: "conflict",
    });
    expect(Number((await quotaRow("srv-replay")).period_rx_bytes)).toBe(100);
  });

  it("writes nothing for a replaced session or a disabled server", async () => {
    await seedServer("srv-fenced");
    await seedQuota({ serverId: "srv-fenced" });

    await expect(
      record(
        "srv-fenced",
        report("ht-fenced-0001", [iface("eth0", 100, 0, true)]),
        { session: "session-stale" },
      ),
    ).resolves.toMatchObject({ result: "fenced" });

    await admin.query("update server set enabled = false where id = $1", [
      "srv-fenced",
    ]);
    await expect(
      record(
        "srv-fenced",
        report("ht-fenced-0002", [iface("eth0", 100, 0, true)]),
      ),
    ).resolves.toMatchObject({ result: "fenced" });

    expect(Number((await quotaRow("srv-fenced")).period_rx_bytes)).toBe(0);
    expect(await ledgerCount("srv-fenced")).toBe(0);
    expect(await dailyRows("srv-fenced")).toEqual([]);
  });

  it("does not credit a fenced report even when its period rolled over", async () => {
    await seedServer("srv-fenced-due");
    await seedQuota({
      serverId: "srv-fenced-due",
      rx: 250,
      currentStart: "2026-11-01T00:00:00.000Z",
      currentEnd: "2026-12-01T00:00:00.000Z",
    });

    await expect(
      record(
        "srv-fenced-due",
        report("ht-fenced-due-0001", [iface("eth0", 100, 0, true)]),
        { session: "session-stale", now: NOW },
      ),
    ).resolves.toMatchObject({ result: "fenced" });

    // The lazy rollover still archives the elapsed period, but the stale
    // session's deltas are not credited to the new one.
    expect(await cycleRows("srv-fenced-due")).toHaveLength(1);
    const row = await quotaRow("srv-fenced-due");
    expect(Number(row.period_rx_bytes)).toBe(0);
    expect(await ledgerCount("srv-fenced-due")).toBe(0);
    expect(await dailyRows("srv-fenced-due")).toEqual([]);
  });

  it("acknowledges a server without a quota and records nothing", async () => {
    await seedServer("srv-no-quota");

    await expect(
      record(
        "srv-no-quota",
        report("ht-no-quota-0001", [iface("eth0", 50, 50, true)]),
      ),
    ).resolves.toMatchObject({ result: "no_quota" });

    expect(await ledgerCount("srv-no-quota")).toBe(0);
    expect(await dailyRows("srv-no-quota")).toEqual([]);
    expect(await auditCount("server.traffic_threshold", "srv-no-quota")).toBe(
      0,
    );
  });

  it("accumulates daily totals on the same UTC day and splits at midnight", async () => {
    await seedServer("srv-daily");
    await seedQuota({ serverId: "srv-daily" });

    await record(
      "srv-daily",
      report(
        "ht-daily-0001",
        [iface("eth0", 100, 10, true)],
        "2026-12-05T10:01:00.000Z",
      ),
    );
    await record(
      "srv-daily",
      report(
        "ht-daily-0002",
        [iface("eth0", 200, 20, true)],
        "2026-12-05T11:01:00.000Z",
      ),
    );
    await record(
      "srv-daily",
      report(
        "ht-daily-0003",
        [iface("eth0", 300, 30, true)],
        "2026-12-06T00:00:30.000Z",
        "2026-12-05T23:59:30.000Z",
      ),
    );

    expect(await dailyRows("srv-daily")).toEqual([
      { day: "2026-12-05", rx_bytes: "300", tx_bytes: "30" },
      { day: "2026-12-06", rx_bytes: "300", tx_bytes: "30" },
    ]);
  });

  it("lazily rolls an elapsed period before crediting the report", async () => {
    await seedServer("srv-lazy");
    await seedQuota({
      serverId: "srv-lazy",
      quotaBytes: 1_000,
      rx: 500,
      tx: 100,
      currentStart: "2026-11-01T00:00:00.000Z",
      currentEnd: "2026-12-01T00:00:00.000Z",
    });

    const outcome = await record(
      "srv-lazy",
      report("ht-lazy-0001", [iface("eth0", 100, 50, true)]),
      { now: new Date("2026-12-05T12:00:00.000Z") },
    );

    expect(outcome).toMatchObject({ result: "applied", usedBytes: 150 });
    const cycles = await cycleRows("srv-lazy");
    expect(cycles).toHaveLength(1);
    expect(Number(cycles[0]!.billed)).toBe(600);
    expect(cycles[0]!.exhausted).toBe(false);
    const row = await quotaRow("srv-lazy");
    expect(Number(row.period_rx_bytes)).toBe(100);
    expect(Number(row.period_tx_bytes)).toBe(50);
    expect(row.current_period_start.toISOString()).toBe(
      "2026-12-01T00:00:00.000Z",
    );
    expect(await dailyRows("srv-lazy")).toEqual([
      { day: "2026-12-05", rx_bytes: "100", tx_bytes: "50" },
    ]);
  });

  it("applies concurrent identical reports exactly once", async () => {
    await seedServer("srv-race");
    await seedQuota({ serverId: "srv-race" });
    const value = report("ht-race-0001", [iface("eth0", 100, 50, true)]);

    const results = await Promise.all(
      Array.from({ length: 8 }, () => record("srv-race", value)),
    );

    expect(
      results.filter((outcome) => outcome.result === "applied"),
    ).toHaveLength(1);
    expect(
      results.filter((outcome) => outcome.result === "duplicate"),
    ).toHaveLength(7);
    const row = await quotaRow("srv-race");
    expect([Number(row.period_rx_bytes), Number(row.period_tx_bytes)]).toEqual([
      100, 50,
    ]);
    expect(await ledgerCount("srv-race")).toBe(1);
  });

  it("keeps the ingest result when the audit table rejects writes", async () => {
    await seedServer("srv-audit-fail");
    await seedQuota({ serverId: "srv-audit-fail", quotaBytes: 10 });
    await admin.query(`
        create or replace function fail_audit() returns trigger language plpgsql as $$
        begin raise exception 'injected audit failure'; end $$;
        create trigger fail_audit before insert on admin_audit_log
          for each row execute function fail_audit();
      `);

    const outcome = await record(
      "srv-audit-fail",
      report("ht-audit-fail-0001", [iface("eth0", 20, 0, true)]),
    );
    await admin.query("drop trigger fail_audit on admin_audit_log");

    expect(outcome).toMatchObject({
      result: "applied",
      usedBytes: 20,
      suspendedNow: true,
    });
    expect(Number((await quotaRow("srv-audit-fail")).period_rx_bytes)).toBe(20);
    expect(await auditThresholds("srv-audit-fail")).toEqual([]);
  });

  it("prunes the ledger and daily totals in bounded batches", async () => {
    await seedServer("srv-prune");
    await seedQuota({ serverId: "srv-prune" });

    const oldReport = new Date(
      NOW.getTime() -
        (SERVER_HOST_TRAFFIC_REPORT_RETENTION_DAYS + 1) * 86_400_000,
    ).toISOString();
    const newReport = new Date(NOW.getTime() - 2 * 86_400_000).toISOString();
    for (let index = 0; index < 5; index += 1) {
      await admin.query(
        `insert into server_host_traffic_report
             (server_id, report_id, content_hash, rx_bytes, tx_bytes, created_at)
           values ($1, $2, 'hash', $3, 0, $4::timestamp)`,
        ["srv-prune", `old-report-${index}`, index, oldReport],
      );
    }
    await admin.query(
      `insert into server_host_traffic_report
           (server_id, report_id, content_hash, rx_bytes, tx_bytes, created_at)
         values ($1, 'fresh-report', 'hash', 1, 0, $2::timestamp)`,
      ["srv-prune", newReport],
    );

    // Ten days past the window, so every seeded day is expired and the
    // bounded batches alone decide what remains.
    const oldDay = new Date(
      NOW.getTime() -
        (SERVER_HOST_TRAFFIC_DAILY_RETENTION_DAYS + 10) * 86_400_000,
    )
      .toISOString()
      .slice(0, 10);
    for (let index = 0; index < 5; index += 1) {
      await admin.query(
        `insert into server_host_traffic_daily (server_id, day, rx_bytes, tx_bytes)
           values ($1, ($2::date + $3::int), 1, 0)`,
        ["srv-prune", oldDay, index],
      );
    }
    await admin.query(
      `insert into server_host_traffic_daily (server_id, day, rx_bytes, tx_bytes)
         values ($1, '2026-12-05', 1, 0)`,
      ["srv-prune"],
    );

    const removed = await pruneServerHostTrafficLedger(
      { now: NOW, batchSize: 2, maxBatches: 2 },
      hoisted.db as Parameters<typeof pruneServerHostTrafficLedger>[1],
    );

    expect(removed).toBe(8);
    const reports = await admin.query(
      `select report_id from server_host_traffic_report
         where server_id = 'srv-prune' order by report_id`,
    );
    const remaining = reports.rows.map((row) => row.report_id);
    expect(remaining).toContain("fresh-report");
    expect(remaining).toHaveLength(2);
    const dailies = await admin.query(
      `select day::text from server_host_traffic_daily
         where server_id = 'srv-prune' order by day`,
    );
    expect(dailies.rows.map((row) => row.day)).toHaveLength(2);
    expect(dailies.rows.map((row) => row.day)).toContain("2026-12-05");
    expect(dailies.rows.map((row) => row.day)).not.toContain(oldDay);
    const survivor = new Date(`${oldDay}T00:00:00.000Z`);
    survivor.setUTCDate(survivor.getUTCDate() + 4);
    expect(dailies.rows.map((row) => row.day)).toContain(
      survivor.toISOString().slice(0, 10),
    );
  });

  it("prunes nothing when the retention windows are empty", async () => {
    await seedServer("srv-prune-empty");
    await seedQuota({ serverId: "srv-prune-empty" });
    await record(
      "srv-prune-empty",
      report("ht-prune-empty-0001", [iface("eth0", 10, 0, true)]),
    );

    await expect(
      pruneServerHostTrafficLedger(
        { now: NOW, batchSize: 1_000, maxBatches: 2 },
        hoisted.db as Parameters<typeof pruneServerHostTrafficLedger>[1],
      ),
    ).resolves.toBe(0);
    expect(await ledgerCount("srv-prune-empty")).toBe(1);
    expect(await dailyRows("srv-prune-empty")).toHaveLength(1);
  });
});
