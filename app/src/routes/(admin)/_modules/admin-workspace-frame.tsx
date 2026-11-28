import { Link, useLocation } from "@tanstack/react-router";
import { cva } from "class-variance-authority";
import type { PropsWithChildren, ReactElement } from "react";

import {
  Workspace,
  WorkspacePane,
  WorkspaceViewport,
} from "@/components/app-shell/workspace";
import { isAdminWorkspaceSectionActive } from "@/lib/admin-workspace";

import { AdminWorkspaceSidebar } from "./admin-workspace-sidebar";
import type { AdminWorkspaceSection } from "./admin-workspace-sidebar";

const mobileSectionLinkVariants = cva(
  [
    "shrink-0 rounded-md px-3 py-1.5 text-sm whitespace-nowrap",
    "outline-none transition-colors",
    "focus-visible:ring-[3px] focus-visible:ring-ring/24",
  ],
  {
    defaultVariants: {
      active: false,
    },
    variants: {
      active: {
        false:
          "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
        true: "bg-accent font-medium text-accent-foreground",
      },
    },
  },
);

export interface AdminWorkspaceFrameProps extends PropsWithChildren {
  title: string;
  sections: readonly AdminWorkspaceSection[];
}

/**
 * Two-pane workspace frame: a text context sidebar beside a single bounded
 * viewport. Pages own their `PageHeader`/`PageContent` chrome; the frame only
 * composes the shell primitives. The scroll id includes the current pathname
 * so Back restores the same section and another section never inherits its
 * position.
 */
export function AdminWorkspaceFrame({
  title,
  sections,
  children,
}: AdminWorkspaceFrameProps): ReactElement {
  const { pathname } = useLocation();
  const sidebarId = `workspace-sidebar-${pathname.replaceAll("/", "-")}`;

  return (
    <Workspace>
      <nav
        aria-label={title}
        data-slot="admin-workspace-mobile-nav"
        className="flex shrink-0 [scrollbar-width:none] items-center gap-1 overflow-x-auto border-b bg-background px-3 py-2 md:hidden [&::-webkit-scrollbar]:hidden"
      >
        {sections.map((section) => {
          const active = isAdminWorkspaceSectionActive(
            pathname,
            section.href,
            section.prefix,
          );

          return (
            <Link
              key={section.href}
              to={section.href}
              aria-current={active ? "page" : undefined}
              className={mobileSectionLinkVariants({ active })}
            >
              {section.label}
            </Link>
          );
        })}
      </nav>

      <AdminWorkspaceSidebar
        id={sidebarId}
        className="hidden md:flex"
        title={title}
        sections={sections}
      />

      <WorkspacePane>
        <WorkspaceViewport scrollId={`workspace-${pathname}`}>
          {children}
        </WorkspaceViewport>
      </WorkspacePane>
    </Workspace>
  );
}
