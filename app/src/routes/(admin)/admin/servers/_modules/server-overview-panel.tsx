import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { AlertTriangleIcon } from "lucide-react";
import { useEffect, useState } from "react";
import type React from "react";

import { PageContent } from "@/components/app-shell/page-header";
import { KeyValueGridSkeleton } from "@/components/app-shell/skeletons";
import { WorkspaceViewport } from "@/components/app-shell/workspace";
import { TrafficTrend } from "@/components/traffic-trend";
import { Alert, AlertAction, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardPanel, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { toastManager } from "@/components/ui/toast";
import { useLockFn } from "@/hooks/use-lock-fn";
import { formatBytes, formatDateTime } from "@/lib/format";
import { m } from "@/paraglide/messages";
import { updateHostMetadata } from "@/query/host-groups";
import {
  getHostRuntimeSummary,
  HOST_RUNTIME_SUMMARY_QUERY_KEY,
} from "@/query/host-workloads";
import {
  SERVERS_QUERY_KEY,
  type ServerDTO,
  type ServerListItem,
} from "@/query/servers";

import { ServerHistoryPanel } from "./server-history-panel";
import { ServerIdentitySection } from "./server-identity-section";
import {
  ServerTrafficCard,
  ServerTrafficCardSkeleton,
  ServerTrafficEmpty,
  ServerTrafficError,
} from "./server-traffic-card";
import { ServerVersionsSection } from "./server-versions-section";
import {
  useServerTraffic,
  useServerTrafficMutations,
} from "./use-server-traffic";

export interface ServerOverviewPanelProps {
  server: ServerDTO;
  item: ServerListItem | undefined;
}

function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function ServerFactsAndMetadataCard({
  server,
}: {
  server: ServerDTO;
}): React.ReactElement {
  const queryClient = useQueryClient();
  const [tagsInput, setTagsInput] = useState((server.tags ?? []).join(", "));
  const [proxyEnabled, setProxyEnabled] = useState(
    server.proxyEnabled !== false,
  );
  const facts = server.osFacts ?? null;

  useEffect(() => {
    setTagsInput((server.tags ?? []).join(", "));
    setProxyEnabled(server.proxyEnabled !== false);
  }, [server.id, server.tags, server.proxyEnabled]);

  const metadataMutation = useMutation({
    mutationFn: () =>
      updateHostMetadata({
        data: {
          serverId: server.id,
          proxyEnabled,
          tags: parseTagsInput(tagsInput),
        },
      }),
    onSuccess: async () => {
      toastManager.add({
        type: "success",
        title: m.admin_server_facts_metadata_saved(),
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: SERVERS_QUERY_KEY }),
        queryClient.invalidateQueries({
          queryKey: [...HOST_RUNTIME_SUMMARY_QUERY_KEY, server.id],
        }),
      ]);
    },
  });

  const handleSave = useLockFn(async () => {
    await metadataMutation.mutateAsync();
  });

  const osLabel = facts?.distro
    ? `${facts.distro}${facts.distroVersion ? ` ${facts.distroVersion}` : ""}`
    : null;
  const resourcesLabel =
    facts?.cpuCores && facts?.memoryBytes
      ? m.admin_server_facts_resources_value({
          cores: String(facts.cpuCores),
          memory: formatBytes(facts.memoryBytes),
        })
      : facts?.memoryBytes
        ? formatBytes(facts.memoryBytes)
        : null;

  return (
    <Card
      className="min-w-0"
      data-slot="server-facts-card"
      render={<section aria-labelledby="server-facts-title" />}
    >
      <CardHeader className="border-b py-4">
        <CardTitle id="server-facts-title" className="text-sm font-semibold">
          {m.admin_server_facts_title()}
        </CardTitle>
      </CardHeader>
      <CardPanel className="flex flex-col gap-4">
        {facts ? (
          <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
            {osLabel ? (
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">
                  {m.admin_server_facts_os()}
                </dt>
                <dd className="min-w-0 truncate">{osLabel}</dd>
              </div>
            ) : null}
            {facts.kernel ? (
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">
                  {m.admin_server_facts_kernel()}
                </dt>
                <dd className="min-w-0 truncate font-mono text-xs">
                  {facts.kernel}
                </dd>
              </div>
            ) : null}
            {facts.arch ? (
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">
                  {m.admin_server_facts_arch()}
                </dt>
                <dd className="font-mono text-xs">{facts.arch}</dd>
              </div>
            ) : null}
            {resourcesLabel ? (
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">
                  {m.admin_server_facts_resources()}
                </dt>
                <dd className="tabular-nums">{resourcesLabel}</dd>
              </div>
            ) : null}
            {facts.defaultIpv4 ? (
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">
                  {m.admin_server_facts_ipv4()}
                </dt>
                <dd className="font-mono text-xs">{facts.defaultIpv4}</dd>
              </div>
            ) : null}
            {facts.collectedAt ? (
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">
                  {m.admin_server_facts_collected()}
                </dt>
                <dd className="text-xs tabular-nums">
                  {formatDateTime(facts.collectedAt)}
                </dd>
              </div>
            ) : null}
          </dl>
        ) : (
          <p className="text-xs text-muted-foreground">
            {m.admin_server_facts_uncollected()}
          </p>
        )}

        <form
          className="flex flex-col gap-4 border-t pt-4"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSave();
          }}
        >
          <Field>
            <FieldLabel htmlFor="host-tags-input">
              {m.admin_server_facts_tags()}
            </FieldLabel>
            <Input
              id="host-tags-input"
              value={tagsInput}
              onValueChange={setTagsInput}
              placeholder={m.admin_server_facts_tags_placeholder()}
            />
            {parseTagsInput(tagsInput).length > 0 ? (
              <div className="flex flex-wrap gap-1 pt-1">
                {parseTagsInput(tagsInput).map((tag) => (
                  <Badge key={tag} size="sm" variant="secondary">
                    {tag}
                  </Badge>
                ))}
              </div>
            ) : (
              <FieldDescription>
                {m.admin_server_facts_tags_empty()}
              </FieldDescription>
            )}
          </Field>

          <div className="flex items-start justify-between gap-4 border-t pt-3">
            <div className="flex flex-col gap-0.5">
              <Label htmlFor="host-proxy-enabled-switch">
                {m.admin_server_facts_proxy_workload()}
              </Label>
              <p className="text-xs text-muted-foreground">
                {proxyEnabled
                  ? m.admin_server_facts_proxy_enabled_hint()
                  : m.admin_server_facts_proxy_disabled_hint()}
              </p>
            </div>
            <Switch
              id="host-proxy-enabled-switch"
              checked={proxyEnabled}
              onCheckedChange={setProxyEnabled}
            />
          </div>

          <div className="flex justify-end">
            <Button
              type="submit"
              size="sm"
              loading={metadataMutation.isPending}
            >
              {m.admin_server_facts_save_metadata()}
            </Button>
          </div>
        </form>
      </CardPanel>
    </Card>
  );
}

function ServerWorkloadSummaryCard({
  server,
}: {
  server: ServerDTO;
}): React.ReactElement {
  const {
    data: summary,
    isPending,
    isError,
    refetch,
  } = useQuery({
    queryKey: [...HOST_RUNTIME_SUMMARY_QUERY_KEY, server.id],
    queryFn: () => getHostRuntimeSummary({ data: { serverId: server.id } }),
    staleTime: 15_000,
  });

  return (
    <Card
      className="min-w-0"
      data-slot="server-workload-summary-card"
      render={<section aria-labelledby="server-workload-summary-title" />}
    >
      <CardHeader className="flex-row items-center justify-between gap-2 border-b py-4">
        <CardTitle
          id="server-workload-summary-title"
          className="text-sm font-semibold"
        >
          {m.admin_workloads_title()}
        </CardTitle>
        <Button
          size="xs"
          variant="outline"
          render={
            <Link
              to="/admin/servers/$serverId/workloads"
              params={{ serverId: server.id }}
            />
          }
        >
          {m.admin_servers_tab_workloads()}
        </Button>
      </CardHeader>
      <CardPanel className="flex flex-col gap-4">
        {isPending ? (
          <KeyValueGridSkeleton items={6} columns={3} />
        ) : isError || !summary ? (
          <Alert variant="error">
            <AlertTriangleIcon />
            <AlertTitle>{m.admin_workloads_error_load()}</AlertTitle>
            <AlertAction>
              <Button
                size="xs"
                variant="outline"
                onClick={() => void refetch()}
              >
                {m.admin_workloads_refresh()}
              </Button>
            </AlertAction>
          </Alert>
        ) : (
          <>
            <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">
                  {m.admin_workloads_port_source_subscriber_inbound()}
                </dt>
                <dd className="font-medium tabular-nums">
                  {summary.networking.subscriberInboundCount}
                </dd>
              </div>
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">
                  {m.admin_workloads_port_source_peer_inbound()}
                </dt>
                <dd className="font-medium tabular-nums">
                  {summary.networking.peerInboundCount}
                </dd>
              </div>
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">
                  {m.admin_topology_layer_peers()}
                </dt>
                <dd className="font-medium tabular-nums">
                  {summary.networking.outgoingPeerLinkCount} /{" "}
                  {summary.networking.incomingPeerLinkCount}
                </dd>
              </div>
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">
                  {m.admin_workloads_port_source_port_forward()}
                </dt>
                <dd className="font-medium tabular-nums">
                  {summary.networking.portForwardCount}
                </dd>
              </div>
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">
                  {m.admin_topology_layer_gost()}
                </dt>
                <dd className="font-medium tabular-nums">
                  {summary.networking.gostTunnelCount} /{" "}
                  {summary.networking.gostRelayHopCount}
                </dd>
              </div>
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">
                  {m.admin_workloads_col_ports()}
                </dt>
                <dd className="font-medium tabular-nums">
                  {summary.portAllocations.length}
                </dd>
              </div>
            </dl>

            <div className="flex flex-wrap gap-2 border-t pt-3">
              <Button
                size="xs"
                variant="outline"
                render={<Link to="/admin/networking/tunnels" />}
              >
                {m.admin_nav_tunnels()}
              </Button>
              <Button
                size="xs"
                variant="outline"
                render={<Link to="/admin/networking/topology" />}
              >
                {m.admin_workspace_networking_topology()}
              </Button>
              <Button
                size="xs"
                variant="outline"
                render={<Link to="/admin/automation" />}
              >
                {m.admin_workspace_automation()}
              </Button>
            </div>
          </>
        )}
      </CardPanel>
    </Card>
  );
}

/**
 * Overview: a fast HTTP-only summary. The metrics WebSocket belongs to the
 * Live tab, so this route never renders a stream or its transport controls.
 */
export function ServerOverviewPanel({
  server,
  item,
}: ServerOverviewPanelProps): React.ReactElement {
  const isProxyEnabled = server.proxyEnabled !== false;
  const {
    data: traffic,
    isPending,
    isError,
    refetch,
  } = useServerTraffic(server.id);
  const mutations = useServerTrafficMutations(server.id);

  return (
    <WorkspaceViewport
      scrollId={`server-${server.id}-overview`}
      className="[--page-header-h:0px]"
    >
      <PageContent>
        <div
          data-slot="server-overview"
          className="grid min-w-0 gap-6 xl:grid-cols-[minmax(0,1fr)_22rem] 3xl:grid-cols-[minmax(0,1fr)_26rem]"
        >
          <aside
            data-slot="server-overview-rail"
            className="flex flex-col gap-6 xl:order-last"
          >
            <ServerIdentitySection item={item} server={server} />
            {isProxyEnabled ? <ServerVersionsSection server={server} /> : null}
          </aside>
          <div
            data-slot="server-overview-main"
            className="flex min-w-0 flex-col gap-6"
          >
            <ServerFactsAndMetadataCard server={server} />
            <ServerWorkloadSummaryCard server={server} />
            {isProxyEnabled ? (
              <>
                {isPending ? (
                  <ServerTrafficCardSkeleton />
                ) : isError && !traffic ? (
                  <ServerTrafficError onRetry={() => void refetch()} />
                ) : traffic ? (
                  <ServerTrafficCard mutations={mutations} traffic={traffic} />
                ) : (
                  <ServerTrafficEmpty serverId={server.id} />
                )}
                <ServerHistoryPanel serverId={server.id} />
                <TrafficTrend serverId={server.id} />
              </>
            ) : null}
          </div>
        </div>
      </PageContent>
    </WorkspaceViewport>
  );
}
