import {
  type AgentStatusLike,
  deriveServerHealth,
  type ServerHealth,
} from "@blossom/domain/agent-status";

import type { ServerTrafficState } from "@/lib/server-traffic-schema";

/**
 * Pure helpers for the server workspace sidebar: the status a server shows
 * there, the search filter, and the arrow-key rule for moving through the list.
 * Kept out of the components so each rule is unit-testable.
 */

/**
 * `awaiting_installation` is a server whose agent has never reported a
 * heartbeat. Every other value is the agent-health verdict.
 */
export type ServerWorkspaceStatus =
  | ServerHealth
  | "awaiting_installation"
  | "traffic_suspended";

/** The servers workspace index, where the list itself is the mobile page. */
export function isServerIndexPath(pathname: string): boolean {
  const normalized =
    pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return normalized === "/admin/servers";
}

/**
 * A server with no heartbeat has never been installed, so "offline" would
 * mislead. Disabled still wins because it is an explicit operator decision.
 * A reachable agent that a quota policy suspended is `traffic_suspended`:
 * the agent is online but serving nothing. An offline agent stays offline —
 * its quota state may be stale until it reports again.
 */
export function serverWorkspaceStatus(
  server: AgentStatusLike,
  now = Date.now(),
  trafficState?: ServerTrafficState,
): ServerWorkspaceStatus {
  if (!server.enabled) {
    return "disabled";
  }
  if (!server.lastSeenAt) {
    return "awaiting_installation";
  }
  const health = deriveServerHealth(server, now);
  if (
    health === "agent_offline" ||
    (trafficState !== "suspended_quota" && trafficState !== "suspended_manual")
  ) {
    return health;
  }
  return "traffic_suspended";
}

/**
 * Case-insensitive substring match on name, address, remark and tags. A blank
 * query keeps every server in its original order.
 */
export function filterServersByQuery<
  T extends {
    name: string;
    address: string;
    remark?: string | null;
    tags?: readonly string[] | null;
  },
>(servers: readonly T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return [...servers];
  }
  return servers.filter((server) =>
    [
      server.name,
      server.address,
      server.remark ?? "",
      ...(server.tags ?? []),
    ].some((field) => field.toLowerCase().includes(needle)),
  );
}

export function matchesServerRole(
  server: { proxyEnabled?: boolean | null },
  role: "all" | "proxy" | "ssh_only",
): boolean {
  if (role === "all") return true;
  const isProxy = server.proxyEnabled !== false;
  return role === "proxy" ? isProxy : !isProxy;
}

/**
 * Index the sidebar should focus after an arrow, Home or End key, or `null`
 * when the key is not a list-navigation key. `current` is -1 when nothing in
 * the list has focus yet; ArrowDown then enters at the top and ArrowUp at the
 * bottom. Movement clamps at both ends rather than wrapping.
 */
export function nextServerListIndex(
  key: string,
  current: number,
  count: number,
): number | null {
  if (count === 0) {
    return null;
  }
  switch (key) {
    case "ArrowDown":
      return current < 0 ? 0 : Math.min(current + 1, count - 1);
    case "ArrowUp":
      return current < 0 ? count - 1 : Math.max(current - 1, 0);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}
