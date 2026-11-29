import { createFileRoute } from "@tanstack/react-router";

import { handleSshOnboardingHostKeyUpload } from "@/lib/ssh-onboarding-route";

export const Route = createFileRoute("/api/ssh/onboarding/host-keys")({
  server: {
    handlers: {
      POST: ({ request }) => handleSshOnboardingHostKeyUpload(request),
    },
  },
});
