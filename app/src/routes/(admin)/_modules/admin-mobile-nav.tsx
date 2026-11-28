import { Link, useLocation } from "@tanstack/react-router";
import { cva } from "class-variance-authority";
import type React from "react";

import { getAdminWorkspace } from "@/lib/admin-workspace";
import { cn } from "@/lib/utils";
import { m } from "@/paraglide/messages";

import { adminWorkspaceLinks } from "./admin-workspaces";

const adminMobileNavItemVariants = cva(
  [
    "flex min-h-12 min-w-0 flex-col items-center justify-center gap-1 rounded-full px-1 py-1.5",
    "text-[11px] leading-none font-medium outline-none transition-colors duration-150",
    "focus-visible:ring-[3px] focus-visible:ring-ring/24",
    "active:scale-95 motion-reduce:active:scale-100",
  ],
  {
    defaultVariants: {
      active: false,
    },
    variants: {
      active: {
        false: "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
        true: "bg-primary/10 text-foreground dark:bg-white/12",
      },
    },
  },
);

/**
 * Floating admin workspace switcher for narrow screens. It stays detached
 * from the viewport edges and respects the bottom safe area.
 */
export function AdminMobileNav(): React.ReactElement {
  const { pathname } = useLocation();
  const activeWorkspace = getAdminWorkspace(pathname);
  const workspaces = adminWorkspaceLinks();

  return (
    <nav
      aria-label={m.admin_mobile_nav_label()}
      data-slot="admin-mobile-nav"
      className={cn(
        "fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-40",
        "mx-auto max-w-md rounded-full p-1.5 md:hidden",
        "border border-border/80 bg-popover/85 dark:bg-card/85",
        "shadow-lg shadow-black/10 backdrop-blur-xl backdrop-saturate-150",
        "dark:shadow-black/45",
      )}
    >
      <div className="grid grid-cols-5 gap-1">
        {workspaces.map((workspace) => {
          const active = activeWorkspace === workspace.id;
          const Icon = workspace.icon;

          return (
            <Link
              key={workspace.id}
              to={workspace.href}
              aria-current={active ? "page" : undefined}
              aria-label={workspace.label}
              className={cn(adminMobileNavItemVariants({ active }))}
            >
              <Icon aria-hidden="true" className="size-5 shrink-0" />
              <span className="max-w-full truncate">{workspace.label}</span>
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
