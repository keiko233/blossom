import type { GostTunnelDTO } from "@blossom/contracts/gost";
import { GOST_TUNNEL_MODES } from "@blossom/domain/gost-tunnel";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  CheckIcon,
  CopyIcon,
  PlusIcon,
  RefreshCwIcon,
  RouteIcon,
  TriangleAlertIcon,
} from "lucide-react";
import type React from "react";
import { useEffect, useState } from "react";

import {
  PageContent,
  PageHeader,
  PageHeaderActions,
  PageHeaderDescription,
  PageHeaderTitle,
  PageToolbar,
} from "@/components/app-shell/page-header";
import { FormSkeleton, TableSkeleton } from "@/components/app-shell/skeletons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Confirm } from "@/components/ui/confirm";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "@/components/ui/sheet";
import { StatusDot } from "@/components/ui/status-dot";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { toastManager } from "@/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip";
import { useLockFn } from "@/hooks/use-lock-fn";
import { useMediaQuery } from "@/hooks/use-media-query";
import {
  filterTunnels,
  searchToTunnelFilter,
  TUNNEL_STATUS_FILTERS,
  tunnelLifecycleStatus,
  tunnelSearchSchema,
  type TunnelModeFilter,
  type TunnelSearch,
  type TunnelStatusFilter,
} from "@/lib/tunnel-search";
import {
  gostOperationErrorLabel,
  gostTunnelModeLabel,
} from "@/lib/workload-display";
import { m } from "@/paraglide/messages";
import {
  deleteGostTunnel,
  deployGostTunnel,
  GOST_TUNNELS_QUERY_KEY,
  listGostTunnels,
} from "@/query/gost-tunnels";
import {
  COMPILED_CONFIG_PREVIEW_QUERY_KEY,
  HOST_RUNTIME_SUMMARY_QUERY_KEY,
  previewHostWorkloadConfig,
} from "@/query/host-workloads";
import { listServers, SERVERS_QUERY_KEY } from "@/query/servers";

import { GostTunnelDialog } from "./_modules/gost-tunnel-dialog";
import { GostTunnelInspector } from "./_modules/gost-tunnel-inspector";

export const Route = createFileRoute("/(admin)/admin/networking/tunnels")({
  validateSearch: tunnelSearchSchema,
  staticData: {
    crumb: () => m.admin_nav_tunnels(),
  },
  component: RouteComponent,
});

function statusFilterLabel(status: TunnelStatusFilter): string {
  switch (status) {
    case "converged":
      return m.admin_tunnels_status_converged();
    case "pending":
      return m.admin_tunnels_status_pending();
    case "disabled":
      return m.admin_tunnels_status_disabled();
    default:
      return m.admin_tunnels_filter_status_all();
  }
}

function GostConfigPreviewDialog({
  tunnel,
  serverNamesById,
  onClose,
}: {
  tunnel: GostTunnelDTO | null;
  serverNamesById: ReadonlyMap<string, string>;
  onClose: () => void;
}): React.ReactElement {
  const [selectedHostId, setSelectedHostId] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (tunnel) {
      setSelectedHostId(
        tunnel.entryServerId || tunnel.affectedServerIds[0] || "",
      );
      setCopied(false);
    }
  }, [tunnel?.id]);

  const previewQuery = useQuery({
    queryKey: [...COMPILED_CONFIG_PREVIEW_QUERY_KEY, selectedHostId, "gost-v3"],
    queryFn: () =>
      previewHostWorkloadConfig({
        data: { serverId: selectedHostId, engine: "gost-v3" },
      }),
    enabled: Boolean(tunnel && selectedHostId),
  });

  const handleCopy = async () => {
    if (!previewQuery.data) return;
    try {
      await navigator.clipboard.writeText(previewQuery.data.redactedJson);
      setCopied(true);
      toastManager.add({
        type: "success",
        title: m.admin_server_config_copied(),
      });
    } catch {
      // Clipboard may be unavailable.
    }
  };

  return (
    <Dialog open={Boolean(tunnel)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{m.admin_server_config_tab_gost()}</DialogTitle>
          <DialogDescription>
            {m.admin_server_config_description()}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-3">
          {tunnel ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1">
                {tunnel.affectedServerIds.map((serverId) => (
                  <Button
                    key={serverId}
                    size="xs"
                    variant={
                      selectedHostId === serverId ? "secondary" : "ghost"
                    }
                    onClick={() => {
                      setSelectedHostId(serverId);
                      setCopied(false);
                    }}
                  >
                    {serverNamesById.get(serverId) ?? serverId}
                  </Button>
                ))}
              </div>
              <Button
                size="xs"
                variant="outline"
                disabled={!previewQuery.data}
                onClick={() => void handleCopy()}
              >
                {copied ? <CheckIcon /> : <CopyIcon />}
                {m.admin_server_config_copy()}
              </Button>
            </div>
          ) : null}

          {previewQuery.isPending ? (
            <FormSkeleton fields={3} />
          ) : previewQuery.isError ? (
            <div role="alert">
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <TriangleAlertIcon aria-hidden />
                  </EmptyMedia>
                  <EmptyTitle>{m.admin_server_config_error_load()}</EmptyTitle>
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
          ) : previewQuery.data ? (
            <pre className="text-code-foreground overflow-x-auto rounded-lg border bg-code p-4 font-mono text-xs leading-relaxed">
              {previewQuery.data.redactedJson}
            </pre>
          ) : null}
        </DialogPanel>
      </DialogContent>
    </Dialog>
  );
}

function RouteComponent(): React.ReactElement {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();
  const isXlUp = useMediaQuery("xl");
  const filter = searchToTunnelFilter(search);

  const [queryInput, setQueryInput] = useState(filter.q);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingTunnel, setEditingTunnel] = useState<GostTunnelDTO | null>(
    null,
  );
  const [previewTunnel, setPreviewTunnel] = useState<GostTunnelDTO | null>(
    null,
  );

  useEffect(() => {
    if (queryInput.trim() !== filter.q) {
      setQueryInput(filter.q);
    }
  }, [filter.q]);

  const updateSearch = (patch: Partial<TunnelSearch>, replace = true) => {
    void navigate({
      search: (prev) => ({ ...prev, ...patch }),
      replace,
      resetScroll: false,
    });
  };

  const tunnelsQuery = useQuery({
    queryKey: GOST_TUNNELS_QUERY_KEY,
    queryFn: () => listGostTunnels(),
  });
  const serversQuery = useQuery({
    queryKey: SERVERS_QUERY_KEY,
    queryFn: () => listServers(),
  });

  const tunnels = tunnelsQuery.data ?? [];
  const servers = serversQuery.data ?? [];
  const serverNamesById = new Map(servers.map((s) => [s.id, s.name]));
  const visible = filterTunnels(tunnels, filter);
  const selectedTunnel = filter.selected
    ? (tunnels.find((t) => t.id === filter.selected) ?? null)
    : null;

  const invalidateAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: GOST_TUNNELS_QUERY_KEY }),
      queryClient.invalidateQueries({
        queryKey: HOST_RUNTIME_SUMMARY_QUERY_KEY,
      }),
      queryClient.invalidateQueries({
        queryKey: COMPILED_CONFIG_PREVIEW_QUERY_KEY,
      }),
    ]);
  };

  const deployMutation = useMutation({
    mutationFn: (args: {
      tunnelId: string;
      method: "ssh" | "ansible";
      checkMode: boolean;
    }) => deployGostTunnel({ data: args }),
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
            ? m.admin_tunnels_toast_deployed_ansible({
                count: String(result.hostCount),
              })
            : m.admin_tunnels_toast_deployed_ssh({
                count: String(result.hostCount),
              }),
      });
      await invalidateAll();
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteGostTunnel({ data: { id } }),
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
        title: m.admin_tunnels_toast_deleted(),
      });
      updateSearch({ selected: undefined });
      await invalidateAll();
    },
  });

  const handleDeploy = useLockFn(
    async (
      tunnel: GostTunnelDTO,
      method: "ssh" | "ansible",
      checkMode: boolean,
    ) => {
      await deployMutation.mutateAsync({
        tunnelId: tunnel.id,
        method,
        checkMode,
      });
    },
  );

  const handleDelete = useLockFn(async (tunnel: GostTunnelDTO) => {
    const confirmed = await Confirm.call({
      title: m.admin_tunnels_delete_title(),
      description: m.admin_tunnels_delete_description(),
      confirmLabel: m.admin_tunnels_action_delete(),
      cancelLabel: m.admin_tunnels_form_cancel(),
      destructive: true,
    });
    if (!confirmed) return;
    await deleteMutation.mutateAsync(tunnel.id);
  });

  const openCreate = () => {
    setEditingTunnel(null);
    setDialogOpen(true);
  };

  const openEdit = (tunnel: GostTunnelDTO) => {
    setEditingTunnel(tunnel);
    setDialogOpen(true);
  };

  const inspector = selectedTunnel ? (
    <GostTunnelInspector
      tunnel={selectedTunnel}
      serverNamesById={serverNamesById}
      deployPending={deployMutation.isPending}
      onClose={() => updateSearch({ selected: undefined })}
      onEdit={openEdit}
      onDelete={(t) => void handleDelete(t)}
      onDeploy={(t, method, checkMode) =>
        void handleDeploy(t, method, checkMode)
      }
      onPreview={(t) => setPreviewTunnel(t)}
    />
  ) : null;

  return (
    <>
      <PageHeader>
        <div className="min-w-0">
          <PageHeaderTitle>{m.admin_tunnels_title()}</PageHeaderTitle>
          <PageHeaderDescription>
            {m.admin_tunnels_description()}
          </PageHeaderDescription>
        </div>
        <PageHeaderActions>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={m.admin_workloads_refresh()}
                  loading={tunnelsQuery.isFetching && !tunnelsQuery.isPending}
                  onClick={() => void tunnelsQuery.refetch()}
                >
                  <RefreshCwIcon />
                </Button>
              }
            />
            <TooltipPopup>{m.admin_workloads_refresh()}</TooltipPopup>
          </Tooltip>
          <Button size="sm" onClick={openCreate}>
            <PlusIcon />
            {m.admin_tunnels_add()}
          </Button>
        </PageHeaderActions>
      </PageHeader>

      <PageToolbar>
        <Input
          type="search"
          size="sm"
          className="w-56"
          aria-label={m.admin_tunnels_search_placeholder()}
          placeholder={m.admin_tunnels_search_placeholder()}
          value={queryInput}
          onValueChange={(value) => {
            setQueryInput(value);
            updateSearch({ q: value.trim() ? value : undefined });
          }}
        />
        <Select
          items={[
            { label: m.admin_tunnels_filter_host_all(), value: "" },
            ...servers.map((server) => ({
              label: server.name,
              value: server.id,
            })),
          ]}
          value={filter.host}
          onValueChange={(value) =>
            updateSearch({ host: value ? value : undefined })
          }
        >
          <SelectTrigger size="sm" className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="">
              {m.admin_tunnels_filter_host_all()}
            </SelectItem>
            {servers.map((server) => (
              <SelectItem key={server.id} value={server.id}>
                {server.name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Select
          items={[
            { label: m.admin_tunnels_filter_mode_all(), value: "all" },
            ...GOST_TUNNEL_MODES.map((value) => ({
              label: gostTunnelModeLabel(value),
              value,
            })),
          ]}
          value={filter.mode}
          onValueChange={(value: TunnelModeFilter | null) =>
            updateSearch({
              mode: !value || value === "all" ? undefined : value,
            })
          }
        >
          <SelectTrigger size="sm" className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="all">
              {m.admin_tunnels_filter_mode_all()}
            </SelectItem>
            {GOST_TUNNEL_MODES.map((value) => (
              <SelectItem key={value} value={value}>
                {gostTunnelModeLabel(value)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Select
          items={TUNNEL_STATUS_FILTERS.map((value) => ({
            label: statusFilterLabel(value),
            value,
          }))}
          value={filter.status}
          onValueChange={(value: TunnelStatusFilter | null) =>
            updateSearch({
              status: !value || value === "all" ? undefined : value,
            })
          }
        >
          <SelectTrigger size="sm" className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {TUNNEL_STATUS_FILTERS.map((value) => (
              <SelectItem key={value} value={value}>
                {statusFilterLabel(value)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </PageToolbar>

      <PageContent width="flush">
        {tunnelsQuery.isPending ? (
          <TableSkeleton rows={6} columns={6} />
        ) : tunnelsQuery.isError ? (
          <div className="p-6">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <TriangleAlertIcon aria-hidden />
                </EmptyMedia>
                <EmptyTitle>{m.admin_ui_load_error()}</EmptyTitle>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void tunnelsQuery.refetch()}
                >
                  {m.admin_networking_action_retry()}
                </Button>
              </EmptyContent>
            </Empty>
          </div>
        ) : visible.length === 0 ? (
          <div className="p-6">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <RouteIcon aria-hidden />
                </EmptyMedia>
                <EmptyTitle>{m.admin_tunnels_empty_title()}</EmptyTitle>
                <EmptyDescription>
                  {m.admin_tunnels_empty_description()}
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button size="sm" onClick={openCreate}>
                  <PlusIcon />
                  {m.admin_tunnels_add()}
                </Button>
              </EmptyContent>
            </Empty>
          </div>
        ) : (
          <div
            data-slot="gost-tunnels-layout"
            className={
              selectedTunnel && isXlUp
                ? "grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_22rem]"
                : "flex min-h-0 flex-1 flex-col"
            }
          >
            <div className="min-w-0">
              <Table variant="pane" data-slot="gost-tunnels-table">
                <TableHeader>
                  <TableRow>
                    <TableHead>{m.admin_tunnels_col_name()}</TableHead>
                    <TableHead>{m.admin_tunnels_col_entry()}</TableHead>
                    <TableHead className="hidden md:table-cell">
                      {m.admin_tunnels_col_chain()}
                    </TableHead>
                    <TableHead className="hidden lg:table-cell">
                      {m.admin_tunnels_col_target()}
                    </TableHead>
                    <TableHead className="hidden xl:table-cell">
                      {m.admin_tunnels_col_subscription()}
                    </TableHead>
                    <TableHead>{m.admin_tunnels_col_status()}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visible.map((tunnel) => {
                    const selected = tunnel.id === selectedTunnel?.id;
                    const lifecycle = tunnelLifecycleStatus(tunnel);
                    const statusTone =
                      lifecycle === "converged"
                        ? "success"
                        : lifecycle === "pending"
                          ? "warning"
                          : "muted";
                    const statusLabel =
                      lifecycle === "converged"
                        ? m.admin_tunnels_status_converged()
                        : lifecycle === "pending"
                          ? m.admin_tunnels_status_pending()
                          : m.admin_tunnels_status_disabled();
                    const firstDialer =
                      tunnel.hops[0]?.endpoints[0]?.dialerType;
                    const chainLabel =
                      tunnel.hops.length === 0
                        ? m.admin_tunnels_direct_forward()
                        : `${m.admin_tunnels_hops_count({ count: String(tunnel.hops.length) })}${firstDialer ? ` · ${firstDialer}` : ""}`;
                    const targetLabel = tunnel.targetNodeId
                      ? `${tunnel.targetNodeName ?? tunnel.targetNodeId}`
                      : tunnel.targetAddress && tunnel.targetPort
                        ? `${tunnel.targetAddress}:${tunnel.targetPort}`
                        : "—";

                    return (
                      <TableRow
                        key={tunnel.id}
                        data-state={selected ? "selected" : undefined}
                        tabIndex={0}
                        className="cursor-pointer outline-none focus-visible:ring-[3px] focus-visible:ring-ring/24"
                        onClick={() => updateSearch({ selected: tunnel.id })}
                        onKeyDown={(e) => {
                          if (
                            (e.key === "Enter" || e.key === " ") &&
                            e.target === e.currentTarget
                          ) {
                            e.preventDefault();
                            updateSearch({ selected: tunnel.id });
                          }
                        }}
                      >
                        <TableCell>
                          <div className="flex min-w-0 flex-col gap-0.5">
                            <span className="truncate font-medium">
                              {tunnel.name}
                            </span>
                            <span className="text-xs text-muted-foreground">
                              {gostTunnelModeLabel(tunnel.mode)}
                            </span>
                          </div>
                        </TableCell>
                        <TableCell className="font-mono text-xs tabular-nums">
                          {tunnel.entryServerName}:{tunnel.listenPort}
                        </TableCell>
                        <TableCell className="hidden text-xs text-muted-foreground md:table-cell">
                          {chainLabel}
                        </TableCell>
                        <TableCell className="hidden truncate font-mono text-xs lg:table-cell">
                          {targetLabel}
                        </TableCell>
                        <TableCell className="hidden xl:table-cell">
                          <Badge
                            size="sm"
                            variant={
                              tunnel.exposeInSubscription ? "info" : "outline"
                            }
                          >
                            {tunnel.exposeInSubscription
                              ? m.admin_tunnels_sub_exposed()
                              : m.admin_tunnels_sub_internal()}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <span className="inline-flex items-center gap-1.5 text-xs">
                            <StatusDot tone={statusTone} label={statusLabel} />
                            <span>{statusLabel}</span>
                          </span>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>

            {selectedTunnel && isXlUp ? (
              <aside
                data-slot="gost-tunnels-inspector-rail"
                className="border-s p-4"
              >
                {inspector}
              </aside>
            ) : null}
          </div>
        )}
      </PageContent>

      {!isXlUp ? (
        <Sheet
          open={Boolean(selectedTunnel)}
          onOpenChange={(open) => {
            if (!open) updateSearch({ selected: undefined });
          }}
        >
          <SheetPopup side="right" className="w-[22rem] max-w-full">
            <SheetHeader>
              <SheetTitle>{m.admin_tunnels_inspector_title()}</SheetTitle>
              <SheetDescription>{selectedTunnel?.name ?? ""}</SheetDescription>
            </SheetHeader>
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              {inspector}
            </div>
          </SheetPopup>
        </Sheet>
      ) : null}

      <GostTunnelDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        tunnel={editingTunnel}
      />

      <GostConfigPreviewDialog
        tunnel={previewTunnel}
        serverNamesById={serverNamesById}
        onClose={() => setPreviewTunnel(null)}
      />
    </>
  );
}
