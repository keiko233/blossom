import { type PropsWithChildren, type ReactNode } from "react";

import { Separator } from "@/components/ui/separator";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { cn } from "@/lib/utils";

export interface AppShellHeaderProps extends PropsWithChildren {
  rightContent?: ReactNode;
  rightContentClassName?: string;
  /** `"desktop"` hides the trigger and separator below the `md` breakpoint. */
  showSidebarTrigger?: boolean | "desktop";
}

export function AppShellHeader({
  children,
  rightContent,
  rightContentClassName,
  showSidebarTrigger = true,
}: AppShellHeaderProps) {
  const triggerClassName =
    showSidebarTrigger === "desktop" ? "max-md:hidden" : undefined;

  return (
    <header
      className={cn(
        "sticky top-0 z-10 w-full bg-background",
        "flex h-16 shrink-0 items-center gap-2",
        "border-b border-border",
        "transition-[width,height] ease-linear",
        "group-has-data-[collapsible=icon]/sidebar-wrapper:h-12",
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 px-4">
        {showSidebarTrigger && (
          <>
            <SidebarTrigger className={cn("-ml-1", triggerClassName)} />

            <Separator
              orientation="vertical"
              className={cn("h-4", triggerClassName)}
            />
          </>
        )}
        {children}
      </div>

      {rightContent ? (
        <div
          data-slot="app-shell-header-actions"
          className={cn(
            "flex shrink-0 items-center gap-2 px-4",
            rightContentClassName,
          )}
        >
          {rightContent}
        </div>
      ) : null}
    </header>
  );
}
