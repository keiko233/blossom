import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { UploadIcon } from "lucide-react";
import type React from "react";
import { useMemo, useState } from "react";

import { WorkspaceViewport } from "@/components/app-shell/workspace";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardDescription,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { HOST_CSV_TEMPLATE, parseHostCsv } from "@/lib/host-csv-import";
import { m } from "@/paraglide/messages";
import { bulkImportHosts } from "@/query/host-bulk-import";
import { HOST_GROUPS_QUERY_KEY } from "@/query/host-groups";
import { SERVERS_QUERY_KEY } from "@/query/servers";
import { listSshKeys, SSH_KEYS_QUERY_KEY } from "@/query/ssh-keys";

export const Route = createFileRoute("/(admin)/admin/servers/import")({
  staticData: {
    crumb: () => m.admin_proxies_servers_bulk_import_crumb(),
  },
  component: BulkImportHostsPage,
});

function BulkImportHostsPage(): React.ReactElement {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [csvText, setCsvText] = useState(HOST_CSV_TEMPLATE);
  const [defaultProxyEnabled, setDefaultProxyEnabled] = useState(false);
  const [selectedKeyId, setSelectedKeyId] = useState<string>("");
  const [submitError, setSubmitError] = useState<string | null>(null);

  const { data: sshKeys = [] } = useQuery({
    queryKey: SSH_KEYS_QUERY_KEY,
    queryFn: () => listSshKeys(),
  });
  const effectiveKeyId = selectedKeyId || sshKeys[0]?.id || "";

  const preview = useMemo(
    () => parseHostCsv(csvText, { defaultProxyEnabled }),
    [csvText, defaultProxyEnabled],
  );
  const needsStaticKey = preview.rows.some(
    (row) => row.authStrategy === "static_key",
  );

  const importMutation = useMutation({
    mutationFn: () =>
      bulkImportHosts({
        data: {
          csv: csvText,
          defaultProxyEnabled,
          ...(effectiveKeyId ? { sshKeyId: effectiveKeyId } : {}),
        },
      }),
    onSuccess: async () => {
      setSubmitError(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: SERVERS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: HOST_GROUPS_QUERY_KEY }),
      ]);
      void navigate({ to: "/admin/servers" });
    },
    onError: (err) => {
      setSubmitError(
        err instanceof Error
          ? err.message
          : m.admin_proxies_servers_bulk_import_failed(),
      );
    },
  });

  return (
    <WorkspaceViewport scrollId="host-bulk-import">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-6">
        <div className="flex items-center gap-2">
          <UploadIcon className="size-5 text-muted-foreground" />
          <div>
            <h1 className="text-xl font-semibold">
              {m.admin_proxies_servers_bulk_import_title()}
            </h1>
            <p className="text-sm text-muted-foreground">
              {m.admin_proxies_servers_bulk_import_description()}
            </p>
          </div>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>
              {m.admin_proxies_servers_bulk_import_input_title()}
            </CardTitle>
            <CardDescription>
              {m.admin_proxies_servers_bulk_import_input_desc_required()}{" "}
              <code>name,host</code>.{" "}
              {m.admin_proxies_servers_bulk_import_input_desc_optional()}{" "}
              <code>
                port,username,authStrategy,tags,groups,proxyEnabled,remark
              </code>{" "}
              {m.admin_proxies_servers_bulk_import_input_desc_separator_prefix()}{" "}
              <code>;</code>
              {m.admin_proxies_servers_bulk_import_input_desc_separator_suffix()}
            </CardDescription>
          </CardHeader>
          <CardPanel className="flex flex-col gap-4">
            <textarea
              className="min-h-48 w-full rounded-md border bg-background p-3 font-mono text-xs"
              value={csvText}
              onChange={(e) => setCsvText(e.target.value)}
            />
            <Label className="flex cursor-pointer items-center gap-2 text-sm font-normal">
              <input
                type="checkbox"
                checked={defaultProxyEnabled}
                onChange={(e) => setDefaultProxyEnabled(e.target.checked)}
              />
              <span>
                {m.admin_proxies_servers_bulk_import_default_proxy_prefix()}
                <code>proxyEnabled</code>
                {m.admin_proxies_servers_bulk_import_default_proxy_suffix()}
              </span>
            </Label>

            {preview.errors.length > 0 ? (
              <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive">
                {preview.errors.map((err) => (
                  <div key={`${err.line}-${err.message}`}>
                    {m.admin_proxies_servers_bulk_import_line_error({
                      line: err.line,
                      message: err.message,
                    })}
                  </div>
                ))}
              </div>
            ) : null}

            <div className="flex max-w-sm flex-col gap-2">
              <Label htmlFor="bulk-import-ssh-key">
                {m.admin_proxies_servers_bulk_import_ssh_key_label()}
              </Label>
              <Select
                items={sshKeys.map((key) => ({
                  value: key.id,
                  label: `${key.name} (${key.fingerprintSha256.slice(0, 18)}…)`,
                }))}
                value={effectiveKeyId}
                onValueChange={(value) => setSelectedKeyId(String(value))}
              >
                <SelectTrigger id="bulk-import-ssh-key">
                  <SelectValue
                    placeholder={m.admin_proxies_servers_bulk_import_ssh_key_placeholder()}
                  />
                </SelectTrigger>
                <SelectPopup>
                  {sshKeys.map((key) => (
                    <SelectItem key={key.id} value={key.id}>
                      {key.name} ({key.fingerprintSha256.slice(0, 18)}…)
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <div className="flex items-center gap-3">
              <Button
                disabled={
                  preview.rows.length === 0 ||
                  preview.errors.length > 0 ||
                  (needsStaticKey && !effectiveKeyId) ||
                  importMutation.isPending
                }
                onClick={() => importMutation.mutate()}
              >
                <UploadIcon className="size-4" />
                {preview.rows.length === 1
                  ? m.admin_proxies_servers_bulk_import_submit_one({
                      count: preview.rows.length,
                    })
                  : m.admin_proxies_servers_bulk_import_submit_other({
                      count: preview.rows.length,
                    })}
              </Button>
              {submitError ? (
                <span className="text-sm text-destructive">{submitError}</span>
              ) : null}
            </div>
          </CardPanel>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>
              {m.admin_proxies_servers_bulk_import_preview_title({
                count: preview.rows.length,
              })}
            </CardTitle>
          </CardHeader>
          <CardPanel className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b text-muted-foreground">
                <tr>
                  <th className="py-2 pr-4">
                    {m.admin_proxies_servers_bulk_import_col_name()}
                  </th>
                  <th className="py-2 pr-4">
                    {m.admin_proxies_servers_bulk_import_col_target()}
                  </th>
                  <th className="py-2 pr-4">
                    {m.admin_proxies_servers_bulk_import_col_mode()}
                  </th>
                  <th className="py-2 pr-4">
                    {m.admin_proxies_servers_bulk_import_col_groups()}
                  </th>
                  <th className="py-2">
                    {m.admin_proxies_servers_bulk_import_col_tags()}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {preview.rows.map((row) => (
                  <tr key={`${row.name}-${row.host}:${row.port}`}>
                    <td className="py-2 pr-4 font-medium">{row.name}</td>
                    <td className="py-2 pr-4 font-mono">
                      {row.username}@{row.host}:{row.port}
                    </td>
                    <td className="py-2 pr-4">
                      <Badge
                        variant={row.proxyEnabled ? "default" : "secondary"}
                      >
                        {row.proxyEnabled
                          ? m.admin_proxies_servers_host_mode_proxy_ssh()
                          : m.admin_proxies_servers_host_mode_ssh_only()}
                      </Badge>
                    </td>
                    <td className="py-2 pr-4 font-mono">
                      {row.groups.join(", ") || "—"}
                    </td>
                    <td className="py-2 font-mono">
                      {row.tags.join(", ") || "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardPanel>
        </Card>
      </div>
    </WorkspaceViewport>
  );
}
