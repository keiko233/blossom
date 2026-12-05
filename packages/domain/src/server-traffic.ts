/**
 * Per-server host traffic quota policy. This module is pure: no database,
 * runtime, React, or Node imports, so agents, contracts, and the app can share
 * the same billing and reset semantics.
 */

/** Host bytes counted by a quota policy. */
export const BILLING_MODES = [
  "bidirectional",
  "outbound",
  "inbound",
  "max_direction",
] as const;
/** Billing mode union. */
export type BillingMode = (typeof BILLING_MODES)[number];

/** Supported quota reset schedules. */
export const RESET_PERIODS = [
  "monthly",
  "weekly",
  "fixed_days",
  "none",
] as const;
/** Reset period union. */
export type ResetPeriod = (typeof RESET_PERIODS)[number];

/** Interface snapshots can be automatic or explicitly selected. */
export const INTERFACE_MODES = ["auto", "explicit"] as const;
/** Interface mode union. */
export type InterfaceMode = (typeof INTERFACE_MODES)[number];

/** Actions available when a quota is exhausted. */
export const EXHAUSTED_ACTIONS = ["suspend", "notify_only"] as const;
/** Exhaustion action union. */
export type ExhaustedAction = (typeof EXHAUSTED_ACTIONS)[number];

/** Reasons a server can be suspended. */
export const SUSPEND_REASONS = ["quota_exhausted", "manual"] as const;
/** Suspension reason union. */
export type SuspendReason = (typeof SUSPEND_REASONS)[number];

/** Default warning percentages; 100 is reserved for exhaustion. */
export const DEFAULT_WARNING_THRESHOLDS = [80, 95] as const;

const DAY_MS = 86_400_000;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

/* -------------------------------------------------------------------------- */
/* Billing                                                                     */
/* -------------------------------------------------------------------------- */

/** Inputs for billing raw host counters. */
export interface BilledBytesInput {
  rxBytes: number;
  txBytes: number;
  billingMode: BillingMode;
  multiplier: number;
}

/** Inputs for provider-aligned effective usage. */
export interface EffectiveUsedBytesInput extends BilledBytesInput {
  adjustmentBytes: number;
}

/** Inputs for deriving the stored provider adjustment. */
export interface AlignAdjustmentBytesInput extends BilledBytesInput {
  providerUsedBytes: number;
}

function assertNonNegativeSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

function assertSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${name} must be a safe integer`);
  }
}

function assertPositiveMultiplier(value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError("multiplier must be finite and greater than zero");
  }
}

function assertValidDate(value: Date, name: string): void {
  if (!Number.isFinite(value.getTime())) {
    throw new RangeError(`${name} must be a valid Date`);
  }
}

function billedByMode(input: BilledBytesInput): number {
  switch (input.billingMode) {
    case "outbound":
      return input.txBytes;
    case "inbound":
      return input.rxBytes;
    case "bidirectional": {
      const sum = input.rxBytes + input.txBytes;
      if (sum > MAX_SAFE_INTEGER) {
        throw new RangeError("billed bytes exceed Number.MAX_SAFE_INTEGER");
      }
      return sum;
    }
    case "max_direction":
      return Math.max(input.rxBytes, input.txBytes);
    default:
      throw new RangeError("invalid billing mode");
  }
}

/**
 * Bills host rx/tx bytes according to the mode, then applies `multiplier` and
 * rounds to the nearest integer. Unsafe or invalid inputs throw RangeError.
 */
export function billedBytes(input: BilledBytesInput): number {
  assertNonNegativeSafeInteger(input.rxBytes, "rxBytes");
  assertNonNegativeSafeInteger(input.txBytes, "txBytes");
  assertPositiveMultiplier(input.multiplier);

  const billed = billedByMode(input);
  const result = Math.round(billed * input.multiplier);
  if (!Number.isSafeInteger(result)) {
    throw new RangeError("billed bytes exceed Number.MAX_SAFE_INTEGER");
  }
  return result;
}

/**
 * Effective usage is the billed value plus a signed stored adjustment, floored
 * at zero so a provider reconciliation can never create negative usage.
 */
export function effectiveUsedBytes(input: EffectiveUsedBytesInput): number {
  assertSafeInteger(input.adjustmentBytes, "adjustmentBytes");
  const total = billedBytes(input) + input.adjustmentBytes;
  if (!Number.isSafeInteger(total)) {
    throw new RangeError("effective used bytes exceed Number.MAX_SAFE_INTEGER");
  }
  return Math.max(0, total);
}

/**
 * Returns the adjustment to store so effective usage matches the vendor's
 * reported usage: `providerUsedBytes - billedBytes`.
 */
export function alignAdjustmentBytes(input: AlignAdjustmentBytesInput): number {
  assertNonNegativeSafeInteger(input.providerUsedBytes, "providerUsedBytes");
  return input.providerUsedBytes - billedBytes(input);
}

/* -------------------------------------------------------------------------- */
/* Period math                                                                 */
/* -------------------------------------------------------------------------- */

/** Reset schedule configuration. */
export interface ResetConfig {
  resetPeriod: ResetPeriod;
  resetDay?: number | null;
  resetTimezone?: string | null;
}

/** A half-open quota period. */
export interface ResolvedPeriod {
  start: Date;
  end: Date | null;
}

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
}

interface LocalDateTimeParts extends LocalDateParts {
  hour: number;
  minute: number;
  second: number;
}

interface YearMonth {
  year: number;
  month: number;
}

function createTimeZoneFormatter(timeZone: string): Intl.DateTimeFormat {
  if (typeof timeZone !== "string" || timeZone.length === 0) {
    throw new RangeError("invalid timezone");
  }

  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      calendar: "gregory",
      numberingSystem: "latn",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatter.format(new Date(0));
    return formatter;
  } catch {
    throw new RangeError("invalid timezone");
  }
}

/** Returns true when `Intl.DateTimeFormat` accepts the supplied timezone. */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    createTimeZoneFormatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

function partNumber(
  parts: readonly Intl.DateTimeFormatPart[],
  type: "year" | "month" | "day" | "hour" | "minute" | "second",
): number {
  const part = parts.find((candidate) => candidate.type === type);
  if (!part) {
    throw new RangeError(`timezone formatter omitted ${type}`);
  }
  const value = Number(part.value);
  if (!Number.isInteger(value)) {
    throw new RangeError(`timezone formatter returned invalid ${type}`);
  }
  return value;
}

function localDateTimeParts(
  instant: Date,
  formatter: Intl.DateTimeFormat,
): LocalDateTimeParts {
  const parts = formatter.formatToParts(instant);
  return {
    year: partNumber(parts, "year"),
    month: partNumber(parts, "month"),
    day: partNumber(parts, "day"),
    hour: partNumber(parts, "hour"),
    minute: partNumber(parts, "minute"),
    second: partNumber(parts, "second"),
  };
}

function utcDateFromParts(year: number, month: number, day: number): number {
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getTime();
}

function localOrdinalAt(instant: Date, formatter: Intl.DateTimeFormat): number {
  const parts = localDateTimeParts(instant, formatter);
  return utcDateFromParts(parts.year, parts.month, parts.day);
}

function daysInMonth(year: number, month: number): number {
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month, 0);
  return date.getUTCDate();
}

function addMonths(year: number, month: number, offset: number): YearMonth {
  const zeroBased = year * 12 + month - 1 + offset;
  const nextYear = Math.floor(zeroBased / 12);
  return {
    year: nextYear,
    month: zeroBased - nextYear * 12 + 1,
  };
}

/**
 * Finds the earliest UTC instant whose local calendar date is the requested
 * date. This naturally selects the first valid instant when local midnight is
 * absent (DST gap) and the earlier instant when it is ambiguous (fall back).
 */
function zonedMidnightToUtc(
  year: number,
  month: number,
  day: number,
  timeZone: string,
): Date {
  const formatter = createTimeZoneFormatter(timeZone);
  const targetOrdinal = utcDateFromParts(year, month, day);
  let low = targetOrdinal - 2 * DAY_MS;
  let high = targetOrdinal + 2 * DAY_MS;

  if (
    localOrdinalAt(new Date(low), formatter) >= targetOrdinal ||
    localOrdinalAt(new Date(high), formatter) < targetOrdinal
  ) {
    throw new RangeError("timezone date search window is invalid");
  }

  while (high - low > 1) {
    const middle = low + Math.floor((high - low) / 2);
    if (localOrdinalAt(new Date(middle), formatter) >= targetOrdinal) {
      high = middle;
    } else {
      low = middle;
    }
  }

  if (localOrdinalAt(new Date(high), formatter) !== targetOrdinal) {
    throw new RangeError("timezone local date does not exist");
  }
  return new Date(high);
}

function requireResetDay(
  config: ResetConfig,
  minimum: number,
  maximum: number,
): number {
  const resetDay = config.resetDay;
  if (typeof resetDay !== "number" || !Number.isInteger(resetDay)) {
    throw new RangeError("resetDay must be an integer");
  }
  if (resetDay < minimum || resetDay > maximum) {
    throw new RangeError(`resetDay must be between ${minimum} and ${maximum}`);
  }
  return resetDay;
}

function requireTimeZone(config: ResetConfig): string {
  const timeZone = config.resetTimezone;
  if (typeof timeZone !== "string" || !isValidTimeZone(timeZone)) {
    throw new RangeError("resetTimezone must be a valid timezone");
  }
  return timeZone;
}

function resolveMonthlyPeriod(
  config: ResetConfig,
  at: Date,
  formatter: Intl.DateTimeFormat,
): ResolvedPeriod {
  const resetDay = requireResetDay(config, 1, 31);
  const timeZone = requireTimeZone(config);
  const local = localDateTimeParts(at, formatter);
  const currentMonth = { year: local.year, month: local.month };
  const currentBoundary = zonedMidnightToUtc(
    currentMonth.year,
    currentMonth.month,
    Math.min(resetDay, daysInMonth(currentMonth.year, currentMonth.month)),
    timeZone,
  );

  if (at.getTime() >= currentBoundary.getTime()) {
    const nextMonth = addMonths(currentMonth.year, currentMonth.month, 1);
    return {
      start: currentBoundary,
      end: zonedMidnightToUtc(
        nextMonth.year,
        nextMonth.month,
        Math.min(resetDay, daysInMonth(nextMonth.year, nextMonth.month)),
        timeZone,
      ),
    };
  }

  const previousMonth = addMonths(currentMonth.year, currentMonth.month, -1);
  return {
    start: zonedMidnightToUtc(
      previousMonth.year,
      previousMonth.month,
      Math.min(resetDay, daysInMonth(previousMonth.year, previousMonth.month)),
      timeZone,
    ),
    end: currentBoundary,
  };
}

function isoWeekday(ordinal: number): number {
  const weekday = new Date(ordinal).getUTCDay();
  return weekday === 0 ? 7 : weekday;
}

function resolveWeeklyPeriod(
  config: ResetConfig,
  at: Date,
  formatter: Intl.DateTimeFormat,
): ResolvedPeriod {
  const resetDay = requireResetDay(config, 1, 7);
  const timeZone = requireTimeZone(config);
  const local = localDateTimeParts(at, formatter);
  const localOrdinal = utcDateFromParts(local.year, local.month, local.day);
  const delta = (isoWeekday(localOrdinal) - resetDay + 7) % 7;
  let startOrdinal = localOrdinal - delta * DAY_MS;
  let start = zonedMidnightToUtc(
    local.year,
    local.month,
    local.day - delta,
    timeZone,
  );

  if (at.getTime() < start.getTime()) {
    startOrdinal -= 7 * DAY_MS;
    const startDate = new Date(startOrdinal);
    start = zonedMidnightToUtc(
      startDate.getUTCFullYear(),
      startDate.getUTCMonth() + 1,
      startDate.getUTCDate(),
      timeZone,
    );
  }

  const endDate = new Date(startOrdinal + 7 * DAY_MS);
  return {
    start,
    end: zonedMidnightToUtc(
      endDate.getUTCFullYear(),
      endDate.getUTCMonth() + 1,
      endDate.getUTCDate(),
      timeZone,
    ),
  };
}

function resolveFixedDaysPeriod(
  config: ResetConfig,
  at: Date,
  anchor: Date | undefined,
  formatter: Intl.DateTimeFormat,
): ResolvedPeriod {
  const intervalDays = requireResetDay(config, 1, 366);
  const timeZone = requireTimeZone(config);
  if (!anchor) {
    throw new RangeError("fixed_days reset requires an anchor");
  }
  assertValidDate(anchor, "anchor");
  if (at.getTime() < anchor.getTime()) {
    throw new RangeError("at must not precede the fixed_days anchor");
  }

  const anchorLocal = localDateTimeParts(anchor, formatter);
  const atLocal = localDateTimeParts(at, formatter);
  const anchorOrdinal = utcDateFromParts(
    anchorLocal.year,
    anchorLocal.month,
    anchorLocal.day,
  );
  const atOrdinal = utcDateFromParts(atLocal.year, atLocal.month, atLocal.day);
  const elapsedDays = (atOrdinal - anchorOrdinal) / DAY_MS;

  if (elapsedDays < 0) {
    throw new RangeError("at must not precede the fixed_days anchor");
  }

  const periodIndex = Math.floor(elapsedDays / intervalDays);
  const startOrdinal = anchorOrdinal + periodIndex * intervalDays * DAY_MS;
  const endOrdinal = startOrdinal + intervalDays * DAY_MS;
  const startDate = new Date(startOrdinal);
  const endDate = new Date(endOrdinal);
  return {
    start: zonedMidnightToUtc(
      startDate.getUTCFullYear(),
      startDate.getUTCMonth() + 1,
      startDate.getUTCDate(),
      timeZone,
    ),
    end: zonedMidnightToUtc(
      endDate.getUTCFullYear(),
      endDate.getUTCMonth() + 1,
      endDate.getUTCDate(),
      timeZone,
    ),
  };
}

/**
 * Resolves the half-open period `[start, end)` containing `at`. Calendar modes
 * count local days and boundaries, so DST transitions never stretch a period
 * into an unrelated local date.
 */
export function resolvePeriod(
  config: ResetConfig,
  at: Date,
  anchor?: Date,
): ResolvedPeriod {
  assertValidDate(at, "at");

  switch (config.resetPeriod) {
    case "monthly": {
      const timeZone = requireTimeZone(config);
      return resolveMonthlyPeriod(
        config,
        at,
        createTimeZoneFormatter(timeZone),
      );
    }
    case "weekly": {
      const timeZone = requireTimeZone(config);
      return resolveWeeklyPeriod(config, at, createTimeZoneFormatter(timeZone));
    }
    case "fixed_days": {
      const timeZone = requireTimeZone(config);
      return resolveFixedDaysPeriod(
        config,
        at,
        anchor,
        createTimeZoneFormatter(timeZone),
      );
    }
    case "none":
      if (anchor) {
        assertValidDate(anchor, "anchor");
      }
      return {
        start: new Date((anchor ?? at).getTime()),
        end: null,
      };
    default:
      throw new RangeError("invalid reset period");
  }
}

/**
 * Convenience for the period beginning at `previousEnd`. For `fixed_days`, the
 * anchor must be supplied.
 */
export function nextPeriod(
  config: ResetConfig,
  previousEnd: Date,
  anchor?: Date,
): ResolvedPeriod {
  assertValidDate(previousEnd, "previousEnd");
  return resolvePeriod(config, previousEnd, anchor);
}

/** A null period end never elapses; otherwise `now >= end` elapses it. */
export function isPeriodElapsed(
  currentPeriodEnd: Date | null,
  now: Date,
): boolean {
  assertValidDate(now, "now");
  if (currentPeriodEnd === null) {
    return false;
  }
  assertValidDate(currentPeriodEnd, "currentPeriodEnd");
  return now.getTime() >= currentPeriodEnd.getTime();
}

/** Whole days until reset, rounded up; zero after the boundary. */
export function daysUntilReset(
  periodEnd: Date | null,
  now: Date,
): number | null {
  assertValidDate(now, "now");
  if (periodEnd === null) {
    return null;
  }
  assertValidDate(periodEnd, "periodEnd");
  const remainingMs = periodEnd.getTime() - now.getTime();
  return remainingMs <= 0 ? 0 : Math.ceil(remainingMs / DAY_MS);
}

/* -------------------------------------------------------------------------- */
/* Quota evaluation                                                            */
/* -------------------------------------------------------------------------- */

/** Inputs for quota status evaluation. */
export interface QuotaEvaluationInput {
  usedBytes: number;
  quotaBytes: number;
  warningThresholds: readonly number[];
  lastAlertThreshold: number | null;
  exhaustedAction: ExhaustedAction;
  bypassUntilPeriodEnd: boolean;
  suspendedAt: Date | null;
  suspendReason: SuspendReason | null;
}

/** Quota status and suspension decisions. */
export interface QuotaEvaluation {
  usedPercent: number;
  remainingBytes: number;
  state: "ok" | "warning" | "exhausted";
  crossedThreshold: number | null;
  shouldSuspend: boolean;
  shouldResume: boolean;
}

/**
 * Sorts and deduplicates warning thresholds. Every supplied value must be an
 * integer in 1..99; 100 is reserved for quota exhaustion.
 */
export function normalizeWarningThresholds(input: readonly number[]): number[] {
  const thresholds = new Set<number>();
  for (const threshold of input) {
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > 99) {
      throw new RangeError("warning thresholds must be integers in 1..99");
    }
    thresholds.add(threshold);
  }
  return [...thresholds].sort((left, right) => left - right);
}

function assertLastAlertThreshold(value: number | null): void {
  if (value === null) {
    return;
  }
  if (!Number.isInteger(value) || value < 0 || value > 100) {
    throw new RangeError("lastAlertThreshold must be an integer in 0..100");
  }
}

function roundToTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Evaluates quota state, newly crossed thresholds, and suspension/resume
 * decisions. A manual suspension is never resumed by this policy.
 */
export function evaluateQuota(input: QuotaEvaluationInput): QuotaEvaluation {
  assertNonNegativeSafeInteger(input.usedBytes, "usedBytes");
  assertNonNegativeSafeInteger(input.quotaBytes, "quotaBytes");
  if (input.quotaBytes <= 0) {
    throw new RangeError("quotaBytes must be greater than zero");
  }
  assertLastAlertThreshold(input.lastAlertThreshold);
  if (typeof input.bypassUntilPeriodEnd !== "boolean") {
    throw new RangeError("bypassUntilPeriodEnd must be a boolean");
  }
  if (!EXHAUSTED_ACTIONS.includes(input.exhaustedAction)) {
    throw new RangeError("invalid exhausted action");
  }
  if (
    input.suspendReason !== null &&
    !SUSPEND_REASONS.includes(input.suspendReason)
  ) {
    throw new RangeError("invalid suspend reason");
  }
  if (input.suspendedAt !== null) {
    assertValidDate(input.suspendedAt, "suspendedAt");
  }

  const thresholds = normalizeWarningThresholds(input.warningThresholds);
  const usedPercent = roundToTwoDecimals(
    (input.usedBytes / input.quotaBytes) * 100,
  );
  const exhausted = input.usedBytes >= input.quotaBytes;
  const lastAlertThreshold = input.lastAlertThreshold;

  let crossedThreshold: number | null = null;
  for (const threshold of thresholds) {
    if (
      usedPercent >= threshold &&
      (lastAlertThreshold === null || threshold > lastAlertThreshold)
    ) {
      crossedThreshold = threshold;
    }
  }
  if (exhausted && (lastAlertThreshold === null || lastAlertThreshold < 100)) {
    crossedThreshold = 100;
  }

  const firstThreshold = thresholds[0];
  const state: QuotaEvaluation["state"] = exhausted
    ? "exhausted"
    : firstThreshold !== undefined && usedPercent >= firstThreshold
      ? "warning"
      : "ok";
  const shouldSuspend =
    exhausted &&
    input.exhaustedAction === "suspend" &&
    !input.bypassUntilPeriodEnd &&
    input.suspendedAt === null;
  const shouldResume =
    input.suspendedAt !== null &&
    input.suspendReason === "quota_exhausted" &&
    (input.usedBytes < input.quotaBytes || input.bypassUntilPeriodEnd);

  return {
    usedPercent,
    remainingBytes: Math.max(0, input.quotaBytes - input.usedBytes),
    state,
    crossedThreshold,
    shouldSuspend,
    shouldResume,
  };
}

/**
 * Single definition of "can serve": the server is enabled and not suspended.
 */
export function isServerServable(input: {
  enabled: boolean;
  suspendedAt: Date | null;
}): boolean {
  return input.enabled && input.suspendedAt === null;
}

/* -------------------------------------------------------------------------- */
/* Burn-rate projection                                                        */
/* -------------------------------------------------------------------------- */

/** One completed UTC day of host traffic. */
export interface DailyTrafficSample {
  day: string;
  billedBytes: number;
}

/** Inputs for burn-rate exhaustion projection. */
export interface ProjectExhaustionInput {
  dailySamples: readonly DailyTrafficSample[];
  usedBytes: number;
  quotaBytes: number;
  now: Date;
  periodEnd: Date | null;
  windowDays?: number;
}

/** Predicted exhaustion and confidence. */
export interface ExhaustionProjection {
  dailyBurnBytes: number;
  exhaustsAt: Date | null;
  exhaustsBeforeReset: boolean;
  confidence: "none" | "low" | "ok";
}

interface ParsedDailySample {
  ordinal: number;
  billedBytes: number;
}

function parseUtcDay(day: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) {
    throw new RangeError("daily sample day must use YYYY-MM-DD");
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const instant = new Date(0);
  instant.setUTCHours(0, 0, 0, 0);
  instant.setUTCFullYear(year, month - 1, date);
  if (
    instant.getUTCFullYear() !== year ||
    instant.getUTCMonth() + 1 !== month ||
    instant.getUTCDate() !== date
  ) {
    throw new RangeError("daily sample day is not a valid UTC date");
  }
  return Math.floor(instant.getTime() / DAY_MS);
}

function assertPositiveSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

/**
 * Projects exhaustion from completed UTC days only. Today's partial sample is
 * excluded. Missing days count as zero between the earliest included sample
 * and yesterday; leading days before the first sample do not dilute the rate.
 */
export function projectExhaustion(
  input: ProjectExhaustionInput,
): ExhaustionProjection {
  assertNonNegativeSafeInteger(input.usedBytes, "usedBytes");
  assertNonNegativeSafeInteger(input.quotaBytes, "quotaBytes");
  if (input.quotaBytes <= 0) {
    throw new RangeError("quotaBytes must be greater than zero");
  }
  assertValidDate(input.now, "now");
  if (input.periodEnd !== null) {
    assertValidDate(input.periodEnd, "periodEnd");
  }

  const windowDays = input.windowDays ?? 7;
  assertPositiveSafeInteger(windowDays, "windowDays");

  const parsedSamples: ParsedDailySample[] = [];
  for (const sample of input.dailySamples) {
    assertNonNegativeSafeInteger(sample.billedBytes, "dailySample.billedBytes");
    parsedSamples.push({
      ordinal: parseUtcDay(sample.day),
      billedBytes: sample.billedBytes,
    });
  }

  const todayOrdinal = Math.floor(input.now.getTime() / DAY_MS);
  const windowStart = todayOrdinal - windowDays;
  const usable = parsedSamples.filter(
    (sample) => sample.ordinal >= windowStart && sample.ordinal < todayOrdinal,
  );
  const distinctDays = new Set(usable.map((sample) => sample.ordinal));

  let totalBytes = 0;
  let earliestOrdinal = todayOrdinal;
  for (const sample of usable) {
    totalBytes += sample.billedBytes;
    if (!Number.isSafeInteger(totalBytes)) {
      throw new RangeError(
        "daily sample total exceeds Number.MAX_SAFE_INTEGER",
      );
    }
    earliestOrdinal = Math.min(earliestOrdinal, sample.ordinal);
  }

  const spanDays = todayOrdinal - earliestOrdinal;
  const dailyBurnBytes = spanDays > 0 ? totalBytes / spanDays : 0;
  const confidence: ExhaustionProjection["confidence"] =
    usable.length === 0 || dailyBurnBytes === 0
      ? "none"
      : distinctDays.size < 3
        ? "low"
        : "ok";
  const alreadyExhausted = input.usedBytes >= input.quotaBytes;

  let exhaustsAt: Date | null = null;
  if (alreadyExhausted) {
    exhaustsAt = new Date(input.now.getTime());
  } else if (dailyBurnBytes > 0) {
    const remainingBytes = input.quotaBytes - input.usedBytes;
    exhaustsAt = new Date(
      input.now.getTime() + (remainingBytes / dailyBurnBytes) * DAY_MS,
    );
  }

  const exhaustsBeforeReset =
    input.periodEnd !== null &&
    exhaustsAt !== null &&
    exhaustsAt.getTime() < input.periodEnd.getTime();

  return {
    dailyBurnBytes,
    exhaustsAt,
    exhaustsBeforeReset,
    confidence,
  };
}
