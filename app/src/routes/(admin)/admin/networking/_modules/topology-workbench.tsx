import type { GostTunnelDTO } from "@blossom/contracts/gost";
import { useQuery } from "@tanstack/react-query";
import { ClientOnly, Link } from "@tanstack/react-router";
import type { Edge } from "@xyflow/react";
import { PlusIcon, ServerOffIcon } from "lucide-react";
import type React from "react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";

import {
  WorkbenchBody,
  WorkbenchCanvas,
  WorkbenchRail,
  WorkbenchStatusBar,
} from "@/components/app-shell/workspace";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusDot } from "@/components/ui/status-dot";
import { useMediaQuery } from "@/hooks/use-media-query";
import {
  buildTopologyGraph,
  buildTopologyList,
  matchedServerIds,
  visibleSelection,
  type TopologyInput,
  type TopologySelection,
} from "@/lib/networking-topology";
import { layoutLayered } from "@/lib/networking-topology-layout";
import {
  clearTopologyPositions,
  effectiveTopologyPositions,
  readRailState,
  readTopologyPositions,
  writeRailState,
  writeTopologyPositions,
  type TopologyPosition,
  type TopologyPositions,
  type TopologyRailState,
  type TopologyStorage,
} from "@/lib/topology-positions";
import { cn } from "@/lib/utils";
import { m } from "@/paraglide/messages";
import { GOST_TUNNELS_QUERY_KEY, listGostTunnels } from "@/query/gost-tunnels";
import type { NetworkingWorkspaceData } from "@/query/networking-read";
import {
  listPortForwards,
  PORT_FORWARDS_QUERY_KEY,
} from "@/query/port-forwards";

import type { TopologyGraphApi } from "./topology-graph";
import { TopologyList, type TopologyOverlayRow } from "./topology-list";
import { TopologyRailContent, type TopologyRailTab } from "./topology-rail";
import {
  TopologyToolbar,
  useTopologyShortcuts,
  type TopologyLayer,
  type TopologyView,
} from "./topology-toolbar";

const TopologyGraphCanvas = lazy(() => import("./topology-graph"));

/** In-pane placeholder while the lazy canvas chunk loads; not a full viewport. */
function TopologyCanvasSkeleton(): React.ReactElement {
  return (
    <div
      aria-busy="true"
      className="flex h-full w-full items-center justify-center"
      data-slot="topology-canvas-skeleton"
      role="status"
    >
      <span className="sr-only">{m.admin_ui_loading()}</span>
      <Skeleton className="h-16 w-56 rounded-lg" />
      <Skeleton className="ms-6 h-16 w-56 rounded-lg" />
      <Skeleton className="ms-6 h-16 w-56 rounded-lg" />
    </div>
  );
}

function browserStorage(): TopologyStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function toTopologyInput(data: NetworkingWorkspaceData): TopologyInput {
  return {
    servers: data.servers.map((row) => ({
      id: row.id,
      name: row.name,
      enabled: row.enabled,
    })),
    peerInbounds: data.peerInbounds.map((row) => ({
      id: row.id,
      serverId: row.serverId,
      name: row.name,
      protocol: row.protocol,
    })),
    links: data.links.map((row) => ({
      id: row.id,
      sourceServerId: row.sourceServerId,
      destinationInboundId: row.destinationInboundId,
      phase: row.phase,
      health: row.health,
    })),
  };
}

interface StatusCounts {
  servers: number;
  links: number;
  degraded: number;
  pending: number;
}

function countLinkStates(
  links: readonly { phase: string; health: string }[],
): Pick<StatusCounts, "degraded" | "pending"> {
  let degraded = 0;
  let pending = 0;
  for (const link of links) {
    if (
      link.health === "degraded" ||
      link.phase === "failed" ||
      link.phase === "stalled"
    ) {
      degraded += 1;
    }
    if (link.phase === "pending" || link.phase === "applying") {
      pending += 1;
    }
  }
  return { degraded, pending };
}

export interface TopologyWorkbenchProps {
  data: NetworkingWorkspaceData;
}

/**
 * Full-bleed topology workbench: toolbar, canvas or list, docked rail and
 * status bar. Owns view state, search, selection and the per-viewer
 * position/rail preferences. The React Flow canvas is a lazy client-only
 * chunk, so the route never ships or server-renders it.
 */
function buildGostOverlayEdges(
  tunnels: readonly GostTunnelDTO[],
  serverIds: ReadonlySet<string>,
): Edge[] {
  const edges: Edge[] = [];
  for (const tunnel of tunnels) {
    if (!tunnel.enabled) continue;
    let prevServerIds: string[] = serverIds.has(tunnel.entryServerId)
      ? [tunnel.entryServerId]
      : [];
    for (const hop of tunnel.hops) {
      const nextServerIds = new Set<string>();
      for (const ep of hop.endpoints) {
        if (!ep.serverId || !serverIds.has(ep.serverId)) continue;
        nextServerIds.add(ep.serverId);
        for (const prevServerId of prevServerIds) {
          if (prevServerId === ep.serverId) continue;
          edges.push({
            id: `gost:${tunnel.id}:${hop.id}:${prevServerId}:${ep.id}`,
            source: prevServerId,
            target: ep.serverId,
            label: `${tunnel.name} (${ep.dialerType})`,
            markerEnd: "blossom-arrow-gost",
            style: {
              stroke: "var(--topology-edge-gost)",
              strokeDasharray: "6 3",
              strokeWidth: 2,
            },
            labelStyle: { fill: "var(--card-foreground)", fontSize: 11 },
            labelBgStyle: { fill: "var(--card)" },
          });
        }
      }
      if (nextServerIds.size > 0) {
        prevServerIds = [...nextServerIds];
      }
    }
    if (tunnel.targetNodeServerId && serverIds.has(tunnel.targetNodeServerId)) {
      for (const prevServerId of prevServerIds) {
        if (prevServerId === tunnel.targetNodeServerId) continue;
        edges.push({
          id: `gost:${tunnel.id}:exit:${prevServerId}`,
          source: prevServerId,
          target: tunnel.targetNodeServerId,
          label: tunnel.name,
          markerEnd: "blossom-arrow-gost",
          style: {
            stroke: "var(--topology-edge-gost)",
            strokeDasharray: "6 3",
            strokeWidth: 2,
          },
          labelStyle: { fill: "var(--card-foreground)", fontSize: 11 },
          labelBgStyle: { fill: "var(--card)" },
        });
      }
    }
  }
  return edges;
}

export function TopologyWorkbench({
  data,
}: TopologyWorkbenchProps): React.ReactElement {
  const containerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const graphApiRef = useRef<TopologyGraphApi | null>(null);
  const storageRef = useRef<TopologyStorage | null>(browserStorage());
  const isNarrow = useMediaQuery("max-lg");
  const isCompact = useMediaQuery("max-md");

  const [query, setQuery] = useState("");
  const [viewState, setViewState] = useState<TopologyView | null>(null);
  const [layers, setLayers] = useState<TopologyLayer[]>([
    "peers",
    "forwards",
    "gost",
  ]);
  const [selection, setSelection] = useState<TopologySelection | null>(null);
  const [railTab, setRailTab] = useState<TopologyRailTab>("inspector");
  const [railState, setRailState] = useState<TopologyRailState>("open");
  const [sheetOpen, setSheetOpen] = useState(false);
  const [layoutEpoch, setLayoutEpoch] = useState(0);
  const [persisted, setPersisted] = useState<TopologyPositions>({});
  const persistedRef = useRef<TopologyPositions>({});
  const serverIds = data.servers.map((row) => row.id).join("\u0000");

  const gostTunnelsQuery = useQuery({
    queryKey: GOST_TUNNELS_QUERY_KEY,
    queryFn: () => listGostTunnels(),
    staleTime: 30_000,
  });
  const portForwardsQuery = useQuery({
    queryKey: PORT_FORWARDS_QUERY_KEY,
    queryFn: () => listPortForwards(),
    staleTime: 30_000,
  });

  // Preferences live in `localStorage`, so read them after hydration only:
  // reading during the first render would mismatch the server markup.
  useEffect(() => {
    const storage = storageRef.current;
    if (!storage) return;
    setRailState(readRailState(storage));
    const stored = readTopologyPositions(
      storage,
      data.servers.map((row) => row.id),
    );
    persistedRef.current = stored;
    setPersisted(stored);
    // Only re-read when the set of servers changes, not on every refetch.
  }, [serverIds]);

  const showPeers = layers.includes("peers");
  const showForwards = layers.includes("forwards");
  const showGost = layers.includes("gost");

  const baseInput = toTopologyInput(data);
  const input: TopologyInput = showPeers
    ? baseInput
    : { ...baseInput, links: [] };
  const fullList = buildTopologyList(input);
  const list = query.trim() ? buildTopologyList(input, query) : fullList;
  const matched = matchedServerIds(fullList, query);
  const runtime = new Map(
    data.servers.map((row) => [
      row.id,
      { runtimeState: row.runtimeState, configState: row.configState },
    ]),
  );
  const graph = buildTopologyGraph(
    input,
    fullList,
    selection,
    matched,
    runtime,
  );
  const serverIdSet = new Set(data.servers.map((row) => row.id));
  const serverNameById = new Map(data.servers.map((row) => [row.id, row.name]));
  const nodeById = new Map(data.nodes.map((row) => [row.id, row]));
  const gostTunnels = gostTunnelsQuery.data ?? [];
  const portForwards = portForwardsQuery.data ?? [];

  const overlayEdges: Edge[] = [
    ...(showGost ? buildGostOverlayEdges(gostTunnels, serverIdSet) : []),
    ...(showForwards
      ? portForwards.flatMap((fw): Edge[] => {
          if (!fw.enabled || !fw.targetNodeId) return [];
          const targetNode = nodeById.get(fw.targetNodeId);
          if (
            !targetNode ||
            !serverIdSet.has(targetNode.serverId) ||
            targetNode.serverId === fw.serverId
          ) {
            return [];
          }
          return [
            {
              id: `forward:${fw.id}`,
              source: fw.serverId,
              target: targetNode.serverId,
              label: `${fw.name} (:${fw.listenPort})`,
              markerEnd: "blossom-arrow-forward",
              style: {
                stroke: "var(--topology-edge-forward)",
                strokeDasharray: "3 3",
                strokeWidth: 1.5,
              },
              labelStyle: { fill: "var(--card-foreground)", fontSize: 11 },
              labelBgStyle: { fill: "var(--card)" },
            },
          ];
        })
      : []),
  ];

  const normalizedQuery = query.trim().toLowerCase();
  const overlayRows: TopologyOverlayRow[] = [
    ...(showGost
      ? gostTunnels
          .filter((tunnel) => {
            if (!normalizedQuery) return true;
            const haystacks = [
              tunnel.name,
              tunnel.entryServerName,
              tunnel.targetNodeServerName,
              tunnel.targetNodeName,
              tunnel.targetAddress,
              tunnel.network,
              tunnel.handlerType,
              tunnel.listenerType,
              ...tunnel.hops.flatMap((hop) =>
                hop.endpoints.flatMap((ep) => [
                  ep.name,
                  ep.serverName,
                  ep.connectorType,
                  ep.dialerType,
                ]),
              ),
            ];
            return haystacks.some((value) =>
              value?.toLowerCase().includes(normalizedQuery),
            );
          })
          .map((tunnel): TopologyOverlayRow => ({
            id: tunnel.id,
            layer: "gost",
            sourceLabel: `${tunnel.entryServerName}:${tunnel.listenPort}`,
            targetLabel: tunnel.targetNodeServerName
              ? `${tunnel.targetNodeServerName} · ${tunnel.targetNodeName ?? ""}`
              : tunnel.targetAddress && tunnel.targetPort
                ? `${tunnel.targetAddress}:${tunnel.targetPort}`
                : "—",
            detail: tunnel.name,
            statusLabel: !tunnel.enabled
              ? m.admin_tunnels_status_disabled()
              : tunnel.converged
                ? m.admin_tunnels_status_converged()
                : m.admin_tunnels_status_pending(),
          }))
      : []),
    ...(showForwards
      ? portForwards
          .filter((fw) => {
            if (!normalizedQuery) return true;
            const targetNode = fw.targetNodeId
              ? nodeById.get(fw.targetNodeId)
              : undefined;
            const haystacks = [
              fw.name,
              fw.network,
              fw.runtimeTag,
              serverNameById.get(fw.serverId),
              targetNode ? serverNameById.get(targetNode.serverId) : undefined,
              targetNode?.name,
              fw.targetAddress,
            ];
            return haystacks.some((value) =>
              value?.toLowerCase().includes(normalizedQuery),
            );
          })
          .map((fw): TopologyOverlayRow => {
            const targetNode = fw.targetNodeId
              ? nodeById.get(fw.targetNodeId)
              : undefined;
            return {
              id: fw.id,
              layer: "forwards",
              sourceLabel: `${serverNameById.get(fw.serverId) ?? fw.serverId}:${fw.listenPort}`,
              targetLabel: targetNode
                ? `${serverNameById.get(targetNode.serverId) ?? targetNode.serverId} · ${targetNode.name}`
                : fw.targetAddress && fw.targetPort
                  ? `${fw.targetAddress}:${fw.targetPort}`
                  : "—",
              detail: `${fw.name} · ${fw.network}`,
              statusLabel: fw.enabled
                ? m.admin_networking_topology_enabled()
                : m.admin_networking_topology_server_disabled(),
            };
          })
      : []),
  ];
  const layout = layoutLayered(
    graph.nodes.map((node) => ({ id: node.id, name: node.data.name })),
    graph.edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
    })),
  );
  const positions = effectiveTopologyPositions(layout.positions, persisted);
  const counts: StatusCounts = {
    servers: data.servers.length,
    links: data.links.length,
    ...countLinkStates(data.links),
  };
  const railOpen = railState === "open";
  const showDockedRail = railOpen && !isNarrow;
  const isEmpty = data.servers.length === 0;
  // Narrow screens start in the accessible list; an explicit toggle wins.
  const view: TopologyView = viewState ?? (isCompact ? "list" : "graph");

  const select = (next: TopologySelection | null) => {
    setSelection(next);
    if (!next) return;
    setRailTab("inspector");
    if (isNarrow) setSheetOpen(true);
    else setRailState("open");
  };

  const setView = (next: TopologyView) => {
    setViewState(next);
    if (next === "graph") graphApiRef.current?.fitViewSoon();
  };

  const fit = () => {
    if (view === "graph") graphApiRef.current?.fitView();
  };

  const autoLayout = () => {
    if (storageRef.current) clearTopologyPositions(storageRef.current);
    persistedRef.current = {};
    setPersisted({});
    setLayoutEpoch((epoch) => epoch + 1);
    setViewState("graph");
    graphApiRef.current?.fitViewSoon();
  };

  const toggleRail = () => {
    if (isNarrow) {
      setSheetOpen((open) => !open);
      return;
    }
    setRailState((current) => {
      const next: TopologyRailState = current === "open" ? "closed" : "open";
      if (storageRef.current) writeRailState(storageRef.current, next);
      return next;
    });
  };

  useTopologyShortcuts({
    containerRef,
    searchRef,
    onKey: (key) => {
      if (key === "search") searchRef.current?.focus();
      else if (key === "fit") fit();
      else if (key === "rail") toggleRail();
      else if (key === "clear") {
        setSelection(null);
        searchRef.current?.blur();
      }
    },
  });

  const handlePositionsChange = (
    changes: readonly { id: string; position: TopologyPosition }[],
  ) => {
    const next: Record<string, TopologyPosition> = { ...persistedRef.current };
    for (const change of changes) next[change.id] = change.position;
    persistedRef.current = next;
    setPersisted(next);
    if (storageRef.current) writeTopologyPositions(storageRef.current, next);
  };

  const rail = (
    <TopologyRailContent
      list={fullList}
      onTabChange={setRailTab}
      selection={selection}
      tab={railTab}
      workspace={data}
    />
  );

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      data-slot="topology-workbench"
      ref={containerRef}
    >
      <TopologyToolbar
        disabled={isEmpty}
        layers={layers}
        linkCount={counts.links}
        onAutoLayout={autoLayout}
        onFit={fit}
        onLayersChange={setLayers}
        onQueryChange={setQuery}
        onToggleRail={toggleRail}
        onViewChange={setView}
        query={query}
        railOpen={isNarrow ? sheetOpen : railOpen}
        searchRef={searchRef}
        serverCount={counts.servers}
        view={view}
      />

      {data.activationEnabled ? null : (
        <p
          className="flex h-8 shrink-0 items-center border-b bg-info/8 px-3 text-xs text-info-foreground"
          data-slot="topology-activation-notice"
          role="status"
        >
          {m.admin_networking_activation_disabled_title()}
        </p>
      )}

      <WorkbenchBody>
        <WorkbenchCanvas>
          {isEmpty ? (
            <Empty className="absolute inset-0">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ServerOffIcon aria-hidden />
                </EmptyMedia>
                <EmptyTitle>{m.admin_networking_no_servers()}</EmptyTitle>
                <EmptyDescription>
                  {m.admin_networking_topology_empty()}
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  size="sm"
                  variant="outline"
                  render={<Link to="/admin/networking/links" />}
                >
                  <PlusIcon />
                  {m.admin_networking_action_add_link()}
                </Button>
              </EmptyContent>
            </Empty>
          ) : view === "graph" ? (
            <ClientOnly fallback={<TopologyCanvasSkeleton />}>
              <Suspense fallback={<TopologyCanvasSkeleton />}>
                <TopologyGraphCanvas
                  apiRef={graphApiRef}
                  graph={graph}
                  layoutEpoch={layoutEpoch}
                  onPositionsChange={handlePositionsChange}
                  onSelectionChange={select}
                  overlayEdges={overlayEdges}
                  positions={positions}
                />
              </Suspense>
            </ClientOnly>
          ) : (
            <TopologyList
              filtered={query.trim().length > 0}
              list={list}
              onSelectionChange={select}
              overlayRows={overlayRows}
              selection={visibleSelection(list.servers, selection)}
            />
          )}
        </WorkbenchCanvas>

        {showDockedRail ? (
          <WorkbenchRail className="overflow-hidden">{rail}</WorkbenchRail>
        ) : null}
      </WorkbenchBody>

      <WorkbenchStatusBar data-slot="topology-status-bar">
        <span className="flex items-center gap-1.5">
          <StatusDot
            label={
              counts.degraded > 0
                ? m.admin_networking_topology_wb_status_degraded({
                    count: counts.degraded,
                  })
                : m.admin_networking_topology_wb_status_healthy()
            }
            tone={counts.degraded > 0 ? "warning" : "success"}
          />
          {m.admin_networking_topology_wb_status_servers({
            count: counts.servers,
          })}
        </span>
        <span>
          {m.admin_networking_topology_wb_status_links({ count: counts.links })}
        </span>
        {counts.degraded > 0 ? (
          <span className="text-warning-foreground">
            {m.admin_networking_topology_wb_status_degraded({
              count: counts.degraded,
            })}
          </span>
        ) : null}
        {counts.pending > 0 ? (
          <span>
            {m.admin_networking_topology_wb_status_pending({
              count: counts.pending,
            })}
          </span>
        ) : null}
        {fullList.unresolvedLinkIds.length > 0 ? (
          <span className="text-warning-foreground">
            {m.admin_networking_topology_wb_status_unresolved({
              count: fullList.unresolvedLinkIds.length,
            })}
          </span>
        ) : null}
        <span className={cn("ms-auto hidden xl:block")}>
          {m.admin_networking_topology_wb_shortcuts()}
        </span>
      </WorkbenchStatusBar>

      {isNarrow ? (
        <Sheet onOpenChange={setSheetOpen} open={sheetOpen}>
          <SheetPopup className="w-[22rem] max-w-full" side="right">
            <SheetHeader>
              <SheetTitle>{m.admin_networking_topology_wb_rail()}</SheetTitle>
              <SheetDescription>
                {m.admin_networking_topology_select_prompt()}
              </SheetDescription>
            </SheetHeader>
            <div className="flex min-h-0 flex-1 flex-col">{rail}</div>
          </SheetPopup>
        </Sheet>
      ) : null}
    </div>
  );
}
