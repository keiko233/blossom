import {
  createFileRoute,
  Link,
  Outlet,
  useLocation,
  useParams,
} from "@tanstack/react-router";
import { ArrowLeftIcon } from "lucide-react";
import type React from "react";

import { Workspace, WorkspacePane } from "@/components/app-shell/workspace";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusDot } from "@/components/ui/status-dot";
import {
  serverListSearchSchema,
  type ServerListSearch,
} from "@/lib/server-list-search";
import {
  isServerIndexPath,
  serverWorkspaceStatus,
} from "@/lib/server-workspace";
import { serverWorkspaceStatusTone } from "@/lib/server-workspace-status";
import { cn } from "@/lib/utils";
import { m } from "@/paraglide/messages";

import { ServerSidebar } from "./_modules/server-sidebar";
import {
  useServerList,
  useServerTrafficSummaries,
} from "./_modules/use-server-list";

const SIDEBAR_ID = "server-sidebar";

export const Route = createFileRoute("/(admin)/admin/servers")({
  validateSearch: serverListSearchSchema,
  staticData: {
    crumb: () => m.admin_nav_proxies_item_servers(),
  },
  component: RouteComponent,
});

/**
 * Server workspace: a searchable server list beside the routed workspace. On
 * the index, narrow screens show the list directly. A selected server gets the
 * full width with a back link to return to the list.
 */
function RouteComponent(): React.ReactElement {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const { data: servers, isPending, isError } = useServerList();
  const { data: traffic, isError: trafficIsError } =
    useServerTrafficSummaries();
  const { serverId } = useParams({ strict: false });
  const { pathname } = useLocation();
  const onIndex = isServerIndexPath(pathname);
  const selected = serverId
    ? servers?.find((server) => server.id === serverId)
    : undefined;
  const selectedStatus = selected
    ? serverWorkspaceStatus(
        selected,
        Date.now(),
        selected.trafficSuspended ? "suspended_quota" : undefined,
      )
    : null;
  const updateSearch = (patch: Partial<ServerListSearch>) => {
    void navigate({
      search: (prev) => ({ ...prev, ...patch }),
      replace: true,
      // These controls only filter the sidebar, so the detail pane keeps its
      // scroll position.
      resetScroll: false,
    });
  };

  return (
    <Workspace>
      {serverId ? (
        <div
          data-slot="server-mobile-context-bar"
          className="flex items-center justify-between gap-3 border-b bg-background px-2 py-1.5 md:hidden"
        >
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0"
            aria-label={m.admin_proxies_servers_mobile_back()}
            render={<Link search={() => search} to="/admin/servers" />}
          >
            <ArrowLeftIcon aria-hidden="true" />
            <span>{m.admin_proxies_servers_mobile_back()}</span>
          </Button>

          {selected ? (
            <div className="flex min-w-0 items-center gap-1.5 pe-2">
              {selectedStatus ? (
                <StatusDot
                  label={m.admin_server_ws_mobile_status()}
                  tone={serverWorkspaceStatusTone(selectedStatus)}
                />
              ) : null}
              <span className="min-w-0 truncate text-sm font-medium">
                {selected.name}
              </span>
            </div>
          ) : isPending ? (
            <div className="flex items-center gap-1.5 pe-2">
              <Skeleton className="size-2 rounded-full" />
              <Skeleton className="h-3.5 w-24" />
            </div>
          ) : null}
        </div>
      ) : null}

      <ServerSidebar
        id={SIDEBAR_ID}
        className={cn(onIndex ? "flex" : "hidden", "md:flex")}
        servers={servers}
        selectedServerId={serverId}
        traffic={traffic}
        trafficIsError={trafficIsError}
        search={search}
        onSearchChange={updateSearch}
        isPending={isPending}
        isError={isError}
      />

      <WorkspacePane className={onIndex ? "hidden md:flex" : undefined}>
        <Outlet />
      </WorkspacePane>
    </Workspace>
  );
}
