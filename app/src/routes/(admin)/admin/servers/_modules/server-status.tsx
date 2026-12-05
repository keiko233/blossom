import type React from "react";

import { Badge } from "@/components/ui/badge";
import { StatusDot } from "@/components/ui/status-dot";
import { serverWorkspaceStatus } from "@/lib/server-workspace";
import {
  serverWorkspaceStatusLabel,
  serverWorkspaceStatusTone,
} from "@/lib/server-workspace-status";
import { cn } from "@/lib/utils";
import { m } from "@/paraglide/messages";
import type { ServerDTO } from "@/query/servers";

export function updateStateLabel(state: string): string | null {
  switch (state) {
    case "up_to_date":
      return m.admin_proxies_servers_update_up_to_date();
    case "checking":
    case "downloading":
    case "verifying":
    case "applying":
    case "restarting":
      return m.admin_proxies_servers_update_in_progress();
    case "failed":
      return m.admin_proxies_servers_update_failed();
    case "disabled":
      return m.admin_proxies_servers_update_disabled();
    default:
      return null;
  }
}

/**
 * Health of one server as a dot and label, used by the sidebar, the workspace
 * header and the overview. The raw agent error is a tooltip, not body text, so
 * the badge stays compact.
 */
export function ServerStatusBadge({
  server,
}: {
  server: ServerDTO;
}): React.ReactElement {
  const status = serverWorkspaceStatus(server);
  return (
    <Badge variant="outline" title={server.lastErrorMessage ?? undefined}>
      <StatusDot
        className="size-1.5"
        tone={serverWorkspaceStatusTone(status)}
      />
      {serverWorkspaceStatusLabel(status)()}
    </Badge>
  );
}

/**
 * Compact workspace header status: the dot stays visible at every width and
 * the label appears from `lg`. The full agent error stays a native tooltip.
 */
export function ServerStatusPill({
  server,
  className,
  trafficSuspended = false,
}: {
  server: ServerDTO;
  className?: string;
  /** From the list item; the detail DTO carries no quota state. */
  trafficSuspended?: boolean;
}): React.ReactElement {
  const status = serverWorkspaceStatus(
    server,
    Date.now(),
    trafficSuspended ? "suspended_quota" : undefined,
  );
  const label = serverWorkspaceStatusLabel(status)();
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground",
        className,
      )}
      title={server.lastErrorMessage ?? label}
    >
      <StatusDot label={label} tone={serverWorkspaceStatusTone(status)} />
      <span className="max-lg:sr-only">{label}</span>
    </span>
  );
}
