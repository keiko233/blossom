import { formatBytes } from "@/lib/format";
import {
  trafficResetDays,
  trafficUsedPercent,
} from "@/lib/server-traffic-list";
import type {
  ServerTrafficState,
  ServerTrafficSummaryDTO,
} from "@/lib/server-traffic-schema";
import { m } from "@/paraglide/messages";

/*
 * Translated display strings for traffic quota state, shared by the servers
 * list, the workspace status pill and the overview traffic card. The pure
 * tone/badge mapping lives in `server-traffic-state.ts`; this module only
 * turns state into user-facing copy.
 */

export interface ServerTrafficStateContent {
  label: () => string;
  tone: "success" | "warning" | "danger" | "info" | "muted";
  badge: "success" | "warning" | "error" | "info";
}

/** One label/tone map so every traffic surface reads the same. */
export const serverTrafficStateContent: Record<
  ServerTrafficState,
  ServerTrafficStateContent
> = {
  ok: {
    label: m.admin_servers_list_traffic_state_ok,
    tone: "success",
    badge: "success",
  },
  warning: {
    label: m.admin_servers_list_traffic_state_warning,
    tone: "warning",
    badge: "warning",
  },
  exhausted: {
    label: m.admin_servers_list_traffic_state_exhausted,
    tone: "danger",
    badge: "error",
  },
  suspended_quota: {
    label: m.admin_servers_list_traffic_state_suspended_quota,
    tone: "danger",
    badge: "error",
  },
  suspended_manual: {
    label: m.admin_servers_list_traffic_state_suspended_manual,
    tone: "warning",
    badge: "warning",
  },
  bypassed: {
    label: m.admin_servers_list_traffic_state_bypassed,
    tone: "info",
    badge: "info",
  },
  notify_only_exhausted: {
    label: m.admin_servers_list_traffic_state_notify_only_exhausted,
    tone: "warning",
    badge: "warning",
  },
};

/** Text colour for the compact "used / quota · reset" line. */
export const trafficTextToneClass: Record<
  ServerTrafficStateContent["tone"],
  string
> = {
  success: "text-muted-foreground",
  warning: "text-warning-foreground",
  danger: "text-destructive-foreground",
  info: "text-info-foreground",
  muted: "text-muted-foreground",
};

/** Tailwind class that colours a meter indicator in the state's tone. */
export const trafficMeterToneClass: Record<
  ServerTrafficStateContent["tone"],
  string
> = {
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
  info: "bg-info",
  muted: "bg-muted-foreground",
};

/** Reset line for a quota summary: never resets, about to roll, or N days. */
export function trafficResetText(
  summary: Pick<ServerTrafficSummaryDTO, "daysUntilReset" | "periodEnd">,
): string {
  const days = trafficResetDays(summary);
  if (days === null) return m.admin_servers_list_traffic_reset_never();
  if (days <= 0) return m.admin_servers_list_traffic_reset_soon();
  return m.admin_servers_list_traffic_reset_in({ days });
}

/** "used / quota · reset" for the list row, via the shared byte formatter. */
export function trafficUsedSummary(
  summary: Pick<
    ServerTrafficSummaryDTO,
    "usedBytes" | "quotaBytes" | "daysUntilReset" | "periodEnd"
  >,
): string {
  return m.admin_servers_list_traffic_usage({
    used: formatBytes(summary.usedBytes),
    quota: formatBytes(summary.quotaBytes),
    reset: trafficResetText(summary),
  });
}

/** Rounded percentage, for the dashboard meter caption. */
export function trafficPercentText(
  summary: Pick<ServerTrafficSummaryDTO, "usedPercent">,
): string {
  return m.admin_servers_list_traffic_percent({
    percent: trafficUsedPercent(summary),
  });
}

/**
 * Projected exhaustion line for the dashboard: only shown when a confident
 * projection exists and it lands before the reset.
 */
export function trafficProjectionText(
  summary: Pick<
    ServerTrafficSummaryDTO,
    "exhaustsAt" | "exhaustsBeforeReset" | "confidence"
  >,
): string | null {
  if (
    !summary.exhaustsBeforeReset ||
    summary.confidence === "none" ||
    summary.exhaustsAt === null
  ) {
    return null;
  }
  const date = new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(new Date(summary.exhaustsAt));
  return m.admin_overview_traffic_exhausts_before({ date });
}
