import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Database } from "@/db";
import { agentIdentity } from "@/db/agent-identity-schema";
import { node, server } from "@/db/proxy-schema";
import { serverSshProfile } from "@/db/ssh-schema";

vi.mock("@/db", () => ({ db: {} }));

import { deleteServerRecord } from "./server-deletion";

interface FakeState {
  nodeCount: number;
  jumpCount: number;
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
  state = { nodeCount: 0, jumpCount: 0, deleted: [] };
});

describe("deleteServerRecord", () => {
  it("deletes a server with no nodes and no dependent SSH profiles", async () => {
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
});
