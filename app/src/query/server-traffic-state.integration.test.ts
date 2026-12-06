/**
 * Traffic suspension/resume publish-gate transitions against a real
 * PostgreSQL.
 *
 * Skipped unless `BLOSSOM_TEST_DATABASE_URL` points at a DISPOSABLE database
 * with the migrations applied. This suite deletes rows from the server, node,
 * port-forward, quota, config-change and audit tables. Its database name must
 * begin with `blossom_test`, and `BLOSSOM_TEST_CONFIRM_DISPOSABLE` must be
 * `yes`. See docs/development/testing.md for the throwaway-cluster recipe.
 */
import type { AgentWsV2HostTrafficReportPayload } from "@blossom/contracts/agent-ws-v2";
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
      "Server traffic state integration tests require explicit disposable database confirmation",
    );
  }
  if (
    !decodeURIComponent(new URL(pgUrl).pathname.slice(1)).startsWith(
      "blossom_test",
    )
  ) {
    throw new Error(
      "Server traffic state integration tests require a database named blossom_test*",
    );
  }
}

const hoisted = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({
  get db() {
    return hoisted.db;
  },
}));

import { currentAgentCredentialSql } from "./agent";
import {
  recordHostTraffic,
  type ServerTrafficTransition,
} from "./server-host-traffic";
import {
  applyServerTrafficSuspensionChange,
  type ServerTrafficSuspensionNotifier,
} from "./server-traffic-state";
import { sweepServerTrafficPeriods } from "./server-traffic-store";

const admin = new pg.Pool({ connectionString: pgUrl, max: 4 });

const SESSION = "session-state-0001";
const NOW = new Date("2026-12-05T12:00:00.000Z");
const OLD_START = "2026-11-01T00:00:00.000Z";
const OLD_END = "2026-12-01T00:00:00.000Z";
const PERIOD_START = "2026-12-01T00:00:00.000Z";
const PERIOD_END = "2027-01-01T00:00:00.000Z";

let database: Database;

interface Notification {
  serverIds: string[];
  reason: string;
}

function transitionWith(
  notify: ServerTrafficSuspensionNotifier,
): ServerTrafficTransition {
  return (input) => applyServerTrafficSuspensionChange(input, { notify });
}

async function seedServer(serverId: string, enabled = true) {
  await admin.query(
    `insert into server (
       id, name, address, agent_token_hash, ws_session_id, enabled
     ) values ($1, $1, '192.0.2.10', $1 || '-hash', $2, $3)`,
    [serverId, SESSION, enabled],
  );
}

async function seedNode(id: string, serverId: string, listenPort: number) {
  await admin.query(
    `insert into node (id, name, server_id, listen_port, protocol)
     values ($1, $1, $2, $3, 'vless')`,
    [id, serverId, listenPort],
  );
}

async function seedForward(
  id: string,
  serverId: string,
  targetNodeId: string,
  listenPort: number,
) {
  await admin.query(
    `insert into port_forward (
       id, server_id, name, runtime_tag, enabled, listen_port, target_node_id
     ) values ($1, $2, $1, $1, true, $3, $4)`,
    [id, serverId, listenPort, targetNodeId],
  );
}

interface QuotaSeed {
  serverId: string;
  quotaBytes?: number;
  currentStart?: string;
  currentEnd?: string;
  suspendedAt?: string | null;
  suspendReason?: "quota_exhausted" | "manual" | null;
  autoResumeOnReset?: boolean;
}

async function seedQuota(seed: QuotaSeed) {
  await admin.query(
    `insert into server_traffic_quota (
       server_id, quota_bytes, billing_mode, multiplier, interface_mode,
       monitored_interfaces, reset_period, reset_day, reset_timezone,
       current_period_start, current_period_end,
       period_rx_bytes, period_tx_bytes, adjustment_bytes,
       exhausted_action, bypass_until_period_end, suspended_at,
       suspend_reason, auto_resume_on_reset, warning_thresholds
     ) values (
       $1, $2, 'bidirectional', 1, 'auto', '[]'::jsonb,
       'monthly', 1, 'UTC',
       $3::timestamp, $4::timestamp, 0, 0, 0,
       'suspend', false, $5::timestamp, $6, $7, '[80,95]'::jsonb
     )`,
    [
      seed.serverId,
      seed.quotaBytes ?? 1_000,
      seed.currentStart ?? PERIOD_START,
      seed.currentEnd ?? PERIOD_END,
      seed.suspendedAt ?? null,
      seed.suspendReason ?? null,
      seed.autoResumeOnReset ?? true,
    ],
  );
}

function report(
  reportId: string,
  rxBytes: number,
): AgentWsV2HostTrafficReportPayload {
  return {
    reportId,
    bootId: "6f1c-state-boot",
    windowStartedAt: "2026-12-05T11:00:00.000Z",
    windowEndedAt: "2026-12-05T11:01:00.000Z",
    interfaces: [
      {
        name: "eth0",
        rxBytes,
        txBytes: 0,
        isDefaultPhysical: true,
      },
    ],
  };
}

function record(
  serverId: string,
  value: AgentWsV2HostTrafficReportPayload,
  transition: ServerTrafficTransition,
) {
  return recordHostTraffic(
    {
      serverId,
      wsSessionId: SESSION,
      credentialFence: currentAgentCredentialSql(),
      report: value,
      now: NOW,
    },
    database,
    { transition },
  );
}

async function configLinks(subjectId: string) {
  const { rows } = await admin.query(
    `select
       c.kind,
       c.subject_id,
       c.prev_row,
       cs.server_id,
       cs.revision_seq
     from config_change c
     join config_change_server cs on cs.change_id = c.id
     where c.kind = 'server' and c.subject_id = $1
     order by cs.server_id`,
    [subjectId],
  );
  return rows as {
    kind: string;
    subject_id: string;
    prev_row: Record<string, unknown>;
    server_id: string;
    revision_seq: number;
  }[];
}

async function desiredSeq(serverId: string) {
  const { rows } = await admin.query(
    "select desired_revision_seq from server where id = $1",
    [serverId],
  );
  return rows[0]?.desired_revision_seq as number | undefined;
}

async function auditCount(action: string, targetId: string) {
  const { rows } = await admin.query(
    `select count(*)::int as n from admin_audit_log
     where action = $1 and target_id = $2`,
    [action, targetId],
  );
  return rows[0].n as number;
}

async function quotaSuspension(serverId: string) {
  const { rows } = await admin.query(
    `select suspended_at, suspend_reason, updated_at
     from server_traffic_quota where server_id = $1`,
    [serverId],
  );
  return rows[0] as {
    suspended_at: Date | null;
    suspend_reason: "quota_exhausted" | "manual" | null;
    updated_at: Date;
  };
}

async function resetData() {
  await admin.query(`
    delete from admin_audit_log;
    delete from config_change;
    delete from port_forward;
    delete from node;
    delete from server;
  `);
}

describe.skipIf(!pgUrl)(
  "server traffic suspension transitions on node-postgres",
  () => {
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

    it("records an exhaustion for the exit and its transit servers and notifies them", async () => {
      await seedServer("srv-exit-state");
      await seedServer("srv-transit-state");
      await seedServer("srv-transit-disabled", false);
      await seedServer("srv-transit-suspended");
      await seedServer("srv-bystander");
      await seedNode("n-exit-state", "srv-exit-state", 443);
      await seedForward("pf-state", "srv-transit-state", "n-exit-state", 8443);
      await seedForward(
        "pf-disabled",
        "srv-transit-disabled",
        "n-exit-state",
        8444,
      );
      await seedForward(
        "pf-suspended",
        "srv-transit-suspended",
        "n-exit-state",
        8445,
      );
      await seedQuota({
        serverId: "srv-transit-suspended",
        suspendedAt: "2026-11-01T00:00:00.000Z",
        suspendReason: "manual",
      });
      await seedQuota({ serverId: "srv-exit-state", quotaBytes: 100 });
      const notifications: Notification[] = [];

      const outcome = await record(
        "srv-exit-state",
        report("ht-state-suspend-0001", 100),
        transitionWith(async (serverIds, reason) => {
          notifications.push({ serverIds: [...serverIds], reason });
        }),
      );

      expect(outcome).toMatchObject({
        result: "applied",
        usedBytes: 100,
        suspendedNow: true,
      });
      expect(notifications).toEqual([
        {
          serverIds: ["srv-exit-state", "srv-transit-state"],
          reason: "server traffic suspended",
        },
      ]);

      const links = await configLinks("srv-exit-state");
      expect(links).toHaveLength(2);
      expect(links.map((link) => link.server_id)).toEqual([
        "srv-exit-state",
        "srv-transit-state",
      ]);
      for (const link of links) {
        expect(link.prev_row).toMatchObject({
          enabled: true,
          trafficTransition: "suspended",
          trafficTransitionAt: NOW.toISOString(),
          trafficTransitionReason: "quota_exhausted",
        });
      }
      expect(await desiredSeq("srv-exit-state")).toBe(1);
      expect(await desiredSeq("srv-transit-state")).toBe(1);
      expect(await desiredSeq("srv-transit-disabled")).toBe(0);
      expect(await desiredSeq("srv-transit-suspended")).toBe(0);
      expect(await desiredSeq("srv-bystander")).toBe(0);
      expect(await auditCount("server.traffic_suspend", "srv-exit-state")).toBe(
        1,
      );
      expect(await auditCount("server.traffic_resume", "srv-exit-state")).toBe(
        0,
      );

      // A replay of the same episode, and a later report while already
      // suspended, must not record a second change.
      const replay = await applyServerTrafficSuspensionChange(
        {
          serverId: "srv-exit-state",
          change: "suspended",
          reason: "quota_exhausted",
          database,
        },
        { notify: async () => {} },
      );
      expect(replay.notifiedServerIds).toEqual([]);
      const later = await record(
        "srv-exit-state",
        report("ht-state-suspend-0002", 1),
        transitionWith(async () => {}),
      );
      expect(later).toMatchObject({ result: "applied", suspendedNow: false });
      expect(await configLinks("srv-exit-state")).toHaveLength(2);
      expect(await desiredSeq("srv-exit-state")).toBe(1);
    });

    it("records a sweep resume the same way and is idempotent", async () => {
      await seedServer("srv-exit-resume");
      await seedServer("srv-transit-resume");
      await seedServer("srv-bystander-resume");
      await seedNode("n-exit-resume", "srv-exit-resume", 443);
      await seedForward(
        "pf-resume",
        "srv-transit-resume",
        "n-exit-resume",
        8443,
      );
      await seedQuota({
        serverId: "srv-exit-resume",
        currentStart: OLD_START,
        currentEnd: OLD_END,
        suspendedAt: "2026-11-20T00:00:00.000Z",
        suspendReason: "quota_exhausted",
        autoResumeOnReset: true,
      });
      const notifications: Notification[] = [];

      const result = await sweepServerTrafficPeriods(
        {
          limit: 10,
          now: NOW,
          transition: transitionWith(async (serverIds, reason) => {
            notifications.push({ serverIds: [...serverIds], reason });
          }),
        },
        database,
      );

      expect(result).toEqual({
        scanned: 1,
        rolled: 1,
        resumedServerIds: ["srv-exit-resume"],
        notifiedServerIds: ["srv-exit-resume", "srv-transit-resume"],
        errors: 0,
      });
      expect(notifications).toEqual([
        {
          serverIds: ["srv-exit-resume", "srv-transit-resume"],
          reason: "server traffic resumed",
        },
      ]);
      expect(
        (await quotaSuspension("srv-exit-resume")).suspended_at,
      ).toBeNull();

      const marker = (
        await quotaSuspension("srv-exit-resume")
      ).updated_at.toISOString();
      const links = await configLinks("srv-exit-resume");
      expect(links).toHaveLength(2);
      expect(links.map((link) => link.server_id)).toEqual([
        "srv-exit-resume",
        "srv-transit-resume",
      ]);
      for (const link of links) {
        expect(link.prev_row).toMatchObject({
          enabled: false,
          trafficTransition: "resumed",
          trafficTransitionAt: marker,
          trafficTransitionReason: "quota_exhausted",
        });
      }
      expect(await desiredSeq("srv-exit-resume")).toBe(1);
      expect(await desiredSeq("srv-transit-resume")).toBe(1);
      expect(await desiredSeq("srv-bystander-resume")).toBe(0);
      expect(await auditCount("server.traffic_resume", "srv-exit-resume")).toBe(
        1,
      );

      const replay = await applyServerTrafficSuspensionChange(
        {
          serverId: "srv-exit-resume",
          change: "resumed",
          reason: "quota_exhausted",
          database,
        },
        { notify: async () => {} },
      );
      expect(replay.notifiedServerIds).toEqual([]);
      expect(await configLinks("srv-exit-resume")).toHaveLength(2);
      expect(await desiredSeq("srv-exit-resume")).toBe(1);
      expect(await auditCount("server.traffic_resume", "srv-exit-resume")).toBe(
        1,
      );
    });

    it("keeps the sweep result when the notifier fails", async () => {
      await seedServer("srv-exit-notify");
      await seedServer("srv-transit-notify");
      await seedNode("n-exit-notify", "srv-exit-notify", 443);
      await seedForward(
        "pf-notify",
        "srv-transit-notify",
        "n-exit-notify",
        8443,
      );
      await seedQuota({
        serverId: "srv-exit-notify",
        currentStart: OLD_START,
        currentEnd: OLD_END,
        suspendedAt: "2026-11-20T00:00:00.000Z",
        suspendReason: "quota_exhausted",
        autoResumeOnReset: true,
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const result = await sweepServerTrafficPeriods(
        {
          limit: 10,
          now: NOW,
          transition: transitionWith(async () => {
            throw new Error("hub down");
          }),
        },
        database,
      );

      expect(result).toMatchObject({
        rolled: 1,
        resumedServerIds: ["srv-exit-notify"],
        notifiedServerIds: ["srv-exit-notify", "srv-transit-notify"],
        errors: 0,
      });
      expect(
        (await quotaSuspension("srv-exit-notify")).suspended_at,
      ).toBeNull();
      const logged = warn.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(logged).toContain("srv-exit-notify");
      expect(logged).toContain("hub down");
    });

    it("never auto-resumes a manual suspension but records a manual resume", async () => {
      await seedServer("srv-exit-manual");
      await seedServer("srv-transit-manual");
      await seedNode("n-exit-manual", "srv-exit-manual", 443);
      await seedForward(
        "pf-manual",
        "srv-transit-manual",
        "n-exit-manual",
        8443,
      );
      await seedQuota({
        serverId: "srv-exit-manual",
        currentStart: OLD_START,
        currentEnd: OLD_END,
        suspendedAt: "2026-11-20T00:00:00.000Z",
        suspendReason: "manual",
        autoResumeOnReset: true,
      });
      const notifications: Notification[] = [];
      const transition = transitionWith(async (serverIds, reason) => {
        notifications.push({ serverIds: [...serverIds], reason });
      });

      const swept = await sweepServerTrafficPeriods(
        { limit: 10, now: NOW, transition },
        database,
      );
      expect(swept).toEqual({
        scanned: 1,
        rolled: 1,
        resumedServerIds: [],
        notifiedServerIds: [],
        errors: 0,
      });
      const manual = await quotaSuspension("srv-exit-manual");
      expect(manual.suspended_at).not.toBeNull();
      expect(manual.suspend_reason).toBe("manual");
      expect(await configLinks("srv-exit-manual")).toHaveLength(0);
      expect(notifications).toEqual([]);

      // The manual-resume mutation (outside this change) has committed.
      const resumedAt = new Date("2026-12-05T12:05:00.000Z");
      await admin.query(
        `update server_traffic_quota
         set suspended_at = null, suspend_reason = null, updated_at = $2::timestamp
         where server_id = $1`,
        ["srv-exit-manual", resumedAt.toISOString()],
      );
      const resumed = await applyServerTrafficSuspensionChange(
        {
          serverId: "srv-exit-manual",
          change: "resumed",
          reason: "manual",
          database,
        },
        {
          notify: async (serverIds, reason) => {
            notifications.push({ serverIds: [...serverIds], reason });
          },
        },
      );

      expect(resumed.notifiedServerIds).toEqual([
        "srv-exit-manual",
        "srv-transit-manual",
      ]);
      expect(notifications).toEqual([
        {
          serverIds: ["srv-exit-manual", "srv-transit-manual"],
          reason: "server traffic resumed",
        },
      ]);
      const links = await configLinks("srv-exit-manual");
      expect(links).toHaveLength(2);
      for (const link of links) {
        expect(link.prev_row).toMatchObject({
          enabled: false,
          trafficTransition: "resumed",
          trafficTransitionAt: resumedAt.toISOString(),
          trafficTransitionReason: "manual",
        });
      }
      expect(await auditCount("server.traffic_resume", "srv-exit-manual")).toBe(
        0,
      );

      const replay = await applyServerTrafficSuspensionChange(
        {
          serverId: "srv-exit-manual",
          change: "resumed",
          reason: "manual",
          database,
        },
        { notify: async () => {} },
      );
      expect(replay.notifiedServerIds).toEqual([]);
      expect(await configLinks("srv-exit-manual")).toHaveLength(2);
    });
  },
);
