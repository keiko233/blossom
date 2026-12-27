import {
  SSH_DEFAULT_PORT,
  type PinnedHostKey,
  type PinnedHostKeySource,
  type SshHostKeyAlgorithm,
} from "@blossom/contracts/ssh";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  ClipboardCopyIcon,
  KeyRoundIcon,
  LockKeyholeIcon,
  PlusIcon,
  ShieldCheckIcon,
  TerminalIcon,
  Trash2Icon,
} from "lucide-react";
import type React from "react";
import { useMemo, useState } from "react";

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
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { toastManager } from "@/components/ui/toast";
import {
  resolveServerOnboardingState,
  type ServerOnboardingSearch,
  type SshOnboardingAuthTab,
  type SshOnboardingKeyMode,
  type SshOnboardingStep,
} from "@/lib/server-onboarding-search";
import { cn } from "@/lib/utils";
import { m } from "@/paraglide/messages";
import { SERVERS_QUERY_KEY } from "@/query/servers";
import {
  importSshKey,
  listSshKeys,
  SSH_KEYS_QUERY_KEY,
} from "@/query/ssh-keys";

import {
  createSshOnboardingDraft,
  generateSshOnboardingScript,
  getSshOnboardingDraft,
  verifyAndCommitSshOnboarding,
} from "./ssh-onboarding-actions";

interface EphemeralBootstrap {
  draftId: string;
  command: string;
}

const fingerprintPattern = /^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/;

const HOST_KEY_ALGORITHM_OPTIONS: readonly SshHostKeyAlgorithm[] = [
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "ssh-rsa",
];

const pinSourceLabel: Record<PinnedHostKeySource, () => string> = {
  bootstrap_upload:
    m.admin_proxies_servers_ssh_connection_pin_source_bootstrap_upload,
  agent_report: m.admin_proxies_servers_ssh_connection_pin_source_agent_report,
  manual_fingerprint:
    m.admin_proxies_servers_ssh_connection_pin_source_manual_fingerprint,
  tofu: () => "TOFU",
};

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toastManager.add({
      type: "success",
      title: m.admin_proxies_servers_onboarding_copied(),
    });
  } catch {
    toastManager.add({
      type: "error",
      title: m.admin_proxies_servers_onboarding_copy_failed(),
    });
  }
}

function buildAppendAuthorizedKeyCommand(publicKey: string): string {
  const escaped = publicKey.replaceAll("'", "'\\''");
  return `mkdir -p ~/.ssh && chmod 700 ~/.ssh && grep -qxF '${escaped}' ~/.ssh/authorized_keys 2>/dev/null || echo '${escaped}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`;
}

function StepIndicator({
  step,
}: {
  step: SshOnboardingStep;
}): React.ReactElement {
  const items: { index: SshOnboardingStep; title: string }[] = [
    {
      index: 1,
      title: m.admin_proxies_servers_ssh_onboarding_v2_step_connect(),
    },
    {
      index: 2,
      title: m.admin_proxies_servers_ssh_onboarding_v2_step_authorize(),
    },
    { index: 3, title: m.admin_proxies_servers_ssh_onboarding_step_audit() },
  ];
  return (
    <ol className="grid gap-2 sm:grid-cols-3" data-slot="ssh-onboarding-steps">
      {items.map((item) => {
        const active = item.index === step;
        const done = item.index < step;
        return (
          <li
            key={item.index}
            aria-current={active ? "step" : undefined}
            className={cn(
              "flex items-center gap-2 rounded-lg border px-3 py-2 text-sm",
              active
                ? "border-primary/48 bg-primary/5 font-medium"
                : done
                  ? "border-success/36 bg-success/8 text-foreground"
                  : "border-input text-muted-foreground",
            )}
          >
            <span className="flex size-5 shrink-0 items-center justify-center rounded-full border text-xs tabular-nums">
              {done ? <CheckCircle2Icon className="size-3.5" /> : item.index}
            </span>
            <span className="truncate">{item.title}</span>
          </li>
        );
      })}
    </ol>
  );
}

export interface SshOnboardingWizardProps {
  search: ServerOnboardingSearch;
  onSearchChange(
    patch: Partial<ServerOnboardingSearch>,
    options?: { replace?: boolean },
  ): void;
}

/**
 * Simplified root SSH onboarding flow (Dokploy-inspired):
 * 1. Host endpoint + static Ed25519 key (reuse existing, auto-generate, or import).
 * 2. Authorize public key (direct paste or bootstrap script) and verify with
 *    silent TOFU pinning on first successful connection.
 * 3. Completion links to the created server workspace.
 *
 * Step, key mode, selected key id, auth tab, draft id, and committed server id
 * live in URL search params; private keys, passphrases, and one-time bootstrap
 * commands stay in memory only.
 */
export function SshOnboardingWizard({
  search,
  onSearchChange,
}: SshOnboardingWizardProps): React.ReactElement {
  const queryClient = useQueryClient();
  const state = resolveServerOnboardingState(search);
  const {
    step,
    keyMode,
    keyId: selectedKeyId,
    draftId,
    authTab,
    serverId: committedServerId,
  } = state;

  const [name, setName] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState(String(SSH_DEFAULT_PORT));
  const [importKeyName, setImportKeyName] = useState("");
  const [importPrivateKey, setImportPrivateKey] = useState("");
  const [importPassphrase, setImportPassphrase] = useState("");

  const [stepError, setStepError] = useState<string | null>(null);
  const [ephemeralBootstrap, setEphemeralBootstrap] =
    useState<EphemeralBootstrap | null>(null);
  const [manualPins, setManualPins] = useState<PinnedHostKey[]>([]);
  const [pinAlgorithm, setPinAlgorithm] =
    useState<SshHostKeyAlgorithm>("ssh-ed25519");
  const [pinFingerprint, setPinFingerprint] = useState("");
  const [pinError, setPinError] = useState<string | null>(null);

  const keysQuery = useQuery({
    queryKey: SSH_KEYS_QUERY_KEY,
    queryFn: () => listSshKeys(),
  });
  const savedKeys = keysQuery.data ?? [];
  const effectiveSelectedKeyId = selectedKeyId || savedKeys[0]?.id || "";

  const draftQuery = useQuery({
    queryKey: ["admin", "ssh-onboarding-draft", draftId],
    queryFn: () => getSshOnboardingDraft({ data: { id: draftId! } }),
    enabled: Boolean(draftId) && step === 2,
    refetchInterval: (query) =>
      query.state.data?.pinnedHostKeys.length ? false : 3_000,
  });

  const draft = draftQuery.data ?? null;
  const bootstrapCommand =
    draftId && ephemeralBootstrap?.draftId === draftId
      ? ephemeralBootstrap.command
      : null;

  const createMutation = useMutation({
    mutationFn: async () => {
      let sshKeyId: string | undefined;
      if (keyMode === "existing") {
        sshKeyId = effectiveSelectedKeyId;
      } else if (keyMode === "import") {
        const imported = await importSshKey({
          data: {
            name: importKeyName.trim(),
            scope: "shared",
            privateKeyPem: importPrivateKey,
            ...(importPassphrase ? { passphrase: importPassphrase } : {}),
          },
        });
        sshKeyId = imported.id;
        void queryClient.invalidateQueries({ queryKey: SSH_KEYS_QUERY_KEY });
      }
      return createSshOnboardingDraft({
        data: {
          name: name.trim(),
          host: host.trim(),
          port: Number(port),
          username: "root",
          connectionMode: "direct",
          privilegeProfile: "full_sudo",
          authStrategy: "static_key",
          ...(sshKeyId ? { sshKeyId } : {}),
        },
      });
    },
    onSuccess: (result) => {
      setStepError(null);
      setImportPrivateKey("");
      setImportPassphrase("");
      setEphemeralBootstrap({
        draftId: result.draft.id,
        command: result.bootstrapCommand,
      });
      setManualPins([]);
      setPinError(null);
      queryClient.setQueryData(
        ["admin", "ssh-onboarding-draft", result.draft.id],
        {
          ...result.draft,
          publicKey: result.publicKey,
        },
      );
      onSearchChange(
        { step: 2, draft: result.draft.id, authTab: "pubkey" },
        { replace: false },
      );
    },
    onError: (err) => {
      setStepError(
        err instanceof Error
          ? err.message
          : m.admin_proxies_servers_ssh_onboarding_script_error(),
      );
    },
  });

  const regenerateScriptMutation = useMutation({
    mutationFn: (id: string) => generateSshOnboardingScript({ data: { id } }),
    onSuccess: (result, id) => {
      setStepError(null);
      setEphemeralBootstrap({
        draftId: id,
        command: result.bootstrapCommand,
      });
    },
    onError: (err) => {
      setStepError(
        err instanceof Error
          ? err.message
          : m.admin_proxies_servers_ssh_onboarding_script_error(),
      );
    },
  });

  const verifyMutation = useMutation({
    mutationFn: (id: string) => {
      const uploadedPins = draftQuery.data?.pinnedHostKeys ?? [];
      const combined = [...uploadedPins, ...manualPins];
      return verifyAndCommitSshOnboarding({
        data: {
          id,
          ...(combined.length > 0 ? { pinnedHostKeys: combined } : {}),
        },
      });
    },
    onSuccess: async (result) => {
      setStepError(null);
      setEphemeralBootstrap(null);
      onSearchChange(
        {
          step: 3,
          server: result.serverId,
          draft: undefined,
          authTab: undefined,
        },
        { replace: false },
      );
      await queryClient.invalidateQueries({ queryKey: SERVERS_QUERY_KEY });
      toastManager.add({
        type: "success",
        title: m.admin_proxies_servers_ssh_onboarding_commit_success(),
      });
    },
    onError: (err) => {
      setStepError(
        err instanceof Error
          ? err.message
          : m.admin_proxies_servers_ssh_onboarding_verify_error_description(),
      );
    },
  });

  const handleBackToStepOne = () => {
    setStepError(null);
    onSearchChange(
      { step: 1, draft: undefined, authTab: undefined },
      { replace: false },
    );
  };

  const uploadedPins = draftQuery.data?.pinnedHostKeys ?? [];
  const allPins = useMemo(
    () => [...uploadedPins, ...manualPins],
    [manualPins, uploadedPins],
  );

  const handleStepOneSubmit = () => {
    setStepError(null);
    if (!name.trim()) {
      setStepError(m.admin_proxies_servers_ssh_onboarding_error_name());
      return;
    }
    if (!host.trim() || /[\s/@]/.test(host.trim())) {
      setStepError(m.admin_proxies_servers_ssh_onboarding_error_host());
      return;
    }
    const parsedPort = Number(port);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setStepError(m.admin_proxies_servers_ssh_onboarding_error_port());
      return;
    }
    if (keyMode === "existing" && !effectiveSelectedKeyId) {
      setStepError(
        m.admin_proxies_servers_ssh_onboarding_v2_error_key_required(),
      );
      return;
    }
    if (keyMode === "import") {
      if (!importKeyName.trim()) {
        setStepError(
          m.admin_proxies_servers_ssh_onboarding_v2_error_key_name_required(),
        );
        return;
      }
      if (!importPrivateKey.trim()) {
        setStepError(
          m.admin_proxies_servers_ssh_onboarding_v2_error_private_key_required(),
        );
        return;
      }
    }
    createMutation.mutate();
  };

  const addManualPin = () => {
    const trimmed = pinFingerprint.trim();
    if (!fingerprintPattern.test(trimmed)) {
      setPinError(
        m.admin_proxies_servers_ssh_onboarding_v2_error_pin_invalid(),
      );
      return;
    }
    if (allPins.some((p) => p.fingerprintSha256 === trimmed)) {
      setPinError(
        m.admin_proxies_servers_ssh_onboarding_v2_error_pin_duplicate(),
      );
      return;
    }
    setPinError(null);
    setManualPins((prev) => [
      ...prev,
      {
        algorithm: pinAlgorithm,
        fingerprintSha256: trimmed,
        source: "manual_fingerprint",
        pinnedAt: new Date().toISOString(),
      },
    ]);
    setPinFingerprint("");
  };

  const appendCommand = draft?.publicKey
    ? buildAppendAuthorizedKeyCommand(draft.publicKey)
    : null;

  return (
    <section className="flex flex-col gap-4" data-slot="ssh-onboarding-wizard">
      <StepIndicator step={step} />

      <Card render={<section />}>
        <CardHeader className="border-b py-4">
          <CardTitle className="text-sm font-semibold">
            {step === 1
              ? m.admin_proxies_servers_ssh_onboarding_v2_step_connect()
              : step === 2
                ? m.admin_proxies_servers_ssh_onboarding_v2_step_authorize()
                : m.admin_proxies_servers_ssh_onboarding_step_audit_title()}
          </CardTitle>
          <CardDescription>
            {step === 1
              ? m.admin_proxies_servers_ssh_onboarding_v2_step_connect_description()
              : step === 2
                ? m.admin_proxies_servers_ssh_onboarding_v2_step_authorize_description()
                : m.admin_proxies_servers_ssh_onboarding_v2_complete_description()}
          </CardDescription>
        </CardHeader>

        <CardPanel className="flex flex-col gap-5">
          {step === 1 ? (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field>
                  <FieldLabel htmlFor="ssh-onb-name">
                    {m.admin_proxies_servers_field_name()}
                  </FieldLabel>
                  <Input
                    id="ssh-onb-name"
                    value={name}
                    onValueChange={setName}
                    placeholder="tokyo-edge-01"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="ssh-onb-host">
                    {m.admin_proxies_servers_ssh_onboarding_host()}
                  </FieldLabel>
                  <Input
                    id="ssh-onb-host"
                    value={host}
                    onValueChange={setHost}
                    placeholder="203.0.113.10"
                    className="font-mono"
                  />
                  <FieldDescription>
                    {m.admin_proxies_servers_ssh_onboarding_v2_host_note()}
                  </FieldDescription>
                </Field>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <Field>
                  <FieldLabel htmlFor="ssh-onb-port">
                    {m.admin_proxies_servers_ssh_onboarding_port()}
                  </FieldLabel>
                  <Input
                    id="ssh-onb-port"
                    type="number"
                    min={1}
                    max={65535}
                    value={port}
                    onValueChange={setPort}
                    className="font-mono tabular-nums"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="ssh-onb-user">
                    {m.admin_proxies_servers_ssh_onboarding_username()}
                  </FieldLabel>
                  <Input
                    id="ssh-onb-user"
                    value="root"
                    disabled
                    className="font-mono"
                  />
                  <FieldDescription>
                    {m.admin_proxies_servers_ssh_onboarding_v2_root_only_note()}
                  </FieldDescription>
                </Field>
              </div>

              <Field>
                <FieldLabel>
                  {m.admin_proxies_servers_ssh_onboarding_v2_key_mode_label()}
                </FieldLabel>
                <RadioGroup
                  className="grid gap-2 sm:grid-cols-3"
                  value={keyMode}
                  onValueChange={(next) => {
                    const nextKeyMode = next as SshOnboardingKeyMode;
                    onSearchChange(
                      {
                        keyMode: nextKeyMode,
                        ...(nextKeyMode !== "existing"
                          ? { keyId: undefined }
                          : {}),
                      },
                      { replace: true },
                    );
                  }}
                >
                  {(
                    [
                      {
                        value: "generate",
                        label:
                          m.admin_proxies_servers_ssh_onboarding_v2_key_mode_generate(),
                      },
                      {
                        value: "existing",
                        label:
                          m.admin_proxies_servers_ssh_onboarding_v2_key_mode_existing(),
                      },
                      {
                        value: "import",
                        label:
                          m.admin_proxies_servers_ssh_onboarding_v2_key_mode_import(),
                      },
                    ] as const
                  ).map((option) => (
                    <label
                      key={option.value}
                      className={cn(
                        "flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2.5 text-sm transition-colors",
                        keyMode === option.value
                          ? "border-primary/48 bg-primary/5 font-medium"
                          : "border-input hover:bg-accent/40",
                      )}
                    >
                      <Radio value={option.value} />
                      <span className="truncate">{option.label}</span>
                    </label>
                  ))}
                </RadioGroup>
              </Field>

              {keyMode === "existing" ? (
                <Field>
                  <FieldLabel htmlFor="ssh-onb-key-select">
                    {m.admin_proxies_servers_ssh_onboarding_v2_key_select_label()}
                  </FieldLabel>
                  <Select
                    items={savedKeys.map((key) => ({
                      value: key.id,
                      label: `${key.name} (${key.fingerprintSha256.slice(0, 18)}…)`,
                    }))}
                    value={effectiveSelectedKeyId}
                    onValueChange={(next) =>
                      onSearchChange({ keyId: String(next) }, { replace: true })
                    }
                  >
                    <SelectTrigger id="ssh-onb-key-select">
                      <SelectValue
                        placeholder={m.admin_proxies_servers_ssh_onboarding_v2_key_select_placeholder()}
                      />
                    </SelectTrigger>
                    <SelectPopup>
                      {savedKeys.map((key) => (
                        <SelectItem key={key.id} value={key.id}>
                          {key.name} ({key.fingerprintSha256.slice(0, 18)}…)
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              ) : null}

              {keyMode === "import" ? (
                <div className="flex flex-col gap-4 border-t pt-4">
                  <Field>
                    <FieldLabel htmlFor="ssh-onb-import-name">
                      {m.admin_proxies_servers_ssh_onboarding_v2_key_name_label()}
                    </FieldLabel>
                    <Input
                      id="ssh-onb-import-name"
                      value={importKeyName}
                      onValueChange={setImportKeyName}
                      placeholder={m.admin_proxies_servers_ssh_onboarding_v2_key_name_placeholder()}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="ssh-onb-import-private">
                      {m.admin_proxies_servers_ssh_onboarding_v2_key_private_label()}
                    </FieldLabel>
                    <Textarea
                      id="ssh-onb-import-private"
                      rows={5}
                      className="font-mono text-xs"
                      value={importPrivateKey}
                      onChange={(e) => setImportPrivateKey(e.target.value)}
                      placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                    />
                    <FieldDescription>
                      {m.admin_proxies_servers_ssh_onboarding_v2_key_private_description()}
                    </FieldDescription>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="ssh-onb-import-pass">
                      {m.admin_proxies_servers_ssh_onboarding_v2_key_passphrase_label()}
                    </FieldLabel>
                    <Input
                      id="ssh-onb-import-pass"
                      type="password"
                      autoComplete="off"
                      value={importPassphrase}
                      onValueChange={setImportPassphrase}
                    />
                  </Field>
                </div>
              ) : null}

              {stepError ? (
                <Alert variant="error">
                  <AlertTitle>{stepError}</AlertTitle>
                </Alert>
              ) : null}

              <div className="flex justify-end border-t pt-4">
                <Button
                  loading={createMutation.isPending}
                  onClick={handleStepOneSubmit}
                >
                  <KeyRoundIcon />
                  {m.admin_proxies_servers_ssh_onboarding_v2_next_action()}
                </Button>
              </div>
            </>
          ) : step === 2 ? (
            draftQuery.isPending && !draft ? (
              <div
                className="flex flex-col gap-4"
                role="status"
                aria-busy="true"
              >
                <span className="sr-only">
                  {m.admin_proxies_servers_ssh_onboarding_v2_draft_loading()}
                </span>
                <Skeleton className="h-4 w-48" />
                <Skeleton className="h-9 w-56" />
                <Skeleton className="h-24 w-full" />
              </div>
            ) : draftQuery.isError || !draft ? (
              <div className="flex flex-col gap-4">
                <Alert variant="error">
                  <AlertTitle>
                    {m.admin_proxies_servers_ssh_onboarding_v2_draft_error_title()}
                  </AlertTitle>
                  <AlertDescription>
                    {m.admin_proxies_servers_ssh_onboarding_v2_draft_error_description()}
                  </AlertDescription>
                </Alert>
                <div className="flex justify-end border-t pt-4">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleBackToStepOne}
                  >
                    {m.admin_proxies_servers_ssh_onboarding_back()}
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span className="font-mono text-foreground">
                    root@{draft.host}:{draft.port}
                  </span>
                  {uploadedPins.length > 0 ? (
                    <Badge variant="success" size="sm">
                      <ShieldCheckIcon aria-hidden />
                      {m.admin_proxies_servers_ssh_onboarding_host_keys_uploaded()}
                    </Badge>
                  ) : null}
                </div>

                <Tabs
                  value={authTab}
                  onValueChange={(next) =>
                    onSearchChange(
                      { authTab: next as SshOnboardingAuthTab },
                      { replace: true },
                    )
                  }
                >
                  <TabsList variant="underline">
                    <TabsTab value="pubkey">
                      {m.admin_proxies_servers_ssh_onboarding_v2_tab_pubkey()}
                    </TabsTab>
                    <TabsTab value="script">
                      {m.admin_proxies_servers_ssh_onboarding_v2_tab_script()}
                    </TabsTab>
                  </TabsList>

                  <TabsPanel
                    value="pubkey"
                    className="flex flex-col gap-4 pt-3"
                  >
                    {draft.publicKey ? (
                      <div className="flex flex-col gap-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-medium">
                            {m.admin_proxies_servers_ssh_onboarding_v2_pubkey_title()}
                          </span>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => void copyText(draft.publicKey!)}
                          >
                            <ClipboardCopyIcon />
                            {m.admin_proxies_servers_onboarding_copy()}
                          </Button>
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {m.admin_proxies_servers_ssh_onboarding_v2_pubkey_description()}
                        </p>
                        <pre className="overflow-x-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs break-all whitespace-pre-wrap">
                          {draft.publicKey}
                        </pre>
                      </div>
                    ) : null}

                    {appendCommand ? (
                      <div className="flex flex-col gap-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-medium">
                            {m.admin_proxies_servers_ssh_onboarding_v2_append_cmd_title()}
                          </span>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => void copyText(appendCommand)}
                          >
                            <ClipboardCopyIcon />
                            {m.admin_proxies_servers_onboarding_copy()}
                          </Button>
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {m.admin_proxies_servers_ssh_onboarding_v2_append_cmd_description()}
                        </p>
                        <pre className="overflow-x-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs break-all whitespace-pre-wrap">
                          {appendCommand}
                        </pre>
                      </div>
                    ) : null}
                  </TabsPanel>

                  <TabsPanel
                    value="script"
                    className="flex flex-col gap-3 pt-3"
                  >
                    {bootstrapCommand ? (
                      <>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-medium">
                            {m.admin_proxies_servers_ssh_onboarding_command_title()}
                          </span>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => void copyText(bootstrapCommand)}
                          >
                            <ClipboardCopyIcon />
                            {m.admin_proxies_servers_onboarding_copy()}
                          </Button>
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {m.admin_proxies_servers_ssh_onboarding_command_description()}
                        </p>
                        <pre className="overflow-x-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs">
                          {bootstrapCommand}
                        </pre>
                      </>
                    ) : (
                      <>
                        <Alert variant="info">
                          <AlertDescription>
                            {m.admin_proxies_servers_ssh_onboarding_v2_script_hidden_after_refresh()}
                          </AlertDescription>
                        </Alert>
                        <div>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            loading={regenerateScriptMutation.isPending}
                            onClick={() =>
                              regenerateScriptMutation.mutate(draft.id)
                            }
                          >
                            {m.admin_proxies_servers_ssh_onboarding_v2_script_regenerate()}
                          </Button>
                        </div>
                      </>
                    )}
                  </TabsPanel>
                </Tabs>

                {allPins.length > 0 ? (
                  <ul className="flex flex-col divide-y rounded-lg border">
                    {allPins.map((pin) => (
                      <li
                        key={`${pin.algorithm}-${pin.fingerprintSha256}`}
                        className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-mono font-medium">
                            {pin.algorithm}
                          </div>
                          <div className="truncate font-mono text-muted-foreground">
                            {pin.fingerprintSha256}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <Badge variant="outline" size="sm">
                            {pinSourceLabel[pin.source]()}
                          </Badge>
                          {pin.source === "manual_fingerprint" ? (
                            <Button
                              size="icon"
                              variant="ghost"
                              aria-label={m.admin_proxies_servers_ssh_onboarding_pin_remove()}
                              onClick={() =>
                                setManualPins((prev) =>
                                  prev.filter(
                                    (entry) =>
                                      entry.fingerprintSha256 !==
                                      pin.fingerprintSha256,
                                  ),
                                )
                              }
                            >
                              <Trash2Icon className="size-3.5" />
                            </Button>
                          ) : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <Alert variant="info">
                    <ShieldCheckIcon aria-hidden />
                    <AlertDescription>
                      {m.admin_proxies_servers_ssh_onboarding_v2_tofu_note()}
                    </AlertDescription>
                  </Alert>
                )}

                <Collapsible>
                  <CollapsibleTrigger className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground">
                    <ChevronDownIcon className="size-3.5" />
                    {m.admin_proxies_servers_ssh_onboarding_v2_manual_pin_toggle()}
                  </CollapsibleTrigger>
                  <CollapsiblePanel className="pt-3">
                    <div className="grid gap-3 sm:grid-cols-[12rem_1fr_auto] sm:items-end">
                      <Field>
                        <FieldLabel htmlFor="ssh-pin-alg">
                          {m.admin_proxies_servers_ssh_onboarding_manual_algorithm()}
                        </FieldLabel>
                        <Select
                          items={HOST_KEY_ALGORITHM_OPTIONS.map((alg) => ({
                            value: alg,
                            label: alg,
                          }))}
                          value={pinAlgorithm}
                          onValueChange={(next) =>
                            setPinAlgorithm(next as SshHostKeyAlgorithm)
                          }
                        >
                          <SelectTrigger id="ssh-pin-alg">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectPopup>
                            {HOST_KEY_ALGORITHM_OPTIONS.map((alg) => (
                              <SelectItem key={alg} value={alg}>
                                {alg}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      </Field>
                      <Field>
                        <FieldLabel htmlFor="ssh-pin-fp">
                          {m.admin_proxies_servers_ssh_onboarding_manual_fingerprint()}
                        </FieldLabel>
                        <Input
                          id="ssh-pin-fp"
                          value={pinFingerprint}
                          onValueChange={setPinFingerprint}
                          placeholder="SHA256:..."
                          className="font-mono"
                        />
                      </Field>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={addManualPin}
                      >
                        <PlusIcon />
                        {m.admin_proxies_servers_ssh_onboarding_manual_add()}
                      </Button>
                    </div>
                    {pinError ? (
                      <p className="mt-2 text-xs text-destructive">
                        {pinError}
                      </p>
                    ) : null}
                  </CollapsiblePanel>
                </Collapsible>

                {stepError ? (
                  <Alert variant="error">
                    <AlertTitle>
                      {m.admin_proxies_servers_ssh_onboarding_verify_error_title()}
                    </AlertTitle>
                    <AlertDescription>{stepError}</AlertDescription>
                  </Alert>
                ) : null}

                <div className="flex flex-wrap items-center gap-2 border-t pt-4">
                  <Button
                    loading={verifyMutation.isPending}
                    onClick={() => verifyMutation.mutate(draft.id)}
                  >
                    <LockKeyholeIcon />
                    {m.admin_proxies_servers_ssh_onboarding_v2_verify_action()}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={handleBackToStepOne}
                  >
                    {m.admin_proxies_servers_ssh_onboarding_back()}
                  </Button>
                </div>
              </>
            )
          ) : step === 3 && committedServerId ? (
            <>
              <Alert variant="success">
                <CheckCircle2Icon aria-hidden />
                <AlertTitle>
                  {m.admin_proxies_servers_ssh_onboarding_complete_title()}
                </AlertTitle>
                <AlertDescription>
                  {m.admin_proxies_servers_ssh_onboarding_v2_complete_description()}
                </AlertDescription>
              </Alert>

              <div className="flex flex-wrap gap-2">
                <Button
                  render={
                    <Link
                      to="/admin/servers/$serverId/terminal"
                      params={{ serverId: committedServerId }}
                    />
                  }
                >
                  <TerminalIcon />
                  {m.admin_proxies_servers_ssh_onboarding_open_terminal()}
                </Button>
                <Button
                  variant="outline"
                  render={
                    <Link
                      to="/admin/servers/$serverId/connection"
                      params={{ serverId: committedServerId }}
                    />
                  }
                >
                  {m.admin_proxies_servers_ssh_onboarding_open_connection()}
                </Button>
                <Button
                  variant="ghost"
                  render={
                    <Link
                      to="/admin/servers/$serverId"
                      params={{ serverId: committedServerId }}
                    />
                  }
                >
                  {m.admin_proxies_servers_ssh_onboarding_open_workspace()}
                </Button>
              </div>
            </>
          ) : null}
        </CardPanel>
      </Card>
    </section>
  );
}
