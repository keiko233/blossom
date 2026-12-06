import { describe, expect, it } from "vitest";

import {
  compareServersByTraffic,
  isTrafficAlertState,
  matchesTrafficFilter,
  trafficByServerId,
  trafficResetDays,
  trafficUsageLabel,
  trafficUsedPercent,
} from "./server-traffic-list";
import type { ServerTrafficSummaryDTO } from "./server-traffic-schema";

function summary(
  serverId: string,
  overrides: Partial<ServerTrafficSummaryDTO> = {},
): ServerTrafficSummaryDTO {
  return {
    serverId,
    serverName: serverId,
    state: "ok",
    quotaBytes: 1_000,
    usedBytes: 500,
    usedPercent: 50,
    periodEnd: "2027-01-01T00:00:00.000Z",
    daysUntilReset: 20,
    exhaustsAt: null,
    exhaustsBeforeReset: false,
    confidence: "none",
    ...overrides,
  };
}

const used = (usedPercent: number) => ({ usedPercent });

describe("isTrafficAlertState", () => {
  it("flags warning, exhausted and suspended states", () => {
    for (const state of [
      "warning",
      "exhausted",
      "suspended_quota",
      "suspended_manual",
    ] as const) {
      expect(isTrafficAlertState(state)).toBe(true);
    }
  });

  it("does not flag healthy, notifying or bypassed states", () => {
    for (const state of ["ok", "notify_only_exhausted", "bypassed"] as const) {
      expect(isTrafficAlertState(state)).toBe(false);
    }
  });
});

describe("matchesTrafficFilter", () => {
  const healthy = summary("ok");
  const warning = summary("w", { state: "warning" });
  const suspended = summary("s", { state: "suspended_manual" });

  it("keeps every row for the all filter, with or without a quota", () => {
    expect(matchesTrafficFilter("all", healthy)).toBe(true);
    expect(matchesTrafficFilter("all", undefined)).toBe(true);
  });

  it("matches alerts and suspended only when a quota exists", () => {
    expect(matchesTrafficFilter("alerts", healthy)).toBe(false);
    expect(matchesTrafficFilter("alerts", warning)).toBe(true);
    expect(matchesTrafficFilter("alerts", suspended)).toBe(true);
    expect(matchesTrafficFilter("alerts", undefined)).toBe(false);

    expect(matchesTrafficFilter("suspended", warning)).toBe(false);
    expect(matchesTrafficFilter("suspended", suspended)).toBe(true);
    expect(matchesTrafficFilter("suspended", undefined)).toBe(false);
  });

  it("keeps bypassed and notify-only servers out of alerts", () => {
    expect(
      matchesTrafficFilter(
        "alerts",
        summary("b", { state: "bypassed", usedPercent: 140 }),
      ),
    ).toBe(false);
    expect(
      matchesTrafficFilter(
        "alerts",
        summary("n", { state: "notify_only_exhausted" }),
      ),
    ).toBe(false);
  });

  it("matches no-quota as the complement of the summary map", () => {
    expect(matchesTrafficFilter("no_quota", undefined)).toBe(true);
    expect(matchesTrafficFilter("no_quota", healthy)).toBe(false);
  });
});

describe("compareServersByTraffic", () => {
  it("keeps the list order for the default sort", () => {
    expect(compareServersByTraffic("default", undefined, undefined)).toBe(0);
    expect(compareServersByTraffic("default", used(90), used(10))).toBe(0);
  });

  it("sorts by used percentage, highest first", () => {
    expect(
      compareServersByTraffic("usage", used(10), used(90)),
    ).toBeGreaterThan(0);
    expect(compareServersByTraffic("usage", used(90), used(10))).toBeLessThan(
      0,
    );
    expect(compareServersByTraffic("usage", used(50), used(50))).toBe(0);
  });

  it("sinks servers without a quota below quota'd ones", () => {
    expect(
      compareServersByTraffic("usage", undefined, used(1)),
    ).toBeGreaterThan(0);
    expect(compareServersByTraffic("usage", used(1), undefined)).toBeLessThan(
      0,
    );
    expect(compareServersByTraffic("usage", undefined, undefined)).toBe(0);
  });
});

describe("trafficByServerId", () => {
  it("indexes each summary by its server id", () => {
    const index = trafficByServerId([
      summary("a"),
      summary("b", { usedPercent: 80 }),
    ]);
    expect(index.get("a")?.usedPercent).toBe(50);
    expect(index.get("b")?.usedPercent).toBe(80);
    expect(index.get("missing")).toBeUndefined();
  });
});

describe("trafficResetDays", () => {
  it("carries the reset countdown and handles never-resets", () => {
    expect(trafficResetDays(summary("a"))).toBe(20);
    expect(
      trafficResetDays(summary("a", { periodEnd: null, daysUntilReset: null })),
    ).toBeNull();
  });

  it("reports an already-ended period as zero days", () => {
    expect(trafficResetDays(summary("a", { daysUntilReset: null }))).toBe(0);
  });
});

describe("number formatting", () => {
  it("rounds the used percentage to a whole number", () => {
    expect(trafficUsedPercent(summary("a", { usedPercent: 66.6 }))).toBe(67);
    expect(trafficUsedPercent(summary("a", { usedPercent: 150 }))).toBe(150);
  });

  it("formats the used and quota bytes through the shared formatter", () => {
    expect(
      trafficUsageLabel(
        summary("a", {
          usedBytes: 1024 ** 3,
          quotaBytes: 2 * 1024 ** 3,
        }),
      ),
    ).toBe("1 GB / 2 GB");
  });
});
