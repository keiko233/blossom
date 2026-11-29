import { createFileRoute } from "@tanstack/react-router";

import { handleSshGatewayRemoteSign } from "@/lib/ssh-gateway-route";

export const Route = createFileRoute("/api/ssh-gateway/remote-sign")({
  server: {
    handlers: {
      POST: ({ request }) => handleSshGatewayRemoteSign(request),
    },
  },
});
