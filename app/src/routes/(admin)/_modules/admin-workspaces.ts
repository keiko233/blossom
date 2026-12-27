import {
  ActivityIcon,
  LayoutDashboardIcon,
  NetworkIcon,
  ServerIcon,
  UsersIcon,
  WorkflowIcon,
} from "lucide-react";

import { m } from "@/paraglide/messages";

/** The admin workspaces shared by the activity rail and mobile navbar. */
export function adminWorkspaceLinks() {
  return [
    {
      id: "overview",
      label: m.admin_workspace_overview(),
      href: "/admin",
      icon: LayoutDashboardIcon,
    },
    {
      id: "servers",
      label: m.admin_workspace_servers(),
      href: "/admin/servers",
      icon: ServerIcon,
    },
    {
      id: "automation",
      label: m.admin_workspace_automation(),
      href: "/admin/automation",
      icon: WorkflowIcon,
    },
    {
      id: "networking",
      label: m.admin_workspace_networking(),
      href: "/admin/networking",
      icon: NetworkIcon,
    },
    {
      id: "access",
      label: m.admin_workspace_access(),
      href: "/admin/access",
      icon: UsersIcon,
    },
    {
      id: "operations",
      label: m.admin_workspace_operations(),
      href: "/admin/operations",
      icon: ActivityIcon,
    },
  ] as const;
}
