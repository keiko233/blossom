import { createFileRoute } from "@tanstack/react-router";

import { handleGatewayAuthority } from "@/lib/ssh-gateway-route";

export const Route = createFileRoute("/api/gateway/v1/authority")({
  server: {
    handlers: {
      POST: ({ request }) => handleGatewayAuthority(request),
    },
  },
});
