import { createFileRoute, Link } from "@tanstack/react-router";
import {
  FolderTreeIcon,
  PlusIcon,
  ServerIcon,
  ShieldCheckIcon,
  UploadIcon,
} from "lucide-react";
import type React from "react";

import { WorkspaceViewport } from "@/components/app-shell/workspace";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { m } from "@/paraglide/messages";

import { useServerList } from "./_modules/use-server-list";

export const Route = createFileRoute("/(admin)/admin/servers/")({
  component: RouteComponent,
});

/** Shown in the workspace when no host is selected. */
function RouteComponent(): React.ReactElement {
  const { data: servers } = useServerList();
  const noServers = servers?.length === 0;

  return (
    <WorkspaceViewport scrollId="servers">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <ServerIcon />
          </EmptyMedia>
          <EmptyTitle>
            {noServers
              ? m.admin_proxies_servers_empty_title()
              : m.admin_proxies_servers_select_title()}
          </EmptyTitle>
          {noServers ? null : (
            <EmptyDescription>
              {m.admin_proxies_servers_select_description()}
            </EmptyDescription>
          )}
        </EmptyHeader>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button render={<Link to="/admin/servers/new" />}>
            <PlusIcon />
            {m.admin_proxies_servers_add()}
          </Button>
          <Button
            variant="outline"
            render={<Link to="/admin/servers/import" />}
          >
            <UploadIcon />
            {m.admin_proxies_servers_entry_bulk_import()}
          </Button>
          <Button
            variant="outline"
            render={<Link to="/admin/servers/groups" />}
          >
            <FolderTreeIcon />
            {m.admin_proxies_servers_entry_host_groups()}
          </Button>
          <Button
            variant="outline"
            render={<Link to="/admin/servers/ssh-ca" />}
          >
            <ShieldCheckIcon />
            {m.admin_proxies_servers_entry_ssh_ca()}
          </Button>
        </div>
      </Empty>
    </WorkspaceViewport>
  );
}
