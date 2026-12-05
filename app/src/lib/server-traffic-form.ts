import {
  DEFAULT_WARNING_THRESHOLDS,
  isValidTimeZone,
  normalizeWarningThresholds,
  type ResetPeriod,
} from "@blossom/domain/server-traffic";

import {
  serverTrafficQuotaInputSchema,
  type ServerTrafficDTO,
  type ServerTrafficQuotaInput,
} from "@/lib/server-traffic-schema";

/*
 * Browser-safe form model for the server traffic quota editor. The form keeps
 * human-entered strings (amount + unit, thresholds) so typing is never clobbered
 * by normalization; `toServerTrafficQuotaInput` performs the single mapping to
 * the schema the server validates.
 */

export const TRAFFIC_QUOTA_UNITS = ["GB", "TB"] as const;
export type TrafficQuotaUnit = (typeof TRAFFIC_QUOTA_UNITS)[number];

export const BYTES_PER_GIB = 1024 ** 3;
export const BYTES_PER_TIB = 1024 ** 4;

const UNIT_BYTES: Record<TrafficQuotaUnit, number> = {
  GB: BYTES_PER_GIB,
  TB: BYTES_PER_TIB,
};

export const DEFAULT_TRAFFIC_FORM: ServerTrafficFormValues = {
  amount: "1",
  unit: "TB",
  billingMode: "bidirectional",
  multiplier: "1",
  interfaceMode: "auto",
  monitoredInterfaces: [],
  resetPeriod: "monthly",
  resetDay: "1",
  resetTimezone: "UTC",
  exhaustedAction: "suspend",
  autoResumeOnReset: true,
  warningThresholds: DEFAULT_WARNING_THRESHOLDS.join(", "),
};

export interface ServerTrafficFormValues {
  /** Quota amount in the selected binary unit. */
  amount: string;
  unit: TrafficQuotaUnit;
  billingMode: ServerTrafficDTO["config"]["billingMode"];
  /** Billing multiplier as typed; rounded to the nearest billionth. */
  multiplier: string;
  interfaceMode: ServerTrafficDTO["config"]["interfaceMode"];
  monitoredInterfaces: string[];
  resetPeriod: ResetPeriod;
  /** Day of month, ISO weekday or interval days depending on the period. */
  resetDay: string;
  resetTimezone: string;
  exhaustedAction: ServerTrafficDTO["config"]["exhaustedAction"];
  autoResumeOnReset: boolean;
  /** Comma- or whitespace-separated percentages. */
  warningThresholds: string;
}

/** Decimal GB/TB with a dot, commas stripped, at most two decimals. */
export function parseTrafficAmount(
  value: string,
  options: { allowZero?: boolean } = {},
): number | null {
  const normalized = value.replaceAll(",", "").trim();
  if (!/^\d+(\.\d{1,2})?$/.test(normalized)) return null;
  const amount = Number(normalized);
  if (!Number.isFinite(amount)) return null;
  if (amount > 0 || (options.allowZero === true && amount === 0)) {
    return amount;
  }
  return null;
}

/** Binary unit conversion; the largest quota the safe-integer schema allows. */
export function trafficAmountToBytes(
  amount: string,
  unit: TrafficQuotaUnit,
): number | null {
  const parsed = parseTrafficAmount(amount);
  if (parsed === null) return null;
  const bytes = Math.round(parsed * UNIT_BYTES[unit]);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

/**
 * Picks the display unit that keeps the stored value short. Values at or above
 * 1 TiB are shown in TB, everything else in GB.
 */
export function bytesToTrafficAmount(bytes: number): {
  amount: string;
  unit: TrafficQuotaUnit;
} {
  const unit: TrafficQuotaUnit = bytes >= BYTES_PER_TIB ? "TB" : "GB";
  const divisor = UNIT_BYTES[unit];
  const amount = bytes / divisor;
  return {
    amount: String(Number(amount.toFixed(2))),
    unit,
  };
}

/** Parses the chip input: comma/space separated integers in 1..99. */
export function parseWarningThresholds(value: string): number[] | null {
  const parts = value
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const thresholds = parts.map(Number);
  if (
    thresholds.some(
      (threshold) =>
        !Number.isInteger(threshold) || threshold < 1 || threshold > 99,
    )
  ) {
    return null;
  }
  try {
    return normalizeWarningThresholds(thresholds);
  } catch {
    return null;
  }
}

/** The allowed `resetDay` range for each schedule, or null for no reset. */
export function resetDayRange(
  period: ResetPeriod,
): { min: number; max: number } | null {
  switch (period) {
    case "monthly":
      return { min: 1, max: 31 };
    case "weekly":
      return { min: 1, max: 7 };
    case "fixed_days":
      return { min: 1, max: 366 };
    case "none":
      return null;
  }
}

/** Parses and range-checks the day field for the selected reset period. */
export function parseResetDay(
  period: ResetPeriod,
  value: string,
): number | null {
  const range = resetDayRange(period);
  if (!range) return 1;
  if (!/^\d+$/.test(value.trim())) return null;
  const day = Number(value);
  return Number.isInteger(day) && day >= range.min && day <= range.max
    ? day
    : null;
}

export function defaultTrafficFormValues(
  traffic: ServerTrafficDTO | null | undefined,
): ServerTrafficFormValues {
  if (!traffic) {
    return { ...DEFAULT_TRAFFIC_FORM, monitoredInterfaces: [] };
  }
  const config = traffic.config;
  const { amount, unit } = bytesToTrafficAmount(config.quotaBytes);
  return {
    amount,
    unit,
    billingMode: config.billingMode,
    multiplier: String(config.multiplier),
    interfaceMode: config.interfaceMode,
    monitoredInterfaces: [...config.monitoredInterfaces],
    resetPeriod: config.resetPeriod,
    resetDay: String(config.resetDay),
    resetTimezone: config.resetTimezone,
    exhaustedAction: config.exhaustedAction,
    autoResumeOnReset: config.autoResumeOnReset,
    warningThresholds: config.warningThresholds.join(", "),
  };
}

export interface ServerTrafficQuotaFormIssue {
  field:
    | "amount"
    | "multiplier"
    | "monitoredInterfaces"
    | "resetDay"
    | "resetTimezone"
    | "warningThresholds";
  code:
    | "quota"
    | "multiplier"
    | "interfaces"
    | "reset_day"
    | "timezone"
    | "thresholds";
  message: string;
}

export type ServerTrafficQuotaIssueCode = ServerTrafficQuotaFormIssue["code"];

/**
 * Maps form strings to the exact server schema input. Returns stable issue
 * codes rather than matching on zod's English messages in the UI.
 */
export function toServerTrafficQuotaInput(
  serverId: string,
  values: ServerTrafficFormValues,
):
  | { ok: true; input: ServerTrafficQuotaInput }
  | { ok: false; issue: ServerTrafficQuotaFormIssue } {
  const quotaBytes = trafficAmountToBytes(values.amount, values.unit);
  if (quotaBytes === null) {
    return {
      ok: false,
      issue: { field: "amount", code: "quota", message: "invalid quota" },
    };
  }
  const multiplier = Number(values.multiplier);
  if (
    !Number.isFinite(multiplier) ||
    multiplier <= 0 ||
    multiplier > 1000 ||
    !Number.isSafeInteger(Math.round(multiplier * 1_000_000_000))
  ) {
    return {
      ok: false,
      issue: {
        field: "multiplier",
        code: "multiplier",
        message: "invalid multiplier",
      },
    };
  }
  const resetDay = parseResetDay(values.resetPeriod, values.resetDay);
  if (resetDay === null) {
    return {
      ok: false,
      issue: {
        field: "resetDay",
        code: "reset_day",
        message: "invalid reset day",
      },
    };
  }
  const warningThresholds = parseWarningThresholds(values.warningThresholds);
  if (warningThresholds === null) {
    return {
      ok: false,
      issue: {
        field: "warningThresholds",
        code: "thresholds",
        message: "invalid thresholds",
      },
    };
  }

  const candidate = {
    serverId,
    quotaBytes,
    billingMode: values.billingMode,
    multiplier: Math.round(multiplier * 1_000_000_000) / 1_000_000_000,
    interfaceMode: values.interfaceMode,
    monitoredInterfaces:
      values.interfaceMode === "explicit" ? values.monitoredInterfaces : [],
    resetPeriod: values.resetPeriod,
    resetDay,
    resetTimezone: values.resetTimezone,
    exhaustedAction: values.exhaustedAction,
    autoResumeOnReset: values.autoResumeOnReset,
    warningThresholds,
  };
  const result = serverTrafficQuotaInputSchema.safeParse(candidate);
  if (!result.success) {
    const issue = result.error.issues[0];
    const field = issue?.path[0];
    switch (field) {
      case "monitoredInterfaces":
        return {
          ok: false,
          issue: {
            field: "monitoredInterfaces",
            code: "interfaces",
            message: issue.message,
          },
        };
      case "resetDay":
        return {
          ok: false,
          issue: {
            field: "resetDay",
            code: "reset_day",
            message: issue.message,
          },
        };
      case "resetTimezone":
        return {
          ok: false,
          issue: {
            field: "resetTimezone",
            code: "timezone",
            message: issue.message,
          },
        };
      case "warningThresholds":
        return {
          ok: false,
          issue: {
            field: "warningThresholds",
            code: "thresholds",
            message: issue.message,
          },
        };
      default:
        return {
          ok: false,
          issue: {
            field: "amount",
            code: "quota",
            message: issue?.message ?? "invalid quota",
          },
        };
    }
  }
  return { ok: true, input: result.data };
}

/**
 * The unknown timezone list shown when `Intl.supportedValuesOf` is unavailable
 * (older Safari) or returns nothing.
 */
export const FALLBACK_TIMEZONES = [
  "UTC",
  "Asia/Shanghai",
  "Asia/Taipei",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Asia/Singapore",
  "Asia/Hong_Kong",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Amsterdam",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "Australia/Sydney",
] as const;

/** Browser timezone when it is a valid IANA name, otherwise UTC. */
export function browserTimeZone(): string {
  try {
    const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof zone === "string" && zone.length > 0 && isValidTimeZone(zone)) {
      return zone;
    }
  } catch {
    // A constrained runtime without Intl falls back below.
  }
  return "UTC";
}

/**
 * Sorted IANA names from `Intl.supportedValuesOf`, plus `UTC` and the current
 * value. Falls back to a small curated list. Safe on the server: it only
 * reads the runtime's Intl data.
 */
export function timeZoneOptions(current?: string): string[] {
  let supported: string[] = [];
  try {
    if (
      typeof Intl !== "undefined" &&
      "supportedValuesOf" in Intl &&
      typeof Intl.supportedValuesOf === "function"
    ) {
      supported = Intl.supportedValuesOf("timeZone");
    }
  } catch {
    supported = [];
  }
  if (supported.length === 0) supported = [...FALLBACK_TIMEZONES];

  const options = new Set(["UTC", ...supported]);
  if (current) options.add(current);
  return [...options].sort((left, right) => left.localeCompare(right));
}
