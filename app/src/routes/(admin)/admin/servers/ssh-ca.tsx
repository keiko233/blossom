import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  ChevronDownIcon,
  CopyIcon,
  KeyRoundIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react";
import type React from "react";
import { useState } from "react";

import { WorkspaceViewport } from "@/components/app-shell/workspace";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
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
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Confirm } from "@/components/ui/confirm";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { toastManager } from "@/components/ui/toast";
import { m } from "@/paraglide/messages";
import {
  deleteSshKey,
  generateSshCaKey,
  generateSshKey,
  importSshKey,
  listSshCaKeys,
  listSshKeys,
  rotateSshCaKey,
  SSH_CA_KEYS_QUERY_KEY,
  SSH_KEYS_QUERY_KEY,
  type SshKeyWithUsageDTO,
} from "@/query/ssh-keys";

export const Route = createFileRoute("/(admin)/admin/servers/ssh-ca")({
  staticData: {
    crumb: () => m.admin_proxies_servers_ssh_keys_title(),
  },
  component: SshKeysHubPage,
});

function SshKeysHubPage(): React.ReactElement {
  const queryClient = useQueryClient();
  const [actionError, setActionError] = useState<string | null>(null);
  const [generateOpen, setGenerateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [importName, setImportName] = useState("");
  const [importPrivateKey, setImportPrivateKey] = useState("");
  const [importPassphrase, setImportPassphrase] = useState("");

  const { data: staticKeys = [] } = useQuery({
    queryKey: SSH_KEYS_QUERY_KEY,
    queryFn: () => listSshKeys(),
  });
  const { data: caKeys = [] } = useQuery({
    queryKey: SSH_CA_KEYS_QUERY_KEY,
    queryFn: () => listSshCaKeys(),
  });

  const generateKeyMutation = useMutation({
    mutationFn: () =>
      generateSshKey({
        data: { name: newKeyName.trim(), scope: "shared" },
      }),
    onSuccess: () => {
      setActionError(null);
      setNewKeyName("");
      setGenerateOpen(false);
      toastManager.add({
        type: "success",
        title: m.admin_proxies_servers_ssh_keys_key_created(),
      });
      void queryClient.invalidateQueries({ queryKey: SSH_KEYS_QUERY_KEY });
    },
    onError: (err) => {
      setActionError(
        err instanceof Error
          ? err.message
          : m.admin_proxies_servers_ssh_keys_generate_failed(),
      );
    },
  });

  const importKeyMutation = useMutation({
    mutationFn: () =>
      importSshKey({
        data: {
          name: importName.trim(),
          scope: "shared",
          privateKeyPem: importPrivateKey,
          ...(importPassphrase ? { passphrase: importPassphrase } : {}),
        },
      }),
    onSuccess: () => {
      setActionError(null);
      setImportName("");
      setImportPrivateKey("");
      setImportPassphrase("");
      setImportOpen(false);
      toastManager.add({
        type: "success",
        title: m.admin_proxies_servers_ssh_keys_key_imported(),
      });
      void queryClient.invalidateQueries({ queryKey: SSH_KEYS_QUERY_KEY });
    },
    onError: (err) => {
      setActionError(
        err instanceof Error
          ? err.message
          : m.admin_proxies_servers_ssh_keys_import_failed(),
      );
    },
  });

  const deleteKeyMutation = useMutation({
    mutationFn: (id: string) => deleteSshKey({ data: id }),
    onSuccess: () => {
      setActionError(null);
      toastManager.add({
        type: "success",
        title: m.admin_proxies_servers_ssh_keys_key_deleted(),
      });
      void queryClient.invalidateQueries({ queryKey: SSH_KEYS_QUERY_KEY });
    },
    onError: (err) => {
      setActionError(
        err instanceof Error
          ? err.message
          : m.admin_proxies_servers_ssh_keys_delete_failed(),
      );
    },
  });

  const generateCaMutation = useMutation({
    mutationFn: () => generateSshCaKey({ data: { name: "Blossom SSH CA" } }),
    onSuccess: () => {
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey: SSH_CA_KEYS_QUERY_KEY });
    },
    onError: (err) => {
      setActionError(
        err instanceof Error
          ? err.message
          : m.admin_proxies_servers_ssh_ca_init_failed(),
      );
    },
  });

  const rotateCaMutation = useMutation({
    mutationFn: () => rotateSshCaKey({ data: { name: "Blossom SSH CA" } }),
    onSuccess: () => {
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey: SSH_CA_KEYS_QUERY_KEY });
    },
    onError: (err) => {
      setActionError(
        err instanceof Error
          ? err.message
          : m.admin_proxies_servers_ssh_ca_rotate_failed(),
      );
    },
  });

  const copyPublicKey = async (publicKey: string) => {
    try {
      await navigator.clipboard.writeText(publicKey);
      toastManager.add({
        type: "success",
        title: m.admin_proxies_servers_ssh_keys_copied(),
      });
    } catch {
      toastManager.add({
        type: "error",
        title: m.admin_proxies_servers_onboarding_copy_failed(),
      });
    }
  };

  const confirmDelete = (key: SshKeyWithUsageDTO) => {
    void Confirm.call({
      title: m.admin_proxies_servers_ssh_keys_delete_confirm_title(),
      description:
        m.admin_proxies_servers_ssh_keys_delete_confirm_description(),
      confirmLabel: m.admin_proxies_servers_ssh_keys_delete(),
      cancelLabel: m.admin_proxies_servers_ssh_keys_dialog_cancel(),
      destructive: true,
      onConfirm: async () => {
        await deleteKeyMutation.mutateAsync(key.id);
      },
    });
  };

  const activeCa = caKeys.find((k) => k.status === "active");

  return (
    <WorkspaceViewport scrollId="ssh-ca-hub">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <KeyRoundIcon className="size-5 text-muted-foreground" />
            <div>
              <h1 className="text-xl font-semibold">
                {m.admin_proxies_servers_ssh_keys_title()}
              </h1>
              <p className="text-sm text-muted-foreground">
                {m.admin_proxies_servers_ssh_keys_description()}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={() => setImportOpen(true)}>
              <UploadIcon className="size-4" />
              {m.admin_proxies_servers_ssh_keys_import_action()}
            </Button>
            <Button onClick={() => setGenerateOpen(true)}>
              <PlusIcon className="size-4" />
              {m.admin_proxies_servers_ssh_keys_generate_action()}
            </Button>
          </div>
        </div>

        {actionError ? (
          <Alert variant="error">
            <AlertTitle>{actionError}</AlertTitle>
          </Alert>
        ) : null}

        <Card>
          <CardHeader className="border-b py-4">
            <CardTitle className="text-sm font-semibold">
              {m.admin_proxies_servers_ssh_keys_title()} ({staticKeys.length})
            </CardTitle>
            <CardDescription>
              {m.admin_proxies_servers_ssh_keys_description()}
            </CardDescription>
          </CardHeader>
          <CardPanel className="flex flex-col gap-3">
            {staticKeys.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {m.admin_proxies_servers_ssh_keys_empty()}
              </p>
            ) : (
              staticKeys.map((key) => (
                <div
                  key={key.id}
                  className="flex flex-col gap-2 rounded-lg border p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="truncate font-medium">{key.name}</span>
                      <Badge variant="secondary" size="sm">
                        {key.scope === "shared"
                          ? m.admin_proxies_servers_ssh_keys_scope_shared()
                          : m.admin_proxies_servers_ssh_keys_scope_per_server()}
                      </Badge>
                      <Badge variant="outline" size="sm">
                        {m.admin_proxies_servers_ssh_keys_in_use({
                          count: key.usedByCount,
                        })}
                      </Badge>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void copyPublicKey(key.publicKey)}
                      >
                        <CopyIcon className="size-3.5" />
                        {m.admin_proxies_servers_ssh_keys_copy_pubkey()}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={
                          key.usedByCount > 0 || deleteKeyMutation.isPending
                        }
                        aria-label={m.admin_proxies_servers_ssh_keys_delete()}
                        onClick={() => confirmDelete(key)}
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                  <div className="font-mono text-xs text-muted-foreground">
                    {key.fingerprintSha256}
                  </div>
                  <code className="rounded bg-muted/50 px-2.5 py-1.5 text-xs break-all">
                    {key.publicKey}
                  </code>
                </div>
              ))
            )}
          </CardPanel>
        </Card>

        <Collapsible>
          <Card>
            <CardHeader className="py-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <CollapsibleTrigger className="flex min-w-0 flex-1 items-center gap-2 text-left">
                  <ShieldCheckIcon className="size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <CardTitle className="text-sm font-semibold">
                      {m.admin_proxies_servers_ssh_keys_ca_title()} (
                      {caKeys.length})
                    </CardTitle>
                    <CardDescription>
                      {m.admin_proxies_servers_ssh_keys_ca_description()}
                    </CardDescription>
                  </div>
                  <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" />
                </CollapsibleTrigger>
              </div>
            </CardHeader>
            <CollapsiblePanel>
              <CardPanel className="flex flex-col gap-3 border-t pt-4">
                <div>
                  {activeCa ? (
                    <Button
                      size="sm"
                      variant="outline"
                      loading={rotateCaMutation.isPending}
                      onClick={() => rotateCaMutation.mutate()}
                    >
                      <RefreshCwIcon className="size-4" />
                      {m.admin_proxies_servers_ssh_ca_rotate()}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      loading={generateCaMutation.isPending}
                      onClick={() => generateCaMutation.mutate()}
                    >
                      <KeyRoundIcon className="size-4" />
                      {m.admin_proxies_servers_ssh_ca_init()}
                    </Button>
                  )}
                </div>
                {caKeys.length === 0 ? (
                  <Alert>
                    <AlertDescription>
                      {m.admin_proxies_servers_ssh_ca_empty()}
                    </AlertDescription>
                  </Alert>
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
                          variant={
                            ca.status === "active" ? "success" : "secondary"
                          }
                        >
                          {ca.status === "active"
                            ? m.admin_proxies_servers_ssh_ca_status_active()
                            : ca.status === "previous"
                              ? m.admin_proxies_servers_ssh_ca_status_retired()
                              : m.admin_proxies_servers_ssh_ca_status_revoked()}
                        </Badge>
                      </div>
                      <code className="rounded bg-muted/50 p-2 text-xs break-all">
                        {ca.publicKey}
                      </code>
                    </div>
                  ))
                )}
              </CardPanel>
            </CollapsiblePanel>
          </Card>
        </Collapsible>

        <Dialog open={generateOpen} onOpenChange={setGenerateOpen}>
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>
                {m.admin_proxies_servers_ssh_keys_generate_action()}
              </DialogTitle>
              <DialogDescription>
                {m.admin_proxies_servers_ssh_keys_description()}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <Field>
                <FieldLabel htmlFor="generate-ssh-key-name">
                  {m.admin_proxies_servers_ssh_onboarding_v2_key_name_label()}
                </FieldLabel>
                <Input
                  id="generate-ssh-key-name"
                  value={newKeyName}
                  onValueChange={setNewKeyName}
                  placeholder={m.admin_proxies_servers_ssh_onboarding_v2_key_name_placeholder()}
                />
              </Field>
            </DialogPanel>
            <DialogFooter>
              <DialogClose render={<Button variant="ghost" />}>
                {m.admin_proxies_servers_ssh_keys_dialog_cancel()}
              </DialogClose>
              <Button
                loading={generateKeyMutation.isPending}
                disabled={!newKeyName.trim()}
                onClick={() => generateKeyMutation.mutate()}
              >
                {m.admin_proxies_servers_ssh_keys_dialog_create()}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>

        <Dialog open={importOpen} onOpenChange={setImportOpen}>
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>
                {m.admin_proxies_servers_ssh_keys_import_action()}
              </DialogTitle>
              <DialogDescription>
                {m.admin_proxies_servers_ssh_onboarding_v2_key_private_description()}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel className="flex flex-col gap-4">
              <Field>
                <FieldLabel htmlFor="import-ssh-key-name">
                  {m.admin_proxies_servers_ssh_onboarding_v2_key_name_label()}
                </FieldLabel>
                <Input
                  id="import-ssh-key-name"
                  value={importName}
                  onValueChange={setImportName}
                  placeholder={m.admin_proxies_servers_ssh_onboarding_v2_key_name_placeholder()}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="import-ssh-key-private">
                  {m.admin_proxies_servers_ssh_onboarding_v2_key_private_label()}
                </FieldLabel>
                <Textarea
                  id="import-ssh-key-private"
                  className="font-mono text-xs"
                  rows={6}
                  value={importPrivateKey}
                  onChange={(e) => setImportPrivateKey(e.target.value)}
                  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                />
                <FieldDescription>
                  {m.admin_proxies_servers_ssh_onboarding_v2_key_private_description()}
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="import-ssh-key-passphrase">
                  {m.admin_proxies_servers_ssh_onboarding_v2_key_passphrase_label()}
                </FieldLabel>
                <Input
                  id="import-ssh-key-passphrase"
                  type="password"
                  autoComplete="off"
                  value={importPassphrase}
                  onValueChange={setImportPassphrase}
                />
              </Field>
            </DialogPanel>
            <DialogFooter>
              <DialogClose render={<Button variant="ghost" />}>
                {m.admin_proxies_servers_ssh_keys_dialog_cancel()}
              </DialogClose>
              <Button
                loading={importKeyMutation.isPending}
                disabled={!importName.trim() || !importPrivateKey.trim()}
                onClick={() => importKeyMutation.mutate()}
              >
                {m.admin_proxies_servers_ssh_keys_dialog_import()}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      </div>
    </WorkspaceViewport>
  );
}
