import { createFileRoute, Outlet } from "@tanstack/react-router";
import type React from "react";

import { AdminWorkspaceFrame } from "../../_modules/admin-workspace-frame";

export const Route = createFileRoute("/(admin)/admin/automation")({
  component: AutomationWorkspaceRoute,
});

function AutomationWorkspaceRoute(): React.ReactElement {
  return (
    <AdminWorkspaceFrame
      title="Automation"
      sections={[
        {
          label: "Playbooks & Jobs",
          href: "/admin/automation",
          prefix: "/admin/automation/jobs",
        },
        {
          label: "Schedules",
          href: "/admin/automation/schedules",
        },
      ]}
    >
      <Outlet />
    </AdminWorkspaceFrame>
  );
}
