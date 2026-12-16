import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { KeyRoundIcon, RefreshCwIcon, ShieldCheckIcon } from "lucide-react";
import type React from "react";
import { useState } from "react";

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
import {
  generateSshCaKey,
  listSshCaKeys,
  listSshKeys,
  rotateSshCaKey,
  SSH_CA_KEYS_QUERY_KEY,
  SSH_KEYS_QUERY_KEY,
} from "@/query/ssh-keys";

export const Route = createFileRoute("/(admin)/admin/servers/ssh-ca")({
  staticData: {
    crumb: () => "SSH CA & Keys",
  },
  component: SshCaHubPage,
});

function SshCaHubPage(): React.ReactElement {
  const queryClient = useQueryClient();
  const [actionError, setActionError] = useState<string | null>(null);
  const { data: caKeys = [] } = useQuery({
    queryKey: SSH_CA_KEYS_QUERY_KEY,
    queryFn: () => listSshCaKeys(),
  });
  const { data: staticKeys = [] } = useQuery({
    queryKey: SSH_KEYS_QUERY_KEY,
    queryFn: () => listSshKeys(),
  });

  const generateCaMutation = useMutation({
    mutationFn: () =>
      generateSshCaKey({ data: { name: "Blossom SSH CA" } }),
    onSuccess: () => {
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey: SSH_CA_KEYS_QUERY_KEY });
    },
    onError: (err) => {
      setActionError(
        err instanceof Error ? err.message : "Failed to initialize SSH CA",
      );
    },
  });

  const rotateCaMutation = useMutation({
    mutationFn: () =>
      rotateSshCaKey({ data: { name: "Blossom SSH CA" } }),
    onSuccess: () => {
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey: SSH_CA_KEYS_QUERY_KEY });
    },
    onError: (err) => {
      setActionError(
        err instanceof Error ? err.message : "Failed to rotate SSH CA",
      );
    },
  });

  const activeCa = caKeys.find((k) => k.status === "active");

  return (
    <WorkspaceViewport scrollId="ssh-ca-hub">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-6">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ShieldCheckIcon className="size-5 text-muted-foreground" />
            <div>
              <h1 className="text-xl font-semibold">SSH CA & Key Vault</h1>
              <p className="text-sm text-muted-foreground">
                Short-lived Ed25519 user certificates for WebSSH, SFTP, and
                Ansible automation jobs.
              </p>
            </div>
          </div>
          {activeCa ? (
            <Button
              variant="outline"
              disabled={rotateCaMutation.isPending}
              onClick={() => rotateCaMutation.mutate()}
            >
              <RefreshCwIcon className="size-4" />
              Rotate SSH CA
            </Button>
          ) : (
            <Button
              disabled={generateCaMutation.isPending}
              onClick={() => generateCaMutation.mutate()}
            >
              <KeyRoundIcon className="size-4" />
              Initialize SSH CA
            </Button>
          )}
        </div>

        {actionError ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
            {actionError}
          </div>
        ) : null}

        <Card>
          <CardHeader>
            <CardTitle>Certificate Authorities ({caKeys.length})</CardTitle>
            <CardDescription>
              Configure <code>TrustedUserCAKeys</code> on managed hosts using
              the active CA public key (automated via{" "}
              <code>onboard-ssh.yml</code>).
            </CardDescription>
          </CardHeader>
          <CardPanel className="flex flex-col gap-3">
            {caKeys.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No SSH CA initialized yet. Ensure{" "}
                <code>SSH_CREDENTIAL_MASTER_KEY</code> is configured.
              </p>
            ) : (
              caKeys.map((ca) => (
                <div
                  key={ca.id}
                  className="flex flex-col gap-1.5 rounded-md border p-3"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-xs font-medium">
                      {ca.fingerprintSha256}
                    </span>
                    <Badge
                      variant={ca.status === "active" ? "success" : "secondary"}
                    >
                      {ca.status}
                    </Badge>
                  </div>
                  <code className="break-all rounded bg-muted/50 p-2 text-xs">
                    {ca.publicKey}
                  </code>
                </div>
              ))
            )}
          </CardPanel>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Static SSH Keys ({staticKeys.length})</CardTitle>
            <CardDescription>
              Fallback static keys for hosts not yet enrolled in the SSH CA.
            </CardDescription>
          </CardHeader>
          <CardPanel className="flex flex-col gap-2">
            {staticKeys.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No static SSH keys stored.
              </p>
            ) : (
              staticKeys.map((key) => (
                <div
                  key={key.id}
                  className="flex items-center justify-between rounded-md border px-3 py-2 text-sm"
                >
                  <div>
                    <div className="font-medium">{key.name}</div>
                    <div className="font-mono text-xs text-muted-foreground">
                      {key.fingerprintSha256}
                    </div>
                  </div>
                  <Badge variant="secondary">{key.scope}</Badge>
                </div>
              ))
            )}
          </CardPanel>
        </Card>
      </div>
    </WorkspaceViewport>
  );
}
