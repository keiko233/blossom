import { describe, expect, it } from "vitest";

import type {
  ServerHostTrafficDaily,
  ServerTrafficCycle,
  ServerTrafficQuota,
} from "@/db/server-traffic-schema";

import {
  buildServerTrafficSummary,
  buildServerTrafficView,
} from "./server-traffic-view";

const NOW = new Date("2026-12-06T12:00:00.000Z");
const PERIOD_START = new Date("2026-12-01T00:00:00.000Z");
const PERIOD_END = new Date("2027-01-01T00:00:00.000Z");

function quota(
  overrides: Partial<ServerTrafficQuota> = {},
): ServerTrafficQuota {
  return {
    serverId: "srv-1",
    quotaBytes: 1_000,
    billingMode: "bidirectional",
    multiplier: 1,
    interfaceMode: "auto",
    monitoredInterfaces: [],
    observedInterfaces: [],
    resetPeriod: "monthly",
    resetDay: 1,
    resetTimezone: "UTC",
    currentPeriodStart: PERIOD_START,
    currentPeriodEnd: PERIOD_END,
    periodRxBytes: 0,
    periodTxBytes: 0,
    adjustmentBytes: 0,
    exhaustedAction: "suspend",
    autoResumeOnReset: true,
    suspendedAt: null,
    suspendReason: null,
    bypassUntilPeriodEnd: false,
    warningThresholds: [80, 95],
    lastAlertThreshold: null,
    lastReportedAt: null,
    createdAt: PERIOD_START,
    updatedAt: PERIOD_START,
    ...overrides,
  };
}

function daily(
  day: string,
  rxBytes: number,
  txBytes = 0,
): ServerHostTrafficDaily {
  return {
    serverId: "srv-1",
    day,
    rxBytes,
    txBytes,
    updatedAt: new Date(`${day}T00:00:00.000Z`),
  };
}

function cycle(
  overrides: Partial<ServerTrafficCycle> = {},
): ServerTrafficCycle {
  return {
    id: "cycle-1",
    serverId: "srv-1",
    periodStart: new Date("2026-11-01T00:00:00.000Z"),
    periodEnd: PERIOD_START,
    rxBytes: 600,
    txBytes: 400,
    adjustmentBytes: 0,
    billedBytes: 1_000,
    quotaBytes: 1_000,
    billingMode: "bidirectional",
    multiplier: 1,
    exhausted: true,
    closeReason: "rollover",
    archivedAt: PERIOD_START,
    ...overrides,
  };
}

function view(
  quotaOverrides: Partial<ServerTrafficQuota> = {},
  dailyRows: readonly ServerHostTrafficDaily[] = [],
  cycleRows: readonly ServerTrafficCycle[] = [],
) {
  return buildServerTrafficView({
    quota: quota(quotaOverrides),
    daily: dailyRows,
    cycles: cycleRows,
    now: NOW,
  });
}

describe("buildServerTrafficView", () => {
  it("reports zero usage as ok", () => {
    const result = view();

    expect(result.state).toBe("ok");
    expect(result.period).toMatchObject({
      start: PERIOD_START.toISOString(),
      end: PERIOD_END.toISOString(),
      daysUntilReset: 26,
      rxBytes: 0,
      txBytes: 0,
      usedBytes: 0,
      usedPercent: 0,
      remainingBytes: 1_000,
    });
    expect(result.projection).toMatchObject({
      dailyBurnBytes: 0,
      exhaustsAt: null,
      exhaustsBeforeReset: false,
      confidence: "none",
    });
  });

  it("bills the period counters and the signed adjustment", () => {
    const result = view({
      billingMode: "outbound",
      multiplier: 1.5,
      periodRxBytes: 1_000,
      periodTxBytes: 400,
      adjustmentBytes: -20,
    });

    expect(result.period.usedBytes).toBe(580);
    expect(result.period.remainingBytes).toBe(420);
    expect(result.state).toBe("ok");
  });

  it("derives warning at the first crossed threshold", () => {
    const result = view({ periodRxBytes: 900 });

    expect(result.state).toBe("warning");
    expect(result.period.usedPercent).toBe(90);
  });

  it("derives exhausted when usage reaches the quota", () => {
    const result = view({ periodRxBytes: 1_000 });

    expect(result.state).toBe("exhausted");
    expect(result.period.remainingBytes).toBe(0);
  });

  it("derives notify_only_exhausted for notify-only policies", () => {
    const result = view({
      periodRxBytes: 1_000,
      exhaustedAction: "notify_only",
    });

    expect(result.state).toBe("notify_only_exhausted");
    expect(result.suspendedAt).toBeNull();
  });

  it("derives suspended_quota from a quota suspension", () => {
    const result = view({
      periodRxBytes: 2_000,
      suspendedAt: new Date("2026-12-03T00:00:00.000Z"),
      suspendReason: "quota_exhausted",
    });

    expect(result.state).toBe("suspended_quota");
    expect(result.suspendedAt).toBe("2026-12-03T00:00:00.000Z");
    expect(result.suspendReason).toBe("quota_exhausted");
  });

  it("derives suspended_manual from a manual suspension", () => {
    const result = view({
      periodRxBytes: 10,
      suspendedAt: new Date("2026-12-03T00:00:00.000Z"),
      suspendReason: "manual",
    });

    expect(result.state).toBe("suspended_manual");
  });

  it("derives bypassed while a bypass lets an exhausted server serve", () => {
    const result = view({
      periodRxBytes: 1_000,
      bypassUntilPeriodEnd: true,
      exhaustedAction: "suspend",
    });

    expect(result.state).toBe("bypassed");
    expect(result.bypassUntilPeriodEnd).toBe(true);
  });

  it("handles a period that never resets", () => {
    const result = buildServerTrafficSummary({
      quota: quota({
        resetPeriod: "none",
        currentPeriodEnd: null,
      }),
      daily: [],
      serverName: "srv-1",
      now: NOW,
    });

    expect(result.periodEnd).toBeNull();
    expect(result.daysUntilReset).toBeNull();
  });

  it("computes each day's billed bytes with the quota policy", () => {
    const result = view({ billingMode: "max_direction", multiplier: 2 }, [
      daily("2026-12-04", 100, 500),
      daily("2026-12-05", 900, 200),
    ]);

    expect(result.daily).toEqual([
      { day: "2026-12-04", rxBytes: 100, txBytes: 500, billedBytes: 1_000 },
      { day: "2026-12-05", rxBytes: 900, txBytes: 200, billedBytes: 1_800 },
    ]);
  });

  it("feeds completed daily billed bytes into the projection", () => {
    const result = view({ periodRxBytes: 500 }, [
      daily("2026-12-03", 100),
      daily("2026-12-04", 100),
      daily("2026-12-05", 100),
    ]);

    expect(result.projection.dailyBurnBytes).toBe(100);
    expect(result.projection.confidence).toBe("ok");
    expect(result.projection.exhaustsAt).toBe("2026-12-11T12:00:00.000Z");
    expect(result.projection.exhaustsBeforeReset).toBe(true);
  });

  it("excludes today's partial daily row from the projection", () => {
    const result = view({ periodRxBytes: 100 }, [
      daily("2026-12-04", 100),
      daily("2026-12-05", 100),
      daily("2026-12-06", 10_000),
    ]);

    expect(result.projection.dailyBurnBytes).toBe(100);
    expect(result.projection.exhaustsAt).toBe("2026-12-15T12:00:00.000Z");
  });

  it("reports low confidence before three completed days", () => {
    const result = view(undefined, [daily("2026-12-05", 100)]);

    expect(result.projection.confidence).toBe("low");
  });

  it("flags observed interfaces billed by the current policy", () => {
    const result = view({
      interfaceMode: "explicit",
      monitoredInterfaces: ["eth1", "wg0"],
      observedInterfaces: [
        {
          name: "eth0",
          rxBytes: 10,
          txBytes: 20,
          isDefaultPhysical: true,
        },
        {
          name: "eth1",
          rxBytes: 30,
          txBytes: 40,
          isDefaultPhysical: false,
        },
      ],
    });

    expect(result.interfaces).toEqual([
      {
        name: "eth0",
        rxBytes: 10,
        txBytes: 20,
        isDefaultPhysical: true,
        billed: false,
      },
      {
        name: "eth1",
        rxBytes: 30,
        txBytes: 40,
        isDefaultPhysical: false,
        billed: true,
      },
    ]);
  });

  it("bills every default physical interface in auto mode", () => {
    const result = view({
      interfaceMode: "auto",
      observedInterfaces: [
        {
          name: "eth0",
          rxBytes: 10,
          txBytes: 20,
          isDefaultPhysical: true,
        },
        {
          name: "docker0",
          rxBytes: 30,
          txBytes: 40,
          isDefaultPhysical: false,
        },
      ],
    });

    expect(result.interfaces.map((entry) => entry.billed)).toEqual([
      true,
      false,
    ]);
  });

  it("returns the newest cycles first", () => {
    const result = view(
      undefined,
      [],
      [
        cycle({ id: "old", periodStart: new Date("2026-09-01T00:00:00.000Z") }),
        cycle({ id: "new", periodStart: new Date("2026-11-01T00:00:00.000Z") }),
      ],
    );

    expect(result.cycles.map((entry) => entry.id)).toEqual(["new", "old"]);
    expect(result.cycles[0]).toMatchObject({
      periodStart: "2026-11-01T00:00:00.000Z",
      periodEnd: "2026-12-01T00:00:00.000Z",
      billedBytes: 1_000,
      exhausted: true,
      closeReason: "rollover",
    });
  });
});

describe("buildServerTrafficSummary", () => {
  it("carries the compact state and projection", () => {
    const result = buildServerTrafficSummary({
      quota: quota({
        periodRxBytes: 1_500,
        suspendedAt: new Date("2026-12-03T00:00:00.000Z"),
        suspendReason: "quota_exhausted",
      }),
      daily: [daily("2026-12-05", 100)],
      serverName: "srv-1",
      now: NOW,
    });

    expect(result).toMatchObject({
      serverId: "srv-1",
      serverName: "srv-1",
      state: "suspended_quota",
      quotaBytes: 1_000,
      usedBytes: 1_500,
      usedPercent: 150,
      periodEnd: PERIOD_END.toISOString(),
      daysUntilReset: 26,
      exhaustsBeforeReset: true,
      confidence: "low",
    });
    expect(result.exhaustsAt).not.toBeNull();
  });
});
