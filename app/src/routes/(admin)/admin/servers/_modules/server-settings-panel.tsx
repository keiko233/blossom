import { useRouter } from "@tanstack/react-router";
import type React from "react";

import { PageContent, PageToolbar } from "@/components/app-shell/page-header";
import { FormSkeleton } from "@/components/app-shell/skeletons";
import { WorkspaceViewport } from "@/components/app-shell/workspace";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardDescription,
  CardFooter,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card";
import type { ServerTrafficDTO } from "@/lib/server-traffic-schema";
import { m } from "@/paraglide/messages";
import type { ServerDTO } from "@/query/servers";

import { HostRebuildCard } from "./host-rebuild-card";
import { ServerFormFields } from "./server-form-fields";
import { ServerTrafficForm } from "./server-traffic-form";
import { useServerFormController } from "./use-server-form";
import {
  useServerTrafficFormController,
  useServerTrafficSectionQuery,
} from "./use-server-traffic-form";

export interface ServerSettingsPanelProps {
  server: ServerDTO;
}

/**
 * Mounts the traffic editor only once the section query has settled. The
 * form's default values are read at construction time, so keeping the query
 * outside this child prevents a pending `null` from becoming the initial
 * state and a later DTO from being ignored.
 */
function ServerTrafficFormSection({
  serverId,
  traffic,
}: {
  serverId: string;
  traffic: ServerTrafficDTO | null;
}): React.ReactElement {
  const controller = useServerTrafficFormController(serverId, traffic);

  return (
    <form
      id="server-traffic-form"
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        void controller.form.handleSubmit();
      }}
    >
      <ServerTrafficForm controller={controller} traffic={traffic} />
    </form>
  );
}

/** Settings: the server form in the R4 narrow column, flat on the page. */
export function ServerSettingsPanel({
  server,
}: ServerSettingsPanelProps): React.ReactElement {
  const router = useRouter();
  const trafficQuery = useServerTrafficSectionQuery(server.id);

  const { form } = useServerFormController({
    server,
    onSuccess: () => router.invalidate(),
  });

  return (
    <WorkspaceViewport
      scrollId={`server-${server.id}-settings`}
      className="[--page-header-h:0px]"
    >
      <PageToolbar>
        <span className="text-xs text-muted-foreground">
          {m.admin_proxies_servers_settings_title()}
        </span>
        <form.Subscribe selector={(s) => s.isSubmitting}>
          {(isSubmitting) => (
            <Button
              className="ms-auto"
              size="sm"
              type="submit"
              form="server-settings-form"
              loading={isSubmitting}
            >
              {m.admin_proxies_servers_form_save()}
            </Button>
          )}
        </form.Subscribe>
      </PageToolbar>

      <PageContent width="form">
        <Card>
          <CardHeader className="border-b py-4">
            <CardTitle className="text-sm font-semibold">
              {m.admin_proxies_servers_settings_title()}
            </CardTitle>
            <CardDescription>
              {m.admin_proxies_servers_form_description()}
            </CardDescription>
          </CardHeader>
          <CardPanel>
            <form
              id="server-settings-form"
              onSubmit={(e) => {
                e.preventDefault();
                e.stopPropagation();
                void form.handleSubmit();
              }}
            >
              <ServerFormFields form={form} />
            </form>
          </CardPanel>
          <CardFooter className="justify-end border-t py-4">
            <form.Subscribe selector={(s) => s.isSubmitting}>
              {(isSubmitting) => (
                <Button
                  size="sm"
                  type="submit"
                  form="server-settings-form"
                  loading={isSubmitting}
                >
                  {m.admin_proxies_servers_form_save()}
                </Button>
              )}
            </form.Subscribe>
          </CardFooter>
        </Card>

        <Card>
          <CardHeader className="border-b py-4">
            <CardTitle className="text-sm font-semibold">
              {m.admin_servers_traffic_settings_title()}
            </CardTitle>
            <CardDescription>
              {m.admin_servers_traffic_settings_description()}
            </CardDescription>
          </CardHeader>
          <CardPanel>
            {trafficQuery.isPending ? (
              <FormSkeleton fields={4} />
            ) : trafficQuery.isError && !trafficQuery.data ? (
              <Alert variant="error">
                <AlertTitle>{m.admin_servers_traffic_error_title()}</AlertTitle>
                <AlertDescription>
                  {m.admin_servers_traffic_error_description()}
                </AlertDescription>
                <AlertAction>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => void trafficQuery.refetch()}
                  >
                    {m.admin_servers_traffic_error_retry()}
                  </Button>
                </AlertAction>
              </Alert>
            ) : (
              <ServerTrafficFormSection
                key={trafficQuery.data ? "quota" : "no-quota"}
                serverId={server.id}
                traffic={trafficQuery.data ?? null}
              />
            )}
          </CardPanel>
        </Card>
        {server.proxyEnabled ? (
          <HostRebuildCard serverId={server.id} serverName={server.name} />
        ) : null}
      </PageContent>
    </WorkspaceViewport>
  );
}
