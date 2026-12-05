import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Database } from "@/db";
import { adminAuditLog } from "@/db/admin-audit-schema";
import { configChange } from "@/db/proxy-schema";
import { serverTrafficQuota } from "@/db/server-traffic-schema";
import type { RecordConfigChangeInput } from "@/query/config-change";

const hoisted = vi.hoisted(() => ({
  recordConfigChange: vi.fn(),
  notifyAgentConfigChanged: vi.fn(),
}));

vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/query/config-change", () => ({
  recordConfigChange: hoisted.recordConfigChange,
}));
vi.mock("@/lib/agent-notifications", () => ({
  notifyAgentConfigChanged: hoisted.notifyAgentConfigChanged,
}));

import {
  applyServerTrafficSuspensionChange,
  type ServerTrafficSuspensionNotifier,
} from "./server-traffic-state";

const SUSPENDED_AT = new Date("2026-12-05T12:00:00.000Z");
const UPDATED_AT = new Date("2026-12-06T08:00:00.000Z");

interface FakeState {
  quota: {
    suspendedAt: Date | null;
    suspendReason: "quota_exhausted" | "manual" | null;
    updatedAt: Date;
  } | null;
  previousChange: boolean;
  transitServerIds: string[];
  audits: unknown[];
}

/**
 * Minimal Drizzle stand-in for the three reads the transition makes and the
 * resume audit insert. Tables are identified by the schema object itself.
 */
function fakeDatabase(state: FakeState): Database {
  return {
    select: () => ({
      from: (table: unknown) => {
        const rows =
          table === serverTrafficQuota
            ? state.quota
              ? [state.quota]
              : []
            : table === configChange && state.previousChange
              ? [{ id: "change-existing" }]
              : [];
        return {
          where: () =>
            table === configChange
              ? { limit: () => Promise.resolve(rows) }
              : Promise.resolve(rows),
        };
      },
    }),
    selectDistinct: () => ({
      from: () => ({
        innerJoin: () => ({
          innerJoin: () => ({
            where: () =>
              Promise.resolve(
                state.transitServerIds.map((serverId) => ({ serverId })),
              ),
          }),
        }),
      }),
    }),
    insert: (table: unknown) => {
      if (table !== adminAuditLog) {
        throw new Error("unexpected insert");
      }
      return {
        values: (value: unknown) => {
          state.audits.push(value);
          return Promise.resolve();
        },
      };
    },
  } as unknown as Database;
}

let state: FakeState;
let database: Database;
let notify: ServerTrafficSuspensionNotifier;

beforeEach(() => {
  hoisted.recordConfigChange.mockReset();
  hoisted.notifyAgentConfigChanged.mockReset();
  hoisted.recordConfigChange.mockImplementation(
    async (_database: Database, input: RecordConfigChangeInput) => ({
      serverIds: [...new Set(input.serverIds)],
      changeId: "change-1",
    }),
  );
  state = {
    quota: {
      suspendedAt: SUSPENDED_AT,
      suspendReason: "quota_exhausted",
      updatedAt: UPDATED_AT,
    },
    previousChange: false,
    transitServerIds: ["srv-transit"],
    audits: [],
  };
  database = fakeDatabase(state);
  notify = vi.fn(async () => {});
});

describe("applyServerTrafficSuspensionChange", () => {
  it("records a suspension as a server removal and notifies every affected id", async () => {
    const result = await applyServerTrafficSuspensionChange(
      {
        serverId: "srv-a",
        change: "suspended",
        reason: "quota_exhausted",
        database,
      },
      { notify },
    );

    expect(hoisted.recordConfigChange).toHaveBeenCalledTimes(1);
    expect(hoisted.recordConfigChange).toHaveBeenCalledWith(database, {
      kind: "server",
      subjectId: "srv-a",
      prevRow: {
        enabled: true,
        trafficTransition: "suspended",
        trafficTransitionAt: SUSPENDED_AT.toISOString(),
        trafficTransitionReason: "quota_exhausted",
      },
      serverIds: ["srv-a", "srv-transit"],
    });
    expect(notify).toHaveBeenCalledWith(
      ["srv-a", "srv-transit"],
      "server traffic suspended",
      database,
    );
    expect(result).toEqual({
      notifiedServerIds: ["srv-a", "srv-transit"],
    });
    expect(state.audits).toEqual([]);
  });

  it("records a resume like a fresh enable and audits the automatic resume", async () => {
    state.quota = {
      suspendedAt: null,
      suspendReason: null,
      updatedAt: UPDATED_AT,
    };

    const result = await applyServerTrafficSuspensionChange(
      {
        serverId: "srv-a",
        change: "resumed",
        reason: "quota_exhausted",
        database,
      },
      { notify },
    );

    expect(hoisted.recordConfigChange).toHaveBeenCalledWith(database, {
      kind: "server",
      subjectId: "srv-a",
      prevRow: {
        enabled: false,
        trafficTransition: "resumed",
        trafficTransitionAt: UPDATED_AT.toISOString(),
        trafficTransitionReason: "quota_exhausted",
      },
      serverIds: ["srv-a", "srv-transit"],
    });
    expect(notify).toHaveBeenCalledWith(
      ["srv-a", "srv-transit"],
      "server traffic resumed",
      database,
    );
    expect(result).toEqual({
      notifiedServerIds: ["srv-a", "srv-transit"],
    });
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0]).toMatchObject({
      action: "server.traffic_resume",
      targetType: "server",
      targetId: "srv-a",
      input: { serverId: "srv-a", reason: "quota_exhausted" },
    });
  });

  it("records a manual resume without the automatic-resume audit", async () => {
    state.quota = {
      suspendedAt: null,
      suspendReason: null,
      updatedAt: UPDATED_AT,
    };

    await applyServerTrafficSuspensionChange(
      {
        serverId: "srv-a",
        change: "resumed",
        reason: "manual",
        database,
      },
      { notify },
    );

    expect(hoisted.recordConfigChange).toHaveBeenCalledWith(
      database,
      expect.objectContaining({
        prevRow: expect.objectContaining({
          enabled: false,
          trafficTransitionReason: "manual",
        }),
      }),
    );
    expect(state.audits).toEqual([]);
  });

  it("does nothing when the committed state does not match the transition", async () => {
    state.quota = {
      suspendedAt: SUSPENDED_AT,
      suspendReason: "quota_exhausted",
      updatedAt: UPDATED_AT,
    };

    const result = await applyServerTrafficSuspensionChange(
      {
        serverId: "srv-a",
        change: "resumed",
        reason: "quota_exhausted",
        database,
      },
      { notify },
    );

    expect(result).toEqual({ notifiedServerIds: [] });
    expect(hoisted.recordConfigChange).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("does nothing when the quota row is absent", async () => {
    state.quota = null;

    await expect(
      applyServerTrafficSuspensionChange(
        {
          serverId: "srv-a",
          change: "suspended",
          reason: "quota_exhausted",
          database,
        },
        { notify },
      ),
    ).resolves.toEqual({ notifiedServerIds: [] });
    expect(hoisted.recordConfigChange).not.toHaveBeenCalled();
  });

  it("is idempotent for the same committed episode", async () => {
    hoisted.recordConfigChange.mockImplementation(
      async (_database: Database, input: RecordConfigChangeInput) => {
        state.previousChange = true;
        return {
          serverIds: [...new Set(input.serverIds)],
          changeId: "change-1",
        };
      },
    );

    const first = await applyServerTrafficSuspensionChange(
      {
        serverId: "srv-a",
        change: "suspended",
        reason: "quota_exhausted",
        database,
      },
      { notify },
    );
    const second = await applyServerTrafficSuspensionChange(
      {
        serverId: "srv-a",
        change: "suspended",
        reason: "quota_exhausted",
        database,
      },
      { notify },
    );

    expect(first.notifiedServerIds).toEqual(["srv-a", "srv-transit"]);
    expect(second).toEqual({ notifiedServerIds: [] });
    expect(hoisted.recordConfigChange).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("uses the shared notifier by default", async () => {
    await applyServerTrafficSuspensionChange({
      serverId: "srv-a",
      change: "suspended",
      reason: "quota_exhausted",
      database,
    });

    expect(hoisted.notifyAgentConfigChanged).toHaveBeenCalledWith(
      ["srv-a", "srv-transit"],
      "server traffic suspended",
      undefined,
      database,
    );
  });

  it("does not throw when the notifier fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    state.transitServerIds = [];

    await expect(
      applyServerTrafficSuspensionChange(
        {
          serverId: "srv-a",
          change: "suspended",
          reason: "quota_exhausted",
          database,
        },
        {
          notify: async () => {
            throw new Error("hub unavailable");
          },
        },
      ),
    ).resolves.toEqual({ notifiedServerIds: ["srv-a"] });

    const logged = warn.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toContain("srv-a");
    expect(logged).toContain("hub unavailable");
    warn.mockRestore();
  });
});
