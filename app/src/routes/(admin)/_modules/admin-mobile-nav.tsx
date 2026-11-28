import { Link, useLocation } from "@tanstack/react-router";
import type React from "react";

import { MobileNav, MobileNavItem } from "@/components/app-shell/mobile-nav";
import { getAdminWorkspace } from "@/lib/admin-workspace";
import { m } from "@/paraglide/messages";

import { adminWorkspaceLinks } from "./admin-workspaces";

/**
 * Floating admin workspace switcher for narrow screens. It stays detached
 * from the viewport edges and respects the bottom safe area.
 */
export function AdminMobileNav(): React.ReactElement {
  const { pathname } = useLocation();
  const activeWorkspace = getAdminWorkspace(pathname);
  const workspaces = adminWorkspaceLinks();

  return (
    <MobileNav label={m.admin_mobile_nav_label()} columns={5}>
      {workspaces.map((workspace) => {
        const active = activeWorkspace === workspace.id;

        return (
          <MobileNavItem
            key={workspace.id}
            active={active}
            icon={workspace.icon}
            label={workspace.label}
            render={<Link to={workspace.href} aria-label={workspace.label} />}
          />
        );
      })}
    </MobileNav>
  );
}
