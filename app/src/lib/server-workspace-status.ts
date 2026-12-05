import type { ServerWorkspaceStatus } from "@/lib/server-workspace";
import { m } from "@/paraglide/messages";

/**
 * Label and status-dot tone for the servers workspace. Kept out of the
 * component so `traffic_suspended` — an online agent that serves nothing —
 * stays visibly distinct from `disabled` and `agent_offline`.
 */

export type ServerStatusTone = "success" | "warning" | "danger" | "muted";

const statusLabel: Record<ServerWorkspaceStatus, () => string> = {
  online: m.admin_proxies_servers_status_online,
  agent_offline: m.admin_proxies_servers_status_offline,
  runtime_error: m.admin_proxies_servers_status_runtime_error,
  config_error: m.admin_proxies_servers_status_config_error,
  degraded: m.admin_proxies_servers_status_degraded,
  unknown: m.admin_proxies_servers_status_unknown,
  disabled: m.admin_proxies_servers_status_disabled,
  awaiting_installation: m.admin_proxies_servers_status_awaiting_installation,
  traffic_suspended: m.admin_proxies_servers_status_traffic_suspended,
};

const statusTone: Record<ServerWorkspaceStatus, ServerStatusTone> = {
  online: "success",
  degraded: "warning",
  unknown: "warning",
  agent_offline: "danger",
  runtime_error: "danger",
  config_error: "danger",
  disabled: "muted",
  awaiting_installation: "muted",
  traffic_suspended: "warning",
};

export function serverWorkspaceStatusLabel(
  status: ServerWorkspaceStatus,
): () => string {
  return statusLabel[status];
}

export function serverWorkspaceStatusTone(
  status: ServerWorkspaceStatus,
): ServerStatusTone {
  return statusTone[status];
}

export function serverWorkspaceStatusContent(status: ServerWorkspaceStatus): {
  label: () => string;
  tone: ServerStatusTone;
} {
  return {
    label: serverWorkspaceStatusLabel(status),
    tone: serverWorkspaceStatusTone(status),
  };
}
