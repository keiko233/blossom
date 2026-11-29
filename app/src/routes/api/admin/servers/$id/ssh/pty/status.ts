import { createFileRoute } from "@tanstack/react-router";

import { handleAdminSshPtyStatus } from "@/lib/admin-ssh-pty-route";

export const Route = createFileRoute("/api/admin/servers/$id/ssh/pty/status")({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        handleAdminSshPtyStatus(request, { serverId: params.id }),
    },
  },
});
