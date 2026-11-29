import { createFileRoute } from "@tanstack/react-router";

import { handleSshSftpRequest } from "@/lib/ssh-sftp-route";

export const Route = createFileRoute("/api/admin/servers/$id/ssh/sftp/$op")({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        handleSshSftpRequest(request, { serverId: params.id, op: params.op }),
      POST: ({ params, request }) =>
        handleSshSftpRequest(request, { serverId: params.id, op: params.op }),
    },
  },
});
