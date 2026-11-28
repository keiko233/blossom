import {
  createFileRoute,
  Link,
  Outlet,
  useLocation,
  useParams,
} from "@tanstack/react-router";
import { ArrowLeftIcon, ChevronsUpDownIcon } from "lucide-react";
import type React from "react";
import { useState } from "react";

import { Workspace, WorkspacePane } from "@/components/app-shell/workspace";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusDot } from "@/components/ui/status-dot";
import {
  isServerIndexPath,
  serverWorkspaceStatus,
} from "@/lib/server-workspace";
import { cn } from "@/lib/utils";
import { m } from "@/paraglide/messages";

import { ServerSidebar } from "./_modules/server-sidebar";
import { statusDotTone } from "./_modules/server-status";
import { useServerList } from "./_modules/use-server-list";

const SIDEBAR_ID = "server-sidebar";

export const Route = createFileRoute("/(admin)/admin/servers")({
  staticData: {
    crumb: () => m.admin_nav_proxies_item_servers(),
  },
  component: RouteComponent,
});

/**
 * Server workspace: a searchable server list beside the routed workspace. On
 * the index, narrow screens show the list directly. A selected server gets the
 * full width with an inline switcher for changing servers.
 */
function RouteComponent(): React.ReactElement {
  const [listOpen, setListOpen] = useState(false);
  const { data: servers, isPending, isError } = useServerList();
  const { serverId } = useParams({ strict: false });
  const { pathname } = useLocation();
  const onIndex = isServerIndexPath(pathname);
  const selected = serverId
    ? servers?.find((server) => server.id === serverId)
    : undefined;
  const selectedStatus = selected ? serverWorkspaceStatus(selected) : null;

  return (
    <Workspace>
      {serverId ? (
        <div
          data-slot="server-mobile-context-bar"
          className="flex items-center gap-1 border-b bg-background p-2 md:hidden"
        >
          <Button
            variant="ghost"
            size="sm"
            className="min-w-0"
            aria-label={m.admin_proxies_servers_mobile_back()}
            render={
              <Link to="/admin/servers" onClick={() => setListOpen(false)} />
            }
          >
            <ArrowLeftIcon aria-hidden="true" />
            <span className="truncate">
              {m.admin_proxies_servers_mobile_back()}
            </span>
          </Button>

          <Button
            variant="ghost"
            size="sm"
            className="ms-auto max-w-[58%] min-w-0 justify-end"
            aria-expanded={listOpen}
            aria-controls={SIDEBAR_ID}
            aria-label={m.admin_proxies_servers_mobile_switch()}
            onClick={() => setListOpen((open) => !open)}
          >
            {selected ? (
              <>
                {selectedStatus ? (
                  <StatusDot
                    label={m.admin_server_ws_mobile_status()}
                    tone={statusDotTone[selectedStatus]}
                  />
                ) : null}
                <span className="min-w-0 truncate">{selected.name}</span>
              </>
            ) : isPending ? (
              <>
                <Skeleton className="size-2 rounded-full" />
                <Skeleton className="h-3.5 w-24" />
              </>
            ) : (
              <span className="truncate">
                {m.admin_proxies_servers_mobile_switch()}
              </span>
            )}
            <ChevronsUpDownIcon
              aria-hidden="true"
              className={cn(
                "size-4 shrink-0 transition-transform motion-reduce:transition-none",
                listOpen && "rotate-180",
              )}
            />
          </Button>
        </div>
      ) : null}

      <ServerSidebar
        id={SIDEBAR_ID}
        className={cn(onIndex || listOpen ? "flex" : "hidden", "md:flex")}
        servers={servers}
        isPending={isPending}
        isError={isError}
        onNavigate={() => setListOpen(false)}
      />

      <WorkspacePane className={onIndex ? "hidden md:flex" : undefined}>
        <Outlet />
      </WorkspacePane>
    </Workspace>
  );
}
