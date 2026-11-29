"use client";

import type {
  PinnedHostKey,
  PinnedHostKeySource,
  ServerSshProfileDTO,
} from "@blossom/contracts/ssh";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  BotIcon,
  FingerprintIcon,
  KeyRoundIcon,
  Link2OffIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  ShieldAlertIcon,
} from "lucide-react";
import type React from "react";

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
import { Confirm } from "@/components/ui/confirm";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { toastManager } from "@/components/ui/toast";
import { useLockFn } from "@/hooks/use-lock-fn";
import { formatDateTime } from "@/lib/format";
import { liveStateOf } from "@/lib/server-live-state";
import { m } from "@/paraglide/messages";
import type { ServerDTO } from "@/query/servers";
import {
  listSshKeys,
  rotateSshKey,
  SSH_KEYS_QUERY_KEY,
} from "@/query/ssh-keys";
import {
  getSshProfile,
  getSshSecurityAuditSnapshot,
  offboardSshProfile,
  SSH_PROFILES_QUERY_KEY,
  toggleSshEnabled,
} from "@/query/ssh-profiles";

const modeLabel: Record<ServerSshProfileDTO["connectionMode"], () => string> = {
  browser_direct: m.admin_proxies_servers_ssh_onboarding_mode_browser_direct,
  direct: m.admin_proxies_servers_ssh_onboarding_mode_direct,
  jump_agent: m.admin_proxies_servers_ssh_onboarding_mode_jump_agent,
  jump_ssh: m.admin_proxies_servers_ssh_onboarding_mode_jump_ssh,
};

const statusLabel: Record<ServerSshProfileDTO["status"], () => string> = {
  ready: m.admin_proxies_servers_ssh_connection_status_ready,
  error: m.admin_proxies_servers_ssh_connection_status_error,
  host_key_mismatch:
    m.admin_proxies_servers_ssh_connection_status_host_key_mismatch,
};

const statusVariant: Record<
  ServerSshProfileDTO["status"],
  "success" | "error" | "warning"
> = {
  ready: "success",
  error: "error",
  host_key_mismatch: "warning",
};

const privilegeLabel: Record<
  ServerSshProfileDTO["privilegeProfile"],
  () => string
> = {
  read_only: m.admin_proxies_servers_ssh_onboarding_privilege_read_only,
  full_sudo: m.admin_proxies_servers_ssh_onboarding_privilege_full_sudo,
};

const authLabel: Record<ServerSshProfileDTO["authStrategy"], () => string> = {
  ca: m.admin_proxies_servers_ssh_connection_auth_ca,
  static_key: m.admin_proxies_servers_ssh_connection_auth_static_key,
};

const pinSourceLabel: Record<PinnedHostKeySource, () => string> = {
  bootstrap_upload:
    m.admin_proxies_servers_ssh_connection_pin_source_bootstrap_upload,
  agent_report: m.admin_proxies_servers_ssh_connection_pin_source_agent_report,
  manual_fingerprint:
    m.admin_proxies_servers_ssh_connection_pin_source_manual_fingerprint,
};

function Fact({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm">
        {children}
      </dd>
    </div>
  );
}

function PinnedKeys({
  pins,
}: {
  pins: readonly PinnedHostKey[];
}): React.ReactElement {
  if (pins.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        {m.admin_proxies_servers_ssh_connection_pins_empty()}
      </p>
    );
  }
  return (
    <ul className="flex flex-col divide-y">
      {pins.map((pin) => (
        <li
          key={`${pin.algorithm}:${pin.fingerprintSha256}`}
          className="flex min-w-0 flex-col gap-1 px-3 py-2 sm:flex-row sm:items-center sm:gap-3"
        >
          <FingerprintIcon className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            <span className="block font-mono text-xs">{pin.algorithm}</span>
            <span className="block truncate font-mono text-[0.6875rem] text-muted-foreground">
              {pin.fingerprintSha256}
            </span>
          </span>
          <Badge variant="outline" size="sm">
            {pinSourceLabel[pin.source]()}
          </Badge>
        </li>
      ))}
    </ul>
  );
}

function SshAudit({ serverId }: { serverId: string }): React.ReactElement {
  const auditQuery = useQuery({
    queryKey: ["admin", "ssh-security-audit", serverId],
    queryFn: () => getSshSecurityAuditSnapshot({ data: { serverId } }),
  });

  if (auditQuery.isPending) {
    return (
      <div className="flex flex-col gap-2" role="status">
        <Skeleton className="h-3 w-48" />
        <Skeleton className="h-3 w-72" />
      </div>
    );
  }
  if (auditQuery.isError || !auditQuery.data.snapshot) {
    return (
      <p className="text-sm text-muted-foreground">
        {m.admin_proxies_servers_ssh_connection_audit_empty()}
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

function ProfileCard({
  server,
  profile,
}: {
  server: ServerDTO;
  profile: ServerSshProfileDTO;
}): React.ReactElement {
  const queryClient = useQueryClient();
  const keysQuery = useQuery({
    queryKey: SSH_KEYS_QUERY_KEY,
    queryFn: () => listSshKeys(),
    enabled: profile.authStrategy === "static_key",
  });

  const invalidateProfile = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: SSH_PROFILES_QUERY_KEY }),
      queryClient.invalidateQueries({
        queryKey: ["admin", "ssh-profile", server.id],
      }),
    ]);
  };

  const toggle = useMutation({
    mutationFn: (sshEnabled: boolean) =>
      toggleSshEnabled({ data: { serverId: server.id, sshEnabled } }),
    onSuccess: async () => {
      await invalidateProfile();
      toastManager.add({
        type: "success",
        title: m.admin_proxies_servers_ssh_connection_toggle_success(),
      });
    },
    onError: () => {
      toastManager.add({
        type: "error",
        title: m.admin_proxies_servers_ssh_connection_toggle_error(),
      });
    },
  });

  const rotate = useMutation({
    mutationFn: (id: string) => rotateSshKey({ data: id }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: SSH_KEYS_QUERY_KEY }),
        invalidateProfile(),
      ]);
      toastManager.add({
        type: "success",
        title: m.admin_proxies_servers_ssh_connection_rotate_success(),
      });
    },
    onError: () => {
      toastManager.add({
        type: "error",
        title: m.admin_proxies_servers_ssh_connection_rotate_error(),
      });
    },
  });

  const offboard = useMutation({
    mutationFn: () => offboardSshProfile({ data: { serverId: server.id } }),
    onSuccess: async () => {
      await invalidateProfile();
      toastManager.add({
        type: "success",
        title: m.admin_proxies_servers_ssh_connection_offboard_success(),
      });
    },
    onError: () => {
      toastManager.add({
        type: "error",
        title: m.admin_proxies_servers_ssh_connection_offboard_error(),
      });
    },
  });

  const requestRotate = useLockFn(async () => {
    if (!profile.sshKeyId) return;
    await Confirm.call({
      title: m.admin_proxies_servers_ssh_connection_rotate_confirm_title(),
      description:
        m.admin_proxies_servers_ssh_connection_rotate_confirm_description(),
      confirmLabel: m.admin_proxies_servers_ssh_connection_rotate(),
      cancelLabel: m.admin_proxies_servers_form_cancel(),
      onConfirm: () => rotate.mutateAsync(profile.sshKeyId!),
    });
  });

  const requestOffboard = useLockFn(async () => {
    await Confirm.call({
      title: m.admin_proxies_servers_ssh_connection_offboard_confirm_title(),
      description:
        m.admin_proxies_servers_ssh_connection_offboard_confirm_description(),
      confirmLabel: m.admin_proxies_servers_ssh_connection_offboard(),
      cancelLabel: m.admin_proxies_servers_form_cancel(),
      destructive: true,
      onConfirm: () => offboard.mutateAsync(),
    });
  });

  const sshKey = keysQuery.data?.find((key) => key.id === profile.sshKeyId);
  const agentAbsent = liveStateOf(server) === "agent_absent";

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {agentAbsent ? (
        <Alert variant="info">
          <BotIcon />
          <AlertTitle>
            {m.admin_proxies_servers_ssh_connection_agent_absent_title()}
          </AlertTitle>
          <AlertDescription>
            {m.admin_proxies_servers_ssh_connection_agent_absent_description()}
          </AlertDescription>
        </Alert>
      ) : null}

      <Card
        className="min-w-0"
        render={<section aria-labelledby="server-ssh-title" />}
      >
        <CardHeader className="border-b py-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 flex-col gap-1">
              <CardTitle
                id="server-ssh-title"
                className="flex items-center gap-2 text-sm font-semibold"
              >
                <ShieldCheckIcon className="size-4" />
                {m.admin_proxies_servers_ssh_connection_title()}
              </CardTitle>
              <CardDescription>
                {m.admin_proxies_servers_ssh_connection_description()}
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {agentAbsent ? (
                <Badge variant="info" size="sm">
                  {m.admin_proxies_servers_ssh_connection_agent_absent_badge()}
                </Badge>
              ) : null}
              <Badge variant={statusVariant[profile.status]}>
                {statusLabel[profile.status]()}
              </Badge>
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                {m.admin_proxies_servers_ssh_connection_enabled()}
                <Switch
                  checked={profile.sshEnabled}
                  disabled={toggle.isPending}
                  onCheckedChange={(checked) => toggle.mutate(checked)}
                />
              </label>
            </div>
          </div>
        </CardHeader>
        <CardPanel className="flex flex-col gap-4">
          <dl className="grid gap-x-4 gap-y-3 sm:grid-cols-2 xl:grid-cols-4">
            <Fact label={m.admin_proxies_servers_ssh_connection_host()}>
              <span className="truncate font-mono">
                {profile.host}:{profile.port}
              </span>
            </Fact>
            <Fact label={m.admin_proxies_servers_ssh_connection_username()}>
              <span className="font-mono">{profile.username}</span>
            </Fact>
            <Fact label={m.admin_proxies_servers_ssh_connection_mode()}>
              <span>{modeLabel[profile.connectionMode]()}</span>
            </Fact>
            <Fact label={m.admin_proxies_servers_ssh_connection_privilege()}>
              <span>{privilegeLabel[profile.privilegeProfile]()}</span>
            </Fact>
            <Fact label={m.admin_proxies_servers_ssh_connection_auth()}>
              <span>{authLabel[profile.authStrategy]()}</span>
            </Fact>
            <Fact
              label={m.admin_proxies_servers_ssh_connection_last_connected()}
            >
              <span className="tabular-nums">
                {profile.lastConnectedAt
                  ? formatDateTime(profile.lastConnectedAt)
                  : m.admin_proxies_servers_connection_never()}
              </span>
            </Fact>
            <Fact label={m.admin_proxies_servers_ssh_connection_jump()}>
              <span className="truncate font-mono">
                {profile.jumpServerId ??
                  m.admin_proxies_servers_ssh_connection_jump_none()}
              </span>
            </Fact>
            <Fact label={m.admin_proxies_servers_ssh_connection_pins()}>
              <span className="tabular-nums">
                {profile.pinnedHostKeys.length}
              </span>
            </Fact>
          </dl>

          {profile.status !== "ready" && profile.lastErrorMessage ? (
            <Alert
              variant={
                profile.status === "host_key_mismatch" ? "warning" : "error"
              }
            >
              <ShieldAlertIcon />
              <AlertTitle>{statusLabel[profile.status]()}</AlertTitle>
              <AlertDescription>{profile.lastErrorMessage}</AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-col gap-2 border-t pt-4">
            <span className="text-sm font-semibold">
              {m.admin_proxies_servers_ssh_connection_host_keys_title()}
            </span>
            <PinnedKeys pins={profile.pinnedHostKeys} />
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t pt-4">
            {profile.authStrategy === "static_key" ? (
              <>
                <Button
                  variant="outline"
                  loading={rotate.isPending}
                  disabled={!profile.sshKeyId}
                  onClick={() => void requestRotate()}
                >
                  <RefreshCwIcon />
                  {m.admin_proxies_servers_ssh_connection_rotate()}
                </Button>
                {sshKey ? (
                  <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
                    {m.admin_proxies_servers_ssh_connection_key_fingerprint({
                      fingerprint: sshKey.fingerprintSha256,
                    })}
                  </span>
                ) : null}
              </>
            ) : (
              <span className="text-xs text-muted-foreground">
                {m.admin_proxies_servers_ssh_connection_ca_managed()}
              </span>
            )}
            <Button
              className="ms-auto"
              variant="destructive"
              loading={offboard.isPending}
              onClick={() => void requestOffboard()}
            >
              <Link2OffIcon />
              {m.admin_proxies_servers_ssh_connection_offboard()}
            </Button>
          </div>
        </CardPanel>
      </Card>

      <Card
        className="min-w-0"
        render={<section aria-labelledby="server-ssh-audit-title" />}
      >
        <CardHeader className="border-b py-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-col gap-1">
              <CardTitle
                id="server-ssh-audit-title"
                className="text-sm font-semibold"
              >
                {m.admin_proxies_servers_ssh_connection_audit_title()}
              </CardTitle>
              <CardDescription>
                {m.admin_proxies_servers_ssh_connection_audit_description()}
              </CardDescription>
            </div>
            <Badge variant="outline">
              {m.admin_proxies_servers_ssh_onboarding_audit_read_only()}
            </Badge>
          </div>
        </CardHeader>
        <CardPanel>
          <SshAudit serverId={server.id} />
        </CardPanel>
      </Card>
    </div>
  );
}

export function ServerSshPanel({
  server,
}: {
  server: ServerDTO;
}): React.ReactElement {
  const profileQuery = useQuery({
    queryKey: ["admin", "ssh-profile", server.id],
    queryFn: () => getSshProfile({ data: { serverId: server.id } }),
    retry: false,
  });

  if (profileQuery.isPending) {
    return (
      <Card>
        <CardPanel>
          <div className="flex flex-col gap-6" role="status">
            <div className="flex flex-col gap-2">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-3 w-72" />
            </div>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
            </div>
          </div>
        </CardPanel>
      </Card>
    );
  }

  if (profileQuery.isError || !profileQuery.data) {
    return (
      <Card render={<section aria-labelledby="server-ssh-empty-title" />}>
        <CardHeader className="border-b py-4">
          <CardTitle
            id="server-ssh-empty-title"
            className="flex items-center gap-2 text-sm font-semibold"
          >
            <KeyRoundIcon className="size-4" />
            {m.admin_proxies_servers_ssh_connection_title()}
          </CardTitle>
          <CardDescription>
            {m.admin_proxies_servers_ssh_connection_no_profile_description()}
          </CardDescription>
        </CardHeader>
        <CardPanel>
          <Button render={<Link to="/admin/servers/new" />}>
            {m.admin_proxies_servers_ssh_connection_add_profile()}
          </Button>
        </CardPanel>
      </Card>
    );
  }

  return <ProfileCard server={server} profile={profileQuery.data} />;
}
