/**
 * Guarded quota-period rollover against a real PostgreSQL.
 *
 * Skipped unless `BLOSSOM_TEST_DATABASE_URL` points at a DISPOSABLE database
 * with the migrations applied. This suite deletes rows from the server,
 * quota and cycle tables. Its database name must begin with `blossom_test`,
 * and `BLOSSOM_TEST_CONFIRM_DISPOSABLE` must be `yes`. The neon-http driver
 * runs as well when `BLOSSOM_TEST_NEON_HTTP_URL` and
 * `BLOSSOM_TEST_NEON_HTTP_ENDPOINT` are set (a Neon HTTP proxy in front of the
 * same database); see docs/development/testing.md.
 */
import type { BillingMode, ResetPeriod } from "@blossom/domain/server-traffic";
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
      "Server traffic integration tests require explicit disposable database confirmation",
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
        "Server traffic integration tests require a database named blossom_test*",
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

import {
  rollServerTrafficPeriodIfDue,
  sweepServerTrafficPeriods,
} from "./server-traffic-store";

type Driver = "node-postgres" | "neon-http";
const drivers: Driver[] = ["node-postgres"];
if (pgUrl && neonUrl && neonEndpoint) drivers.push("neon-http");

const admin = new pg.Pool({ connectionString: pgUrl, max: 4 });

const NOW = new Date("2026-12-05T12:00:00.000Z");
const OLD_START = "2026-11-01T00:00:00.000Z";
const OLD_END = "2026-12-01T00:00:00.000Z";
const NEXT_START = "2026-12-01T00:00:00.000Z";
const NEXT_END = "2027-01-01T00:00:00.000Z";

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
  rx?: number;
  tx?: number;
  adjustment?: number;
  billingMode?: BillingMode;
  multiplier?: number;
  quotaBytes?: number;
  resetPeriod?: ResetPeriod;
  resetDay?: number;
  resetTimezone?: string;
  currentStart?: string;
  currentEnd?: string | null;
  autoResumeOnReset?: boolean;
  suspendedAt?: string | null;
  suspendReason?: "quota_exhausted" | "manual" | null;
  bypassUntilPeriodEnd?: boolean;
  lastAlertThreshold?: number | null;
}

async function seedServer(serverId: string) {
  await admin.query(
    `insert into server (id, name, address) values ($1, $1, '192.0.2.1')`,
    [serverId],
  );
}

async function seedQuota(seed: QuotaSeed) {
  await admin.query(
    `insert into server_traffic_quota (
       server_id, quota_bytes, billing_mode, multiplier,
       reset_period, reset_day, reset_timezone,
       current_period_start, current_period_end,
       period_rx_bytes, period_tx_bytes, adjustment_bytes,
       auto_resume_on_reset, suspended_at, suspend_reason,
       bypass_until_period_end, last_alert_threshold
     ) values (
       $1, $2, $3, $4, $5, $6, $7, $8::timestamp, $9::timestamp,
       $10, $11, $12, $13, $14::timestamp, $15, $16, $17
     )`,
    [
      seed.serverId,
      seed.quotaBytes ?? 1000,
      seed.billingMode ?? "bidirectional",
      seed.multiplier ?? 1,
      seed.resetPeriod ?? "monthly",
      seed.resetDay ?? 1,
      seed.resetTimezone ?? "UTC",
      seed.currentStart ?? OLD_START,
      seed.currentEnd === undefined ? OLD_END : seed.currentEnd,
      seed.rx ?? 0,
      seed.tx ?? 0,
      seed.adjustment ?? 0,
      seed.autoResumeOnReset ?? true,
      seed.suspendedAt ?? null,
      seed.suspendReason ?? null,
      seed.bypassUntilPeriodEnd ?? false,
      seed.lastAlertThreshold ?? null,
    ],
  );
}

interface QuotaRow {
  current_period_start: Date;
  current_period_end: Date | null;
  rx: string;
  tx: string;
  adjustment: string;
  bypass_until_period_end: boolean;
  last_alert_threshold: number | null;
  suspended_at: Date | null;
  suspend_reason: string | null;
  auto_resume_on_reset: boolean;
  updated_at: Date;
}

async function quotaRow(serverId: string): Promise<QuotaRow> {
  const { rows } = await admin.query(
    `select
       current_period_start, current_period_end,
       period_rx_bytes::text as rx, period_tx_bytes::text as tx,
       adjustment_bytes::text as adjustment, bypass_until_period_end,
       last_alert_threshold, suspended_at, suspend_reason,
       auto_resume_on_reset, updated_at
     from server_traffic_quota where server_id = $1`,
    [serverId],
  );
  return rows[0] as QuotaRow;
}

interface CycleRow {
  id: string;
  period_start: Date;
  period_end: Date | null;
  rx: string;
  tx: string;
  adjustment: string;
  billed: string;
  quota: string;
  billing_mode: string;
  multiplier: number;
  exhausted: boolean;
  close_reason: string;
}

async function cycleRows(serverId: string): Promise<CycleRow[]> {
  const { rows } = await admin.query(
    `select
       id, period_start, period_end, rx_bytes::text as rx,
       tx_bytes::text as tx, adjustment_bytes::text as adjustment,
       billed_bytes::text as billed, quota_bytes::text as quota,
       billing_mode, multiplier, exhausted, close_reason
     from server_traffic_cycle where server_id = $1 order by period_start`,
    [serverId],
  );
  return rows as CycleRow[];
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

async function resetServers() {
  await admin.query("delete from server");
}

describe.skipIf(!pgUrl).each(drivers)(
  "server traffic rollover on %s",
  (driver) => {
    let close: () => Promise<unknown>;
    let database: unknown;

    beforeAll(async () => {
      close = await useDriver(driver);
      database = hoisted.db;
    });

    afterAll(async () => {
      await close();
      if (driver === drivers[drivers.length - 1]) await admin.end();
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    beforeEach(resetServers);

    function roll(serverId: string) {
      return rollServerTrafficPeriodIfDue(
        serverId,
        NOW,
        database as Parameters<typeof rollServerTrafficPeriodIfDue>[2],
      );
    }

    function sweep(limit: number) {
      return sweepServerTrafficPeriods(
        {
          limit,
          now: NOW,
          transition: async () => ({ notifiedServerIds: [] }),
        },
        database as Parameters<typeof sweepServerTrafficPeriods>[1],
      );
    }

    it("reports a missing quota row", async () => {
      await seedServer("srv1");
      await expect(roll("srv1")).resolves.toEqual({
        status: "missing",
        resumed: false,
      });
    });

    it("does not roll before the stored period end", async () => {
      await seedServer("srv1");
      await seedQuota({
        serverId: "srv1",
        currentEnd: "2026-12-10T00:00:00.000Z",
        rx: 10,
        tx: 20,
        adjustment: 5,
        bypassUntilPeriodEnd: true,
        lastAlertThreshold: 80,
      });

      await expect(roll("srv1")).resolves.toEqual({
        status: "not_due",
        resumed: false,
      });

      const row = await quotaRow("srv1");
      expect(iso(row.current_period_end)).toBe("2026-12-10T00:00:00.000Z");
      expect(Number(row.rx)).toBe(10);
      expect(Number(row.tx)).toBe(20);
      expect(Number(row.adjustment)).toBe(5);
      expect(row.bypass_until_period_end).toBe(true);
      expect(row.last_alert_threshold).toBe(80);
      expect(await cycleRows("srv1")).toHaveLength(0);
    });

    it("never rolls a reset period of none", async () => {
      await seedServer("srv1");
      await seedQuota({
        serverId: "srv1",
        resetPeriod: "none",
        currentEnd: null,
        rx: 42,
        tx: 7,
        adjustment: -10,
        bypassUntilPeriodEnd: true,
        lastAlertThreshold: 95,
      });

      await expect(roll("srv1")).resolves.toEqual({
        status: "not_due",
        resumed: false,
      });

      const row = await quotaRow("srv1");
      expect(iso(row.current_period_start)).toBe(OLD_START);
      expect(row.current_period_end).toBeNull();
      expect(Number(row.rx)).toBe(42);
      expect(Number(row.tx)).toBe(7);
      expect(Number(row.adjustment)).toBe(-10);
      expect(row.bypass_until_period_end).toBe(true);
      expect(row.last_alert_threshold).toBe(95);
      expect(await cycleRows("srv1")).toHaveLength(0);
    });

    it("archives effective billed usage for every billing mode", async () => {
      const cases: Array<{
        billingMode: BillingMode;
        rx: number;
        tx: number;
        multiplier: number;
        adjustment: number;
        quotaBytes: number;
        billed: number;
        exhausted: boolean;
      }> = [
        {
          billingMode: "bidirectional",
          rx: 100,
          tx: 50,
          multiplier: 1.5,
          adjustment: -30,
          quotaBytes: 500,
          billed: 195,
          exhausted: false,
        },
        {
          billingMode: "outbound",
          rx: 100,
          tx: 50,
          multiplier: 1.25,
          adjustment: -10,
          quotaBytes: 50,
          billed: 53,
          exhausted: true,
        },
        {
          billingMode: "inbound",
          rx: 100,
          tx: 50,
          multiplier: 1.25,
          adjustment: 0,
          quotaBytes: 200,
          billed: 125,
          exhausted: false,
        },
        {
          billingMode: "max_direction",
          rx: 100,
          tx: 50,
          multiplier: 1.5,
          adjustment: -1000,
          quotaBytes: 100,
          billed: 0,
          exhausted: false,
        },
      ];

      for (const [index, testCase] of cases.entries()) {
        const serverId = `srv-mode-${index}`;
        await seedServer(serverId);
        await seedQuota({
          serverId,
          rx: testCase.rx,
          tx: testCase.tx,
          multiplier: testCase.multiplier,
          adjustment: testCase.adjustment,
          billingMode: testCase.billingMode,
          quotaBytes: testCase.quotaBytes,
        });

        await expect(roll(serverId)).resolves.toEqual({
          status: "rolled",
          resumed: false,
        });

        const cycles = await cycleRows(serverId);
        expect(cycles).toHaveLength(1);
        const cycle = cycles[0]!;
        expect(Number(cycle.billed)).toBe(testCase.billed);
        expect(Number(cycle.rx)).toBe(testCase.rx);
        expect(Number(cycle.tx)).toBe(testCase.tx);
        expect(Number(cycle.adjustment)).toBe(testCase.adjustment);
        expect(Number(cycle.quota)).toBe(testCase.quotaBytes);
        expect(cycle.billing_mode).toBe(testCase.billingMode);
        expect(cycle.multiplier).toBe(testCase.multiplier);
        expect(cycle.exhausted).toBe(testCase.exhausted);
        expect(cycle.close_reason).toBe("rollover");
        expect(iso(cycle.period_start)).toBe(OLD_START);
        expect(iso(cycle.period_end)).toBe(OLD_END);
      }
    });

    it("resets period counters, adjustment, bypass and alert tracking", async () => {
      await seedServer("srv1");
      await seedQuota({
        serverId: "srv1",
        rx: 111,
        tx: 222,
        adjustment: -33,
        bypassUntilPeriodEnd: true,
        lastAlertThreshold: 95,
      });

      await expect(roll("srv1")).resolves.toEqual({
        status: "rolled",
        resumed: false,
      });

      const row = await quotaRow("srv1");
      expect(iso(row.current_period_start)).toBe(NEXT_START);
      expect(iso(row.current_period_end)).toBe(NEXT_END);
      expect(Number(row.rx)).toBe(0);
      expect(Number(row.tx)).toBe(0);
      expect(Number(row.adjustment)).toBe(0);
      expect(row.bypass_until_period_end).toBe(false);
      expect(row.last_alert_threshold).toBeNull();
      expect(iso(row.updated_at)).toBe(NOW.toISOString());
    });

    it("resumes an automatic quota suspension on reset", async () => {
      await seedServer("srv1");
      await seedQuota({
        serverId: "srv1",
        rx: 2000,
        quotaBytes: 1000,
        suspendedAt: OLD_START,
        suspendReason: "quota_exhausted",
        autoResumeOnReset: true,
      });

      await expect(roll("srv1")).resolves.toEqual({
        status: "rolled",
        resumed: true,
      });

      const row = await quotaRow("srv1");
      expect(row.suspended_at).toBeNull();
      expect(row.suspend_reason).toBeNull();
      expect(iso(row.current_period_start)).toBe(NEXT_START);
    });

    it("keeps a quota suspension when automatic resume is disabled", async () => {
      await seedServer("srv1");
      await seedQuota({
        serverId: "srv1",
        rx: 2000,
        quotaBytes: 1000,
        suspendedAt: OLD_START,
        suspendReason: "quota_exhausted",
        autoResumeOnReset: false,
      });

      await expect(roll("srv1")).resolves.toEqual({
        status: "rolled",
        resumed: false,
      });

      const row = await quotaRow("srv1");
      expect(iso(row.suspended_at)).toBe(OLD_START);
      expect(row.suspend_reason).toBe("quota_exhausted");
      expect(iso(row.current_period_start)).toBe(NEXT_START);
    });

    it("never clears a manual suspension", async () => {
      await seedServer("srv1");
      await seedQuota({
        serverId: "srv1",
        suspendedAt: OLD_START,
        suspendReason: "manual",
        autoResumeOnReset: true,
      });

      await expect(roll("srv1")).resolves.toEqual({
        status: "rolled",
        resumed: false,
      });

      const row = await quotaRow("srv1");
      expect(iso(row.suspended_at)).toBe(OLD_START);
      expect(row.suspend_reason).toBe("manual");
    });

    it("jumps multiple offline periods with only the stored cycle archived", async () => {
      await seedServer("srv1");
      await seedQuota({
        serverId: "srv1",
        currentStart: "2026-08-01T00:00:00.000Z",
        currentEnd: "2026-09-01T00:00:00.000Z",
        rx: 50,
        tx: 25,
      });

      await expect(roll("srv1")).resolves.toEqual({
        status: "rolled",
        resumed: false,
      });

      const cycles = await cycleRows("srv1");
      expect(cycles).toHaveLength(1);
      expect(iso(cycles[0]!.period_start)).toBe("2026-08-01T00:00:00.000Z");
      expect(iso(cycles[0]!.period_end)).toBe("2026-09-01T00:00:00.000Z");

      const row = await quotaRow("srv1");
      expect(iso(row.current_period_start)).toBe(NEXT_START);
      expect(iso(row.current_period_end)).toBe(NEXT_END);
    });

    it("archives exactly one cycle when two rollovers race", async () => {
      await seedServer("srv1");
      await seedQuota({
        serverId: "srv1",
        rx: 100,
        tx: 50,
        adjustment: -30,
        multiplier: 1.5,
      });

      const results = await Promise.all([roll("srv1"), roll("srv1")]);
      expect(
        results.filter((result) => result.status === "rolled"),
      ).toHaveLength(1);
      for (const result of results) {
        if (result.status !== "rolled") {
          expect(["conflict", "not_due"]).toContain(result.status);
        }
      }

      expect(await cycleRows("srv1")).toHaveLength(1);
      const row = await quotaRow("srv1");
      expect(iso(row.current_period_start)).toBe(NEXT_START);
      expect(Number(row.rx)).toBe(0);
      expect(Number(row.tx)).toBe(0);
    });

    it("removes quota and cycles with the server", async () => {
      await seedServer("srv1");
      await seedQuota({ serverId: "srv1" });
      await expect(roll("srv1")).resolves.toEqual({
        status: "rolled",
        resumed: false,
      });
      expect(await cycleRows("srv1")).toHaveLength(1);

      await admin.query("delete from server where id = $1", ["srv1"]);

      const quota = await admin.query(
        "select 1 from server_traffic_quota where server_id = $1",
        ["srv1"],
      );
      const cycles = await admin.query(
        "select 1 from server_traffic_cycle where server_id = $1",
        ["srv1"],
      );
      expect(quota.rowCount).toBe(0);
      expect(cycles.rowCount).toBe(0);
    });

    it("bounds the sweep by the oldest period end", async () => {
      for (const [serverId, end] of [
        ["srv-a", "2026-12-01T00:00:00.000Z"],
        ["srv-b", "2026-12-02T00:00:00.000Z"],
      ] as const) {
        await seedServer(serverId);
        await seedQuota({ serverId, currentEnd: end });
      }

      await expect(sweep(1)).resolves.toEqual({
        scanned: 1,
        rolled: 1,
        resumedServerIds: [],
        notifiedServerIds: [],
        errors: 0,
      });
      expect(await cycleRows("srv-a")).toHaveLength(1);
      expect(await cycleRows("srv-b")).toHaveLength(0);
    });

    it("isolates a per-server error and reports resumed ids", async () => {
      await seedServer("srv-a");
      await seedQuota({
        serverId: "srv-a",
        currentEnd: "2026-12-01T00:00:00.000Z",
        suspendedAt: OLD_START,
        suspendReason: "quota_exhausted",
        autoResumeOnReset: true,
      });
      await seedServer("srv-bad");
      await seedQuota({
        serverId: "srv-bad",
        currentEnd: "2026-12-02T00:00:00.000Z",
        resetTimezone: "Not/AZone",
      });
      await seedServer("srv-c");
      await seedQuota({
        serverId: "srv-c",
        currentEnd: "2026-12-03T00:00:00.000Z",
      });

      const error = vi.spyOn(console, "error").mockImplementation(() => {});

      await expect(sweep(10)).resolves.toEqual({
        scanned: 3,
        rolled: 2,
        resumedServerIds: ["srv-a"],
        notifiedServerIds: [],
        errors: 1,
      });
      expect(error).toHaveBeenCalledTimes(1);
      const logged = error.mock.calls[0]?.join(" ") ?? "";
      expect(logged).toContain("srv-bad");
      expect(logged).toContain("timezone");

      expect(await cycleRows("srv-a")).toHaveLength(1);
      expect(await cycleRows("srv-c")).toHaveLength(1);
      expect(await cycleRows("srv-bad")).toHaveLength(0);
      const bad = await quotaRow("srv-bad");
      expect(iso(bad.current_period_start)).toBe(OLD_START);
    });

    it("calls the resume transition and collects notified ids", async () => {
      await seedServer("srv-hook");
      await seedQuota({
        serverId: "srv-hook",
        currentEnd: "2026-12-01T00:00:00.000Z",
        suspendedAt: OLD_START,
        suspendReason: "quota_exhausted",
        autoResumeOnReset: true,
      });
      const calls: { serverId: string; change: string; reason: string }[] = [];

      const result = await sweepServerTrafficPeriods(
        {
          limit: 10,
          now: NOW,
          transition: async (input) => {
            calls.push({
              serverId: input.serverId,
              change: input.change,
              reason: input.reason,
            });
            return { notifiedServerIds: [input.serverId, "srv-transit"] };
          },
        },
        database as Parameters<typeof sweepServerTrafficPeriods>[1],
      );

      expect(result).toMatchObject({
        scanned: 1,
        rolled: 1,
        resumedServerIds: ["srv-hook"],
        notifiedServerIds: ["srv-hook", "srv-transit"],
        errors: 0,
      });
      expect(calls).toEqual([
        {
          serverId: "srv-hook",
          change: "resumed",
          reason: "quota_exhausted",
        },
      ]);
      expect(iso((await quotaRow("srv-hook")).suspended_at)).toBeNull();
    });

    it("keeps sweeping when a resume transition throws", async () => {
      await seedServer("srv-hook-fail");
      await seedQuota({
        serverId: "srv-hook-fail",
        currentEnd: "2026-12-01T00:00:00.000Z",
        suspendedAt: OLD_START,
        suspendReason: "quota_exhausted",
        autoResumeOnReset: true,
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const result = await sweepServerTrafficPeriods(
        {
          limit: 10,
          now: NOW,
          transition: async () => {
            throw new Error("resume transition down");
          },
        },
        database as Parameters<typeof sweepServerTrafficPeriods>[1],
      );

      expect(result).toMatchObject({
        scanned: 1,
        rolled: 1,
        resumedServerIds: ["srv-hook-fail"],
        notifiedServerIds: [],
        errors: 0,
      });
      expect(iso((await quotaRow("srv-hook-fail")).suspended_at)).toBeNull();
      const logged = warn.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(logged).toContain("srv-hook-fail");
      expect(logged).toContain("resume transition down");
    });
  },
);
