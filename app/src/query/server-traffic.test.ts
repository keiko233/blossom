import { describe, expect, it, vi } from "vitest";

import type { ServerTrafficQuota } from "@/db/server-traffic-schema";
import type { ServerTrafficQuotaInput } from "@/lib/server-traffic-schema";

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    const builder = {
      middleware: () => builder,
      validator: () => builder,
      handler: (fn: unknown) => fn,
    };
    return builder;
  },
}));
vi.mock("@/lib/admin-audit-middleware", () => ({
  adminAudit: () => async (context: unknown) => context,
}));
vi.mock("@/lib/admin-audit", () => ({
  fromInput: () => () => undefined,
}));
vi.mock("@/lib/ensure-admin", () => ({ ensureAdmin: vi.fn() }));
vi.mock("@/db", () => ({ db: {} }));

import { resolveSavePeriod } from "./server-traffic-service";

const NOW = new Date("2026-12-05T12:00:00.000Z");

function quota(
  overrides: Partial<ServerTrafficQuota> = {},
): ServerTrafficQuota {
  return {
    serverId: "srv-1",
    quotaBytes: 100,
    billingMode: "bidirectional",
    multiplier: 1,
    interfaceMode: "auto",
    monitoredInterfaces: [],
    observedInterfaces: [],
    resetPeriod: "monthly",
    resetDay: 1,
    resetTimezone: "UTC",
    currentPeriodStart: new Date("2026-12-01T00:00:00.000Z"),
    currentPeriodEnd: new Date("2027-01-01T00:00:00.000Z"),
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
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function input(
  overrides: Partial<ServerTrafficQuotaInput> = {},
): ServerTrafficQuotaInput {
  return {
    serverId: "srv-1",
    quotaBytes: 100,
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
    ...overrides,
  };
}

describe("resolveSavePeriod", () => {
  it("starts the first period containing now", () => {
    expect(resolveSavePeriod(input(), null, NOW)).toEqual({
      start: new Date("2026-12-01T00:00:00.000Z"),
      end: new Date("2027-01-01T00:00:00.000Z"),
    });
  });

  it("keeps the stored period when the schedule did not change", () => {
    const start = new Date("2026-11-15T00:00:00.000Z");
    const end = new Date("2026-12-15T00:00:00.000Z");
    expect(
      resolveSavePeriod(
        input(),
        quota({ currentPeriodStart: start, currentPeriodEnd: end }),
        NOW,
      ),
    ).toEqual({ start, end });
  });

  it("keeps the old start but ends the period at the next new boundary", () => {
    const start = new Date("2026-12-01T00:00:00.000Z");
    expect(
      resolveSavePeriod(
        input({ resetDay: 15 }),
        quota({ currentPeriodStart: start }),
        NOW,
      ),
    ).toEqual({
      start,
      end: new Date("2026-12-15T00:00:00.000Z"),
    });
  });

  it("recomputes the end when only the timezone changes", () => {
    const start = new Date("2026-12-01T00:00:00.000Z");
    expect(
      resolveSavePeriod(
        input({ resetTimezone: "Asia/Taipei" }),
        quota({ currentPeriodStart: start }),
        NOW,
      ),
    ).toEqual({
      start,
      end: new Date("2026-12-31T16:00:00.000Z"),
    });
  });

  it("clears the end when the new schedule never resets", () => {
    const start = new Date("2026-12-01T00:00:00.000Z");
    expect(
      resolveSavePeriod(
        input({ resetPeriod: "none" }),
        quota({ currentPeriodStart: start }),
        NOW,
      ),
    ).toEqual({ start, end: null });
  });
});
