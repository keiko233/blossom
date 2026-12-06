import { formatBytes } from "@/lib/format";
import type {
  ServerTrafficState,
  ServerTrafficSummaryDTO,
} from "@/lib/server-traffic-schema";

/**
 * Pure helpers for the servers list and the overview traffic card. The
 * summaries are keyed by `serverId` so the list can join them onto its own
 * rows; every rule here is plain data → string.
 */

export type ServerTrafficFilter = "all" | "alerts" | "suspended" | "no_quota";

/** URL values of each filter, shared by the schema and the toolbar. */
export const SERVER_TRAFFIC_FILTER_VALUES = [
  "all",
  "alerts",
  "suspended",
  "no_quota",
] as const satisfies readonly ServerTrafficFilter[];

/** `default` keeps the list's newest-first order; `usage` sorts by percent. */
export const SERVER_TRAFFIC_SORT_VALUES = ["default", "usage"] as const;

export type ServerTrafficSort = (typeof SERVER_TRAFFIC_SORT_VALUES)[number];

export function isTrafficAlertState(state: ServerTrafficState): boolean {
  switch (state) {
    case "warning":
    case "exhausted":
    case "suspended_quota":
    case "suspended_manual":
      return true;
    case "ok":
    case "bypassed":
    case "notify_only_exhausted":
      return false;
  }
}

/**
 * Filter rule for a joined list row. A server with no summary has no quota;
 * `no_quota` is the complement of the entries the summary read returned.
 * Query text is matched separately by the existing server search.
 */
export function matchesTrafficFilter(
  filter: ServerTrafficFilter,
  summary: ServerTrafficSummaryDTO | undefined,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "alerts":
      return summary !== undefined && isTrafficAlertState(summary.state);
    case "suspended":
      return (
        summary !== undefined &&
        (summary.state === "suspended_quota" ||
          summary.state === "suspended_manual")
      );
    case "no_quota":
      return summary === undefined;
  }
}

/**
 * Sort comparator for the list. `usage` puts quota'd servers by used
 * percentage, highest first; equal percentages keep the original order and
 * servers without a quota sink below them. The non-mutating caller sorts a
 * copy, but the comparator itself never mutates.
 */
export function compareServersByTraffic(
  sort: ServerTrafficSort,
  left: Pick<ServerTrafficSummaryDTO, "usedPercent"> | undefined,
  right: Pick<ServerTrafficSummaryDTO, "usedPercent"> | undefined,
): number {
  if (sort === "default") return 0;
  const leftPercent = left?.usedPercent;
  const rightPercent = right?.usedPercent;
  if (leftPercent === undefined && rightPercent === undefined) return 0;
  if (leftPercent === undefined) return 1;
  if (rightPercent === undefined) return -1;
  return rightPercent - leftPercent;
}

/**
 * "used / quota" for screen readers, using the shared byte formatter so the
 * numbers read the same as the visible line.
 */
export function trafficUsageLabel(
  summary: Pick<ServerTrafficSummaryDTO, "usedBytes" | "quotaBytes">,
): string {
  return `${formatBytes(summary.usedBytes)} / ${formatBytes(summary.quotaBytes)}`;
}

/**
 * Whole percent for display; over-quota usage is shown as-is (150%) so an
 * operator can see how far past the limit the server is.
 */
export function trafficUsedPercent(
  summary: Pick<ServerTrafficSummaryDTO, "usedPercent">,
): number {
  return Math.round(summary.usedPercent);
}

/**
 * Days until the next reset. `null` means the quota never resets; a period
 * that already ended reads "resetting" rather than a negative count.
 */
export function trafficResetDays(
  summary: Pick<ServerTrafficSummaryDTO, "daysUntilReset" | "periodEnd">,
): number | null {
  if (summary.periodEnd === null) return null;
  return summary.daysUntilReset ?? 0;
}

/** Index of the summaries for O(1) joins in the server list. */
export function trafficByServerId(
  summaries: readonly ServerTrafficSummaryDTO[],
): ReadonlyMap<string, ServerTrafficSummaryDTO> {
  return new Map(summaries.map((summary) => [summary.serverId, summary]));
}
