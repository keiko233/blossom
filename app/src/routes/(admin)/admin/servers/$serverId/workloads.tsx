import type { HostWorkloadDTO } from "@blossom/contracts/gost";
import type { WorkloadRuntimeState } from "@blossom/domain/host-workloads";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  CheckIcon,
  CopyIcon,
  RefreshCwIcon,
  ShieldIcon,
  TriangleAlertIcon,
} from "lucide-react";
import type React from "react";
import { useState } from "react";
import { z } from "zod";

import {
  PageContent,
  PageHeader,
  PageHeaderActions,
  PageHeaderDescription,
  PageHeaderTitle,
  PageToolbar,
  SectionActions,
  SectionHeader,
  SectionTitle,
} from "@/components/app-shell/page-header";
import { FormSkeleton, TableSkeleton } from "@/components/app-shell/skeletons";
import { WorkspaceViewport } from "@/components/app-shell/workspace";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardDescription,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { StatusDot } from "@/components/ui/status-dot";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { toastManager } from "@/components/ui/toast";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useLockFn } from "@/hooks/use-lock-fn";
import { formatBytes } from "@/lib/format";
import {
  gostOperationErrorLabel,
  localizeConfigPreviewWarning,
  portAllocationSourceLabel,
  workloadEngineDisplay,
  workloadReconcilerLabel,
  workloadReconcileStateLabel,
  workloadRuntimeStateLabel,
  workloadTierLabel,
} from "@/lib/workload-display";
import { m } from "@/paraglide/messages";
import {
  COMPILED_CONFIG_PREVIEW_QUERY_KEY,
  getHostRuntimeSummary,
  HOST_RUNTIME_SUMMARY_QUERY_KEY,
  previewHostWorkloadConfig,
  syncHostGostWorkload,
  toggleHostWorkload,
} from "@/query/host-workloads";
import { getServer, SERVERS_QUERY_KEY } from "@/query/servers";

const workloadsSearchSchema = z.object({
  filter: z
    .enum(["all", "builtin", "extension_slot"])
    .optional()
    .catch(undefined),
  preview: z.enum(["sing-box", "gost-v3"]).optional().catch(undefined),
});

export const Route = createFileRoute(
  "/(admin)/admin/servers/$serverId/workloads",
)({
  validateSearch: workloadsSearchSchema,
  staticData: {
    crumb: () => m.admin_servers_tab_workloads(),
  },
  loader: ({ params }) => getServer({ data: { id: params.serverId } }),
  component: RouteComponent,
});

type EngineFilter = "all" | "builtin" | "extension_slot";
type PreviewEngine = "sing-box" | "gost-v3";

function runtimeDotTone(
  state: WorkloadRuntimeState,
): "success" | "warning" | "info" | "danger" | "muted" {
  switch (state) {
    case "running":
      return "success";
    case "starting":
    case "installing":
      return "info";
    case "degraded":
      return "warning";
    case "failed":
    case "crash_loop":
      return "danger";
    default:
      return "muted";
  }
}

function ConfigInspectorPanel({
  serverId,
  engine,
  onEngineChange,
}: {
  serverId: string;
  engine: PreviewEngine;
  onEngineChange: (engine: PreviewEngine) => void;
}): React.ReactElement {
  const [copied, setCopied] = useState(false);

  const previewQuery = useQuery({
    queryKey: [...COMPILED_CONFIG_PREVIEW_QUERY_KEY, serverId, engine],
    queryFn: () =>
      previewHostWorkloadConfig({
        data: { serverId, engine },
      }),
    staleTime: 10_000,
  });

  const preview = previewQuery.data;

  const handleCopy = async () => {
    if (!preview) return;
    try {
      await navigator.clipboard.writeText(preview.redactedJson);
      setCopied(true);
      toastManager.add({
        type: "success",
        title: m.admin_server_config_copied(),
      });
    } catch {
      // Clipboard may be unavailable outside HTTPS.
    }
  };

  return (
    <Card data-slot="compiled-config-inspector">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 border-b py-4">
        <div className="min-w-0">
          <CardTitle className="text-sm font-semibold">
            {m.admin_server_config_title()}
          </CardTitle>
          <CardDescription>
            {m.admin_server_config_description()}
          </CardDescription>
        </div>
        <Button
          size="xs"
          variant="outline"
          disabled={!preview}
          onClick={() => void handleCopy()}
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
          {m.admin_server_config_copy()}
        </Button>
      </CardHeader>
      <CardPanel className="flex flex-col gap-4">
        <Tabs
          value={engine}
          onValueChange={(value) => {
            if (value === "sing-box" || value === "gost-v3") {
              setCopied(false);
              onEngineChange(value);
            }
          }}
        >
          <TabsList
            variant="underline"
            className="w-full justify-start border-b"
          >
            <TabsTab value="sing-box">
              {m.admin_server_config_tab_singbox()}
            </TabsTab>
            <TabsTab value="gost-v3">
              {m.admin_server_config_tab_gost()}
            </TabsTab>
          </TabsList>

          <TabsPanel value={engine} className="pt-4">
            {previewQuery.isPending ? (
              <FormSkeleton fields={3} />
            ) : previewQuery.isError || !preview ? (
              <div role="alert">
                <Empty>
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <TriangleAlertIcon aria-hidden />
                    </EmptyMedia>
                    <EmptyTitle>
                      {m.admin_server_config_error_load()}
                    </EmptyTitle>
                  </EmptyHeader>
                  <EmptyContent>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void previewQuery.refetch()}
                    >
                      <RefreshCwIcon />
                      {m.admin_workloads_refresh()}
                    </Button>
                  </EmptyContent>
                </Empty>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                <dl className="grid gap-x-6 gap-y-2 border-b pb-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
                  <div className="flex flex-col gap-0.5">
                    <dt className="text-muted-foreground">
                      {m.admin_server_config_hash()}
                    </dt>
                    <dd className="truncate font-mono">{preview.configHash}</dd>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <dt className="text-muted-foreground">
                      {m.admin_server_config_applied_hash()}
                    </dt>
                    <dd className="truncate font-mono">
                      {preview.appliedConfigHash ?? "—"}
                    </dd>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <dt className="text-muted-foreground">
                      {m.admin_server_config_bytes()}
                    </dt>
                    <dd className="tabular-nums">
                      {formatBytes(preview.serializedBytes)}
                    </dd>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge
                      size="sm"
                      variant={preview.inSync ? "success" : "warning"}
                    >
                      {preview.inSync
                        ? m.admin_workloads_sync_synced()
                        : m.admin_workloads_sync_pending()}
                    </Badge>
                    <Badge
                      size="sm"
                      variant={preview.schemaValid ? "success" : "warning"}
                    >
                      {preview.schemaValid
                        ? m.admin_server_config_schema_valid()
                        : m.admin_server_config_schema_invalid()}
                    </Badge>
                  </div>
                </dl>

                {preview.warnings.length > 0 ? (
                  <div className="flex flex-col gap-1 border-b pb-3 text-xs">
                    <span className="font-medium text-warning-foreground">
                      {m.admin_server_config_warnings()}
                    </span>
                    <ul className="list-disc space-y-0.5 ps-4 text-muted-foreground">
                      {preview.warnings.map((warning) => (
                        <li key={warning}>
                          {localizeConfigPreviewWarning(warning)}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                <pre className="text-code-foreground overflow-x-auto rounded-lg border bg-code p-4 font-mono text-xs leading-relaxed">
                  {preview.redactedJson}
                </pre>
              </div>
            )}
          </TabsPanel>
        </Tabs>
      </CardPanel>
    </Card>
  );
}

function RouteComponent(): React.ReactElement {
  const { serverId } = Route.useParams();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();
  const engineFilter: EngineFilter = search.filter ?? "all";
  const previewEngine: PreviewEngine = search.preview ?? "sing-box";
  const [pendingToggleEngine, setPendingToggleEngine] = useState<string | null>(
    null,
  );
  const [pendingSyncKey, setPendingSyncKey] = useState<
    "ssh" | "ansible" | "check" | null
  >(null);

  const updateSearch = (
    patch: Partial<z.infer<typeof workloadsSearchSchema>>,
  ) => {
    void navigate({
      search: (prev) => ({ ...prev, ...patch }),
      replace: true,
      resetScroll: false,
    });
  };

  const summaryQuery = useQuery({
    queryKey: [...HOST_RUNTIME_SUMMARY_QUERY_KEY, serverId],
    queryFn: () => getHostRuntimeSummary({ data: { serverId } }),
    staleTime: 15_000,
  });

  const invalidateAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: [...HOST_RUNTIME_SUMMARY_QUERY_KEY, serverId],
      }),
      queryClient.invalidateQueries({
        queryKey: [...COMPILED_CONFIG_PREVIEW_QUERY_KEY, serverId],
      }),
      queryClient.invalidateQueries({ queryKey: SERVERS_QUERY_KEY }),
    ]);
  };

  const toggleMutation = useMutation({
    mutationFn: (workload: HostWorkloadDTO) =>
      toggleHostWorkload({
        data: {
          serverId,
          engine: workload.engine,
          enabled: !workload.enabled,
          reconciler: workload.reconciler,
        },
      }),
    onMutate: (workload) => {
      setPendingToggleEngine(workload.engine);
    },
    onSettled: () => {
      setPendingToggleEngine(null);
    },
    onSuccess: async () => {
      toastManager.add({
        type: "success",
        title: m.admin_workloads_toast_toggled(),
      });
      await invalidateAll();
    },
  });

  const syncMutation = useMutation({
    mutationFn: (args: { method: "ssh" | "ansible"; checkMode: boolean }) =>
      syncHostGostWorkload({
        data: {
          serverId,
          method: args.method,
          checkMode: args.checkMode,
        },
      }),
    onMutate: (args) => {
      setPendingSyncKey(
        args.checkMode
          ? "check"
          : args.method === "ansible"
            ? "ansible"
            : "ssh",
      );
    },
    onSettled: () => {
      setPendingSyncKey(null);
    },
    onSuccess: async (result) => {
      if (!result.ok) {
        toastManager.add({
          type: "error",
          title: gostOperationErrorLabel(result.reason),
        });
        return;
      }
      toastManager.add({
        type: "success",
        title:
          result.method === "ansible"
            ? m.admin_workloads_toast_job_queued()
            : m.admin_workloads_toast_synced(),
      });
      await invalidateAll();
    },
  });

  const handleToggle = useLockFn(async (workload: HostWorkloadDTO) => {
    await toggleMutation.mutateAsync(workload);
  });

  const handleSync = useLockFn(
    async (method: "ssh" | "ansible", checkMode: boolean) => {
      await syncMutation.mutateAsync({ method, checkMode });
    },
  );

  const summary = summaryQuery.data;
  const visibleWorkloads = (summary?.workloads ?? []).filter((workload) =>
    engineFilter === "all" ? true : workload.tier === engineFilter,
  );

  return (
    <WorkspaceViewport scrollId={`server-${serverId}-workloads`}>
      <PageHeader>
        <div className="min-w-0">
          <PageHeaderTitle>{m.admin_workloads_title()}</PageHeaderTitle>
          <PageHeaderDescription>
            {m.admin_workloads_description()}
          </PageHeaderDescription>
        </div>
        <PageHeaderActions>
          <Button
            size="sm"
            variant="outline"
            loading={summaryQuery.isFetching && !summaryQuery.isPending}
            onClick={() => void summaryQuery.refetch()}
          >
            <RefreshCwIcon />
            {m.admin_workloads_refresh()}
          </Button>
        </PageHeaderActions>
      </PageHeader>

      <PageToolbar>
        <ToggleGroup
          size="sm"
          value={[engineFilter]}
          onValueChange={(value) => {
            const next = value[0];
            if (
              next === "all" ||
              next === "builtin" ||
              next === "extension_slot"
            ) {
              updateSearch({ filter: next === "all" ? undefined : next });
            }
          }}
        >
          <ToggleGroupItem value="all">
            {m.admin_workloads_filter_all()}
          </ToggleGroupItem>
          <ToggleGroupItem value="builtin">
            {m.admin_workloads_filter_active()}
          </ToggleGroupItem>
          <ToggleGroupItem value="extension_slot">
            {m.admin_workloads_filter_extensions()}
          </ToggleGroupItem>
        </ToggleGroup>
      </PageToolbar>

      <PageContent>
        {summaryQuery.isPending ? (
          <TableSkeleton rows={6} columns={6} />
        ) : summaryQuery.isError || !summary ? (
          <div role="alert">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <TriangleAlertIcon aria-hidden />
                </EmptyMedia>
                <EmptyTitle>{m.admin_workloads_error_load()}</EmptyTitle>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void summaryQuery.refetch()}
                >
                  {m.admin_workloads_refresh()}
                </Button>
              </EmptyContent>
            </Empty>
          </div>
        ) : (
          <div
            className="flex flex-col gap-6"
            data-slot="server-workloads-pane"
          >
            <section className="flex flex-col gap-2">
              <Table variant="pane" data-slot="workload-registry-table">
                <TableHeader>
                  <TableRow>
                    <TableHead>{m.admin_workloads_col_engine()}</TableHead>
                    <TableHead className="hidden md:table-cell">
                      {m.admin_workloads_col_tier()}
                    </TableHead>
                    <TableHead className="hidden lg:table-cell">
                      {m.admin_workloads_col_reconciler()}
                    </TableHead>
                    <TableHead>{m.admin_workloads_col_state()}</TableHead>
                    <TableHead className="hidden sm:table-cell">
                      {m.admin_workloads_col_convergence()}
                    </TableHead>
                    <TableHead className="text-end">
                      {m.admin_workloads_col_ports()}
                    </TableHead>
                    <TableHead className="text-end">
                      {m.admin_workloads_col_actions()}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visibleWorkloads.map((workload) => {
                    const display = workloadEngineDisplay(workload.engine);
                    const isBuiltin = workload.tier === "builtin";
                    const canInspect =
                      workload.engine === "sing-box" ||
                      workload.engine === "gost-v3";

                    return (
                      <TableRow
                        key={`${workload.engine}:${workload.instanceKey}`}
                      >
                        <TableCell>
                          <div className="flex min-w-0 flex-col gap-0.5">
                            <span className="font-medium">{display.name}</span>
                            <span className="font-mono text-xs text-muted-foreground">
                              {workload.systemdUnit}
                            </span>
                          </div>
                        </TableCell>
                        <TableCell className="hidden md:table-cell">
                          <Badge
                            size="sm"
                            variant={isBuiltin ? "secondary" : "outline"}
                          >
                            {workloadTierLabel(workload.tier)}
                          </Badge>
                        </TableCell>
                        <TableCell className="hidden text-xs text-muted-foreground lg:table-cell">
                          {workloadReconcilerLabel(workload.reconciler)}
                        </TableCell>
                        <TableCell>
                          <span className="inline-flex items-center gap-1.5 text-xs">
                            <StatusDot
                              tone={runtimeDotTone(workload.runtimeState)}
                              label={workloadRuntimeStateLabel(
                                workload.runtimeState,
                              )}
                            />
                            <span>
                              {workloadRuntimeStateLabel(workload.runtimeState)}
                            </span>
                          </span>
                        </TableCell>
                        <TableCell className="hidden sm:table-cell">
                          <span className="text-xs text-muted-foreground">
                            {workloadReconcileStateLabel(
                              workload.reconcileState,
                              {
                                enabled: workload.enabled,
                                tier: workload.tier,
                              },
                            )}
                          </span>
                        </TableCell>
                        <TableCell className="text-end tabular-nums">
                          {workload.claimedPortCount}
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap items-center justify-end gap-1">
                            {canInspect ? (
                              <Button
                                size="xs"
                                variant="ghost"
                                onClick={() =>
                                  updateSearch({
                                    preview:
                                      workload.engine === "sing-box"
                                        ? undefined
                                        : (workload.engine as PreviewEngine),
                                  })
                                }
                              >
                                {m.admin_workloads_action_inspect_config()}
                              </Button>
                            ) : null}
                            {workload.engine === "sing-box" ? (
                              <Button
                                size="xs"
                                variant="ghost"
                                render={
                                  <Link
                                    to="/admin/servers/$serverId/inbounds"
                                    params={{ serverId }}
                                  />
                                }
                              >
                                {m.admin_workloads_action_manage_inbounds()}
                              </Button>
                            ) : null}
                            {workload.engine === "gost-v3" ? (
                              <>
                                <Button
                                  size="xs"
                                  variant="outline"
                                  loading={pendingSyncKey === "ssh"}
                                  disabled={
                                    pendingSyncKey !== null &&
                                    pendingSyncKey !== "ssh"
                                  }
                                  onClick={() => void handleSync("ssh", false)}
                                >
                                  {m.admin_workloads_action_sync_ssh()}
                                </Button>
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  loading={pendingSyncKey === "ansible"}
                                  disabled={
                                    pendingSyncKey !== null &&
                                    pendingSyncKey !== "ansible"
                                  }
                                  onClick={() =>
                                    void handleSync("ansible", false)
                                  }
                                >
                                  {m.admin_workloads_action_sync_ansible()}
                                </Button>
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  loading={pendingSyncKey === "check"}
                                  disabled={
                                    pendingSyncKey !== null &&
                                    pendingSyncKey !== "check"
                                  }
                                  onClick={() =>
                                    void handleSync("ansible", true)
                                  }
                                >
                                  {m.admin_workloads_action_dry_run()}
                                </Button>
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  render={
                                    <Link to="/admin/networking/tunnels" />
                                  }
                                >
                                  {m.admin_workloads_action_manage_tunnels()}
                                </Button>
                              </>
                            ) : null}
                            {isBuiltin ? (
                              <Button
                                size="xs"
                                variant="ghost"
                                loading={
                                  pendingToggleEngine === workload.engine
                                }
                                onClick={() => void handleToggle(workload)}
                              >
                                {workload.enabled
                                  ? m.admin_workloads_action_disable()
                                  : m.admin_workloads_action_enable()}
                              </Button>
                            ) : null}
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </section>

            <ConfigInspectorPanel
              serverId={serverId}
              engine={previewEngine}
              onEngineChange={(next) =>
                updateSearch({
                  preview: next === "sing-box" ? undefined : next,
                })
              }
            />

            <section
              className="flex flex-col gap-2"
              data-slot="host-port-allocations-section"
            >
              <SectionHeader>
                <div className="min-w-0">
                  <SectionTitle>{m.admin_workloads_ports_title()}</SectionTitle>
                  <p className="text-xs text-muted-foreground">
                    {m.admin_workloads_ports_description()}
                  </p>
                </div>
                <SectionActions>
                  <Button
                    size="xs"
                    variant="outline"
                    render={
                      <Link
                        to="/admin/servers/$serverId/firewall"
                        params={{ serverId }}
                      />
                    }
                  >
                    <ShieldIcon />
                    {m.admin_workloads_ports_open_firewall()}
                  </Button>
                </SectionActions>
              </SectionHeader>

              {summary.portAllocations.length === 0 ? (
                <Empty>
                  <EmptyHeader>
                    <EmptyDescription>
                      {m.admin_workloads_ports_empty()}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <Table variant="pane" data-slot="host-port-allocations-table">
                  <TableHeader>
                    <TableRow>
                      <TableHead>
                        {m.admin_workloads_ports_col_port()}
                      </TableHead>
                      <TableHead>
                        {m.admin_workloads_ports_col_protocol()}
                      </TableHead>
                      <TableHead className="hidden md:table-cell">
                        {m.admin_workloads_ports_col_engine()}
                      </TableHead>
                      <TableHead>
                        {m.admin_workloads_ports_col_source()}
                      </TableHead>
                      <TableHead>
                        {m.admin_workloads_ports_col_owner()}
                      </TableHead>
                      <TableHead className="hidden lg:table-cell">
                        {m.admin_workloads_ports_col_detail()}
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {summary.portAllocations.map((entry) => (
                      <TableRow
                        key={`${entry.source}:${entry.ownerId}:${entry.port}:${entry.protocol}`}
                      >
                        <TableCell className="font-mono text-xs tabular-nums">
                          {entry.port}
                        </TableCell>
                        <TableCell className="font-mono text-xs">
                          {entry.protocol}
                        </TableCell>
                        <TableCell className="hidden text-xs md:table-cell">
                          {workloadEngineDisplay(entry.engine).name}
                        </TableCell>
                        <TableCell className="text-xs">
                          {portAllocationSourceLabel(entry.source)}
                        </TableCell>
                        <TableCell className="font-medium">
                          {entry.ownerName}
                        </TableCell>
                        <TableCell className="hidden font-mono text-xs text-muted-foreground lg:table-cell">
                          {entry.detail ?? "—"}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </section>
          </div>
        )}
      </PageContent>
    </WorkspaceViewport>
  );
}
