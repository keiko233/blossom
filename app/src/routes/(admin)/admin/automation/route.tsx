import { createFileRoute, Outlet } from "@tanstack/react-router";
import { CalendarClockIcon, PlayIcon } from "lucide-react";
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
          id: "playbooks-and-jobs",
          label: "Playbooks & Jobs",
          href: "/admin/automation",
          icon: PlayIcon,
        },
        {
          id: "schedules",
          label: "Schedules",
          href: "/admin/automation/schedules",
          icon: CalendarClockIcon,
        },
      ]}
    >
      <Outlet />
    </AdminWorkspaceFrame>
  );
}
