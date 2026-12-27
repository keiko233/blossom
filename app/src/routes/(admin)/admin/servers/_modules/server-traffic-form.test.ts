import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { BYTES_PER_TIB } from "@/lib/server-traffic-form";
import type { ServerTrafficDTO } from "@/lib/server-traffic-schema";

vi.mock("@/query/admin-overview", () => ({
  ADMIN_OVERVIEW_QUERY_KEY: ["admin", "overview"],
}));

vi.mock("@/query/servers", () => ({
  SERVERS_QUERY_KEY: ["admin", "servers"],
}));

vi.mock("@/query/server-traffic", () => ({
  SERVER_TRAFFIC_QUERY_KEY: ["admin", "server-traffic"],
  getServerTraffic: vi.fn(),
  saveServerTrafficQuota: vi.fn(),
  deleteServerTrafficQuota: vi.fn(),
  alignServerTrafficUsage: vi.fn(),
  setServerTrafficBypass: vi.fn(),
  suspendServerTraffic: vi.fn(),
  resumeServerTraffic: vi.fn(),
  resetServerTrafficPeriod: vi.fn(),
}));

import { ServerTrafficForm } from "./server-traffic-form";
import { useServerTrafficFormController } from "./use-server-traffic-form";

function makeTraffic(
  overrides: Partial<ServerTrafficDTO> = {},
): ServerTrafficDTO {
  return {
    serverId: "srv-1",
    config: {
      quotaBytes: BYTES_PER_TIB,
      billingMode: "bidirectional",
      multiplier: 1,
      interfaceMode: "auto",
      monitoredInterfaces: [],
      resetPeriod: "monthly",
      resetDay: 1,
      resetTimezone: "UTC",
      exhaustedAction: "suspend",
      autoResumeOnReset: true,
      warningThresholds: [80, 95],
    },
    period: {
      start: "2026-12-01T00:00:00.000Z",
      end: "2027-01-01T00:00:00.000Z",
      daysUntilReset: 26,
      rxBytes: 0,
      txBytes: 0,
      adjustmentBytes: 0,
      usedBytes: 0,
      usedPercent: 0,
      remainingBytes: BYTES_PER_TIB,
    },
    state: "ok",
    suspendedAt: null,
    suspendReason: null,
    bypassUntilPeriodEnd: false,
    lastReportedAt: null,
    interfaces: [],
    daily: [],
    cycles: [],
    projection: {
      dailyBurnBytes: 0,
      exhaustsAt: null,
      exhaustsBeforeReset: false,
      confidence: "none",
    },
    ...overrides,
  };
}

function TrafficFormHarness({ traffic }: { traffic: ServerTrafficDTO | null }) {
  const controller = useServerTrafficFormController("srv-1", traffic);
  return createElement(ServerTrafficForm, { traffic, controller });
}

function renderTrafficForm(traffic: ServerTrafficDTO | null): string {
  const queryClient = new QueryClient();
  return renderToString(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(TrafficFormHarness, { traffic }),
    ),
  );
}

describe("ServerTrafficForm SSR", () => {
  it("renders without throwing when traffic is null", () => {
    const html = renderTrafficForm(null);
    expect(html).toContain('data-slot="server-traffic-form"');
    expect(html).toContain('data-slot="field"');
    expect(html).not.toContain('type="number"');
    expect(html).not.toContain('min="0.000001"');
  });

  it("renders explicit interfaces, weekly reset, and thresholds", () => {
    const traffic = makeTraffic({
      config: {
        quotaBytes: 2 * BYTES_PER_TIB,
        billingMode: "outbound",
        multiplier: 1.5,
        interfaceMode: "explicit",
        monitoredInterfaces: ["eth0", "ens3"],
        resetPeriod: "weekly",
        resetDay: 3,
        resetTimezone: "Asia/Shanghai",
        exhaustedAction: "notify_only",
        autoResumeOnReset: false,
        warningThresholds: [50, 80, 95],
      },
      interfaces: [
        {
          name: "eth0",
          isDefaultPhysical: true,
          rxBytes: 1000,
          txBytes: 2000,
          billed: true,
        },
      ],
    });
    const html = renderTrafficForm(traffic);
    expect(html).toContain("eth0");
    expect(html).toContain("ens3");
    expect(html).toContain("Asia/Shanghai");
  });

  it("renders when resetPeriod is none", () => {
    const base = makeTraffic();
    const html = renderTrafficForm(
      makeTraffic({
        config: { ...base.config, resetPeriod: "none" },
      }),
    );
    expect(html).toContain('data-slot="server-traffic-form"');
  });
});
