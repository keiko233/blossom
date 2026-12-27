import { createFileRoute } from "@tanstack/react-router";
import type React from "react";

import {
  normalizeOnboardingSearchPatch,
  serverOnboardingSearchSchema,
  type ServerOnboardingSearch,
} from "@/lib/server-onboarding-search";
import { m } from "@/paraglide/messages";

import { ServerOnboardingPage } from "./_modules/server-onboarding-page";

export const Route = createFileRoute("/(admin)/admin/servers/new")({
  validateSearch: serverOnboardingSearchSchema,
  staticData: {
    crumb: () => m.admin_proxies_servers_form_create_title(),
  },
  component: RouteComponent,
});

function RouteComponent(): React.ReactElement {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();

  const updateSearch = (
    patch: Partial<ServerOnboardingSearch>,
    options?: { replace?: boolean },
  ) => {
    const normalized = normalizeOnboardingSearchPatch(patch);
    void navigate({
      search: (prev) => ({ ...prev, ...normalized }),
      replace: options?.replace ?? true,
      resetScroll: false,
    });
  };

  return <ServerOnboardingPage search={search} onSearchChange={updateSearch} />;
}
