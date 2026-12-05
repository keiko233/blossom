import { describe, expect, it } from "vitest";

import {
  alignAdjustmentBytes,
  BILLING_MODES,
  billedBytes,
  DEFAULT_WARNING_THRESHOLDS,
  daysUntilReset,
  effectiveUsedBytes,
  evaluateQuota,
  EXHAUSTED_ACTIONS,
  INTERFACE_MODES,
  isPeriodElapsed,
  isServerServable,
  isValidTimeZone,
  nextPeriod,
  normalizeWarningThresholds,
  projectExhaustion,
  RESET_PERIODS,
  resolvePeriod,
  SUSPEND_REASONS,
} from "./server-traffic";
import type { QuotaEvaluationInput } from "./server-traffic";

function periodIso(period: { start: Date; end: Date | null }): {
  start: string;
  end: string | null;
} {
  return {
    start: period.start.toISOString(),
    end: period.end?.toISOString() ?? null,
  };
}

describe("server traffic vocabulary", () => {
  it("exposes the shared billing, reset, interface and suspension modes", () => {
    expect(BILLING_MODES).toEqual([
      "bidirectional",
      "outbound",
      "inbound",
      "max_direction",
    ]);
    expect(RESET_PERIODS).toEqual(["monthly", "weekly", "fixed_days", "none"]);
    expect(INTERFACE_MODES).toEqual(["auto", "explicit"]);
    expect(EXHAUSTED_ACTIONS).toEqual(["suspend", "notify_only"]);
    expect(SUSPEND_REASONS).toEqual(["quota_exhausted", "manual"]);
    expect(DEFAULT_WARNING_THRESHOLDS).toEqual([80, 95]);
  });
});

describe("billedBytes", () => {
  it("bills every mode before applying the multiplier", () => {
    const bytes = { rxBytes: 1_000, txBytes: 4_000, multiplier: 1 };
    expect(billedBytes({ ...bytes, billingMode: "bidirectional" })).toBe(5_000);
    expect(billedBytes({ ...bytes, billingMode: "outbound" })).toBe(4_000);
    expect(billedBytes({ ...bytes, billingMode: "inbound" })).toBe(1_000);
    expect(billedBytes({ ...bytes, billingMode: "max_direction" })).toBe(4_000);

    expect(
      billedBytes({
        ...bytes,
        billingMode: "bidirectional",
        multiplier: 1.25,
      }),
    ).toBe(6_250);
  });

  it("rounds the multiplied result to the nearest integer", () => {
    const base = {
      rxBytes: 1,
      txBytes: 1,
      billingMode: "outbound" as const,
    };
    expect(billedBytes({ ...base, multiplier: 1.5 })).toBe(2);
    expect(billedBytes({ ...base, multiplier: 1.49 })).toBe(1);
    expect(billedBytes({ ...base, multiplier: 0.5 })).toBe(1);
    expect(billedBytes({ ...base, multiplier: 0.49 })).toBe(0);
  });

  it("rejects invalid byte counts, multipliers and unsafe overflow", () => {
    const valid = {
      rxBytes: 1,
      txBytes: 1,
      billingMode: "outbound" as const,
      multiplier: 1,
    };
    expect(() => billedBytes({ ...valid, rxBytes: -1 })).toThrow(RangeError);
    expect(() => billedBytes({ ...valid, rxBytes: 1.5 })).toThrow(RangeError);
    expect(() =>
      billedBytes({ ...valid, txBytes: Number.MAX_SAFE_INTEGER + 1 }),
    ).toThrow(RangeError);
    expect(() => billedBytes({ ...valid, multiplier: 0 })).toThrow(RangeError);
    expect(() => billedBytes({ ...valid, multiplier: -1 })).toThrow(RangeError);
    expect(() => billedBytes({ ...valid, multiplier: Number.NaN })).toThrow(
      RangeError,
    );
    expect(() =>
      billedBytes({ ...valid, multiplier: Number.POSITIVE_INFINITY }),
    ).toThrow(RangeError);
    expect(() =>
      billedBytes({
        ...valid,
        multiplier: 2,
        txBytes: Number.MAX_SAFE_INTEGER,
      }),
    ).toThrow(RangeError);
    expect(() =>
      billedBytes({
        ...valid,
        billingMode: "bidirectional",
        rxBytes: Number.MAX_SAFE_INTEGER,
        txBytes: 1,
      }),
    ).toThrow(RangeError);
  });
});

describe("effectiveUsedBytes", () => {
  const billedInput = {
    rxBytes: 1_000,
    txBytes: 2_000,
    billingMode: "outbound" as const,
    multiplier: 1,
  };

  it("adds a signed adjustment and never reports negative usage", () => {
    expect(
      effectiveUsedBytes({ ...billedInput, adjustmentBytes: -1_500 }),
    ).toBe(500);
    expect(
      effectiveUsedBytes({ ...billedInput, adjustmentBytes: -2_000 }),
    ).toBe(0);
    expect(
      effectiveUsedBytes({ ...billedInput, adjustmentBytes: -2_001 }),
    ).toBe(0);
    expect(effectiveUsedBytes({ ...billedInput, adjustmentBytes: 250 })).toBe(
      2_250,
    );
  });

  it("rejects fractional and unsafe adjustments", () => {
    expect(() =>
      effectiveUsedBytes({ ...billedInput, adjustmentBytes: 0.5 }),
    ).toThrow(RangeError);
    expect(() =>
      effectiveUsedBytes({
        ...billedInput,
        adjustmentBytes: Number.MAX_SAFE_INTEGER,
      }),
    ).toThrow(RangeError);
  });
});

describe("alignAdjustmentBytes", () => {
  it("round-trips a provider usage through effective usage", () => {
    const billedInput = {
      rxBytes: 2_000,
      txBytes: 5_000,
      billingMode: "max_direction" as const,
      multiplier: 1.25,
    };
    const providerUsedBytes = 7_000;
    const adjustmentBytes = alignAdjustmentBytes({
      ...billedInput,
      providerUsedBytes,
    });
    expect(effectiveUsedBytes({ ...billedInput, adjustmentBytes })).toBe(
      providerUsedBytes,
    );
  });

  it("allows a negative adjustment when the vendor reports less usage", () => {
    const billedInput = {
      rxBytes: 100,
      txBytes: 300,
      billingMode: "bidirectional" as const,
      multiplier: 1,
    };
    const adjustmentBytes = alignAdjustmentBytes({
      ...billedInput,
      providerUsedBytes: 50,
    });
    expect(adjustmentBytes).toBe(-350);
    expect(effectiveUsedBytes({ ...billedInput, adjustmentBytes })).toBe(50);
  });

  it("rejects invalid provider usage", () => {
    const billedInput = {
      rxBytes: 1,
      txBytes: 1,
      billingMode: "outbound" as const,
      multiplier: 1,
    };
    expect(() =>
      alignAdjustmentBytes({ ...billedInput, providerUsedBytes: -1 }),
    ).toThrow(RangeError);
    expect(() =>
      alignAdjustmentBytes({ ...billedInput, providerUsedBytes: 1.5 }),
    ).toThrow(RangeError);
  });
});

describe("isValidTimeZone", () => {
  it("accepts canonical and half-hour offset zones", () => {
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("Asia/Kolkata")).toBe(true);
    expect(isValidTimeZone("America/New_York")).toBe(true);
  });

  it("rejects blank and unknown timezones", () => {
    expect(isValidTimeZone("")).toBe(false);
    expect(isValidTimeZone("Not/A_Timezone")).toBe(false);
  });
});

describe("resolvePeriod monthly", () => {
  it("clamps resetDay 31 in leap and non-leap February", () => {
    const leap = resolvePeriod(
      { resetPeriod: "monthly", resetDay: 31, resetTimezone: "UTC" },
      new Date("2024-02-15T12:00:00.000Z"),
    );
    expect(periodIso(leap)).toEqual({
      start: "2024-01-31T00:00:00.000Z",
      end: "2024-02-29T00:00:00.000Z",
    });

    const nonLeap = resolvePeriod(
      { resetPeriod: "monthly", resetDay: 31, resetTimezone: "UTC" },
      new Date("2025-02-15T12:00:00.000Z"),
    );
    expect(periodIso(nonLeap)).toEqual({
      start: "2025-01-31T00:00:00.000Z",
      end: "2025-02-28T00:00:00.000Z",
    });

    const afterClamp = resolvePeriod(
      { resetPeriod: "monthly", resetDay: 31, resetTimezone: "UTC" },
      new Date("2025-02-28T12:00:00.000Z"),
    );
    expect(periodIso(afterClamp)).toEqual({
      start: "2025-02-28T00:00:00.000Z",
      end: "2025-03-31T00:00:00.000Z",
    });
  });

  it("clamps resetDay 30 in February", () => {
    const period = resolvePeriod(
      { resetPeriod: "monthly", resetDay: 30, resetTimezone: "UTC" },
      new Date("2025-02-15T12:00:00.000Z"),
    );
    expect(periodIso(period)).toEqual({
      start: "2025-01-30T00:00:00.000Z",
      end: "2025-02-28T00:00:00.000Z",
    });
  });

  it("rolls from December into January across the year boundary", () => {
    const period = resolvePeriod(
      { resetPeriod: "monthly", resetDay: 31, resetTimezone: "UTC" },
      new Date("2026-01-10T12:00:00.000Z"),
    );
    expect(periodIso(period)).toEqual({
      start: "2025-12-31T00:00:00.000Z",
      end: "2026-01-31T00:00:00.000Z",
    });
  });

  it("uses local boundaries in a half-hour offset zone", () => {
    const period = resolvePeriod(
      { resetPeriod: "monthly", resetDay: 1, resetTimezone: "Asia/Kolkata" },
      new Date("2026-01-15T12:00:00.000Z"),
    );
    expect(periodIso(period)).toEqual({
      start: "2025-12-31T18:30:00.000Z",
      end: "2026-01-31T18:30:00.000Z",
    });
  });

  it("uses the first valid instant when local midnight is skipped", () => {
    const period = resolvePeriod(
      {
        resetPeriod: "monthly",
        resetDay: 6,
        resetTimezone: "America/Santiago",
      },
      new Date("2026-09-20T12:00:00.000Z"),
    );
    expect(periodIso(period)).toEqual({
      start: "2026-09-06T04:00:00.000Z",
      end: "2026-10-06T03:00:00.000Z",
    });
  });

  it("starts a new period exactly at its boundary", () => {
    const period = resolvePeriod(
      { resetPeriod: "monthly", resetDay: 1, resetTimezone: "UTC" },
      new Date("2026-02-01T00:00:00.000Z"),
    );
    expect(periodIso(period)).toEqual({
      start: "2026-02-01T00:00:00.000Z",
      end: "2026-03-01T00:00:00.000Z",
    });
  });

  it("rejects invalid reset days, timezones and dates", () => {
    expect(() =>
      resolvePeriod(
        { resetPeriod: "monthly", resetDay: 0, resetTimezone: "UTC" },
        new Date("2026-01-01T00:00:00.000Z"),
      ),
    ).toThrow(RangeError);
    expect(() =>
      resolvePeriod(
        { resetPeriod: "monthly", resetDay: 32, resetTimezone: "UTC" },
        new Date("2026-01-01T00:00:00.000Z"),
      ),
    ).toThrow(RangeError);
    expect(() =>
      resolvePeriod(
        { resetPeriod: "monthly", resetDay: 1.5, resetTimezone: "UTC" },
        new Date("2026-01-01T00:00:00.000Z"),
      ),
    ).toThrow(RangeError);
    expect(() =>
      resolvePeriod(
        { resetPeriod: "monthly", resetDay: 1, resetTimezone: "Not/AZone" },
        new Date("2026-01-01T00:00:00.000Z"),
      ),
    ).toThrow(RangeError);
    expect(() =>
      resolvePeriod(
        { resetPeriod: "monthly", resetDay: 1, resetTimezone: "UTC" },
        new Date(Number.NaN),
      ),
    ).toThrow(RangeError);
  });
});

describe("resolvePeriod weekly", () => {
  it("uses ISO weekdays in UTC", () => {
    const period = resolvePeriod(
      { resetPeriod: "weekly", resetDay: 1, resetTimezone: "UTC" },
      new Date("2026-01-07T12:00:00.000Z"),
    );
    expect(periodIso(period)).toEqual({
      start: "2026-01-05T00:00:00.000Z",
      end: "2026-01-12T00:00:00.000Z",
    });
  });

  it("uses local Sunday boundaries in two timezones", () => {
    const kolkata = resolvePeriod(
      { resetPeriod: "weekly", resetDay: 7, resetTimezone: "Asia/Kolkata" },
      new Date("2026-01-07T12:00:00.000Z"),
    );
    expect(periodIso(kolkata)).toEqual({
      start: "2026-01-03T18:30:00.000Z",
      end: "2026-01-10T18:30:00.000Z",
    });

    const newYork = resolvePeriod(
      { resetPeriod: "weekly", resetDay: 7, resetTimezone: "America/New_York" },
      new Date("2026-01-07T12:00:00.000Z"),
    );
    expect(periodIso(newYork)).toEqual({
      start: "2026-01-04T05:00:00.000Z",
      end: "2026-01-11T05:00:00.000Z",
    });
  });

  it("chooses the earlier instant when midnight repeats on fall back", () => {
    const period = resolvePeriod(
      { resetPeriod: "weekly", resetDay: 7, resetTimezone: "America/Havana" },
      new Date("2026-11-01T12:00:00.000Z"),
    );
    expect(periodIso(period)).toEqual({
      start: "2026-11-01T04:00:00.000Z",
      end: "2026-11-08T05:00:00.000Z",
    });
  });

  it("rejects invalid ISO weekdays", () => {
    expect(() =>
      resolvePeriod(
        { resetPeriod: "weekly", resetDay: 0, resetTimezone: "UTC" },
        new Date("2026-01-07T12:00:00.000Z"),
      ),
    ).toThrow(RangeError);
    expect(() =>
      resolvePeriod(
        { resetPeriod: "weekly", resetDay: 8, resetTimezone: "UTC" },
        new Date("2026-01-07T12:00:00.000Z"),
      ),
    ).toThrow(RangeError);
  });
});

describe("resolvePeriod fixed_days", () => {
  const anchor = new Date("2026-03-06T20:00:00.000Z");

  it("counts local calendar days across a DST change", () => {
    const period = resolvePeriod(
      {
        resetPeriod: "fixed_days",
        resetDay: 3,
        resetTimezone: "America/New_York",
      },
      new Date("2026-03-08T12:00:00.000Z"),
      anchor,
    );
    expect(periodIso(period)).toEqual({
      start: "2026-03-06T05:00:00.000Z",
      end: "2026-03-09T04:00:00.000Z",
    });
  });

  it("advances by local days rather than twenty-four hour blocks", () => {
    const period = resolvePeriod(
      {
        resetPeriod: "fixed_days",
        resetDay: 3,
        resetTimezone: "America/New_York",
      },
      new Date("2026-03-09T12:00:00.000Z"),
      anchor,
    );
    expect(periodIso(period)).toEqual({
      start: "2026-03-09T04:00:00.000Z",
      end: "2026-03-12T04:00:00.000Z",
    });
  });

  it("requires an anchor and rejects dates before it", () => {
    expect(() =>
      resolvePeriod(
        {
          resetPeriod: "fixed_days",
          resetDay: 3,
          resetTimezone: "America/New_York",
        },
        new Date("2026-03-08T12:00:00.000Z"),
      ),
    ).toThrow(RangeError);
    expect(() =>
      resolvePeriod(
        {
          resetPeriod: "fixed_days",
          resetDay: 3,
          resetTimezone: "America/New_York",
        },
        new Date("2026-03-05T12:00:00.000Z"),
        anchor,
      ),
    ).toThrow(RangeError);
    expect(() =>
      resolvePeriod(
        {
          resetPeriod: "fixed_days",
          resetDay: 3,
          resetTimezone: "America/New_York",
        },
        new Date("2026-03-06T12:00:00.000Z"),
        anchor,
      ),
    ).toThrow(RangeError);
  });

  it("rejects an interval outside 1..366", () => {
    expect(() =>
      resolvePeriod(
        {
          resetPeriod: "fixed_days",
          resetDay: 367,
          resetTimezone: "UTC",
        },
        new Date("2026-03-08T12:00:00.000Z"),
        anchor,
      ),
    ).toThrow(RangeError);
  });
});

describe("resolvePeriod none", () => {
  const at = new Date("2026-04-05T06:07:08.000Z");
  const anchor = new Date("2026-01-01T00:00:00.000Z");

  it("uses the anchor when supplied and the evaluation instant otherwise", () => {
    expect(
      periodIso(resolvePeriod({ resetPeriod: "none" }, at, anchor)),
    ).toEqual({
      start: anchor.toISOString(),
      end: null,
    });
    expect(periodIso(resolvePeriod({ resetPeriod: "none" }, at))).toEqual({
      start: at.toISOString(),
      end: null,
    });
  });

  it("rejects an invalid supplied anchor", () => {
    expect(() =>
      resolvePeriod({ resetPeriod: "none" }, at, new Date(Number.NaN)),
    ).toThrow(RangeError);
  });
});

describe("nextPeriod", () => {
  it("matches resolvePeriod at the previous boundary", () => {
    const config = {
      resetPeriod: "monthly" as const,
      resetDay: 31,
      resetTimezone: "UTC",
    };
    const previousEnd = new Date("2026-03-31T00:00:00.000Z");
    expect(periodIso(nextPeriod(config, previousEnd))).toEqual({
      start: "2026-03-31T00:00:00.000Z",
      end: "2026-04-30T00:00:00.000Z",
    });
  });
});

describe("period elapsed and days until reset", () => {
  const now = new Date("2026-01-10T12:00:00.000Z");

  it("never elapses a null period end", () => {
    expect(isPeriodElapsed(null, now)).toBe(false);
  });

  it("elapses at and after the period end", () => {
    expect(isPeriodElapsed(new Date("2026-01-10T12:00:00.001Z"), now)).toBe(
      false,
    );
    expect(isPeriodElapsed(new Date("2026-01-10T12:00:00.000Z"), now)).toBe(
      true,
    );
  });

  it("rounds fractional days up and floors elapsed periods at zero", () => {
    expect(daysUntilReset(null, now)).toBeNull();
    expect(daysUntilReset(new Date("2026-01-12T14:24:00.000Z"), now)).toBe(3);
    expect(daysUntilReset(new Date("2026-01-12T12:00:00.000Z"), now)).toBe(2);
    expect(daysUntilReset(new Date("2026-01-09T12:00:00.000Z"), now)).toBe(0);
  });

  it("rejects invalid dates", () => {
    expect(() => isPeriodElapsed(null, new Date(Number.NaN))).toThrow(
      RangeError,
    );
    expect(() => isPeriodElapsed(new Date(Number.NaN), now)).toThrow(
      RangeError,
    );
    expect(() => daysUntilReset(null, new Date(Number.NaN))).toThrow(
      RangeError,
    );
    expect(() => daysUntilReset(new Date(Number.NaN), now)).toThrow(RangeError);
  });
});

describe("normalizeWarningThresholds", () => {
  it("sorts and deduplicates valid thresholds without mutating input", () => {
    const input = [95, 80, 95] as const;
    expect(normalizeWarningThresholds(input)).toEqual([80, 95]);
    expect(input).toEqual([95, 80, 95]);
    expect(normalizeWarningThresholds([])).toEqual([]);
  });

  it("rejects non-integers and values outside 1..99", () => {
    expect(() => normalizeWarningThresholds([0])).toThrow(RangeError);
    expect(() => normalizeWarningThresholds([100])).toThrow(RangeError);
    expect(() => normalizeWarningThresholds([1.5])).toThrow(RangeError);
    expect(() => normalizeWarningThresholds([Number.NaN])).toThrow(RangeError);
  });
});

describe("evaluateQuota", () => {
  const base: QuotaEvaluationInput = {
    usedBytes: 0,
    quotaBytes: 1_000,
    warningThresholds: DEFAULT_WARNING_THRESHOLDS,
    lastAlertThreshold: null,
    exhaustedAction: "suspend",
    bypassUntilPeriodEnd: false,
    suspendedAt: null,
    suspendReason: null,
  };

  function evaluate(
    overrides: Partial<QuotaEvaluationInput>,
  ): ReturnType<typeof evaluateQuota> {
    return evaluateQuota({ ...base, ...overrides });
  }

  it("reports two-decimal percentage, remaining bytes and warning state", () => {
    expect(evaluate({ usedBytes: 333, quotaBytes: 999 })).toEqual({
      usedPercent: 33.33,
      remainingBytes: 666,
      state: "ok",
      crossedThreshold: null,
      shouldSuspend: false,
      shouldResume: false,
    });
    expect(evaluate({ usedBytes: 850 })).toMatchObject({
      usedPercent: 85,
      remainingBytes: 150,
      state: "warning",
      crossedThreshold: 80,
    });
  });

  it("returns only the highest newly crossed threshold", () => {
    expect(evaluate({ usedBytes: 970, lastAlertThreshold: 50 })).toMatchObject({
      state: "warning",
      crossedThreshold: 95,
    });
    expect(evaluate({ usedBytes: 850, lastAlertThreshold: 80 })).toMatchObject({
      state: "warning",
      crossedThreshold: null,
    });
  });

  it("implies 100 only for exhausted usage", () => {
    expect(evaluate({ usedBytes: 999, lastAlertThreshold: 95 })).toMatchObject({
      usedPercent: 99.9,
      state: "warning",
      crossedThreshold: null,
    });
    expect(
      evaluate({ usedBytes: 1_000, lastAlertThreshold: 95 }),
    ).toMatchObject({
      usedPercent: 100,
      remainingBytes: 0,
      state: "exhausted",
      crossedThreshold: 100,
    });
    expect(
      evaluate({ usedBytes: 1_000, lastAlertThreshold: 100 }),
    ).toMatchObject({
      state: "exhausted",
      crossedThreshold: null,
    });
  });

  it("suspends exhausted usage unless bypassed or already suspended", () => {
    const suspended = evaluate({ usedBytes: 1_000 });
    expect(suspended.shouldSuspend).toBe(true);
    expect(suspended.shouldResume).toBe(false);

    expect(
      evaluate({ usedBytes: 1_000, bypassUntilPeriodEnd: true }).shouldSuspend,
    ).toBe(false);
    expect(
      evaluate({
        usedBytes: 1_000,
        exhaustedAction: "notify_only",
      }).shouldSuspend,
    ).toBe(false);
    expect(
      evaluate({
        usedBytes: 1_000,
        suspendedAt: new Date("2026-01-01T00:00:00.000Z"),
        suspendReason: "quota_exhausted",
      }).shouldSuspend,
    ).toBe(false);
  });

  it("resumes quota suspensions under quota or with a bypass", () => {
    const suspendedAt = new Date("2026-01-01T00:00:00.000Z");
    expect(
      evaluate({
        usedBytes: 900,
        suspendedAt,
        suspendReason: "quota_exhausted",
      }).shouldResume,
    ).toBe(true);
    expect(
      evaluate({
        usedBytes: 1_000,
        suspendedAt,
        suspendReason: "quota_exhausted",
        bypassUntilPeriodEnd: true,
      }).shouldResume,
    ).toBe(true);
    expect(
      evaluate({
        usedBytes: 1_000,
        suspendedAt,
        suspendReason: "quota_exhausted",
      }).shouldResume,
    ).toBe(false);
  });

  it("never resumes a manual suspension", () => {
    expect(
      evaluate({
        usedBytes: 100,
        suspendedAt: new Date("2026-01-01T00:00:00.000Z"),
        suspendReason: "manual",
        bypassUntilPeriodEnd: true,
      }).shouldResume,
    ).toBe(false);
  });

  it("rejects invalid quotas, thresholds, actions and dates", () => {
    expect(() => evaluate({ quotaBytes: 0 })).toThrow(RangeError);
    expect(() => evaluate({ usedBytes: -1 })).toThrow(RangeError);
    expect(() => evaluate({ warningThresholds: [100] })).toThrow(RangeError);
    expect(() => evaluate({ lastAlertThreshold: -1 })).toThrow(RangeError);
    expect(() => evaluate({ lastAlertThreshold: 101 })).toThrow(RangeError);
    expect(() =>
      evaluate({
        exhaustedAction: "bad" as QuotaEvaluationInput["exhaustedAction"],
      }),
    ).toThrow(RangeError);
    expect(() =>
      evaluate({
        suspendReason: "bad" as QuotaEvaluationInput["suspendReason"],
      }),
    ).toThrow(RangeError);
    expect(() => evaluate({ suspendedAt: new Date(Number.NaN) })).toThrow(
      RangeError,
    );
  });
});

describe("isServerServable", () => {
  const suspendedAt = new Date("2026-01-01T00:00:00.000Z");

  it("serves only enabled, unsuspended servers", () => {
    expect(isServerServable({ enabled: true, suspendedAt: null })).toBe(true);
    expect(isServerServable({ enabled: false, suspendedAt: null })).toBe(false);
    expect(isServerServable({ enabled: true, suspendedAt })).toBe(false);
    expect(isServerServable({ enabled: false, suspendedAt })).toBe(false);
  });
});

describe("projectExhaustion", () => {
  const now = new Date("2026-01-10T12:00:00.000Z");

  function project(
    input: Partial<Parameters<typeof projectExhaustion>[0]>,
  ): ReturnType<typeof projectExhaustion> {
    return projectExhaustion({
      dailySamples: [],
      usedBytes: 0,
      quotaBytes: 1_000,
      now,
      periodEnd: new Date("2026-02-01T00:00:00.000Z"),
      ...input,
    });
  }

  it("reports no burn when there are no usable samples", () => {
    expect(project({})).toEqual({
      dailyBurnBytes: 0,
      exhaustsAt: null,
      exhaustsBeforeReset: false,
      confidence: "none",
    });
  });

  it("excludes today's partial sample", () => {
    expect(
      project({
        dailySamples: [{ day: "2026-01-10", billedBytes: 9_000 }],
      }),
    ).toMatchObject({
      dailyBurnBytes: 0,
      exhaustsAt: null,
      confidence: "none",
    });
  });

  it("projects from one sample using the elapsed span, not the full window", () => {
    const result = project({
      dailySamples: [{ day: "2026-01-09", billedBytes: 1_000 }],
      quotaBytes: 4_000,
    });
    expect(result.dailyBurnBytes).toBe(1_000);
    expect(result.exhaustsAt?.toISOString()).toBe("2026-01-14T12:00:00.000Z");
    expect(result.exhaustsBeforeReset).toBe(true);
    expect(result.confidence).toBe("low");
  });

  it("averages two samples across their elapsed span", () => {
    const result = project({
      dailySamples: [
        { day: "2026-01-08", billedBytes: 500 },
        { day: "2026-01-09", billedBytes: 500 },
      ],
      quotaBytes: 2_000,
    });
    expect(result.dailyBurnBytes).toBe(500);
    expect(result.exhaustsAt?.toISOString()).toBe("2026-01-14T12:00:00.000Z");
    expect(result.confidence).toBe("low");
  });

  it("reports ok confidence with three distinct days", () => {
    const result = project({
      dailySamples: [
        { day: "2026-01-07", billedBytes: 100 },
        { day: "2026-01-08", billedBytes: 100 },
        { day: "2026-01-09", billedBytes: 100 },
      ],
      quotaBytes: 1_000,
    });
    expect(result.dailyBurnBytes).toBe(100);
    expect(result.exhaustsAt?.toISOString()).toBe("2026-01-20T12:00:00.000Z");
    expect(result.confidence).toBe("ok");
  });

  it("counts missing days inside the span as zero", () => {
    const result = project({
      dailySamples: [
        { day: "2026-01-07", billedBytes: 600 },
        { day: "2026-01-09", billedBytes: 0 },
      ],
      quotaBytes: 3_000,
    });
    expect(result.dailyBurnBytes).toBe(200);
    expect(result.confidence).toBe("low");
  });

  it("ignores samples outside the window and reports zero burn", () => {
    expect(
      project({
        dailySamples: [
          { day: "2026-01-01", billedBytes: 10_000 },
          { day: "2026-01-09", billedBytes: 0 },
        ],
        windowDays: 3,
      }),
    ).toMatchObject({
      dailyBurnBytes: 0,
      exhaustsAt: null,
      confidence: "none",
    });
  });

  it("returns now as the exhaustion instant when already exhausted", () => {
    const result = project({
      usedBytes: 1_500,
      quotaBytes: 1_000,
      dailySamples: [{ day: "2026-01-09", billedBytes: 100 }],
    });
    expect(result.exhaustsAt?.toISOString()).toBe(now.toISOString());
    expect(result.exhaustsBeforeReset).toBe(true);
  });

  it("marks exhaustion after the reset boundary as not before reset", () => {
    const result = project({
      quotaBytes: 1_000,
      periodEnd: new Date("2026-01-12T00:00:00.000Z"),
      dailySamples: [{ day: "2026-01-09", billedBytes: 100 }],
    });
    expect(result.exhaustsAt?.toISOString()).toBe("2026-01-20T12:00:00.000Z");
    expect(result.exhaustsBeforeReset).toBe(false);
  });

  it("leaves exhaustsBeforeReset false when the period end is null", () => {
    const result = project({
      periodEnd: null,
      dailySamples: [{ day: "2026-01-09", billedBytes: 100 }],
    });
    expect(result.exhaustsAt).not.toBeNull();
    expect(result.exhaustsBeforeReset).toBe(false);
  });

  it("rejects malformed samples and invalid inputs", () => {
    expect(() =>
      project({ dailySamples: [{ day: "2026-02-30", billedBytes: 1 }] }),
    ).toThrow(RangeError);
    expect(() =>
      project({ dailySamples: [{ day: "01/01/2026", billedBytes: 1 }] }),
    ).toThrow(RangeError);
    expect(() =>
      project({ dailySamples: [{ day: "2026-01-09", billedBytes: -1 }] }),
    ).toThrow(RangeError);
    expect(() => project({ quotaBytes: 0 })).toThrow(RangeError);
    expect(() => project({ windowDays: 0 })).toThrow(RangeError);
    expect(() => project({ now: new Date(Number.NaN) })).toThrow(RangeError);
    expect(() => project({ periodEnd: new Date(Number.NaN) })).toThrow(
      RangeError,
    );
  });
});
