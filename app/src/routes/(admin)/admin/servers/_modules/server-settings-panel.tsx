import { useRouter } from "@tanstack/react-router";
import type React from "react";

import { PageContent, PageToolbar } from "@/components/app-shell/page-header";
import { WorkspaceViewport } from "@/components/app-shell/workspace";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardDescription,
  CardFooter,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card";
import { m } from "@/paraglide/messages";
import type { ServerDTO } from "@/query/servers";

import { ServerFormFields } from "./server-form-fields";
import { useServerFormController } from "./use-server-form";

export interface ServerSettingsPanelProps {
  server: ServerDTO;
}

/** Settings: the server form in the R4 narrow column, flat on the page. */
export function ServerSettingsPanel({
  server,
}: ServerSettingsPanelProps): React.ReactElement {
  const router = useRouter();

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
      </PageContent>
    </WorkspaceViewport>
  );
}
