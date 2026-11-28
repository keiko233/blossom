import { createFileRoute } from "@tanstack/react-router";

import { handleGatewaySign } from "@/lib/ssh-gateway-route";

export const Route = createFileRoute("/api/gateway/v1/sign")({
  server: {
    handlers: {
      POST: ({ request }) => handleGatewaySign(request),
    },
  },
});
