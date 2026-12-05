import { describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  recordHostTraffic: vi.fn(),
}));
vi.mock("@/query/server-host-traffic", () => ({
  recordHostTraffic: hoisted.recordHostTraffic,
}));

import type { AgentWsV2HostTrafficReportPayload } from "@blossom/contracts/agent-ws-v2";

import { createAgentWsV2Store } from "./agent-ws-store";

const REPORT: AgentWsV2HostTrafficReportPayload = {
  reportId: "ht-report-0001",
  bootId: "boot-1",
  windowStartedAt: "2026-12-05T10:00:00.000Z",
  windowEndedAt: "2026-12-05T10:01:00.000Z",
  interfaces: [
    {
      name: "eth0",
      rxBytes: 1,
      txBytes: 2,
      isDefaultPhysical: true,
    },
  ],
};

function database(): Parameters<typeof createAgentWsV2Store>[0] {
  return {} as Parameters<typeof createAgentWsV2Store>[0];
}

describe("host traffic store adapter", () => {
  it.each([
    ["no_quota", { status: "applied" }],
    ["fenced", { status: "replaced" }],
    ["applied", { status: "applied" }],
    ["duplicate", { status: "duplicate" }],
  ] as const)("maps %s to the agent outcome", async (result, expected) => {
    hoisted.recordHostTraffic.mockResolvedValueOnce({ result });
    const store = createAgentWsV2Store(database());

    await expect(
      store.applyHostTraffic("srv-1", "session-1", REPORT),
    ).resolves.toEqual(expected);
  });

  it("maps a conflict to an explicit agent error", async () => {
    hoisted.recordHostTraffic.mockResolvedValueOnce({ result: "conflict" });
    const store = createAgentWsV2Store(database());

    await expect(
      store.applyHostTraffic("srv-1", "session-1", REPORT),
    ).resolves.toEqual({
      status: "conflict",
      message: "host traffic report id was used with different content",
    });
  });
});
