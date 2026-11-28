import { Link, useLocation } from "@tanstack/react-router";
import type { ComponentProps } from "react";

import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar";
import { UserProfileMenu } from "@/components/user-profile-menu";
import { getAdminWorkspace } from "@/lib/admin-workspace";
import type { SessionUser } from "@/lib/auth";

import { adminWorkspaceLinks } from "./admin-workspaces";

export interface AdminSidebarProps extends ComponentProps<typeof Sidebar> {
  user: SessionUser;
}

/**
 * Icon-only activity rail. Each workspace has one icon link with a localized
 * name and a tooltip in the shared Sidebar icon mode; the account menu that
 * also holds role switching stays at the bottom.
 */
export function AdminSidebar({ user, ...props }: AdminSidebarProps) {
  const { pathname } = useLocation();
  const activeWorkspace = getAdminWorkspace(pathname);

  const workspaces = adminWorkspaceLinks();

  return (
    <Sidebar collapsible="icon" mobile="hidden" {...props}>
      <SidebarContent>
        <SidebarGroup>
          <SidebarMenu>
            {workspaces.map((workspace) => {
              const Icon = workspace.icon;

              return (
                <SidebarMenuItem key={workspace.id}>
                  <SidebarMenuButton
                    isActive={activeWorkspace === workspace.id}
                    tooltip={workspace.label}
                    render={
                      <Link to={workspace.href} aria-label={workspace.label}>
                        <Icon />
                        <span>{workspace.label}</span>
                      </Link>
                    }
                  />
                </SidebarMenuItem>
              );
            })}
          </SidebarMenu>
        </SidebarGroup>
      </SidebarContent>

      <SidebarFooter className="gap-1">
        <UserProfileMenu user={user} />
      </SidebarFooter>
    </Sidebar>
  );
}
