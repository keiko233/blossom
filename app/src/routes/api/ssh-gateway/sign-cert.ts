import { createFileRoute } from "@tanstack/react-router";

import { handleSshGatewaySignCert } from "@/lib/ssh-gateway-route";

export const Route = createFileRoute("/api/ssh-gateway/sign-cert")({
  server: {
    handlers: {
      POST: ({ request }) => handleSshGatewaySignCert(request),
    },
  },
});
