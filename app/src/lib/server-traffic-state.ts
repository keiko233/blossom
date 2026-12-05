import type { ServerTrafficState } from "@/lib/server-traffic-schema";

/**
 * Presentation tone of a quota state, shared by the servers list meter, the
 * dashboard badges and the trend accents. Colors come from the semantic
 * tokens, never raw palette classes.
 */
export type ServerTrafficTone =
  | "success"
  | "warning"
  | "danger"
  | "info"
  | "muted";

/** One pure mapping so the list and the overview cannot disagree. */
export function trafficStateTone(state: ServerTrafficState): ServerTrafficTone {
  switch (state) {
    case "ok":
      return "success";
    case "warning":
      return "warning";
    case "exhausted":
    case "suspended_quota":
      return "danger";
    case "suspended_manual":
    case "notify_only_exhausted":
      return "warning";
    case "bypassed":
      return "info";
  }
}

/** True when serving is stopped by the quota policy (not merely over quota). */
export function isTrafficSuspended(state: ServerTrafficState): boolean {
  return state === "suspended_quota" || state === "suspended_manual";
}
