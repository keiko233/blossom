import { createFileRoute } from "@tanstack/react-router";

import { handleGatewayCertificate } from "@/lib/ssh-gateway-route";

export const Route = createFileRoute("/api/gateway/v1/certificate")({
  server: {
    handlers: {
      POST: ({ request }) => handleGatewayCertificate(request),
    },
  },
});
