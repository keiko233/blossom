import { createFileRoute, Outlet } from "@tanstack/react-router";
import type React from "react";

import { m } from "@/paraglide/messages";

import { AdminWorkspaceFrame } from "../../_modules/admin-workspace-frame";

export const Route = createFileRoute("/(admin)/admin/automation")({
  component: AutomationWorkspaceRoute,
});

function AutomationWorkspaceRoute(): React.ReactElement {
  return (
    <AdminWorkspaceFrame
      title={m.admin_workspace_automation()}
      sections={[
        {
          label: m.admin_automation_section_playbooks(),
          href: "/admin/automation",
          prefix: "/admin/automation/jobs",
        },
        {
          label: m.admin_automation_section_schedules(),
          href: "/admin/automation/schedules",
        },
      ]}
    >
      <Outlet />
    </AdminWorkspaceFrame>
  );
}
