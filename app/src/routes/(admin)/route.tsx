import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";

import { AutoBreadcrumb } from "@/components/app-shell/auto-breadcrumb";
import { AppShellHeader } from "@/components/app-shell/header";
import { ADMIN_VIEWPORT_SCROLL_ID } from "@/components/app-shell/workspace";
import { Confirm } from "@/components/ui/confirm";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { UserProfileMenu } from "@/components/user-profile-menu";
import { getSession } from "@/lib/auth";

import { AdminMobileNav } from "./_modules/admin-mobile-nav";
import { AdminSidebar } from "./_modules/admin-sidebar";
import { TokenRevealDialog } from "./admin/servers/_modules/token-reveal-dialog";

export const Route = createFileRoute("/(admin)")({
  beforeLoad: async ({ context }) => {
    const session = await context.queryClient.ensureQueryData({
      queryKey: ["auth", "session"],
      queryFn: () => getSession(),
      staleTime: 30_000,
    });

    if (!session) {
      throw redirect({
        to: "/auth/login",
      });
    }

    if (session.user.role !== "admin") {
      throw redirect({
        to: "/dashboard",
      });
    }

    return {
      user: session.user,
    };
  },
  component: RouteComponent,
});

function RouteComponent() {
  const { user } = Route.useRouteContext();

  return (
    <SidebarProvider className="h-dvh" defaultOpen={false} disableToggle>
      <AdminSidebar user={user} />

      {/* The shell fills the viewport and pages scroll inside the admin
          viewport, so workspaces can bound their own scroll regions. */}
      <SidebarInset className="min-h-0">
        <AppShellHeader
          showSidebarTrigger={false}
          rightContent={<UserProfileMenu user={user} variant="compact" />}
          rightContentClassName="md:hidden"
        >
          <AutoBreadcrumb />
        </AppShellHeader>

        <div
          data-slot="admin-viewport"
          data-scroll-restoration-id={ADMIN_VIEWPORT_SCROLL_ID}
          className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-[calc(5.5rem+env(safe-area-inset-bottom))] [--page-header-h:3rem] [--page-toolbar-h:0rem] md:pb-0 md:has-[>[data-slot=workspace]]:overflow-hidden"
        >
          <Outlet />
        </div>

        <AdminMobileNav />
      </SidebarInset>

      {/* Imperative dialog hosts — mounted once for the whole admin area. */}
      <Confirm />
      <TokenRevealDialog />
    </SidebarProvider>
  );
}
