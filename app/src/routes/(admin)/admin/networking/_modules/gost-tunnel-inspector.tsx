import type { GostTunnelDTO } from "@blossom/contracts/gost";
import { Link } from "@tanstack/react-router";
import {
  ArrowRightIcon,
  Code2Icon,
  PencilIcon,
  PlayIcon,
  ServerIcon,
  TerminalIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import type React from "react";

import {
  SectionActions,
  SectionHeader,
  SectionTitle,
} from "@/components/app-shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/status-dot";
import { tunnelLifecycleStatus } from "@/lib/tunnel-search";
import { gostTunnelModeLabel } from "@/lib/workload-display";
import { m } from "@/paraglide/messages";

export interface GostTunnelInspectorProps {
  tunnel: GostTunnelDTO;
  serverNamesById: ReadonlyMap<string, string>;
  deployPending: boolean;
  onClose: () => void;
  onEdit: (tunnel: GostTunnelDTO) => void;
  onDelete: (tunnel: GostTunnelDTO) => void;
  onDeploy: (
    tunnel: GostTunnelDTO,
    method: "ssh" | "ansible",
    checkMode: boolean,
  ) => void;
  onPreview: (tunnel: GostTunnelDTO) => void;
}

export function GostTunnelInspector({
  tunnel,
  serverNamesById,
  deployPending,
  onClose,
  onEdit,
  onDelete,
  onDeploy,
  onPreview,
}: GostTunnelInspectorProps): React.ReactElement {
  const lifecycle = tunnelLifecycleStatus(tunnel);
  const statusTone =
    lifecycle === "converged"
      ? "success"
      : lifecycle === "pending"
        ? "warning"
        : "muted";
  const statusText =
    lifecycle === "converged"
      ? m.admin_tunnels_status_converged()
      : lifecycle === "pending"
        ? m.admin_tunnels_status_pending()
        : m.admin_tunnels_status_disabled();

  const targetSummary = tunnel.targetNodeId
    ? `${tunnel.targetNodeServerName ?? ""} · ${tunnel.targetNodeName ?? tunnel.targetNodeId}`
    : tunnel.targetAddress && tunnel.targetPort
      ? `${tunnel.targetAddress}:${tunnel.targetPort}`
      : "—";

  return (
    <div
      className="flex min-w-0 flex-col gap-4"
      data-slot="gost-tunnel-inspector"
    >
      <SectionHeader>
        <div className="flex min-w-0 items-center gap-2">
          <SectionTitle>{tunnel.name}</SectionTitle>
          <StatusDot tone={statusTone} label={statusText} />
        </div>
        <SectionActions>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={m.admin_tunnels_inspector_close()}
            onClick={onClose}
          >
            <XIcon />
          </Button>
        </SectionActions>
      </SectionHeader>

      <div className="flex flex-wrap items-center gap-1.5">
        <Badge size="sm" variant="secondary">
          {gostTunnelModeLabel(tunnel.mode)}
        </Badge>
        <Badge
          size="sm"
          variant={tunnel.exposeInSubscription ? "info" : "outline"}
        >
          {tunnel.exposeInSubscription
            ? m.admin_tunnels_sub_exposed()
            : m.admin_tunnels_sub_internal()}
        </Badge>
        <Badge size="sm" variant="outline" className="font-mono">
          {tunnel.network}
        </Badge>
      </div>

      {tunnel.remark ? (
        <p className="text-xs text-muted-foreground">{tunnel.remark}</p>
      ) : null}

      <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-2 gap-y-2 border-t pt-3 text-xs">
        <dt className="text-muted-foreground">{m.admin_tunnels_col_entry()}</dt>
        <dd className="min-w-0 font-mono break-all">
          {tunnel.entryServerName} ({tunnel.listenAddress}:{tunnel.listenPort})
        </dd>
        <dt className="text-muted-foreground">
          {m.admin_tunnels_field_handler()}
        </dt>
        <dd className="font-mono">
          {tunnel.handlerType} / {tunnel.listenerType}
        </dd>
        <dt className="text-muted-foreground">
          {m.admin_tunnels_col_target()}
        </dt>
        <dd className="min-w-0 font-mono break-words">{targetSummary}</dd>
        <dt className="text-muted-foreground">
          {m.admin_tunnels_col_status()}
        </dt>
        <dd>{statusText}</dd>
      </dl>

      <div className="flex flex-col gap-2 border-t pt-3">
        <span className="text-xs font-medium text-muted-foreground">
          {m.admin_tunnels_inspector_pipeline()}
        </span>
        <ol className="flex flex-col gap-1.5 text-xs">
          <li className="flex items-center gap-2 rounded-md border bg-muted/20 px-2.5 py-1.5 font-mono">
            <span className="truncate font-medium">
              {tunnel.entryServerName}:{tunnel.listenPort}
            </span>
          </li>
          {tunnel.hops.map((hop) => (
            <li key={hop.id} className="flex flex-col gap-1">
              <div className="flex items-center gap-1.5 ps-2 text-muted-foreground">
                <ArrowRightIcon className="size-3 shrink-0" aria-hidden />
                <span>
                  {m.admin_tunnels_hop_title({
                    index: String(hop.hopIndex),
                  })}{" "}
                  · {hop.name} ({hop.selectorStrategy})
                </span>
              </div>
              {hop.endpoints.map((ep) => (
                <div
                  key={ep.id}
                  className="ms-5 flex flex-col gap-0.5 rounded-md border px-2.5 py-1.5 font-mono"
                >
                  <span className="truncate">
                    {ep.serverName ?? ep.dialAddress}:{ep.dialPort}
                  </span>
                  <span className="text-muted-foreground">
                    {ep.connectorType} + {ep.dialerType}
                    {ep.tlsServerName ? ` · ${ep.tlsServerName}` : ""}
                  </span>
                </div>
              ))}
            </li>
          ))}
          <li className="flex items-center gap-1.5 ps-2 text-muted-foreground">
            <ArrowRightIcon className="size-3 shrink-0" aria-hidden />
            <span className="truncate font-mono">{targetSummary}</span>
          </li>
        </ol>
      </div>

      <div className="flex flex-col gap-2 border-t pt-3">
        <span className="text-xs font-medium text-muted-foreground">
          {m.admin_tunnels_inspector_affected_hosts()}
        </span>
        <ul className="flex flex-col gap-1">
          {tunnel.affectedServerIds.map((serverId, index) => (
            <li key={serverId} className="flex items-center gap-2 text-xs">
              <span className="w-4 text-muted-foreground tabular-nums">
                {index + 1}.
              </span>
              <ServerIcon
                className="size-3 text-muted-foreground"
                aria-hidden
              />
              <Link
                to="/admin/servers/$serverId/workloads"
                params={{ serverId }}
                className="min-w-0 truncate font-medium hover:underline"
              >
                {serverNamesById.get(serverId) ?? serverId}
              </Link>
            </li>
          ))}
        </ul>
      </div>

      <div className="flex flex-col gap-2 border-t pt-3">
        <div className="flex flex-wrap gap-1.5">
          <Button
            size="xs"
            loading={deployPending}
            onClick={() => onDeploy(tunnel, "ssh", false)}
          >
            <TerminalIcon />
            {m.admin_tunnels_action_deploy_ssh()}
          </Button>
          <Button
            size="xs"
            variant="outline"
            loading={deployPending}
            onClick={() => onDeploy(tunnel, "ansible", false)}
          >
            <PlayIcon />
            {m.admin_tunnels_action_deploy_ansible()}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            loading={deployPending}
            onClick={() => onDeploy(tunnel, "ansible", true)}
          >
            {m.admin_tunnels_action_dry_run()}
          </Button>
        </div>

        <div className="flex flex-wrap gap-1.5">
          <Button size="xs" variant="outline" onClick={() => onPreview(tunnel)}>
            <Code2Icon />
            {m.admin_tunnels_action_preview()}
          </Button>
          <Button size="xs" variant="outline" onClick={() => onEdit(tunnel)}>
            <PencilIcon />
            {m.admin_tunnels_action_edit()}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            className="text-destructive-foreground"
            onClick={() => onDelete(tunnel)}
          >
            <Trash2Icon />
            {m.admin_tunnels_action_delete()}
          </Button>
        </div>
      </div>
    </div>
  );
}
