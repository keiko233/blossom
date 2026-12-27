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
    crumb: () => "Bulk CSV Import",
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
        err instanceof Error ? err.message : "Failed to import hosts",
      );
    },
  });

  return (
    <WorkspaceViewport scrollId="host-bulk-import">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-6">
        <div className="flex items-center gap-2">
          <UploadIcon className="size-5 text-muted-foreground" />
          <div>
            <h1 className="text-xl font-semibold">Bulk CSV Host Import</h1>
            <p className="text-sm text-muted-foreground">
              Onboard pure-SSH or proxy-enabled VPS hosts with groups and tags
              in a single transaction.
            </p>
          </div>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>CSV Input</CardTitle>
            <CardDescription>
              Required headers: <code>name,host</code>. Optional:{" "}
              <code>
                port,username,authStrategy,tags,groups,proxyEnabled,remark
              </code>{" "}
              (separate multiple tags/groups with <code>;</code>).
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
                Enable proxy workload (<code>proxyEnabled</code>) by default
                when omitted in CSV
              </span>
            </Label>

            {preview.errors.length > 0 ? (
              <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive">
                {preview.errors.map((err) => (
                  <div key={`${err.line}-${err.message}`}>
                    Line {err.line}: {err.message}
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
                Import {preview.rows.length} Host
                {preview.rows.length === 1 ? "" : "s"}
              </Button>
              {submitError ? (
                <span className="text-sm text-destructive">{submitError}</span>
              ) : null}
            </div>
          </CardPanel>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Preview ({preview.rows.length})</CardTitle>
          </CardHeader>
          <CardPanel className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b text-muted-foreground">
                <tr>
                  <th className="py-2 pr-4">Name</th>
                  <th className="py-2 pr-4">SSH Target</th>
                  <th className="py-2 pr-4">Mode</th>
                  <th className="py-2 pr-4">Groups</th>
                  <th className="py-2">Tags</th>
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
                        {row.proxyEnabled ? "Proxy + SSH" : "SSH Only"}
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
