import { isValidTimeZone } from "@blossom/domain/server-traffic";
import { describe, expect, it, vi } from "vitest";

import type { ServerTrafficDTO } from "@/lib/server-traffic-schema";

import {
  BYTES_PER_GIB,
  BYTES_PER_TIB,
  browserTimeZone,
  bytesToTrafficAmount,
  defaultTrafficFormValues,
  parseResetDay,
  parseTrafficAmount,
  parseWarningThresholds,
  resetDayRange,
  timeZoneOptions,
  toServerTrafficQuotaInput,
  trafficAmountToBytes,
  type ServerTrafficFormValues,
} from "./server-traffic-form";

function traffic(overrides: Partial<ServerTrafficDTO> = {}): ServerTrafficDTO {
  return {
    serverId: "srv-1",
    config: {
      quotaBytes: 1 * BYTES_PER_TIB,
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

function form(
  overrides: Partial<ServerTrafficFormValues> = {},
): ServerTrafficFormValues {
  return { ...defaultTrafficFormValues(traffic()), ...overrides };
}

describe("parseTrafficAmount", () => {
  it("accepts decimals with dots and strips grouping commas", () => {
    expect(parseTrafficAmount("1,024.5")).toBe(1024.5);
    expect(parseTrafficAmount(" 0.25 ")).toBe(0.25);
  });

  it("rejects zero, negatives and more than two decimals", () => {
    expect(parseTrafficAmount("0")).toBeNull();
    expect(parseTrafficAmount("0", { allowZero: true })).toBe(0);
    expect(parseTrafficAmount("-1")).toBeNull();
    expect(parseTrafficAmount("1.234")).toBeNull();
  });

  it("converts each binary unit to whole bytes", () => {
    expect(trafficAmountToBytes("1", "GB")).toBe(BYTES_PER_GIB);
    expect(trafficAmountToBytes("1", "TB")).toBe(BYTES_PER_TIB);
    expect(trafficAmountToBytes("1.5", "TB")).toBe(1.5 * BYTES_PER_TIB);
  });

  it("renders stored bytes back into the shorter unit", () => {
    expect(bytesToTrafficAmount(1024 ** 3)).toEqual({
      amount: "1",
      unit: "GB",
    });
    expect(bytesToTrafficAmount(1024 ** 4)).toEqual({
      amount: "1",
      unit: "TB",
    });
    expect(bytesToTrafficAmount(1.5 * 1024 ** 4)).toEqual({
      amount: "1.5",
      unit: "TB",
    });
  });
});

describe("warning thresholds", () => {
  it("splits on commas and whitespace and normalizes order", () => {
    expect(parseWarningThresholds("95, 80 80")).toEqual([80, 95]);
  });

  it("rejects empty, non-integer and out-of-range values", () => {
    expect(parseWarningThresholds(" ")).toBeNull();
    expect(parseWarningThresholds("80, foo")).toBeNull();
    expect(parseWarningThresholds("0, 80")).toBeNull();
    expect(parseWarningThresholds("100")).toBeNull();
  });
});

describe("reset day", () => {
  it("uses a different range per schedule", () => {
    expect(resetDayRange("monthly")).toEqual({ min: 1, max: 31 });
    expect(resetDayRange("weekly")).toEqual({ min: 1, max: 7 });
    expect(resetDayRange("fixed_days")).toEqual({ min: 1, max: 366 });
    expect(resetDayRange("none")).toBeNull();
  });

  it("parses within the selected range and ignores the day for none", () => {
    expect(parseResetDay("monthly", "31")).toBe(31);
    expect(parseResetDay("monthly", "32")).toBeNull();
    expect(parseResetDay("weekly", "8")).toBeNull();
    expect(parseResetDay("none", "")).toBe(1);
  });
});

describe("defaultTrafficFormValues", () => {
  it("uses sensible defaults for a server without a quota", () => {
    const values = defaultTrafficFormValues(null);
    expect(values).toMatchObject({
      amount: "1",
      unit: "TB",
      billingMode: "bidirectional",
      resetPeriod: "monthly",
      resetDay: "1",
      resetTimezone: "UTC",
      exhaustedAction: "suspend",
      autoResumeOnReset: true,
      warningThresholds: "80, 95",
    });
  });

  it("pre-fills from the DTO", () => {
    const values = defaultTrafficFormValues(
      traffic({
        config: {
          ...traffic().config,
          quotaBytes: 250 * BYTES_PER_GIB,
          multiplier: 1.5,
          interfaceMode: "explicit",
          monitoredInterfaces: ["eth0", "wg0"],
          resetPeriod: "weekly",
          resetDay: 3,
          resetTimezone: "Asia/Taipei",
          exhaustedAction: "notify_only",
          autoResumeOnReset: false,
          warningThresholds: [70, 90],
        },
      }),
    );
    expect(values).toEqual({
      amount: "250",
      unit: "GB",
      billingMode: "bidirectional",
      multiplier: "1.5",
      interfaceMode: "explicit",
      monitoredInterfaces: ["eth0", "wg0"],
      resetPeriod: "weekly",
      resetDay: "3",
      resetTimezone: "Asia/Taipei",
      exhaustedAction: "notify_only",
      autoResumeOnReset: false,
      warningThresholds: "70, 90",
    });
  });
});

describe("toServerTrafficQuotaInput", () => {
  it("maps the form to the server schema and clears interfaces in auto", () => {
    const result = toServerTrafficQuotaInput(
      "srv-1",
      form({ monitoredInterfaces: ["eth0"] }),
    );
    expect(result).toEqual({
      ok: true,
      input: {
        serverId: "srv-1",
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
    });
  });

  it("keeps explicit interfaces and reports stable issue codes", () => {
    expect(
      toServerTrafficQuotaInput(
        "srv-1",
        form({ interfaceMode: "explicit", monitoredInterfaces: ["eth0"] }),
      ),
    ).toMatchObject({
      ok: true,
      input: { monitoredInterfaces: ["eth0"] },
    });

    expect(
      toServerTrafficQuotaInput(
        "srv-1",
        form({ interfaceMode: "explicit", monitoredInterfaces: [] }),
      ),
    ).toMatchObject({ ok: false, issue: { code: "interfaces" } });
    expect(
      toServerTrafficQuotaInput("srv-1", form({ amount: "0" })),
    ).toMatchObject({ ok: false, issue: { field: "amount", code: "quota" } });
    expect(
      toServerTrafficQuotaInput("srv-1", form({ multiplier: "0" })),
    ).toMatchObject({ ok: false, issue: { code: "multiplier" } });
    expect(
      toServerTrafficQuotaInput("srv-1", form({ resetDay: "32" })),
    ).toMatchObject({ ok: false, issue: { code: "reset_day" } });
    expect(
      toServerTrafficQuotaInput("srv-1", form({ warningThresholds: "100" })),
    ).toMatchObject({ ok: false, issue: { code: "thresholds" } });
    expect(
      toServerTrafficQuotaInput("srv-1", form({ resetTimezone: "Not/A_Zone" })),
    ).toMatchObject({ ok: false, issue: { code: "timezone" } });
  });
});

describe("timezones", () => {
  it("always includes UTC, the current value and sorted unique entries", () => {
    const options = timeZoneOptions("Asia/Taipei");
    expect(options).toEqual(
      [...options].sort((left, right) => left.localeCompare(right)),
    );
    expect(options).toContain("UTC");
    expect(options).toContain("Asia/Taipei");
    expect(new Set(options).size).toBe(options.length);
  });

  it("returns a fallback list when the runtime reports none", () => {
    const spy = vi.spyOn(Intl, "supportedValuesOf").mockReturnValue([]);
    try {
      const options = timeZoneOptions();
      expect(options.length).toBeGreaterThan(10);
      expect(options).toContain("UTC");
      expect(options).toContain("Asia/Taipei");
    } finally {
      spy.mockRestore();
    }
  });

  it("uses the browser zone when available", () => {
    const zone = browserTimeZone();
    expect(typeof zone).toBe("string");
    expect(zone.length).toBeGreaterThan(0);
    expect(isValidTimeZone(zone)).toBe(true);
  });
});
