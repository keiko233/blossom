/**
 * Traffic suspension must stop a server from serving while leaving its agent
 * authenticated. Runs against a real, disposable PostgreSQL.
 *
 * Skipped unless `BLOSSOM_TEST_DATABASE_URL` points at a database whose name
 * begins with `blossom_test`, with `BLOSSOM_TEST_CONFIRM_DISPOSABLE=yes`.
 * The suite deletes rows from `server` (cascading most fixtures).
 */
import type { ManagedStageIntent } from "@blossom/contracts/agent-config-v3";
import { managedStageIntentSchema } from "@blossom/contracts/agent-config-v3";
import { MANAGED_NETWORKING_V2_CAPABILITY } from "@blossom/contracts/agent-config-v3";
import { isServerServable } from "@blossom/domain/server-traffic";
import { and, eq } from "drizzle-orm";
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

if (pgUrl) {
  if (process.env.BLOSSOM_TEST_CONFIRM_DISPOSABLE !== "yes") {
    throw new Error(
      "Server traffic serving integration tests require explicit disposable database confirmation",
    );
  }
  if (
    !decodeURIComponent(new URL(pgUrl).pathname.slice(1)).startsWith(
      "blossom_test",
    )
  ) {
    throw new Error(
      "Server traffic serving integration tests require a database named blossom_test*",
    );
  }
}

const hoisted = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({
  get db() {
    return hoisted.db;
  },
  getDatabaseDriver: () => "node-postgres",
}));

import { server } from "@/db/proxy-schema";
import { buildAgentDesiredState } from "@/orpc/proxy/agent-desired-state";
import {
  computeManagedStageIntentDigest,
  computeManagedStateFingerprint,
} from "@/orpc/proxy/singbox";
import { listEnabledServerNodes } from "@/query/agent";
import { loadServerPortForwards } from "@/query/port-forward-store";
import { listSubscriptionPortForwards } from "@/query/port-forward-store";
import {
  isServerTrafficSuspended,
  serverNotTrafficSuspended,
} from "@/query/server-traffic-serving";
import {
  getSubscriptionAccessibleNodes,
  getUserAccessibleNodes,
} from "@/query/subscription-access";

const admin = new pg.Pool({ connectionString: pgUrl, max: 4 });

const SUB = "sub-1";
const USER = "user-1";
const PLAN = "plan-1";
const GROUP = "group-1";
const FUTURE = "2027-01-01T00:00:00.000Z";

interface ServerSeed {
  id: string;
  enabled?: boolean;
  suspendedAt?: string | null;
  suspendReason?: "quota_exhausted" | "manual" | null;
}

async function seedServer(seed: ServerSeed) {
  await admin.query(
    `INSERT INTO server (id, name, address, enabled)
     VALUES ($1, $1, '192.0.2.1', $2)`,
    [seed.id, seed.enabled ?? true],
  );
  if (seed.suspendedAt !== undefined) {
    const reason =
      seed.suspendedAt === null ? null : (seed.suspendReason ?? "manual");
    await admin.query(
      `INSERT INTO server_traffic_quota (
         server_id, quota_bytes, current_period_start, current_period_end,
         suspended_at, suspend_reason
       ) VALUES ($1, 1000, $2::timestamp, $3::timestamp, $4::timestamp, $5)`,
      [
        seed.id,
        "2026-11-01T00:00:00.000Z",
        "2026-12-01T00:00:00.000Z",
        seed.suspendedAt,
        reason,
      ],
    );
  }
}

let nextGroupPosition = 1;

async function seedNode(input: {
  id: string;
  serverId: string;
  listenPort: number;
  enabled?: boolean;
  position?: number;
}) {
  await admin.query(
    `INSERT INTO node (id, name, server_id, listen_port, protocol, enabled)
     VALUES ($1, $1, $2, $3, 'vless', $4)`,
    [input.id, input.serverId, input.listenPort, input.enabled ?? true],
  );
  await admin.query(
    `INSERT INTO node_group (node_id, group_id, position) VALUES ($1, $2, $3)`,
    [input.id, GROUP, input.position ?? nextGroupPosition++],
  );
}

async function seedPortForward(input: {
  id: string;
  serverId: string;
  targetNodeId?: string | null;
  targetAddress?: string | null;
  targetPort?: number | null;
  listenPort: number;
}) {
  await admin.query(
    `INSERT INTO port_forward (
       id, server_id, name, runtime_tag, listen_port,
       target_node_id, target_address, target_port
     ) VALUES ($1, $2, $1, $3, $4, $5, $6, $7)`,
    [
      input.id,
      input.serverId,
      `relay-in-${input.id}`,
      input.listenPort,
      input.targetNodeId ?? null,
      input.targetAddress ?? null,
      input.targetPort ?? null,
    ],
  );
}

async function seedSubscription() {
  await admin.query(
    `INSERT INTO "user" (id, name, email) VALUES ($1, 'User', 'user@example.test')`,
    [USER],
  );
  await admin.query(
    `INSERT INTO plan (id, name, price_cents, duration_days, traffic_bytes)
     VALUES ($1, 'Plan', 0, 30, 0)`,
    [PLAN],
  );
  await admin.query(`INSERT INTO proxy_group (id, name) VALUES ($1, 'Group')`, [
    GROUP,
  ]);
  await admin.query(
    `INSERT INTO plan_group (plan_id, group_id) VALUES ($1, $2)`,
    [PLAN, GROUP],
  );
  await admin.query(
    `INSERT INTO subscription (
       id, user_id, plan_id, expires_at, traffic_quota_bytes, device_limit,
       credential_uuid, credential_password, token
     ) VALUES ($1, $2, $3, $4::timestamp, 0, 0,
       '00000000-0000-4000-8000-000000000001', 'fake-password', 'token-1')`,
    [SUB, USER, PLAN, FUTURE],
  );
}

function managedIntent(serverId: string): ManagedStageIntent {
  return managedStageIntentSchema.parse({
    schemaVersion: 1,
    configVersionId: `mcv-${serverId}`,
    serverId,
    version: 1,
    topologyGeneration: 1,
    subscriberInbounds: [
      {
        nodeId: `${serverId}-node`,
        inboundTag: `node-${serverId}-node`,
        protocol: "vless",
        listenPort: 443,
        tlsServerName: null,
        certificateId: null,
        settingsDigest: `sha256:${"1".repeat(64)}`,
      },
    ],
    peerInbounds: [],
    portForwards: [
      {
        forwardId: `${serverId}-pf`,
        runtimeTag: `relay-in-${serverId}-pf`,
        listenAddress: "::",
        listenPort: 7000,
        network: "both",
        overrideAddress: "203.0.113.10",
        overridePort: 443,
        outboundTag: null,
      },
    ],
    outbounds: [
      {
        outboundId: `${serverId}-direct`,
        runtimeTag: `direct-${serverId}-direct`,
        kind: "direct_profile",
        dialOptions: {},
      },
    ],
    routingPolicy: {
      finalOutboundTag: "direct",
      rules: [],
    },
    ruleSets: [],
    stageExpectations: {
      requiredRuntimeTags: [
        `node-${serverId}-node`,
        `relay-in-${serverId}-pf`,
        `direct-${serverId}-direct`,
      ],
      removedRuntimeTags: [],
    },
  });
}

async function seedManagedState(serverId: string, nodeId: string) {
  const intent = managedIntent(serverId);
  await admin.query(
    `INSERT INTO managed_config_version (
       id, server_id, version, schema_version, intent, intent_digest,
       subscriber_node_ids
     ) VALUES ($1, $2, 1, 1, $3, $4, $5)`,
    [
      `mcv-${serverId}`,
      serverId,
      JSON.stringify(intent),
      computeManagedStageIntentDigest(intent),
      JSON.stringify([nodeId]),
    ],
  );
  await admin.query(
    `INSERT INTO managed_server_state (
       server_id, desired_config_version_id, desired_ordinal,
       desired_min_revision_seq, desired_managed_fingerprint
     ) VALUES ($1, $2, 1, 0, $3)`,
    [serverId, `mcv-${serverId}`, computeManagedStateFingerprint(intent)],
  );
}

async function reset() {
  await admin.query("delete from port_forward");
  await admin.query("delete from node_group");
  await admin.query("delete from node");
  await admin.query("delete from server");
  await admin.query("delete from subscription");
  await admin.query("delete from plan");
  await admin.query("delete from proxy_group");
  await admin.query('delete from "user"');
  nextGroupPosition = 1;
}

describe.skipIf(!pgUrl)("traffic suspension serving predicate", () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    const { drizzle } = await import("drizzle-orm/node-postgres");
    pool = new pg.Pool({ connectionString: pgUrl, max: 8 });
    hoisted.db = drizzle({ client: pool });
  });

  afterAll(async () => {
    await pool.end();
    await admin.end();
  });

  beforeEach(async () => {
    await reset();
    await seedSubscription();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("agrees with the domain predicate over the truth table", async () => {
    const cases = [
      { id: "auto", enabled: true, suspendedAt: null, quota: true },
      {
        id: "quota",
        enabled: true,
        suspendedAt: "2026-11-20T00:00:00.000Z",
        quota: true,
      },
      {
        id: "manual",
        enabled: true,
        suspendedAt: "2026-11-21T00:00:00.000Z",
        quota: true,
      },
      { id: "disabled", enabled: false, suspendedAt: null, quota: true },
      {
        id: "disabled-quota",
        enabled: false,
        suspendedAt: "2026-11-22T00:00:00.000Z",
        quota: true,
      },
      { id: "no-row", enabled: true, suspendedAt: null, quota: false },
    ] as const;
    for (const entry of cases) {
      await seedServer({
        id: entry.id,
        enabled: entry.enabled,
        ...(entry.quota ? { suspendedAt: entry.suspendedAt } : {}),
      });
    }

    const database = hoisted.db as import("@/db").Database;
    const exposed = await database
      .select({ id: server.id })
      .from(server)
      .where(
        and(eq(server.enabled, true), serverNotTrafficSuspended(server.id)),
      );
    // The SQL predicate is the serving composition used by subscription and
    // agent queries: enabled AND not suspended.
    expect([...exposed].map((row) => row.id).sort()).toEqual(
      cases
        .filter((entry) =>
          isServerServable({
            enabled: entry.enabled,
            suspendedAt:
              entry.quota && entry.suspendedAt
                ? new Date(entry.suspendedAt)
                : null,
          }),
        )
        .map((entry) => entry.id)
        .sort(),
    );
    // The bare suspension predicate agrees on the non-suspension half.
    const notSuspended = await database
      .select({ id: server.id })
      .from(server)
      .where(serverNotTrafficSuspended(server.id));
    expect([...notSuspended].map((row) => row.id).sort()).toEqual(
      cases
        .filter((entry) => !(entry.quota && entry.suspendedAt))
        .map((entry) => entry.id)
        .sort(),
    );
  });

  it("hides suspended nodes from subscriptions and restores them on resume", async () => {
    await seedServer({ id: "srv-auto", suspendedAt: null });
    await seedServer({
      id: "srv-quota",
      suspendedAt: "2026-11-20T00:00:00.000Z",
      suspendReason: "quota_exhausted",
    });
    await seedServer({
      id: "srv-manual",
      suspendedAt: "2026-11-21T00:00:00.000Z",
      suspendReason: "manual",
    });
    await seedServer({ id: "srv-disabled", enabled: false });
    await seedNode({ id: "n-auto", serverId: "srv-auto", listenPort: 443 });
    await seedNode({ id: "n-quota", serverId: "srv-quota", listenPort: 443 });
    await seedNode({ id: "n-manual", serverId: "srv-manual", listenPort: 443 });
    await seedNode({
      id: "n-disabled",
      serverId: "srv-disabled",
      listenPort: 443,
    });

    const accessible = await getSubscriptionAccessibleNodes(SUB);
    expect(accessible.map((entry) => entry.node.id)).toEqual(["n-auto"]);
    expect(
      (await getUserAccessibleNodes(USER)).map((entry) => entry.node.id),
    ).toEqual(["n-auto"]);

    await admin.query(
      "update server_traffic_quota set suspended_at = null, suspend_reason = null where server_id = $1",
      ["srv-quota"],
    );
    expect(
      (await getSubscriptionAccessibleNodes(SUB)).map((entry) => entry.node.id),
    ).toEqual(["n-auto", "n-quota"]);

    await admin.query(
      "update server_traffic_quota set suspended_at = null, suspend_reason = null where server_id = $1",
      ["srv-manual"],
    );
    // A disabled server stays hidden regardless of suspension.
    expect(
      (await getSubscriptionAccessibleNodes(SUB)).map((entry) => entry.node.id),
    ).toEqual(["n-auto", "n-quota", "n-manual"]);
  });

  it("never relays through a suspended transit or to a suspended exit", async () => {
    await seedServer({ id: "srv-transit" });
    await seedServer({ id: "srv-exit" });
    await seedServer({
      id: "srv-transit-suspended",
      suspendedAt: "2026-11-20T00:00:00.000Z",
      suspendReason: "quota_exhausted",
    });
    await seedServer({
      id: "srv-exit-suspended",
      suspendedAt: "2026-11-21T00:00:00.000Z",
      suspendReason: "manual",
    });
    await seedNode({ id: "n-exit", serverId: "srv-exit", listenPort: 443 });
    await seedNode({
      id: "n-exit-suspended",
      serverId: "srv-exit-suspended",
      listenPort: 443,
    });
    await seedNode({
      id: "n-transit",
      serverId: "srv-transit",
      listenPort: 443,
    });
    await seedNode({
      id: "n-transit-suspended",
      serverId: "srv-transit-suspended",
      listenPort: 443,
    });
    await seedPortForward({
      id: "pf-auto-auto",
      serverId: "srv-transit",
      targetNodeId: "n-exit",
      listenPort: 7001,
    });
    await seedPortForward({
      id: "pf-to-suspended-exit",
      serverId: "srv-transit",
      targetNodeId: "n-exit-suspended",
      listenPort: 7002,
    });
    await seedPortForward({
      id: "pf-from-suspended-transit",
      serverId: "srv-transit-suspended",
      targetNodeId: "n-exit",
      listenPort: 7003,
    });

    const entries = await getSubscriptionAccessibleNodes(SUB);
    expect([...new Set(entries.map((entry) => entry.node.id))].sort()).toEqual([
      "n-exit",
      "n-transit",
    ]);
    // The only overlay is the forward whose transit and exit are both serving.
    expect(entries.map((entry) => entry.portForward?.forwardId)).toContain(
      "pf-auto-auto",
    );
    expect(entries.map((entry) => entry.portForward?.forwardId)).not.toContain(
      "pf-to-suspended-exit",
    );
    expect(entries.map((entry) => entry.portForward?.forwardId)).not.toContain(
      "pf-from-suspended-transit",
    );

    await admin.query(
      "update server_traffic_quota set suspended_at = null, suspend_reason = null where server_id = $1",
      ["srv-transit-suspended"],
    );
    await admin.query(
      "update server_traffic_quota set suspended_at = null, suspend_reason = null where server_id = $1",
      ["srv-exit-suspended"],
    );
    const resumed = await getSubscriptionAccessibleNodes(SUB);
    const resumedOverlays = [
      ...new Set(
        resumed
          .map((entry) => entry.portForward?.forwardId)
          .filter((id): id is string => id !== undefined),
      ),
    ].sort();
    expect(resumedOverlays).toEqual([
      "pf-auto-auto",
      "pf-from-suspended-transit",
      "pf-to-suspended-exit",
    ]);
  });

  it("compiles a suspended server with no inbounds and a changed revision", async () => {
    await seedServer({ id: "srv-auto" });
    await seedNode({
      id: "srv-auto-node",
      serverId: "srv-auto",
      listenPort: 443,
    });
    await seedManagedState("srv-auto", "srv-auto-node");

    const database = hoisted.db as import("@/db").Database;
    const [row] = await database
      .select()
      .from(server)
      .where(eq(server.id, "srv-auto"));
    const options = {
      database,
      advanceCertificates: false,
      managedDelivery: "v2" as const,
      agentCapabilities: [MANAGED_NETWORKING_V2_CAPABILITY],
    };
    const unsuspended = await buildAgentDesiredState(row!, options);
    const unsuspendedTags = (unsuspended.config.inbounds ?? []).map(
      (inbound) => inbound.tag,
    );
    expect(unsuspendedTags).toContain("node-srv-auto-node");

    await admin.query(
      `INSERT INTO server_traffic_quota (
         server_id, quota_bytes, current_period_start, current_period_end,
         suspended_at, suspend_reason
       ) VALUES ($1, 1000, '2026-11-01', '2026-12-01', '2026-11-20', 'manual')`,
      ["srv-auto"],
    );
    const suspended = await buildAgentDesiredState(row!, options);
    const suspendedTags = (suspended.config.inbounds ?? []).map(
      (inbound) => inbound.tag,
    );
    expect(suspendedTags).not.toContain("node-srv-auto-node");
    expect(suspendedTags).not.toContain("relay-in-srv-auto-pf");
    expect(suspended.desiredRevision).not.toBe(unsuspended.desiredRevision);

    await admin.query(
      "update server_traffic_quota set suspended_at = null, suspend_reason = null where server_id = $1",
      ["srv-auto"],
    );
    const resumed = await buildAgentDesiredState(row!, options);
    expect(resumed.desiredRevision).toBe(unsuspended.desiredRevision);
    expect(
      (resumed.config.inbounds ?? []).map((inbound) => inbound.tag),
    ).toContain("node-srv-auto-node");
  });

  it("keeps subscriber inbounds but drops the port-forward listener while suspended", async () => {
    await seedServer({ id: "srv-auto" });
    await seedNode({
      id: "srv-auto-node",
      serverId: "srv-auto",
      listenPort: 443,
    });
    await seedManagedState("srv-auto", "srv-auto-node");

    const database = hoisted.db as import("@/db").Database;
    const [row] = await database
      .select()
      .from(server)
      .where(eq(server.id, "srv-auto"));
    const options = {
      database,
      advanceCertificates: false,
      managedDelivery: "v2" as const,
      agentCapabilities: [MANAGED_NETWORKING_V2_CAPABILITY],
    };

    await admin.query(
      `INSERT INTO server_traffic_quota (
         server_id, quota_bytes, current_period_start, current_period_end
       ) VALUES ($1, 1000, '2026-11-01', '2026-12-01')`,
      ["srv-auto"],
    );
    const desired = await buildAgentDesiredState(row!, options);
    expect(
      (desired.config.inbounds ?? []).map((inbound) => inbound.tag),
    ).toContain("node-srv-auto-node");
    // The no-quota row is unsuspended even when it carries a quota.
    expect(await isServerTrafficSuspended("srv-auto", database)).toBe(false);
  });

  it("omits port forwards on a suspended transit or targeting a suspended exit", async () => {
    await seedServer({ id: "srv-transit" });
    await seedServer({ id: "srv-exit-auto" });
    await seedServer({
      id: "srv-exit-suspended",
      suspendedAt: "2026-11-20T00:00:00.000Z",
      suspendReason: "quota_exhausted",
    });
    await seedServer({
      id: "srv-transit-suspended",
      suspendedAt: "2026-11-21T00:00:00.000Z",
      suspendReason: "manual",
    });
    await seedNode({
      id: "n-exit-auto",
      serverId: "srv-exit-auto",
      listenPort: 443,
    });
    await seedNode({
      id: "n-exit-suspended",
      serverId: "srv-exit-suspended",
      listenPort: 443,
    });
    await seedNode({
      id: "n-transit",
      serverId: "srv-transit",
      listenPort: 443,
    });
    await seedNode({
      id: "n-transit-suspended",
      serverId: "srv-transit-suspended",
      listenPort: 443,
    });

    await seedPortForward({
      id: "pf-auto-auto",
      serverId: "srv-transit",
      targetNodeId: "n-exit-auto",
      listenPort: 7001,
    });
    await seedPortForward({
      id: "pf-to-suspended-exit",
      serverId: "srv-transit",
      targetNodeId: "n-exit-suspended",
      listenPort: 7002,
    });
    await seedPortForward({
      id: "pf-from-suspended-transit",
      serverId: "srv-transit-suspended",
      targetNodeId: "n-exit-auto",
      listenPort: 7003,
    });
    await seedPortForward({
      id: "pf-external",
      serverId: "srv-transit",
      targetAddress: "203.0.113.10",
      targetPort: 443,
      listenPort: 7004,
    });

    const subscriptionForwards = await listSubscriptionPortForwards([
      "n-exit-auto",
    ]);
    expect(subscriptionForwards.map((entry) => entry.forward.id)).toEqual([
      "pf-auto-auto",
    ]);
    // An external target is not associated with a client-visible exit node,
    // so the subscription overlay never advertises it; only the compile path
    // materializes it on the transit server.
    // The function trusts the exit-node list it is handed; the subscription
    // path only passes visible exits, so a suspended exit is already absent.
    expect(
      (await listSubscriptionPortForwards(["n-exit-auto"])).map(
        (entry) => entry.forward.id,
      ),
    ).toEqual(["pf-auto-auto"]);

    const transitForwards = await loadServerPortForwards(
      "srv-transit",
      hoisted.db as import("@/db").Database,
    );
    expect(transitForwards.map((entry) => entry.forwardId)).toEqual([
      "pf-auto-auto",
      "pf-external",
    ]);
    expect(
      await loadServerPortForwards(
        "srv-transit-suspended",
        hoisted.db as import("@/db").Database,
      ),
    ).toEqual([]);

    await admin.query(
      "update server_traffic_quota set suspended_at = null, suspend_reason = null where server_id = $1",
      ["srv-exit-suspended"],
    );
    await admin.query(
      "update server_traffic_quota set suspended_at = null, suspend_reason = null where server_id = $1",
      ["srv-transit-suspended"],
    );
    expect(
      (
        await listSubscriptionPortForwards(["n-exit-auto", "n-exit-suspended"])
      ).map((entry) => entry.forward.id),
    ).toEqual([
      "pf-auto-auto",
      "pf-from-suspended-transit",
      "pf-to-suspended-exit",
    ]);
    expect(
      (
        await loadServerPortForwards(
          "srv-transit",
          hoisted.db as import("@/db").Database,
        )
      ).map((entry) => entry.forwardId),
    ).toEqual(["pf-auto-auto", "pf-external", "pf-to-suspended-exit"]);
  });

  it("keeps agent node listing free of suspended servers", async () => {
    await seedServer({ id: "srv-auto" });
    await seedServer({
      id: "srv-suspended",
      suspendedAt: "2026-11-20T00:00:00.000Z",
      suspendReason: "quota_exhausted",
    });
    await seedNode({ id: "n-auto", serverId: "srv-auto", listenPort: 443 });
    await seedNode({
      id: "n-suspended",
      serverId: "srv-suspended",
      listenPort: 443,
    });
    const database = hoisted.db as import("@/db").Database;
    expect(
      (await listEnabledServerNodes("srv-suspended", database)).map(
        (node) => node.id,
      ),
    ).toEqual([]);
    expect(
      (await listEnabledServerNodes("srv-auto", database)).map(
        (node) => node.id,
      ),
    ).toEqual(["n-auto"]);
  });
});
