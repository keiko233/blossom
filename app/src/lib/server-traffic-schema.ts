import {
  BILLING_MODES,
  EXHAUSTED_ACTIONS,
  INTERFACE_MODES,
  isValidTimeZone,
  normalizeWarningThresholds,
  RESET_PERIODS,
  type BillingMode,
  type ExhaustedAction,
  type InterfaceMode,
  type ResetPeriod,
  type SuspendReason,
} from "@blossom/domain/server-traffic";
import { z } from "zod";

/*
 * Browser-safe contract between the admin server functions in
 * `@/query/server-traffic` and the traffic UI: input schemas (shared by the
 * forms and the handlers) and the DTOs the handlers return. No server-only
 * imports here.
 */

const MAX_SAFE_BYTES = Number.MAX_SAFE_INTEGER;
const MAX_MULTIPLIER = 1_000;
const MAX_MONITORED_INTERFACES = 64;
const INTERFACE_NAME_PATTERN = /^[A-Za-z0-9._:@-]{1,15}$/;

const serverIdField = z.string().min(1);

export const serverTrafficServerIdSchema = z.object({
  serverId: serverIdField,
});

/** Full quota configuration; saving replaces the policy, never the counters. */
export const serverTrafficQuotaInputSchema = z
  .object({
    serverId: serverIdField,
    quotaBytes: z.number().int().min(1).max(MAX_SAFE_BYTES),
    billingMode: z.enum(BILLING_MODES),
    multiplier: z.number().positive().max(MAX_MULTIPLIER),
    interfaceMode: z.enum(INTERFACE_MODES),
    monitoredInterfaces: z
      .array(z.string().regex(INTERFACE_NAME_PATTERN))
      .max(MAX_MONITORED_INTERFACES),
    resetPeriod: z.enum(RESET_PERIODS),
    /** Day of month (monthly), ISO weekday (weekly) or interval days. */
    resetDay: z.number().int().min(1).max(366),
    resetTimezone: z.string().min(1).max(64).refine(isValidTimeZone, {
      message: "invalid timezone",
    }),
    exhaustedAction: z.enum(EXHAUSTED_ACTIONS),
    autoResumeOnReset: z.boolean(),
    warningThresholds: z
      .array(z.number().int().min(1).max(99))
      .max(8)
      .transform((thresholds) => normalizeWarningThresholds(thresholds)),
  })
  .superRefine((value, context) => {
    const limits: Record<ResetPeriod, [number, number] | null> = {
      monthly: [1, 31],
      weekly: [1, 7],
      fixed_days: [1, 366],
      none: null,
    };
    const range = limits[value.resetPeriod];
    if (range && (value.resetDay < range[0] || value.resetDay > range[1])) {
      context.addIssue({
        code: "custom",
        path: ["resetDay"],
        message: `resetDay must be between ${range[0]} and ${range[1]}`,
      });
    }
    if (
      value.interfaceMode === "explicit" &&
      value.monitoredInterfaces.length === 0
    ) {
      context.addIssue({
        code: "custom",
        path: ["monitoredInterfaces"],
        message: "explicit interface mode needs at least one interface",
      });
    }
  });

export type ServerTrafficQuotaInput = z.input<
  typeof serverTrafficQuotaInputSchema
>;

/** Align effective usage with the provider's dashboard number. */
export const alignServerTrafficUsageSchema = z.object({
  serverId: serverIdField,
  providerUsedBytes: z.number().int().min(0).max(MAX_SAFE_BYTES),
});

/** Bypass lets an exhausted server serve until the current period ends. */
export const setServerTrafficBypassSchema = z.object({
  serverId: serverIdField,
  bypass: z.boolean(),
});

export const resetServerTrafficPeriodSchema = z.object({
  serverId: serverIdField,
  /** Keep the manual adjustment instead of clearing it. Default false. */
  keepAdjustment: z.boolean().default(false),
});

export const SERVER_TRAFFIC_HISTORY_DAYS = 30;
export const SERVER_TRAFFIC_CYCLE_HISTORY_LIMIT = 12;

/** The serving state the UI shows for a server. */
export type ServerTrafficState =
  | "ok"
  | "warning"
  | "exhausted"
  | "suspended_quota"
  | "suspended_manual"
  | "bypassed"
  | "notify_only_exhausted";

export interface ServerTrafficInterfaceDTO {
  name: string;
  /** Latest reporting window delta, not a cumulative figure. */
  rxBytes: number;
  txBytes: number;
  isDefaultPhysical: boolean;
  /** True when the current interface policy bills this interface. */
  billed: boolean;
}

export interface ServerTrafficDailyDTO {
  /** UTC calendar day, `YYYY-MM-DD`. */
  day: string;
  rxBytes: number;
  txBytes: number;
  billedBytes: number;
}

export interface ServerTrafficCycleDTO {
  id: string;
  periodStart: string;
  periodEnd: string | null;
  rxBytes: number;
  txBytes: number;
  adjustmentBytes: number;
  billedBytes: number;
  quotaBytes: number;
  exhausted: boolean;
  closeReason: "rollover" | "manual_reset";
}

export interface ServerTrafficProjectionDTO {
  dailyBurnBytes: number;
  /** ISO instant, or null when no meaningful burn rate exists. */
  exhaustsAt: string | null;
  exhaustsBeforeReset: boolean;
  confidence: "none" | "low" | "ok";
}

/** Full per-server detail, returned by `getServerTraffic`. */
export interface ServerTrafficDTO {
  serverId: string;
  config: {
    quotaBytes: number;
    billingMode: BillingMode;
    multiplier: number;
    interfaceMode: InterfaceMode;
    monitoredInterfaces: string[];
    resetPeriod: ResetPeriod;
    resetDay: number;
    resetTimezone: string;
    exhaustedAction: ExhaustedAction;
    autoResumeOnReset: boolean;
    warningThresholds: number[];
  };
  period: {
    start: string;
    end: string | null;
    daysUntilReset: number | null;
    rxBytes: number;
    txBytes: number;
    adjustmentBytes: number;
    /** Effective billed usage including the adjustment. */
    usedBytes: number;
    usedPercent: number;
    remainingBytes: number;
  };
  state: ServerTrafficState;
  suspendedAt: string | null;
  suspendReason: SuspendReason | null;
  bypassUntilPeriodEnd: boolean;
  lastReportedAt: string | null;
  interfaces: ServerTrafficInterfaceDTO[];
  /** Newest last, at most `SERVER_TRAFFIC_HISTORY_DAYS` entries. */
  daily: ServerTrafficDailyDTO[];
  /** Newest first, at most `SERVER_TRAFFIC_CYCLE_HISTORY_LIMIT` entries. */
  cycles: ServerTrafficCycleDTO[];
  projection: ServerTrafficProjectionDTO;
}

/**
 * Compact per-server row for the servers list and the overview warning card.
 * Servers without a quota are omitted from the map the list query returns.
 */
export interface ServerTrafficSummaryDTO {
  serverId: string;
  /** Denormalised for the overview card; the servers list joins its own. */
  serverName: string;
  state: ServerTrafficState;
  quotaBytes: number;
  usedBytes: number;
  usedPercent: number;
  periodEnd: string | null;
  daysUntilReset: number | null;
  exhaustsAt: string | null;
  exhaustsBeforeReset: boolean;
  /** Confidence of the burn-rate projection behind the two fields above. */
  confidence: "none" | "low" | "ok";
}
