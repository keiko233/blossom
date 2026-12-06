import {
  billedBytes,
  daysUntilReset,
  effectiveUsedBytes,
  evaluateQuota,
  projectExhaustion,
  type ExhaustionProjection,
  type QuotaEvaluation,
} from "@blossom/domain/server-traffic";

import type {
  ServerHostTrafficDaily,
  ServerTrafficCycle,
  ServerTrafficQuota,
} from "@/db/server-traffic-schema";
import {
  SERVER_TRAFFIC_CYCLE_HISTORY_LIMIT,
  SERVER_TRAFFIC_HISTORY_DAYS,
  type ServerTrafficCycleDTO,
  type ServerTrafficDailyDTO,
  type ServerTrafficDTO,
  type ServerTrafficInterfaceDTO,
  type ServerTrafficProjectionDTO,
  type ServerTrafficState,
  type ServerTrafficSummaryDTO,
} from "@/lib/server-traffic-schema";

/*
 * Pure projection of stored quota state into the browser-safe DTOs. Every
 * byte figure comes from the shared domain billing functions, so the admin
 * view and the ingestion/serving decisions cannot disagree.
 */

interface QuotaViewInput {
  quota: ServerTrafficQuota;
  daily: readonly ServerHostTrafficDaily[];
  now: Date;
}

export interface ServerTrafficViewInput extends QuotaViewInput {
  cycles: readonly ServerTrafficCycle[];
}

/** The summary joins the server name so the overview needs no second read. */
export interface ServerTrafficSummaryInput extends QuotaViewInput {
  serverName: string;
}

function dayBilledBytes(
  row: Pick<ServerHostTrafficDaily, "rxBytes" | "txBytes">,
  quota: Pick<ServerTrafficQuota, "billingMode" | "multiplier">,
): number {
  return billedBytes({
    rxBytes: row.rxBytes,
    txBytes: row.txBytes,
    billingMode: quota.billingMode,
    multiplier: quota.multiplier,
  });
}

function quotaEvaluation(
  quota: ServerTrafficQuota,
  usedBytes: number,
): QuotaEvaluation {
  return evaluateQuota({
    usedBytes,
    quotaBytes: quota.quotaBytes,
    warningThresholds: quota.warningThresholds,
    lastAlertThreshold: quota.lastAlertThreshold,
    exhaustedAction: quota.exhaustedAction,
    bypassUntilPeriodEnd: quota.bypassUntilPeriodEnd,
    suspendedAt: quota.suspendedAt,
    suspendReason: quota.suspendReason,
  });
}

function deriveState(
  quota: ServerTrafficQuota,
  usedBytes: number,
  evaluation: QuotaEvaluation,
): ServerTrafficState {
  if (quota.suspendedAt !== null && quota.suspendReason === "quota_exhausted") {
    return "suspended_quota";
  }
  if (quota.suspendedAt !== null && quota.suspendReason === "manual") {
    return "suspended_manual";
  }
  if (quota.bypassUntilPeriodEnd && usedBytes >= quota.quotaBytes) {
    return "bypassed";
  }
  if (usedBytes >= quota.quotaBytes) {
    return quota.exhaustedAction === "notify_only"
      ? "notify_only_exhausted"
      : "exhausted";
  }
  return evaluation.state === "warning" ? "warning" : "ok";
}

function projection(
  quota: ServerTrafficQuota,
  daily: readonly ServerHostTrafficDaily[],
  usedBytes: number,
  now: Date,
): ExhaustionProjection {
  return projectExhaustion({
    dailySamples: daily.map((row) => ({
      day: row.day,
      billedBytes: dayBilledBytes(row, quota),
    })),
    usedBytes,
    quotaBytes: quota.quotaBytes,
    now,
    periodEnd: quota.currentPeriodEnd,
  });
}

function projectionDto(
  value: ExhaustionProjection,
): ServerTrafficProjectionDTO {
  return {
    dailyBurnBytes: value.dailyBurnBytes,
    exhaustsAt: value.exhaustsAt?.toISOString() ?? null,
    exhaustsBeforeReset: value.exhaustsBeforeReset,
    confidence: value.confidence,
  };
}

function dailyDto(
  row: ServerHostTrafficDaily,
  quota: ServerTrafficQuota,
): ServerTrafficDailyDTO {
  return {
    day: row.day,
    rxBytes: row.rxBytes,
    txBytes: row.txBytes,
    billedBytes: dayBilledBytes(row, quota),
  };
}

function interfaceDto(
  row: ServerTrafficQuota["observedInterfaces"][number],
  quota: ServerTrafficQuota,
): ServerTrafficInterfaceDTO {
  return {
    name: row.name,
    rxBytes: row.rxBytes,
    txBytes: row.txBytes,
    isDefaultPhysical: row.isDefaultPhysical,
    billed:
      quota.interfaceMode === "auto"
        ? row.isDefaultPhysical
        : quota.monitoredInterfaces.includes(row.name),
  };
}

function cycleDto(row: ServerTrafficCycle): ServerTrafficCycleDTO {
  return {
    id: row.id,
    periodStart: row.periodStart.toISOString(),
    periodEnd: row.periodEnd?.toISOString() ?? null,
    rxBytes: row.rxBytes,
    txBytes: row.txBytes,
    adjustmentBytes: row.adjustmentBytes,
    billedBytes: row.billedBytes,
    quotaBytes: row.quotaBytes,
    exhausted: row.exhausted,
    closeReason: row.closeReason,
  };
}

/** Builds the full per-server detail DTO from committed quota state. */
export function buildServerTrafficView(
  input: ServerTrafficViewInput,
): ServerTrafficDTO {
  const { quota, cycles, now } = input;
  const usedBytes = effectiveUsedBytes({
    rxBytes: quota.periodRxBytes,
    txBytes: quota.periodTxBytes,
    billingMode: quota.billingMode,
    multiplier: quota.multiplier,
    adjustmentBytes: quota.adjustmentBytes,
  });
  const evaluation = quotaEvaluation(quota, usedBytes);

  const daily = [...input.daily]
    .sort((left, right) => left.day.localeCompare(right.day))
    .slice(-SERVER_TRAFFIC_HISTORY_DAYS);
  const recentCycles = [...cycles]
    .sort(
      (left, right) => right.periodStart.getTime() - left.periodStart.getTime(),
    )
    .slice(0, SERVER_TRAFFIC_CYCLE_HISTORY_LIMIT);

  return {
    serverId: quota.serverId,
    config: {
      quotaBytes: quota.quotaBytes,
      billingMode: quota.billingMode,
      multiplier: quota.multiplier,
      interfaceMode: quota.interfaceMode,
      monitoredInterfaces: [...quota.monitoredInterfaces],
      resetPeriod: quota.resetPeriod,
      resetDay: quota.resetDay,
      resetTimezone: quota.resetTimezone,
      exhaustedAction: quota.exhaustedAction,
      autoResumeOnReset: quota.autoResumeOnReset,
      warningThresholds: [...quota.warningThresholds],
    },
    period: {
      start: quota.currentPeriodStart.toISOString(),
      end: quota.currentPeriodEnd?.toISOString() ?? null,
      daysUntilReset: daysUntilReset(quota.currentPeriodEnd, now),
      rxBytes: quota.periodRxBytes,
      txBytes: quota.periodTxBytes,
      adjustmentBytes: quota.adjustmentBytes,
      usedBytes,
      usedPercent: evaluation.usedPercent,
      remainingBytes: evaluation.remainingBytes,
    },
    state: deriveState(quota, usedBytes, evaluation),
    suspendedAt: quota.suspendedAt?.toISOString() ?? null,
    suspendReason: quota.suspendReason,
    bypassUntilPeriodEnd: quota.bypassUntilPeriodEnd,
    lastReportedAt: quota.lastReportedAt?.toISOString() ?? null,
    interfaces: quota.observedInterfaces.map((row) => interfaceDto(row, quota)),
    daily: daily.map((row) => dailyDto(row, quota)),
    cycles: recentCycles.map(cycleDto),
    projection: projectionDto(projection(quota, input.daily, usedBytes, now)),
  };
}

/** Builds the compact row used by the server list and overview warning card. */
export function buildServerTrafficSummary(
  input: ServerTrafficSummaryInput,
): ServerTrafficSummaryDTO {
  const { quota, daily, now } = input;
  const usedBytes = effectiveUsedBytes({
    rxBytes: quota.periodRxBytes,
    txBytes: quota.periodTxBytes,
    billingMode: quota.billingMode,
    multiplier: quota.multiplier,
    adjustmentBytes: quota.adjustmentBytes,
  });
  const evaluation = quotaEvaluation(quota, usedBytes);
  const exhausts = projection(quota, daily, usedBytes, now);

  return {
    serverId: quota.serverId,
    serverName: input.serverName,
    state: deriveState(quota, usedBytes, evaluation),
    quotaBytes: quota.quotaBytes,
    usedBytes,
    usedPercent: evaluation.usedPercent,
    periodEnd: quota.currentPeriodEnd?.toISOString() ?? null,
    daysUntilReset: daysUntilReset(quota.currentPeriodEnd, now),
    exhaustsAt: exhausts.exhaustsAt?.toISOString() ?? null,
    exhaustsBeforeReset: exhausts.exhaustsBeforeReset,
    confidence: exhausts.confidence,
  };
}
