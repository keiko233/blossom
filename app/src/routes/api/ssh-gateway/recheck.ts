import { createFileRoute } from "@tanstack/react-router";

import { handleSshGatewayRecheck } from "@/lib/ssh-gateway-route";

export const Route = createFileRoute("/api/ssh-gateway/recheck")({
  server: {
    handlers: {
      POST: ({ request }) => handleSshGatewayRecheck(request),
    },
  },
});
