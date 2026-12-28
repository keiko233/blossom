import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Database } from "@/db";
import { agentIdentity } from "@/db/agent-identity-schema";
import { gostHopEndpoint, gostTunnel } from "@/db/gost-schema";
import {
  managedOutbound,
  peerInbound,
  peerLink,
  portForward,
} from "@/db/managed-network-schema";
import { node, server } from "@/db/proxy-schema";
import { serverSshProfile } from "@/db/ssh-schema";

vi.mock("@/db", () => ({ db: {} }));

import { deleteServerRecord } from "./server-deletion";

interface FakeState {
  nodeCount: number;
  jumpCount: number;
  peerInboundCount: number;
  peerLinkCount: number;
  managedOutboundCount: number;
  portForwardCount: number;
  gostTunnelCount: number;
  gostHopEndpointCount: number;
  deleted: unknown[];
}

/**
 * Minimal Drizzle stand-in: each guard `select().from(table).where()` answers
 * by table, and deletes are recorded in order.
 */
function fakeDatabase(state: FakeState): Database {
  const rowsFor = (table: unknown): unknown[] => {
    if (table === node) return [{ count: state.nodeCount }];
    if (table === serverSshProfile) return [{ count: state.jumpCount }];
    if (table === peerInbound) return [{ count: state.peerInboundCount }];
    if (table === peerLink) return [{ count: state.peerLinkCount }];
    if (table === managedOutbound)
      return [{ count: state.managedOutboundCount }];
    if (table === portForward) return [{ count: state.portForwardCount }];
    if (table === gostTunnel) return [{ count: state.gostTunnelCount }];
    if (table === gostHopEndpoint)
      return [{ count: state.gostHopEndpointCount }];
    if (table === agentIdentity) return [];
    throw new Error("unexpected select");
  };
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: () => Promise.resolve(rowsFor(table)),
      }),
    }),
    delete: (table: unknown) => {
      state.deleted.push(table);
      const result = Promise.resolve([]);
      return {
        where: () =>
          Object.assign(result, {
            returning: () =>
              Promise.resolve(table === server ? [{ id: "srv-1" }] : []),
          }),
      };
    },
  } as unknown as Database;
}

let state: FakeState;

beforeEach(() => {
  state = {
    nodeCount: 0,
    jumpCount: 0,
    peerInboundCount: 0,
    peerLinkCount: 0,
    managedOutboundCount: 0,
    portForwardCount: 0,
    gostTunnelCount: 0,
    gostHopEndpointCount: 0,
    deleted: [],
  };
});

describe("deleteServerRecord", () => {
  it("deletes a server with no dependent resources", async () => {
    await expect(
      deleteServerRecord("srv-1", { database: fakeDatabase(state) }),
    ).resolves.toEqual({ id: "srv-1" });
    expect(state.deleted).toEqual([agentIdentity, server]);
  });

  it("refuses a server that still has nodes", async () => {
    state.nodeCount = 2;
    await expect(
      deleteServerRecord("srv-1", { database: fakeDatabase(state) }),
    ).rejects.toThrow("Server still has nodes");
    expect(state.deleted).toEqual([]);
  });

  it("refuses a server still used as another server's SSH jump host", async () => {
    state.jumpCount = 1;
    await expect(
      deleteServerRecord("srv-1", { database: fakeDatabase(state) }),
    ).rejects.toThrow("Server is still an SSH jump host");
    expect(state.deleted).toEqual([]);
  });

  it("refuses a server with peer inbounds, links, outbounds, port forwards, or GOST tunnels/hops", async () => {
    state.peerInboundCount = 1;
    await expect(
      deleteServerRecord("srv-1", { database: fakeDatabase(state) }),
    ).rejects.toThrow("peer inbounds");
    state.peerInboundCount = 0;

    state.peerLinkCount = 1;
    await expect(
      deleteServerRecord("srv-1", { database: fakeDatabase(state) }),
    ).rejects.toThrow("outgoing peer links");
    state.peerLinkCount = 0;

    state.managedOutboundCount = 1;
    await expect(
      deleteServerRecord("srv-1", { database: fakeDatabase(state) }),
    ).rejects.toThrow("managed outbounds");
    state.managedOutboundCount = 0;

    state.portForwardCount = 1;
    await expect(
      deleteServerRecord("srv-1", { database: fakeDatabase(state) }),
    ).rejects.toThrow("port forwards");
    state.portForwardCount = 0;

    state.gostTunnelCount = 1;
    await expect(
      deleteServerRecord("srv-1", { database: fakeDatabase(state) }),
    ).rejects.toThrow("GOST tunnels");
    state.gostTunnelCount = 0;

    state.gostHopEndpointCount = 1;
    await expect(
      deleteServerRecord("srv-1", { database: fakeDatabase(state) }),
    ).rejects.toThrow("managed relay hop");
    expect(state.deleted).toEqual([]);
  });
});
