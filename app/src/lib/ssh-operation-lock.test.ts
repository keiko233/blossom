import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it, vi } from "vitest";

import type { Database } from "@/db";

import {
  acquireServerOperationLease,
  buildAcquireLeaseQuery,
  buildReleaseLeaseQuery,
  buildRenewLeaseQuery,
  type OperationLeaseStore,
  ServerOperationLockedError,
  withServerOperationLease,
} from "./ssh-operation-lock";

const database = drizzle.mock() as unknown as Database;
const now = new Date("2026-11-29T12:00:00Z");

/** In-memory model of the single-statement semantics the SQL implements. */
function memoryStore(): OperationLeaseStore & {
  rows: Map<string, { operationId: string; expiresAt: Date }>;
} {
  const rows = new Map<string, { operationId: string; expiresAt: Date }>();
  return {
    rows,
    async acquire(input) {
      const current = rows.get(input.serverId);
      if (current && current.expiresAt > input.now) return false;
      rows.set(input.serverId, {
        operationId: input.operationId,
        expiresAt: input.expiresAt,
      });
      return true;
    },
    async renew(lease, at, expiresAt) {
      const current = rows.get(lease.serverId);
      if (
        !current ||
        current.operationId !== lease.operationId ||
        current.expiresAt <= at
      ) {
        return false;
      }
      current.expiresAt = expiresAt;
      return true;
    },
    async release(lease) {
      if (rows.get(lease.serverId)?.operationId === lease.operationId) {
        rows.delete(lease.serverId);
      }
    },
  };
}

describe("lease SQL is single-statement and neon-http safe", () => {
  it("acquires with one conditional upsert that only steals expired leases", () => {
    const query = buildAcquireLeaseQuery(database, {
      serverId: "srv-1",
      operationType: "firewall_apply",
      userId: "usr-1",
      now,
      operationId: "op-1",
      expiresAt: new Date(now.getTime() + 60_000),
    }).toSQL();
    expect(query.sql).toMatch(/^insert into "server_operation_lock"/);
    expect(query.sql).toContain('on conflict ("server_id") do update set');
    expect(query.sql).toMatch(
      /where "server_operation_lock"\."expires_at" <= \$\d+ returning/,
    );
    expect(query.params).toContain("op-1");
  });

  it("renews only the holder's unexpired lease and releases only the holder's row", () => {
    const renew = buildRenewLeaseQuery(
      database,
      { serverId: "srv-1", operationId: "op-1" },
      now,
      new Date(now.getTime() + 60_000),
    ).toSQL();
    expect(renew.sql).toMatch(
      /^update "server_operation_lock" set "expires_at"/,
    );
    expect(renew.sql).toContain('"operation_id" = $');
    expect(renew.sql).toMatch(/"expires_at" > \$\d+\)+ returning/);
    const release = buildReleaseLeaseQuery(database, {
      serverId: "srv-1",
      operationId: "op-1",
    }).toSQL();
    expect(release.sql).toMatch(/^delete from "server_operation_lock" where/);
    expect(release.params).toEqual(["srv-1", "op-1"]);
  });
});

describe("lease protocol", () => {
  it("refuses a second operation while the lease is live", async () => {
    const store = memoryStore();
    await acquireServerOperationLease(store, {
      serverId: "srv-1",
      operationType: "hardening_apply",
      userId: "usr-1",
      now,
    });
    await expect(
      acquireServerOperationLease(store, {
        serverId: "srv-1",
        operationType: "firewall_apply",
        userId: "usr-2",
        now: new Date(now.getTime() + 1000),
      }),
    ).rejects.toBeInstanceOf(ServerOperationLockedError);
  });

  it("lets an expired lease be taken over", async () => {
    const store = memoryStore();
    await acquireServerOperationLease(store, {
      serverId: "srv-1",
      operationType: "hardening_apply",
      userId: "usr-1",
      now,
      leaseMs: 1000,
    });
    const lease = await acquireServerOperationLease(store, {
      serverId: "srv-1",
      operationType: "firewall_apply",
      userId: "usr-2",
      now: new Date(now.getTime() + 1001),
    });
    expect(store.rows.get("srv-1")?.operationId).toBe(lease.operationId);
  });

  it("releases after the operation, even when it throws", async () => {
    const store = memoryStore();
    await expect(
      withServerOperationLease(
        store,
        { serverId: "srv-1", operationType: "x", userId: null },
        async () => {
          expect(store.rows.size).toBe(1);
          throw new Error("boom");
        },
        { now: () => now },
      ),
    ).rejects.toThrow("boom");
    expect(store.rows.size).toBe(0);
  });

  it("renews in the background and signals a lost lease", async () => {
    vi.useFakeTimers();
    try {
      const store = memoryStore();
      let at = now;
      let signal: AbortSignal | undefined;
      const running = withServerOperationLease(
        store,
        { serverId: "srv-1", operationType: "x", userId: null },
        async (_lease, leaseSignal) => {
          signal = leaseSignal;
          await new Promise((resolve) => setTimeout(resolve, 5_000));
          return "done";
        },
        { now: () => at, leaseMs: 2_000, renewIntervalMs: 1_000 },
      );
      at = new Date(now.getTime() + 1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(store.rows.get("srv-1")!.expiresAt.getTime()).toBe(
        now.getTime() + 3_000,
      );
      store.rows.get("srv-1")!.operationId = "stolen";
      await vi.advanceTimersByTimeAsync(1_000);
      expect(signal?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(running).resolves.toBe("done");
    } finally {
      vi.useRealTimers();
    }
  });
});
