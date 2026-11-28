import { createFileRoute } from "@tanstack/react-router";

import { handleAgentTunnelWsRequest } from "@/lib/agent-tunnel-route";

export const Route = createFileRoute("/api/agent/tunnel/ws")({
  server: {
    handlers: {
      GET: ({ request }) => handleAgentTunnelWsRequest(request),
    },
  },
});
