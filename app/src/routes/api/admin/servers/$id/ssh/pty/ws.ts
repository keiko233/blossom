import { createFileRoute } from "@tanstack/react-router";

import { handleAdminSshPtyRequest } from "@/lib/admin-ssh-pty-route";

export const Route = createFileRoute("/api/admin/servers/$id/ssh/pty/ws")({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        handleAdminSshPtyRequest(request, { serverId: params.id }),
    },
  },
});
