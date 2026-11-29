import { createFileRoute } from "@tanstack/react-router";
import type React from "react";

import { m } from "@/paraglide/messages";

import { ServerSftpPanel } from "../_modules/server-sftp-panel";
import { useWorkspaceServer } from "../_modules/use-workspace-server";

export const Route = createFileRoute("/(admin)/admin/servers/$serverId/files")({
  staticData: {
    crumb: () => m.admin_proxies_servers_workspace_tab_files(),
  },
  component: RouteComponent,
});

function RouteComponent(): React.ReactElement {
  const server = useWorkspaceServer();
  return <ServerSftpPanel server={server} />;
}
