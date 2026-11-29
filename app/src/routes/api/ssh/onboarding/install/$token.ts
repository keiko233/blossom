import { createFileRoute } from "@tanstack/react-router";

import { db } from "@/db";
import { getServerEnv } from "@/lib/env";
import { handleSshOnboardingInstallScript } from "@/lib/ssh-onboarding-route";

export const Route = createFileRoute("/api/ssh/onboarding/install/$token")({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        handleSshOnboardingInstallScript(request, params.token, {
          db,
          publicOrigin: getServerEnv().BETTER_AUTH_URL.replace(/\/$/, ""),
        }),
    },
  },
});
