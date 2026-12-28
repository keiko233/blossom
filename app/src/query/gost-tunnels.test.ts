import {
  deleteGostTunnelSchema,
  deployGostTunnelSchema,
  saveGostTunnelSchema,
} from "@blossom/contracts/gost";
import {
  deriveGostTunnelPortClaims,
  resolveGostTunnelReceiverFirstServers,
  validateGostTunnelGraph,
} from "@blossom/domain/gost-tunnel";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-start", () => ({
  createServerOnlyFn: <T>(fn: T) => fn,
  createServerFn: () => {
    let validate = (input: unknown) => input;
    const builder = {
      middleware: () => builder,
      validator: (schema: { parse: (input: unknown) => unknown }) => {
        validate = (input) => schema.parse(input);
        return builder;
      },
      handler:
        (fn: (ctx: { data: unknown }) => unknown) =>
        (arg?: { data: unknown }) =>
          Promise.resolve().then(() => fn({ data: validate(arg?.data) })),
    };
    return builder;
  },
}));
const { ensureAdminMock, dbMock } = vi.hoisted(() => ({
  ensureAdminMock: vi.fn(async () => ({
    user: { id: "admin", role: "admin", banned: false },
    session: {
      id: "sess-1",
      createdAt: new Date(),
      updatedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      impersonatedBy: null as string | null,
    },
  })),
  dbMock: {
    select: vi.fn(),
    transaction: vi.fn(),
  },
}));
vi.mock("@/db", () => ({ db: dbMock }));
vi.mock("@/lib/admin-audit-middleware", () => ({ adminAudit: () => ({}) }));
vi.mock("@/lib/ensure-admin", () => ({
  ensureAdmin: ensureAdminMock,
}));
vi.mock("@/query/host-workloads-service", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./host-workloads-service")>();
  return {
    ...actual,
    queueGostAnsibleDeployment: vi.fn(),
    reconcileHostGostOverSsh: vi.fn(),
    refreshHostGostDesiredState: vi.fn(),
  };
});

import {
  deployGostTunnel,
  GOST_TUNNELS_QUERY_KEY,
  saveGostTunnel,
} from "./gost-tunnels";
import { gostValidationErrorMessage } from "./host-workloads-service";

describe("gost-tunnels contracts and helpers", () => {
  it("exports stable query key", () => {
    expect(GOST_TUNNELS_QUERY_KEY).toEqual([
      "admin",
      "networking",
      "gost-tunnels",
    ]);
  });

  it("validates port_relay vs standalone_service schemas cleanly", () => {
    const validRelay = saveGostTunnelSchema.safeParse({
      name: "HK -> JP",
      entryServerId: "srv-entry",
      listenPort: 18443,
      mode: "port_relay",
      targetNodeId: "node-exit",
      exposeInSubscription: true,
      hops: [
        {
          name: "Hop 1",
          endpoints: [
            {
              name: "JP-1",
              serverId: "srv-exit",
              dialAddress: "jp.example.com",
              dialPort: 24443,
              listenPort: 24443,
              connectorType: "relay",
              dialerType: "mwss",
            },
          ],
        },
      ],
    });
    expect(validRelay.success).toBe(true);

    const invalidBothTargets = saveGostTunnelSchema.safeParse({
      name: "Invalid",
      entryServerId: "srv-entry",
      listenPort: 18443,
      mode: "port_relay",
      targetNodeId: "node-exit",
      targetAddress: "203.0.113.1",
      targetPort: 443,
    });
    expect(invalidBothTargets.success).toBe(false);

    const invalidExpose = saveGostTunnelSchema.safeParse({
      name: "Invalid Expose",
      entryServerId: "srv-entry",
      listenPort: 18443,
      mode: "port_relay",
      targetAddress: "203.0.113.1",
      targetPort: 443,
      exposeInSubscription: true,
    });
    expect(invalidExpose.success).toBe(false);

    expect(deleteGostTunnelSchema.safeParse({ id: "tun-1" }).success).toBe(
      true,
    );
    expect(deployGostTunnelSchema.parse({ tunnelId: "tun-1" })).toMatchObject({
      tunnelId: "tun-1",
      method: "ssh",
      checkMode: false,
    });
  });

  it("orders receiver-first servers (Exit -> Mid -> Entry) and derives all port claims", () => {
    const ordered = resolveGostTunnelReceiverFirstServers({
      entryServerId: "srv-entry",
      hops: [
        {
          endpoints: [{ id: "ep-mid", serverId: "srv-mid", listenPort: 20001 }],
        },
        {
          endpoints: [
            { id: "ep-exit", serverId: "srv-exit", listenPort: 20002 },
          ],
        },
      ],
    });
    expect(ordered).toEqual(["srv-exit", "srv-mid", "srv-entry"]);

    const claims = deriveGostTunnelPortClaims({
      tunnelId: "tun-1",
      entryServerId: "srv-entry",
      listenPort: 18443,
      hops: [
        {
          endpoints: [
            { id: "ep-mid", serverId: "srv-mid", listenPort: 20001 },
            { id: "ep-ext", serverId: null, listenPort: null },
          ],
        },
      ],
    });
    expect(claims).toEqual([
      {
        serverId: "srv-entry",
        port: 18443,
        ownerKind: "gost_service",
        ownerId: "tun-1",
        role: "entry",
      },
      {
        serverId: "srv-mid",
        port: 20001,
        ownerKind: "gost_service",
        ownerId: "ep-mid",
        role: "relay_hop",
      },
    ]);
  });

  it("maps every graph validation failure reason to a clear error message", () => {
    const udpFail = validateGostTunnelGraph({
      mode: "port_relay",
      entryServerId: "srv-entry",
      listenPort: 18443,
      network: "tcp",
      exposeInSubscription: true,
      targetNode: {
        id: "node-hy2",
        serverId: "srv-exit",
        listenPort: 443,
        protocol: "hysteria2",
      },
      hops: [],
    });
    expect(udpFail.ok).toBe(false);
    if (!udpFail.ok) {
      expect(gostValidationErrorMessage(udpFail.reason)).toContain("UDP");
    }

    const connectorFail = validateGostTunnelGraph({
      mode: "port_relay",
      entryServerId: "srv-entry",
      listenPort: 18443,
      network: "udp",
      exposeInSubscription: false,
      targetNode: {
        id: "node-hy2",
        serverId: "srv-exit",
        listenPort: 443,
        protocol: "hysteria2",
      },
      hops: [
        {
          hopIndex: 1,
          endpoints: [
            {
              id: "ep-1",
              serverId: "srv-exit",
              listenPort: 24443,
              connectorType: "http",
            },
          ],
        },
      ],
    });
    expect(connectorFail.ok).toBe(false);
    if (!connectorFail.ok) {
      expect(gostValidationErrorMessage(connectorFail.reason)).toContain(
        "relay or socks5",
      );
    }
  });

  it("enforces SSH step-up auth in deployGostTunnel", async () => {
    const impersonatedSession = {
      user: { id: "admin", role: "admin", banned: false },
      session: {
        id: "sess-imp",
        createdAt: new Date(),
        updatedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        impersonatedBy: "other-admin",
      },
    };
    ensureAdminMock.mockResolvedValueOnce(impersonatedSession);
    ensureAdminMock.mockResolvedValueOnce(impersonatedSession);

    await expect(
      deployGostTunnel({
        data: { tunnelId: "tun-1", method: "ssh", checkMode: false },
      }),
    ).rejects.toThrow("Impersonated sessions cannot access SSH");
  });

  it("maps concurrent Postgres unique violation (23505) to port_conflict in saveGostTunnel", async () => {
    dbMock.select.mockReturnValueOnce({
      from: () => ({
        where: async () => [{ id: "srv-entry" }],
      }),
    });
    const pgError = Object.assign(new Error("duplicate key value"), {
      code: "23505",
    });
    dbMock.transaction.mockRejectedValueOnce(pgError);

    const res = await saveGostTunnel({
      data: {
        name: "Race Tunnel",
        entryServerId: "srv-entry",
        listenPort: 18443,
        mode: "port_relay",
        targetAddress: "203.0.113.10",
        targetPort: 443,
      },
    });
    expect(res).toMatchObject({
      ok: false,
      reason: "port_conflict",
    });
  });

  it("rejects unrolled peerInbound port conflicts and ignores foreign hop/endpoint IDs on create", async () => {
    // 1. Pre-tx server existence check
    dbMock.select.mockReturnValueOnce({
      from: () => ({
        where: async () => [{ id: "srv-entry" }, { id: "srv-exit" }],
      }),
    });

    const insertedHopIds: string[] = [];
    const insertedEndpointIds: string[] = [];
    const makeTxSelect = (rows: unknown[]) => ({
      from: () => ({
        where: () => ({
          limit: async () => rows,
        }),
      }),
    });

    // First test: peerInbound conflict on entry port 18443
    dbMock.transaction.mockImplementationOnce(async (fn) => {
      const tx = {
        select: vi
          .fn()
          // listenerClaim check for entry -> no conflict
          .mockReturnValueOnce(makeTxSelect([]))
          // peerInbound check for entry -> conflict!
          .mockReturnValueOnce(
            makeTxSelect([{ id: "peer-1", name: "Existing Peer" }]),
          ),
      };
      return fn(tx);
    });

    const conflictRes = await saveGostTunnel({
      data: {
        name: "Peer Conflict Tunnel",
        entryServerId: "srv-entry",
        listenPort: 18443,
        mode: "port_relay",
        targetAddress: "203.0.113.10",
        targetPort: 443,
        hops: [
          {
            id: "foreign-hop-id",
            name: "Hop 1",
            endpoints: [
              {
                id: "foreign-ep-id",
                name: "Exit",
                serverId: "srv-exit",
                dialAddress: "exit.example.com",
                dialPort: 24443,
                listenPort: 24443,
                connectorType: "relay",
                dialerType: "mwss",
              },
            ],
          },
        ],
      },
    });
    expect(conflictRes).toMatchObject({
      ok: false,
      reason: "port_conflict",
    });

    // Second test: create succeeds and mints fresh IDs instead of reusing foreign client IDs
    dbMock.select.mockReturnValueOnce({
      from: () => ({
        where: async () => [{ id: "srv-entry" }, { id: "srv-exit" }],
      }),
    });
    dbMock.transaction.mockImplementationOnce(async (fn) => {
      const tx = {
        select: vi.fn().mockImplementation(() => makeTxSelect([])),
        insert: vi.fn().mockImplementation(() => ({
          values: async (vals: unknown) => {
            const arr = Array.isArray(vals) ? vals : [vals];
            for (const row of arr as Array<Record<string, unknown>>) {
              if ("hopIndex" in row && typeof row.id === "string") {
                insertedHopIds.push(row.id);
              }
              if ("hopId" in row && typeof row.id === "string") {
                insertedEndpointIds.push(row.id);
              }
            }
          },
        })),
      };
      return fn(tx);
    });

    const okRes = await saveGostTunnel({
      data: {
        name: "Fresh ID Tunnel",
        entryServerId: "srv-entry",
        listenPort: 18444,
        mode: "port_relay",
        targetAddress: "203.0.113.10",
        targetPort: 443,
        hops: [
          {
            id: "foreign-hop-id",
            name: "Hop 1",
            endpoints: [
              {
                id: "foreign-ep-id",
                name: "Exit",
                serverId: "srv-exit",
                dialAddress: "exit.example.com",
                dialPort: 24444,
                listenPort: 24444,
                connectorType: "relay",
                dialerType: "mwss",
              },
            ],
          },
        ],
      },
    });
    expect(okRes.ok).toBe(true);
    expect(insertedHopIds).toHaveLength(1);
    expect(insertedHopIds[0]).not.toBe("foreign-hop-id");
    expect(insertedEndpointIds).toHaveLength(1);
    expect(insertedEndpointIds[0]).not.toBe("foreign-ep-id");
  });
});
