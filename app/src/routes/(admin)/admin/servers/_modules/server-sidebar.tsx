import { Link } from "@tanstack/react-router";
import {
  FolderTreeIcon,
  PlusIcon,
  ServerIcon,
  ShieldCheckIcon,
  UploadIcon,
} from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";

import { SidebarListSkeleton } from "@/components/app-shell/skeletons";
import { WorkspaceSidebar } from "@/components/app-shell/workspace";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Meter, MeterIndicator, MeterTrack } from "@/components/ui/meter";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { StatusDot } from "@/components/ui/status-dot";
import {
  searchToServerListFilter,
  type ServerListSearch,
  type ServerRoleFilter,
} from "@/lib/server-list-search";
import {
  serverTrafficStateContent,
  trafficMeterToneClass,
  trafficTextToneClass,
  trafficUsedSummary,
} from "@/lib/server-traffic-display";
import {
  compareServersByTraffic,
  matchesTrafficFilter,
  type ServerTrafficFilter,
  type ServerTrafficSort,
  trafficByServerId,
} from "@/lib/server-traffic-list";
import type {
  ServerTrafficState,
  ServerTrafficSummaryDTO,
} from "@/lib/server-traffic-schema";
import {
  filterServersByQuery,
  matchesServerRole,
  nextServerListIndex,
  serverWorkspaceStatus,
} from "@/lib/server-workspace";
import { serverWorkspaceStatusContent } from "@/lib/server-workspace-status";
import { cn } from "@/lib/utils";
import { m } from "@/paraglide/messages";
import type { ServerListItem } from "@/query/servers";

function ServerRowStatus({
  server,
  trafficState,
}: {
  server: ServerListItem;
  trafficState: ServerTrafficState | undefined;
}): React.ReactElement {
  const content = serverWorkspaceStatusContent(
    serverWorkspaceStatus(server, Date.now(), trafficState),
  );
  return <StatusDot label={content.label()} tone={content.tone} />;
}

/** Slim quota meter plus the used/quota/reset line; hidden when no quota. */
function ServerRowTraffic({
  summary,
}: {
  summary: ServerTrafficSummaryDTO | undefined;
}): React.ReactElement | null {
  if (!summary) {
    return null;
  }
  const state = serverTrafficStateContent[summary.state];
  return (
    <div className="mt-1 flex flex-col justify-center gap-1">
      <Meter
        aria-label={m.admin_servers_list_traffic_meter_label({
          server: summary.serverName,
        })}
        className="gap-0"
        getAriaValueText={() =>
          m.admin_servers_list_traffic_percent({
            percent: Math.round(summary.usedPercent),
          })
        }
        max={100}
        value={Math.min(100, Math.max(0, summary.usedPercent))}
      >
        <MeterTrack className="h-1 rounded-full">
          <MeterIndicator
            className={cn(
              "transition-[width]",
              trafficMeterToneClass[state.tone],
            )}
          />
        </MeterTrack>
      </Meter>
      <span
        className={cn(
          "truncate text-xs leading-tight tabular-nums",
          trafficTextToneClass[state.tone],
        )}
      >
        {trafficUsedSummary(summary)}
      </span>
    </div>
  );
}

function roleOptions(): { label: string; value: ServerRoleFilter }[] {
  return [
    { label: m.admin_servers_filter_role_all(), value: "all" },
    { label: m.admin_servers_filter_role_proxy(), value: "proxy" },
    { label: m.admin_servers_filter_role_ssh_only(), value: "ssh_only" },
  ];
}

function filterOptions(): { label: string; value: ServerTrafficFilter }[] {
  return [
    { label: m.admin_servers_list_traffic_filter_all(), value: "all" },
    { label: m.admin_servers_list_traffic_filter_alerts(), value: "alerts" },
    {
      label: m.admin_servers_list_traffic_filter_suspended(),
      value: "suspended",
    },
    {
      label: m.admin_servers_list_traffic_filter_no_quota(),
      value: "no_quota",
    },
  ];
}

function sortOptions(): { label: string; value: ServerTrafficSort }[] {
  return [
    { label: m.admin_servers_list_traffic_sort_default(), value: "default" },
    { label: m.admin_servers_list_traffic_sort_usage(), value: "usage" },
  ];
}

export interface ServerSidebarProps {
  id: string;
  className?: string;
  servers: ServerListItem[] | undefined;
  selectedServerId?: string;
  traffic: ServerTrafficSummaryDTO[] | undefined;
  trafficIsError: boolean;
  search: ServerListSearch;
  onSearchChange: (patch: Partial<ServerListSearch>) => void;
  isPending: boolean;
  isError: boolean;
}

/**
 * Searchable list of servers beside the workspace. Arrow keys move focus
 * through the visible rows (ArrowDown from the search field enters the list),
 * and the selected server stays marked with `aria-current="page"` across tabs.
 */
export function ServerSidebar({
  id,
  className,
  servers,
  selectedServerId,
  traffic,
  trafficIsError,
  search,
  onSearchChange,
  isPending,
  isError,
}: ServerSidebarProps): React.ReactElement {
  const filter = searchToServerListFilter(search);
  const [queryInput, setQueryInput] = useState(filter.q);
  const navRef = useRef<HTMLElement>(null);
  const roleItems = roleOptions();
  const filterItems = filterOptions();
  const sortItems = sortOptions();
  const summaryById = trafficByServerId(traffic ?? []);
  const trafficReady = traffic !== undefined && !trafficIsError;

  useEffect(() => {
    if (queryInput.trim() !== filter.q) {
      setQueryInput(filter.q);
    }
  }, [filter.q]);

  const visible = servers
    ? filterServersByQuery(servers, queryInput)
        .filter((server) => matchesServerRole(server, filter.role))
        .filter(
          (server) =>
            !trafficReady ||
            matchesTrafficFilter(filter.traffic, summaryById.get(server.id)),
        )
        .sort((left, right) =>
          trafficReady
            ? compareServersByTraffic(
                filter.sort,
                summaryById.get(left.id),
                summaryById.get(right.id),
              )
            : 0,
        )
    : [];
  const noServers =
    !isPending && !isError && (!servers || servers.length === 0);
  const noMatches = visible.length === 0 && !noServers;
  const hasFilters =
    filter.q.length > 0 || filter.role !== "all" || filter.traffic !== "all";

  const rowLinks = () =>
    Array.from(
      navRef.current?.querySelectorAll<HTMLAnchorElement>(
        "a[data-server-link]",
      ) ?? [],
    );

  const moveFocus = (current: number, key: string): boolean => {
    const links = rowLinks();
    const next = nextServerListIndex(key, current, links.length);
    if (next === null) {
      return false;
    }
    links[next]?.focus();
    return true;
  };

  // Only ArrowDown leaves the field; Home and End keep moving the text caret.
  const handleSearchKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement>,
  ) => {
    if (event.key === "ArrowDown" && moveFocus(-1, event.key)) {
      event.preventDefault();
    }
  };

  const handleListKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    const current = rowLinks().indexOf(event.target as HTMLAnchorElement);
    if (moveFocus(current, event.key)) {
      event.preventDefault();
    }
  };

  return (
    <WorkspaceSidebar
      id={id}
      data-slot="server-sidebar"
      className={cn("gap-3 p-4", className)}
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-medium">{m.admin_nav_proxies_item_servers()}</h2>
        {noServers ? null : (
          <Button
            size="sm"
            variant="outline"
            render={<Link to="/admin/servers/new" />}
          >
            <PlusIcon />
            {m.admin_proxies_servers_add()}
          </Button>
        )}
      </div>

      <div
        data-slot="server-sidebar-hub-links"
        className="flex flex-wrap items-center gap-1 border-b pb-2.5"
      >
        <Button
          size="xs"
          variant="ghost"
          render={<Link to="/admin/servers/groups" />}
        >
          <FolderTreeIcon />
          {m.admin_servers_hub_groups()}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          render={<Link to="/admin/servers/import" />}
        >
          <UploadIcon />
          {m.admin_servers_hub_import()}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          render={<Link to="/admin/servers/ssh-ca" />}
        >
          <ShieldCheckIcon />
          {m.admin_servers_hub_ssh_ca()}
        </Button>
      </div>

      {noServers ? null : (
        <Input
          type="search"
          size="sm"
          aria-label={m.admin_proxies_servers_sidebar_search_label()}
          placeholder={m.admin_proxies_servers_sidebar_search_placeholder()}
          value={queryInput}
          onValueChange={(value) => {
            setQueryInput(value);
            onSearchChange({ q: value.trim() ? value : undefined });
          }}
          onKeyDown={handleSearchKeyDown}
        />
      )}

      {noServers ? null : (
        <div data-slot="server-list-traffic-controls" className="grid gap-2">
          <Select
            aria-label={m.admin_servers_filter_role_all()}
            items={roleItems}
            value={filter.role}
            onValueChange={(value: ServerRoleFilter | null) => {
              const role: ServerRoleFilter = value ?? "all";
              onSearchChange({ role: role === "all" ? undefined : role });
            }}
          >
            <SelectTrigger
              aria-label={m.admin_servers_filter_role_all()}
              size="sm"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {roleItems.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Select
            aria-label={m.admin_servers_list_traffic_filter()}
            disabled={trafficIsError}
            items={filterItems}
            value={filter.traffic}
            onValueChange={(value: ServerTrafficFilter | null) => {
              const traffic: ServerTrafficFilter = value ?? "all";
              onSearchChange({
                traffic: traffic === "all" ? undefined : traffic,
              });
            }}
          >
            <SelectTrigger
              aria-label={m.admin_servers_list_traffic_filter()}
              size="sm"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {filterItems.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Select
            aria-label={m.admin_servers_list_traffic_sort_label()}
            disabled={trafficIsError}
            items={sortItems}
            value={filter.sort}
            onValueChange={(value: ServerTrafficSort | null) => {
              const sort: ServerTrafficSort = value ?? "default";
              onSearchChange({
                sort: sort === "default" ? undefined : sort,
              });
            }}
          >
            <SelectTrigger
              aria-label={m.admin_servers_list_traffic_sort_label()}
              size="sm"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {sortItems.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {trafficIsError ? (
            <p className="text-xs text-muted-foreground">
              {m.admin_servers_list_traffic_unavailable()}
            </p>
          ) : null}
        </div>
      )}

      {isPending ? (
        <SidebarListSkeleton rows={6} />
      ) : isError ? (
        <p className="text-sm text-destructive">
          {m.admin_proxies_servers_sidebar_list_error()}
        </p>
      ) : noServers ? (
        <Empty
          data-slot="server-sidebar-empty"
          className="flex-1 gap-4 px-4 py-8 md:py-10"
        >
          <EmptyHeader className="gap-3">
            <EmptyMedia variant="icon" className="mb-0">
              <ServerIcon />
            </EmptyMedia>
            <EmptyTitle className="text-base">
              {m.admin_proxies_servers_empty_title()}
            </EmptyTitle>
          </EmptyHeader>
          <EmptyContent className="w-auto">
            <Button size="sm" render={<Link to="/admin/servers/new" />}>
              <PlusIcon />
              {m.admin_proxies_servers_add()}
            </Button>
          </EmptyContent>
        </Empty>
      ) : noMatches ? (
        <div className="flex flex-col gap-1 text-sm text-muted-foreground">
          {queryInput.trim() ? (
            <p>
              {m.admin_proxies_servers_sidebar_no_matches({
                query: queryInput.trim(),
              })}
            </p>
          ) : (
            <p>{m.admin_servers_list_traffic_no_matches()}</p>
          )}
          {hasFilters ? (
            <Button
              className="self-start"
              onClick={() => {
                setQueryInput("");
                onSearchChange({
                  q: undefined,
                  role: undefined,
                  traffic: undefined,
                  sort: undefined,
                });
              }}
              size="xs"
              variant="ghost"
            >
              {m.admin_servers_list_traffic_filter_clear()}
            </Button>
          ) : null}
        </div>
      ) : (
        <nav
          ref={navRef}
          aria-label={m.admin_proxies_servers_sidebar_list_label()}
          onKeyDown={handleListKeyDown}
        >
          <ul className="flex flex-col gap-1">
            {visible.map((server) => {
              const summary = summaryById.get(server.id);
              const selected = server.id === selectedServerId;
              return (
                <li key={server.id}>
                  <Link
                    to="/admin/servers/$serverId/overview"
                    params={{ serverId: server.id }}
                    // Keep the list filter when opening a server and going
                    // back to the index.
                    search={() => search}
                    aria-current={selected ? "page" : undefined}
                    data-server-link
                    className={cn(
                      "relative flex flex-col gap-0.5 rounded-lg px-2.5 py-1.5 transition-colors outline-none",
                      "before:pointer-events-none before:absolute before:inset-y-2.5 before:start-0 before:w-0.5 before:rounded-full before:bg-transparent",
                      "hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/24",
                      "aria-[current=page]:bg-accent aria-[current=page]:text-accent-foreground",
                      "aria-[current=page]:before:bg-primary forced-colors:aria-[current=page]:before:bg-[Highlight]",
                    )}
                  >
                    <span className="flex min-w-0 items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="min-w-0 truncate text-sm font-medium">
                          {server.name}
                        </span>
                        {server.proxyEnabled === false ? (
                          <Badge size="sm" variant="secondary">
                            {m.admin_servers_badge_ssh_only()}
                          </Badge>
                        ) : null}
                      </span>
                      <ServerRowStatus
                        server={server}
                        trafficState={
                          summary?.state ??
                          (server.trafficSuspended
                            ? "suspended_quota"
                            : undefined)
                        }
                      />
                    </span>
                    <span className="truncate font-mono text-xs text-muted-foreground">
                      {server.address}
                    </span>
                    {trafficReady ? (
                      <ServerRowTraffic summary={summary} />
                    ) : null}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
      )}
    </WorkspaceSidebar>
  );
}
