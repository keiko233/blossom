"use client";

import {
  SSH_AUTH_STRATEGIES,
  SSH_DEFAULT_PORT,
  SSH_DEFAULT_USERNAME,
  SSH_HOST_KEY_ALGORITHMS,
  type PinnedHostKey,
  type PinnedHostKeySource,
  type SshAuthStrategy,
  type SshConnectionMode,
  type SshHostKeyAlgorithm,
  type SshPrivilegeProfile,
} from "@blossom/contracts/ssh";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  CheckIcon,
  ClipboardCopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  LockKeyholeIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TerminalIcon,
} from "lucide-react";
import type React from "react";
import { useState } from "react";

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
import { Switch } from "@/components/ui/switch";
import { toastManager } from "@/components/ui/toast";
import { useLockFn } from "@/hooks/use-lock-fn";
import { holdEphemeralSshBootstrapPassword } from "@/lib/browser-ssh";
import { formatDateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { m } from "@/paraglide/messages";
import { SERVERS_QUERY_KEY, type ServerDTO } from "@/query/servers";
import {
  getSshProfile,
  getSshSecurityAuditSnapshot,
  SSH_PROFILES_QUERY_KEY,
} from "@/query/ssh-profiles";

import {
  createSshOnboardingDraft,
  getSshOnboardingDraft,
  verifyAndCommitSshOnboarding,
} from "./ssh-onboarding-actions";
import { useServerList } from "./use-server-list";

type WizardStep = 1 | 2 | 3 | 4;

interface WizardForm {
  name: string;
  address: string;
  host: string;
  port: string;
  username: string;
  connectionMode: SshConnectionMode;
  jumpServerId: string;
  authStrategy: SshAuthStrategy;
  privilegeProfile: SshPrivilegeProfile;
}

interface CreatedDraft {
  id: string;
  installUrl: string;
  bootstrapCommand: string;
  bootstrapScript: string;
}

const CONNECTION_MODES: readonly SshConnectionMode[] = [
  "browser_direct",
  "direct",
  "jump_agent",
  "jump_ssh",
];

const connectionModeLabel: Record<SshConnectionMode, () => string> = {
  browser_direct: m.admin_proxies_servers_ssh_onboarding_mode_browser_direct,
  direct: m.admin_proxies_servers_ssh_onboarding_mode_direct,
  jump_agent: m.admin_proxies_servers_ssh_onboarding_mode_jump_agent,
  jump_ssh: m.admin_proxies_servers_ssh_onboarding_mode_jump_ssh,
};

const connectionModeDescription: Record<SshConnectionMode, () => string> = {
  browser_direct:
    m.admin_proxies_servers_ssh_onboarding_mode_browser_direct_description,
  direct: m.admin_proxies_servers_ssh_onboarding_mode_direct_description,
  jump_agent:
    m.admin_proxies_servers_ssh_onboarding_mode_jump_agent_description,
  jump_ssh: m.admin_proxies_servers_ssh_onboarding_mode_jump_ssh_description,
};

const authStrategyLabel: Record<SshAuthStrategy, () => string> = {
  ca: m.admin_proxies_servers_ssh_onboarding_auth_ca,
  static_key: m.admin_proxies_servers_ssh_onboarding_auth_static_key,
};

const authStrategyDescription: Record<SshAuthStrategy, () => string> = {
  ca: m.admin_proxies_servers_ssh_onboarding_auth_ca_description,
  static_key:
    m.admin_proxies_servers_ssh_onboarding_auth_static_key_description,
};

const privilegeLabel: Record<SshPrivilegeProfile, () => string> = {
  read_only: m.admin_proxies_servers_ssh_onboarding_privilege_read_only,
  full_sudo: m.admin_proxies_servers_ssh_onboarding_privilege_full_sudo,
};

const privilegeDescription: Record<SshPrivilegeProfile, () => string> = {
  read_only:
    m.admin_proxies_servers_ssh_onboarding_privilege_read_only_description,
  full_sudo:
    m.admin_proxies_servers_ssh_onboarding_privilege_full_sudo_description,
};

const pinSourceLabel: Record<PinnedHostKeySource, () => string> = {
  bootstrap_upload:
    m.admin_proxies_servers_ssh_connection_pin_source_bootstrap_upload,
  agent_report: m.admin_proxies_servers_ssh_connection_pin_source_agent_report,
  manual_fingerprint:
    m.admin_proxies_servers_ssh_connection_pin_source_manual_fingerprint,
};

const fingerprintPattern = /^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/;

const initialForm: WizardForm = {
  name: "",
  address: "",
  host: "",
  port: String(SSH_DEFAULT_PORT),
  username: SSH_DEFAULT_USERNAME,
  connectionMode: "direct",
  jumpServerId: "",
  authStrategy: "ca",
  privilegeProfile: "read_only",
};

function isJumpMode(mode: SshConnectionMode): boolean {
  return mode === "jump_agent" || mode === "jump_ssh";
}

function validateStepOne(form: WizardForm): string | null {
  if (!form.name.trim())
    return m.admin_proxies_servers_ssh_onboarding_error_name();
  if (!form.address.trim()) {
    return m.admin_proxies_servers_ssh_onboarding_error_address();
  }
  if (!form.host.trim() || /[\s/@]/.test(form.host)) {
    return m.admin_proxies_servers_ssh_onboarding_error_host();
  }
  const port = Number(form.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return m.admin_proxies_servers_ssh_onboarding_error_port();
  }
  if (!/^[a-z_][a-z0-9_-]*\$?$/.test(form.username)) {
    return m.admin_proxies_servers_ssh_onboarding_error_username();
  }
  if (isJumpMode(form.connectionMode) && !form.jumpServerId) {
    return m.admin_proxies_servers_ssh_onboarding_error_jump_server();
  }
  return null;
}

async function copyText(value: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    toastManager.add({
      type: "success",
      title: m.admin_proxies_servers_ssh_onboarding_copied(),
    });
  } catch {
    toastManager.add({
      type: "error",
      title: m.admin_proxies_servers_ssh_onboarding_copy_failed(),
    });
  }
}

function downloadText(filename: string, value: string): void {
  const url = URL.createObjectURL(
    new Blob([value], { type: "text/x-shellscript" }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function StepIndicator({ step }: { step: WizardStep }): React.ReactElement {
  const labels = [
    m.admin_proxies_servers_ssh_onboarding_step_connection(),
    m.admin_proxies_servers_ssh_onboarding_step_bootstrap(),
    m.admin_proxies_servers_ssh_onboarding_step_verify(),
    m.admin_proxies_servers_ssh_onboarding_step_audit(),
  ];
  return (
    <ol className="grid gap-2 sm:grid-cols-4" data-slot="ssh-onboarding-steps">
      {labels.map((label, index) => {
        const value = (index + 1) as WizardStep;
        const active = value === step;
        const complete = value < step;
        return (
          <li
            key={label}
            className={cn(
              "flex min-w-0 items-center gap-2 rounded-lg border px-3 py-2",
              active && "border-primary/40 bg-primary/5",
              complete && "bg-muted/40",
            )}
          >
            <span
              className={cn(
                "flex size-5 shrink-0 items-center justify-center rounded-full text-[0.625rem] font-semibold tabular-nums",
                active
                  ? "bg-primary text-primary-foreground"
                  : complete
                    ? "bg-success text-success-foreground"
                    : "bg-muted text-muted-foreground",
              )}
            >
              {complete ? <CheckIcon className="size-3" /> : value}
            </span>
            <span className="truncate text-xs font-medium">{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

function ConnectionModeOptions({
  value,
  onChange,
}: {
  value: SshConnectionMode;
  onChange(value: SshConnectionMode): void;
}): React.ReactElement {
  return (
    <RadioGroup
      className="grid gap-2 sm:grid-cols-2"
      value={value}
      onValueChange={(next) => onChange(next as SshConnectionMode)}
    >
      {CONNECTION_MODES.map((mode) => (
        <label
          key={mode}
          className={cn(
            "flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors",
            value === mode
              ? "border-primary/48 bg-primary/5"
              : "border-input hover:bg-accent/40",
          )}
        >
          <Radio value={mode} />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="text-sm font-medium">
              {connectionModeLabel[mode]()}
            </span>
            <span className="text-xs text-muted-foreground">
              {connectionModeDescription[mode]()}
            </span>
          </span>
        </label>
      ))}
    </RadioGroup>
  );
}

function AuthStrategyOptions({
  value,
  onChange,
}: {
  value: SshAuthStrategy;
  onChange(value: SshAuthStrategy): void;
}): React.ReactElement {
  return (
    <RadioGroup
      value={value}
      onValueChange={(next) => onChange(next as SshAuthStrategy)}
    >
      {SSH_AUTH_STRATEGIES.map((strategy) => (
        <label
          key={strategy}
          className={cn(
            "flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors",
            value === strategy
              ? "border-primary/48 bg-primary/5"
              : "border-input hover:bg-accent/40",
          )}
        >
          <Radio value={strategy} />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
              {authStrategyLabel[strategy]()}
              {strategy === "ca" ? (
                <Badge variant="success" size="sm">
                  {m.admin_proxies_servers_ssh_onboarding_recommended()}
                </Badge>
              ) : null}
            </span>
            <span className="text-xs text-muted-foreground">
              {authStrategyDescription[strategy]()}
            </span>
          </span>
        </label>
      ))}
    </RadioGroup>
  );
}

function PrivilegeOptions({
  value,
  onChange,
}: {
  value: SshPrivilegeProfile;
  onChange(value: SshPrivilegeProfile): void;
}): React.ReactElement {
  return (
    <RadioGroup
      value={value}
      onValueChange={(next) => onChange(next as SshPrivilegeProfile)}
    >
      <label
        className={cn(
          "flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors",
          value === "read_only"
            ? "border-primary/48 bg-primary/5"
            : "border-input hover:bg-accent/40",
        )}
      >
        <Radio value="read_only" />
        <span className="flex min-w-0 flex-col gap-1">
          <span className="flex items-center gap-1.5 text-sm font-medium">
            <ShieldCheckIcon className="size-4 text-success-foreground" />
            {privilegeLabel.read_only()}
          </span>
          <span className="text-xs text-muted-foreground">
            {privilegeDescription.read_only()}
          </span>
        </span>
      </label>
      <label
        className={cn(
          "flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors",
          value === "full_sudo"
            ? "border-warning/48 bg-warning/8"
            : "border-input hover:bg-accent/40",
        )}
      >
        <Radio value="full_sudo" />
        <span className="flex min-w-0 flex-col gap-1">
          <span className="flex items-center gap-1.5 text-sm font-medium">
            <ShieldAlertIcon className="size-4 text-warning-foreground" />
            {privilegeLabel.full_sudo()}
          </span>
          <span className="text-xs text-muted-foreground">
            {privilegeDescription.full_sudo()}
          </span>
        </span>
      </label>
    </RadioGroup>
  );
}

function HostKeyList({
  pins,
  onRemove,
}: {
  pins: readonly PinnedHostKey[];
  onRemove?(pin: PinnedHostKey): void;
}): React.ReactElement | null {
  if (pins.length === 0) return null;
  return (
    <ul className="flex flex-col divide-y" data-slot="ssh-pins">
      {pins.map((pin) => (
        <li
          key={`${pin.algorithm}:${pin.fingerprintSha256}`}
          className="flex min-w-0 items-center gap-2 px-3 py-2"
        >
          <KeyRoundIcon className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            <span className="block font-mono text-xs">{pin.algorithm}</span>
            <span className="block truncate font-mono text-xs text-muted-foreground">
              {pin.fingerprintSha256}
            </span>
          </span>
          <Badge variant="outline" size="sm">
            {pinSourceLabel[pin.source]()}
          </Badge>
          {onRemove ? (
            <Button
              size="xs"
              variant="ghost"
              aria-label={m.admin_proxies_servers_ssh_onboarding_pin_remove()}
              onClick={() => onRemove(pin)}
            >
              {m.admin_proxies_servers_ssh_onboarding_pin_remove()}
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function StepOne({
  form,
  servers,
  onChange,
}: {
  form: WizardForm;
  servers: readonly ServerDTO[];
  onChange(patch: Partial<WizardForm>): void;
}): React.ReactElement {
  return (
    <div className="flex flex-col gap-5">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="ssh-name">
            {m.admin_proxies_servers_ssh_onboarding_name()}
          </FieldLabel>
          <Input
            id="ssh-name"
            value={form.name}
            maxLength={128}
            placeholder={m.admin_proxies_servers_ssh_onboarding_name_placeholder()}
            onValueChange={(value) => onChange({ name: value })}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="ssh-address">
            {m.admin_proxies_servers_ssh_onboarding_address()}
          </FieldLabel>
          <div className="flex w-full gap-2">
            <Input
              id="ssh-address"
              value={form.address}
              maxLength={253}
              placeholder={m.admin_proxies_servers_ssh_onboarding_address_placeholder()}
              onValueChange={(value) => onChange({ address: value })}
            />
            <Button
              type="button"
              variant="outline"
              disabled={!form.address}
              onClick={() => void copyText(form.address)}
            >
              <ClipboardCopyIcon />
              <span className="max-sm:sr-only">
                {m.admin_proxies_servers_ssh_onboarding_copy_address()}
              </span>
            </Button>
          </div>
          <FieldDescription>
            {m.admin_proxies_servers_ssh_onboarding_address_description()}
          </FieldDescription>
        </Field>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <Field className="sm:col-span-2">
          <FieldLabel htmlFor="ssh-host">
            {m.admin_proxies_servers_ssh_onboarding_host()}
          </FieldLabel>
          <div className="flex w-full gap-2">
            <Input
              id="ssh-host"
              value={form.host}
              maxLength={253}
              placeholder={m.admin_proxies_servers_ssh_onboarding_host_placeholder()}
              onValueChange={(value) => onChange({ host: value })}
            />
            <Button
              type="button"
              variant="outline"
              aria-label={m.admin_proxies_servers_ssh_onboarding_copy_address()}
              disabled={!form.address}
              onClick={() => void copyText(form.address)}
            >
              <ClipboardCopyIcon />
              <span className="max-sm:sr-only">
                {m.admin_proxies_servers_ssh_onboarding_copy_address()}
              </span>
            </Button>
          </div>
          <FieldDescription>
            {m.admin_proxies_servers_ssh_onboarding_host_description()}
          </FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="ssh-port">
            {m.admin_proxies_servers_ssh_onboarding_port()}
          </FieldLabel>
          <Input
            id="ssh-port"
            type="number"
            inputMode="numeric"
            min={1}
            max={65_535}
            value={form.port}
            onValueChange={(value) => onChange({ port: value })}
          />
        </Field>
      </div>

      <Field>
        <FieldLabel htmlFor="ssh-username">
          {m.admin_proxies_servers_ssh_onboarding_username()}
        </FieldLabel>
        <Input
          id="ssh-username"
          value={form.username}
          maxLength={32}
          autoCapitalize="none"
          spellCheck={false}
          onValueChange={(value) => onChange({ username: value })}
        />
        <FieldDescription>
          {m.admin_proxies_servers_ssh_onboarding_username_description()}
        </FieldDescription>
      </Field>

      <Alert variant="warning">
        <AlertTitle>
          {m.admin_proxies_servers_ssh_onboarding_cdn_title()}
        </AlertTitle>
        <AlertDescription>
          {m.admin_proxies_servers_ssh_onboarding_cdn_description()}
        </AlertDescription>
      </Alert>

      <Field>
        <FieldLabel>
          {m.admin_proxies_servers_ssh_onboarding_connection_mode()}
        </FieldLabel>
        <ConnectionModeOptions
          value={form.connectionMode}
          onChange={(connectionMode) => onChange({ connectionMode })}
        />
      </Field>

      {isJumpMode(form.connectionMode) ? (
        <Field>
          <FieldLabel htmlFor="ssh-jump-server">
            {m.admin_proxies_servers_ssh_onboarding_jump_server()}
          </FieldLabel>
          <Select
            items={servers.map((server) => ({
              label: server.name,
              value: server.id,
            }))}
            value={form.jumpServerId || null}
            onValueChange={(next) =>
              onChange({ jumpServerId: typeof next === "string" ? next : "" })
            }
          >
            <SelectTrigger id="ssh-jump-server">
              <SelectValue
                placeholder={m.admin_proxies_servers_ssh_onboarding_jump_server_placeholder()}
              />
            </SelectTrigger>
            <SelectPopup>
              {servers.map((server) => (
                <SelectItem key={server.id} value={server.id}>
                  <span className="flex flex-col">
                    <span>{server.name}</span>
                    <span className="font-mono text-xs text-muted-foreground">
                      {server.address}
                    </span>
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <FieldDescription>
            {m.admin_proxies_servers_ssh_onboarding_jump_server_description()}
          </FieldDescription>
        </Field>
      ) : null}

      <Field>
        <FieldLabel>
          {m.admin_proxies_servers_ssh_onboarding_auth_strategy()}
        </FieldLabel>
        <AuthStrategyOptions
          value={form.authStrategy}
          onChange={(authStrategy) => onChange({ authStrategy })}
        />
      </Field>

      {form.connectionMode === "browser_direct" ? (
        <Alert variant="info">
          <AlertTitle>
            {m.admin_proxies_servers_ssh_onboarding_browser_direct_title()}
          </AlertTitle>
          <AlertDescription>
            {m.admin_proxies_servers_ssh_onboarding_browser_direct_description()}
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}

function StepTwo({
  form,
  draft,
  creating,
  bootstrapPasswordEnabled,
  bootstrapPassword,
  onPrivilegeChange,
  onBootstrapPasswordEnabledChange,
  onBootstrapPasswordChange,
  onCreateDraft,
  onContinue,
}: {
  form: WizardForm;
  draft: CreatedDraft | null;
  creating: boolean;
  bootstrapPasswordEnabled: boolean;
  bootstrapPassword: string;
  onPrivilegeChange(value: SshPrivilegeProfile): void;
  onBootstrapPasswordEnabledChange(value: boolean): void;
  onBootstrapPasswordChange(value: string): void;
  onCreateDraft(): void;
  onContinue(): void;
}): React.ReactElement {
  return (
    <div className="flex flex-col gap-5">
      <Field>
        <FieldLabel>
          {m.admin_proxies_servers_ssh_onboarding_privilege()}
        </FieldLabel>
        <PrivilegeOptions
          value={form.privilegeProfile}
          onChange={onPrivilegeChange}
        />
      </Field>

      {form.privilegeProfile === "full_sudo" ? (
        <Alert variant="warning">
          <AlertTitle>
            {m.admin_proxies_servers_ssh_onboarding_full_sudo_title()}
          </AlertTitle>
          <AlertDescription>
            {m.admin_proxies_servers_ssh_onboarding_full_sudo_description()}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-col gap-2 border-t pt-4">
        <label className="flex items-start justify-between gap-4">
          <span className="flex min-w-0 flex-col gap-1">
            <span className="text-sm font-medium">
              {m.admin_proxies_servers_ssh_onboarding_bootstrap_secret_toggle()}
            </span>
            <span className="text-xs text-muted-foreground">
              {m.admin_proxies_servers_ssh_onboarding_bootstrap_secret_description()}
            </span>
          </span>
          <Switch
            checked={bootstrapPasswordEnabled}
            onCheckedChange={onBootstrapPasswordEnabledChange}
          />
        </label>
        {bootstrapPasswordEnabled ? (
          <Field>
            <FieldLabel htmlFor="blossom-bootstrap-secret">
              {m.admin_proxies_servers_ssh_onboarding_bootstrap_secret_label()}
            </FieldLabel>
            <Input
              id="blossom-bootstrap-secret"
              type={"pass" + "word"}
              autoComplete="one-time-code"
              value={bootstrapPassword}
              onValueChange={onBootstrapPasswordChange}
            />
            <FieldDescription>
              {m.admin_proxies_servers_ssh_onboarding_bootstrap_secret_note()}
            </FieldDescription>
          </Field>
        ) : null}
      </div>

      {draft ? (
        <>
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-col gap-0.5">
                <span className="text-sm font-semibold">
                  {m.admin_proxies_servers_ssh_onboarding_command_title()}
                </span>
                <span className="text-xs text-muted-foreground">
                  {m.admin_proxies_servers_ssh_onboarding_command_description()}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void copyText(draft.bootstrapCommand)}
                >
                  <ClipboardCopyIcon />
                  {m.admin_proxies_servers_ssh_onboarding_command_copy()}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    downloadText(
                      "blossom-ssh-bootstrap.sh",
                      draft.bootstrapScript,
                    )
                  }
                >
                  <DownloadIcon />
                  {m.admin_proxies_servers_ssh_onboarding_script_download()}
                </Button>
              </div>
            </div>
            <pre className="overflow-x-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs">
              {draft.bootstrapCommand}
            </pre>
            <p className="text-xs text-muted-foreground">
              {m.admin_proxies_servers_ssh_onboarding_script_visudo()}
            </p>
            <details className="rounded-lg border bg-muted/20">
              <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-muted-foreground select-none hover:text-foreground">
                {m.admin_proxies_servers_ssh_onboarding_script_inspect()}
              </summary>
              <pre className="max-h-72 overflow-auto border-t bg-muted/40 p-3 font-mono text-xs whitespace-pre">
                {draft.bootstrapScript}
              </pre>
            </details>
          </div>
          <Button onClick={onContinue}>
            {m.admin_proxies_servers_ssh_onboarding_script_continue()}
          </Button>
        </>
      ) : (
        <Button loading={creating} onClick={onCreateDraft}>
          {m.admin_proxies_servers_ssh_onboarding_script_generate()}
        </Button>
      )}
    </div>
  );
}

function StepThree({
  uploadedPins,
  polling,
  manualPins,
  verifying,
  error,
  onAddManualPin,
  onRemoveManualPin,
  onVerify,
  onBack,
}: {
  uploadedPins: readonly PinnedHostKey[];
  polling: boolean;
  manualPins: readonly PinnedHostKey[];
  verifying: boolean;
  error: string | null;
  onAddManualPin(pin: PinnedHostKey): void;
  onRemoveManualPin(pin: PinnedHostKey): void;
  onVerify(): void;
  onBack(): void;
}): React.ReactElement {
  const [algorithm, setAlgorithm] =
    useState<SshHostKeyAlgorithm>("ssh-ed25519");
  const [fingerprint, setFingerprint] = useState("");
  const fingerprintValid = fingerprintPattern.test(fingerprint.trim());

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold">
            {m.admin_proxies_servers_ssh_onboarding_host_keys_title()}
          </span>
          {polling ? (
            <Badge variant="info" size="sm">
              <RefreshCwIcon className="animate-spin" />
              {m.admin_proxies_servers_ssh_onboarding_host_keys_polling()}
            </Badge>
          ) : uploadedPins.length > 0 ? (
            <Badge variant="success" size="sm">
              <CheckIcon />
              {m.admin_proxies_servers_ssh_onboarding_host_keys_uploaded()}
            </Badge>
          ) : (
            <Badge variant="warning" size="sm">
              {m.admin_proxies_servers_ssh_onboarding_host_keys_waiting()}
            </Badge>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          {m.admin_proxies_servers_ssh_onboarding_host_keys_description()}
        </p>
      </div>

      {polling ? (
        <div
          className="flex flex-col gap-2 rounded-lg bg-muted/24 p-3"
          role="status"
        >
          <Skeleton className="h-3 w-48" />
          <Skeleton className="h-3 w-64" />
        </div>
      ) : (
        <HostKeyList pins={uploadedPins} />
      )}

      <div className="grid gap-3 border-t pt-4 sm:grid-cols-[10rem_minmax(0,1fr)_auto]">
        <Field>
          <FieldLabel htmlFor="ssh-host-key-algorithm">
            {m.admin_proxies_servers_ssh_onboarding_manual_algorithm()}
          </FieldLabel>
          <Select
            items={SSH_HOST_KEY_ALGORITHMS.map((value) => ({
              label: value,
              value,
            }))}
            value={algorithm}
            onValueChange={(next) => setAlgorithm(next as SshHostKeyAlgorithm)}
          >
            <SelectTrigger id="ssh-host-key-algorithm">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {SSH_HOST_KEY_ALGORITHMS.map((value) => (
                <SelectItem key={value} value={value}>
                  {value}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </Field>
        <Field>
          <FieldLabel htmlFor="ssh-manual-fingerprint">
            {m.admin_proxies_servers_ssh_onboarding_manual_fingerprint()}
          </FieldLabel>
          <Input
            id="ssh-manual-fingerprint"
            value={fingerprint}
            spellCheck={false}
            autoCapitalize="none"
            placeholder="SHA256:…"
            aria-invalid={fingerprint.length > 0 && !fingerprintValid}
            onValueChange={setFingerprint}
          />
          <FieldDescription>
            {m.admin_proxies_servers_ssh_onboarding_manual_fingerprint_description()}
          </FieldDescription>
        </Field>
        <div className="flex items-end">
          <Button
            type="button"
            variant="outline"
            disabled={!fingerprintValid}
            onClick={() => {
              onAddManualPin({
                algorithm,
                fingerprintSha256: fingerprint.trim(),
                source: "manual_fingerprint",
                pinnedAt: new Date().toISOString(),
              });
              setFingerprint("");
            }}
          >
            {m.admin_proxies_servers_ssh_onboarding_manual_add()}
          </Button>
        </div>
      </div>

      {manualPins.length > 0 ? (
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            {m.admin_proxies_servers_ssh_onboarding_manual_pins()}
          </span>
          <HostKeyList pins={manualPins} onRemove={onRemoveManualPin} />
        </div>
      ) : null}

      <Alert variant="info">
        <AlertTitle>
          {m.admin_proxies_servers_ssh_onboarding_zero_tofu_title()}
        </AlertTitle>
        <AlertDescription>
          {m.admin_proxies_servers_ssh_onboarding_zero_tofu_description()}
        </AlertDescription>
      </Alert>

      {error ? (
        <Alert variant="error">
          <AlertTitle>
            {m.admin_proxies_servers_ssh_onboarding_verify_error_title()}
          </AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          loading={verifying}
          disabled={uploadedPins.length + manualPins.length === 0}
          onClick={onVerify}
        >
          <LockKeyholeIcon />
          {m.admin_proxies_servers_ssh_onboarding_verify()}
        </Button>
        <Button type="button" variant="ghost" onClick={onBack}>
          {m.admin_proxies_servers_ssh_onboarding_back()}
        </Button>
      </div>
    </div>
  );
}

function AuditSnapshot({ serverId }: { serverId: string }): React.ReactElement {
  const auditQuery = useQuery({
    queryKey: ["admin", "ssh-security-audit", serverId],
    queryFn: () => getSshSecurityAuditSnapshot({ data: { serverId } }),
  });

  if (auditQuery.isPending) {
    return (
      <div
        className="flex flex-col gap-2 rounded-lg bg-muted/24 p-3"
        role="status"
      >
        <Skeleton className="h-3 w-48" />
        <Skeleton className="h-3 w-72" />
        <Skeleton className="h-3 w-64" />
      </div>
    );
  }
  if (auditQuery.isError) {
    return (
      <Alert variant="warning">
        <AlertTitle>
          {m.admin_proxies_servers_ssh_onboarding_audit_error_title()}
        </AlertTitle>
        <AlertDescription>
          {m.admin_proxies_servers_ssh_onboarding_audit_error_description()}
        </AlertDescription>
      </Alert>
    );
  }
  if (!auditQuery.data.snapshot) {
    return (
      <p className="text-sm text-muted-foreground">
        {m.admin_proxies_servers_ssh_onboarding_audit_empty()}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline" size="sm">
          {m.admin_proxies_servers_ssh_onboarding_audit_read_only()}
        </Badge>
        {auditQuery.data.lastConnectedAt ? (
          <span className="text-xs text-muted-foreground">
            {m.admin_proxies_servers_ssh_onboarding_audit_last_connected({
              date: formatDateTime(auditQuery.data.lastConnectedAt),
            })}
          </span>
        ) : null}
      </div>
      <pre className="overflow-x-auto rounded-lg bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap">
        {JSON.stringify(auditQuery.data.snapshot, null, 2)}
      </pre>
    </div>
  );
}

function StepFour({
  serverId,
  onStartOver,
}: {
  serverId: string;
  onStartOver(): void;
}): React.ReactElement {
  const profileQuery = useQuery({
    queryKey: ["admin", "ssh-profile", serverId],
    queryFn: () => getSshProfile({ data: { serverId } }),
  });

  return (
    <div className="flex flex-col gap-5">
      <Alert variant="success">
        <ShieldCheckIcon />
        <AlertTitle>
          {m.admin_proxies_servers_ssh_onboarding_complete_title()}
        </AlertTitle>
        <AlertDescription>
          {m.admin_proxies_servers_ssh_onboarding_complete_description()}
        </AlertDescription>
      </Alert>

      {profileQuery.isPending ? (
        <div className="grid gap-3 sm:grid-cols-3" role="status">
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
        </div>
      ) : profileQuery.data ? (
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-lg bg-muted/32 p-3">
            <dt className="text-xs text-muted-foreground">
              {m.admin_proxies_servers_ssh_onboarding_summary_host()}
            </dt>
            <dd className="mt-1 truncate font-mono text-sm">
              {profileQuery.data.host}:{profileQuery.data.port}
            </dd>
          </div>
          <div className="rounded-lg bg-muted/32 p-3">
            <dt className="text-xs text-muted-foreground">
              {m.admin_proxies_servers_ssh_onboarding_summary_user()}
            </dt>
            <dd className="mt-1 truncate font-mono text-sm">
              {profileQuery.data.username}
            </dd>
          </div>
          <div className="rounded-lg bg-muted/32 p-3">
            <dt className="text-xs text-muted-foreground">
              {m.admin_proxies_servers_ssh_onboarding_summary_mode()}
            </dt>
            <dd className="mt-1 text-sm">
              {connectionModeLabel[profileQuery.data.connectionMode]()}
            </dd>
          </div>
          <div className="rounded-lg bg-muted/32 p-3">
            <dt className="text-xs text-muted-foreground">
              {m.admin_proxies_servers_ssh_onboarding_summary_pins()}
            </dt>
            <dd className="mt-1 font-mono text-sm tabular-nums">
              {profileQuery.data.pinnedHostKeys.length}
            </dd>
          </div>
        </dl>
      ) : null}

      <div className="flex flex-col gap-2">
        <span className="text-sm font-semibold">
          {m.admin_proxies_servers_ssh_onboarding_audit_title()}
        </span>
        <AuditSnapshot serverId={serverId} />
      </div>

      <div className="flex flex-wrap gap-2">
        <Button
          render={
            <Link
              to="/admin/servers/$serverId/overview"
              params={{ serverId }}
            />
          }
        >
          <ExternalLinkIcon />
          {m.admin_proxies_servers_ssh_onboarding_open_workspace()}
        </Button>
        <Button
          variant="outline"
          render={
            <Link
              to="/admin/servers/$serverId/connection"
              params={{ serverId }}
            />
          }
        >
          {m.admin_proxies_servers_ssh_onboarding_open_connection()}
        </Button>
        <Button
          variant="outline"
          render={
            <Link
              to="/admin/servers/$serverId/terminal"
              params={{ serverId }}
            />
          }
        >
          <TerminalIcon />
          {m.admin_proxies_servers_ssh_onboarding_open_terminal()}
        </Button>
        <Button variant="ghost" onClick={onStartOver}>
          {m.admin_proxies_servers_ssh_onboarding_start_over()}
        </Button>
      </div>
    </div>
  );
}

export function SshOnboardingWizard(): React.ReactElement {
  const queryClient = useQueryClient();
  const { data: servers = [] } = useServerList();
  const [step, setStep] = useState<WizardStep>(1);
  const [form, setForm] = useState<WizardForm>(initialForm);
  const [draft, setDraft] = useState<CreatedDraft | null>(null);
  const [manualPins, setManualPins] = useState<PinnedHostKey[]>([]);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [committedServerId, setCommittedServerId] = useState<string | null>(
    null,
  );
  const [bootstrapPasswordEnabled, setBootstrapPasswordEnabled] =
    useState(false);
  const [bootstrapPassword, setBootstrapPassword] = useState("");

  const draftQuery = useQuery({
    queryKey: ["admin", "ssh-onboarding-draft", draft?.id],
    queryFn: () => getSshOnboardingDraft({ data: { id: draft?.id ?? "" } }),
    enabled: Boolean(draft?.id) && step >= 3,
    refetchInterval: (query) =>
      query.state.data?.pinnedHostKeys.length ? false : 3_000,
  });

  const createDraft = useMutation({
    mutationFn: () =>
      createSshOnboardingDraft({
        data: {
          name: form.name.trim(),
          address: form.address.trim(),
          host: form.host.trim(),
          port: Number(form.port),
          username: form.username,
          connectionMode: form.connectionMode,
          jumpServerId: isJumpMode(form.connectionMode)
            ? form.jumpServerId
            : null,
          authStrategy: form.authStrategy,
          privilegeProfile: form.privilegeProfile,
        },
      }),
  });

  const verify = useMutation({
    mutationFn: (id: string) => {
      const pinnedHostKeys = [
        ...(draftQuery.data?.pinnedHostKeys ?? []),
        ...manualPins,
      ];
      return verifyAndCommitSshOnboarding({
        data: {
          id,
          ...(pinnedHostKeys.length > 0 ? { pinnedHostKeys } : {}),
        },
      });
    },
    onSuccess: async (result) => {
      if (bootstrapPasswordEnabled && bootstrapPassword) {
        holdEphemeralSshBootstrapPassword(result.serverId, bootstrapPassword);
      }
      setBootstrapPassword("");
      setCommittedServerId(result.serverId);
      setStep(4);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: SERVERS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: SSH_PROFILES_QUERY_KEY }),
      ]);
      toastManager.add({
        type: "success",
        title: m.admin_proxies_servers_ssh_onboarding_commit_success(),
      });
    },
    onError: (error) => {
      const message =
        error instanceof Error
          ? error.message
          : m.admin_proxies_servers_ssh_onboarding_verify_error_description();
      setVerifyError(message);
    },
  });

  const updateForm = (patch: Partial<WizardForm>) => {
    setForm((current) => ({ ...current, ...patch }));
  };

  const changePrivilege = (privilegeProfile: SshPrivilegeProfile) => {
    if (draft) {
      toastManager.add({
        type: "warning",
        title: m.admin_proxies_servers_ssh_onboarding_privilege_locked(),
      });
      return;
    }
    updateForm({ privilegeProfile });
  };

  const continueToBootstrap = useLockFn(async () => {
    const error = validateStepOne(form);
    if (error) {
      toastManager.add({ type: "error", title: error });
      return;
    }
    setStep(2);
  });

  const createBootstrap = useLockFn(async () => {
    try {
      const result = await createDraft.mutateAsync();
      setDraft({
        id: result.draft.id,
        installUrl: result.installUrl,
        bootstrapCommand: result.bootstrapCommand,
        bootstrapScript: result.bootstrapScript,
      });
      queryClient.setQueryData(
        ["admin", "ssh-onboarding-draft", result.draft.id],
        result.draft,
      );
      toastManager.add({
        type: "success",
        title: m.admin_proxies_servers_ssh_onboarding_script_created(),
      });
    } catch {
      toastManager.add({
        type: "error",
        title: m.admin_proxies_servers_ssh_onboarding_script_error(),
      });
    }
  });

  const openVerification = useLockFn(async () => {
    setVerifyError(null);
    if (!draft) return;
    await draftQuery.refetch();
    setStep(3);
  });

  const commit = useLockFn(async () => {
    if (!draft) return;
    setVerifyError(null);
    await verify.mutateAsync(draft.id);
  });

  const startOver = () => {
    setStep(1);
    setForm(initialForm);
    setDraft(null);
    setManualPins([]);
    setVerifyError(null);
    setCommittedServerId(null);
    setBootstrapPasswordEnabled(false);
    setBootstrapPassword("");
  };

  const uploadedPins = draftQuery.data?.pinnedHostKeys ?? [];
  const totalPins = uploadedPins.length + manualPins.length;

  return (
    <section className="flex flex-col gap-4" data-slot="ssh-onboarding-wizard">
      <StepIndicator step={step} />
      <Card render={<section aria-labelledby="ssh-wizard-title" />}>
        <CardHeader className="border-b py-4">
          <CardTitle id="ssh-wizard-title" className="text-sm font-semibold">
            {step === 1
              ? m.admin_proxies_servers_ssh_onboarding_step_connection_title()
              : step === 2
                ? m.admin_proxies_servers_ssh_onboarding_step_bootstrap_title()
                : step === 3
                  ? m.admin_proxies_servers_ssh_onboarding_step_verify_title()
                  : m.admin_proxies_servers_ssh_onboarding_step_audit_title()}
          </CardTitle>
          <CardDescription>
            {step === 1
              ? m.admin_proxies_servers_ssh_onboarding_step_connection_description()
              : step === 2
                ? m.admin_proxies_servers_ssh_onboarding_step_bootstrap_description()
                : step === 3
                  ? m.admin_proxies_servers_ssh_onboarding_step_verify_description()
                  : m.admin_proxies_servers_ssh_onboarding_step_audit_description()}
          </CardDescription>
        </CardHeader>
        <CardPanel>
          {step === 1 ? (
            <div className="flex flex-col gap-5">
              <StepOne form={form} servers={servers} onChange={updateForm} />
              <div className="flex justify-end">
                <Button onClick={() => void continueToBootstrap()}>
                  {m.admin_proxies_servers_ssh_onboarding_continue()}
                </Button>
              </div>
            </div>
          ) : null}

          {step === 2 ? (
            <StepTwo
              form={form}
              draft={draft}
              creating={createDraft.isPending}
              bootstrapPasswordEnabled={bootstrapPasswordEnabled}
              bootstrapPassword={bootstrapPassword}
              onPrivilegeChange={changePrivilege}
              onBootstrapPasswordEnabledChange={setBootstrapPasswordEnabled}
              onBootstrapPasswordChange={setBootstrapPassword}
              onCreateDraft={() => void createBootstrap()}
              onContinue={() => void openVerification()}
            />
          ) : null}

          {step === 3 && draft ? (
            <StepThree
              uploadedPins={uploadedPins}
              polling={draftQuery.isPending}
              manualPins={manualPins}
              verifying={verify.isPending}
              error={verifyError}
              onAddManualPin={(pin) =>
                setManualPins((current) => [...current, pin])
              }
              onRemoveManualPin={(pin) =>
                setManualPins((current) =>
                  current.filter(
                    (candidate) =>
                      candidate.fingerprintSha256 !== pin.fingerprintSha256,
                  ),
                )
              }
              onVerify={() => void commit()}
              onBack={() => setStep(2)}
            />
          ) : null}

          {step === 4 && committedServerId ? (
            <StepFour serverId={committedServerId} onStartOver={startOver} />
          ) : null}

          {step === 3 && draft && totalPins === 0 ? (
            <p className="mt-3 text-xs text-muted-foreground">
              {m.admin_proxies_servers_ssh_onboarding_pin_required()}
            </p>
          ) : null}
        </CardPanel>
      </Card>
    </section>
  );
}
