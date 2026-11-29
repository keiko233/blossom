"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  CheckCircle2Icon,
  CloudIcon,
  CopyIcon,
  LockKeyholeIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  TimerResetIcon,
  WorkflowIcon,
} from "lucide-react";
import type React from "react";
import { useState } from "react";

import { PageContent, PageToolbar } from "@/components/app-shell/page-header";
import { TableSkeleton } from "@/components/app-shell/skeletons";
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
import { Confirm } from "@/components/ui/confirm";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { toastManager } from "@/components/ui/toast";
import { useLockFn } from "@/hooks/use-lock-fn";
import type {
  FirewallInspection,
  FirewallRule,
  RequiredPort,
} from "@/lib/ssh-firewall";
import {
  firewallBackendLabel,
  firewallWriteBlock,
  formatFirewallPort,
  groupRequiredPorts,
  missingPortSet,
  parseFirewallReason,
  requiredPortKey,
  type FirewallWriteBlock,
} from "@/lib/ssh-firewall-view";
import { m } from "@/paraglide/messages";
import type { ServerDTO } from "@/query/servers";
import {
  inspectSshFirewallFn,
  syncSshFirewallNodePortsFn,
} from "@/query/ssh-ops";
import { getSshProfile } from "@/query/ssh-profiles";

import { SshOperationProgress } from "./ssh-ops-dialogs";

function firewallErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (/step.?up/i.test(message)) return "step_up_required";
  if (/full_sudo/i.test(message)) return "full_sudo_required";
  return "start_failed";
}

function writeBlockNotice(
  block: FirewallWriteBlock,
): { title: string; description: string } | null {
  switch (block) {
    case null:
      return null;
    case "read_only_backend":
      return {
        title: m.admin_proxies_servers_firewall_read_only_title(),
        description: m.admin_proxies_servers_firewall_read_only_description(),
      };
    case "foreign_drop":
      return {
        title: m.admin_proxies_servers_firewall_foreign_drop_title(),
        description:
          m.admin_proxies_servers_firewall_foreign_drop_description(),
      };
    case "systemd_required":
      return {
        title: m.admin_proxies_servers_firewall_systemd_title(),
        description: m.admin_proxies_servers_firewall_systemd_description(),
      };
    case "privilege_required":
      return {
        title: m.admin_proxies_servers_firewall_privilege_title(),
        description: m.admin_proxies_servers_firewall_privilege_description(),
      };
    case "no_firewall":
      return {
        title: m.admin_proxies_servers_firewall_no_firewall_title(),
        description: m.admin_proxies_servers_firewall_no_firewall_description(),
      };
  }
}

function actionLabel(action: FirewallRule["action"]): string {
  switch (action) {
    case "allow":
      return m.admin_proxies_servers_firewall_action_allow();
    case "deny":
      return m.admin_proxies_servers_firewall_action_deny();
    case "reject":
      return m.admin_proxies_servers_firewall_action_reject();
    case "limit":
      return m.admin_proxies_servers_firewall_action_limit();
  }
}

function actionTone(
  action: FirewallRule["action"],
): "success" | "warning" | "error" {
  switch (action) {
    case "allow":
      return "success";
    case "limit":
      return "warning";
    case "deny":
    case "reject":
      return "error";
  }
}

function familyLabel(family: FirewallRule["family"]): string {
  switch (family) {
    case "ipv4":
      return m.admin_proxies_servers_firewall_family_ipv4();
    case "ipv6":
      return m.admin_proxies_servers_firewall_family_ipv6();
    case "any":
      return m.admin_proxies_servers_firewall_family_any();
  }
}

function reasonLabel(reason: string): string {
  const parsed = parseFirewallReason(reason);
  switch (parsed.kind) {
    case "ssh":
      return m.admin_proxies_servers_firewall_reason_ssh();
    case "acme_http01":
      return m.admin_proxies_servers_firewall_reason_acme();
    case "existing":
      return m.admin_proxies_servers_firewall_reason_existing();
    case "manual":
      return m.admin_proxies_servers_firewall_reason_manual();
    case "node":
      return m.admin_proxies_servers_firewall_reason_node({ id: parsed.id });
    case "port_forward":
      return m.admin_proxies_servers_firewall_reason_port_forward({
        id: parsed.id,
      });
    case "peer_inbound":
      return m.admin_proxies_servers_firewall_reason_peer_inbound({
        id: parsed.id,
      });
    case "other":
      return reason;
  }
}

const firewallStageLabel = (stage: string): string => {
  switch (stage) {
    case "inspect":
      return m.admin_proxies_servers_firewall_stage_inspect();
    case "arm":
      return m.admin_proxies_servers_firewall_stage_arm();
    case "apply":
      return m.admin_proxies_servers_firewall_stage_apply();
    case "verify":
      return m.admin_proxies_servers_firewall_stage_verify();
    case "commit":
      return m.admin_proxies_servers_firewall_stage_commit();
    case "done":
      return m.admin_proxies_servers_firewall_stage_done();
    default:
      return m.admin_proxies_servers_ssh_ops_job_stage_unknown({ stage });
  }
};

function FirewallUnavailable({
  serverId,
  title,
  description,
}: {
  serverId: string;
  title: string;
  description: string;
}): React.ReactElement {
  return (
    <Empty className="p-6">
      <EmptyHeader>
        <EmptyTitle className="text-base">{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button
          variant="outline"
          render={
            <Link
              to="/admin/servers/$serverId/connection"
              params={{ serverId }}
            />
          }
        >
          {m.admin_proxies_servers_firewall_go_to_connection()}
        </Button>
      </EmptyContent>
    </Empty>
  );
}

function RequiredPortTile({
  entry,
  missing,
}: {
  entry: RequiredPort;
  missing: boolean;
}): React.ReactElement {
  return (
    <div
      className={
        missing
          ? "flex min-w-0 flex-col gap-1 rounded-lg border border-warning/40 bg-warning/8 px-2.5 py-2"
          : "flex min-w-0 flex-col gap-1 rounded-lg border bg-background px-2.5 py-2"
      }
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-xs tabular-nums">
          {entry.port}/{entry.protocol}
        </span>
        {missing ? (
          <Badge variant="warning" size="sm">
            {m.admin_proxies_servers_firewall_port_missing()}
          </Badge>
        ) : (
          <span className="inline-flex items-center gap-1 text-[0.6875rem] text-muted-foreground">
            <CheckCircle2Icon className="size-3" aria-hidden />
            {m.admin_proxies_servers_firewall_port_open()}
          </span>
        )}
      </div>
      <span className="text-[0.6875rem] leading-snug text-muted-foreground">
        {entry.reasons.map(reasonLabel).join(" · ")}
      </span>
    </div>
  );
}

function SafetyRails(): React.ReactElement {
  const warnings = [
    {
      icon: CloudIcon,
      title: m.admin_proxies_servers_firewall_warning_cloud_title(),
      description: m.admin_proxies_servers_firewall_warning_cloud_description(),
    },
    {
      icon: LockKeyholeIcon,
      title: m.admin_proxies_servers_firewall_warning_lockout_title(),
      description:
        m.admin_proxies_servers_firewall_warning_lockout_description(),
    },
    {
      icon: TimerResetIcon,
      title: m.admin_proxies_servers_firewall_warning_rollback_title(),
      description:
        m.admin_proxies_servers_firewall_warning_rollback_description(),
    },
    {
      icon: WorkflowIcon,
      title: m.admin_proxies_servers_firewall_warning_gate_title(),
      description: m.admin_proxies_servers_firewall_warning_gate_description(),
    },
  ];
  return (
    <Card className="min-w-0">
      <CardHeader className="border-b py-4">
        <CardTitle className="text-sm font-semibold">
          {m.admin_proxies_servers_firewall_warning_title()}
        </CardTitle>
      </CardHeader>
      <CardPanel className="p-0">
        <ul className="divide-y">
          {warnings.map((warning) => (
            <li key={warning.title} className="flex gap-3 p-4">
              <warning.icon
                className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                aria-hidden
              />
              <div className="flex min-w-0 flex-col gap-1">
                <span className="text-sm font-medium">{warning.title}</span>
                <span className="text-xs leading-relaxed text-muted-foreground">
                  {warning.description}
                </span>
              </div>
            </li>
          ))}
        </ul>
      </CardPanel>
    </Card>
  );
}

function RulesTable({
  inspection,
}: {
  inspection: FirewallInspection;
}): React.ReactElement {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-sm font-semibold">
          {m.admin_proxies_servers_firewall_rules_title()}
        </span>
        <span className="text-xs text-muted-foreground">
          {m.admin_proxies_servers_firewall_rules_description()}
        </span>
      </div>
      {inspection.rules.length === 0 ? (
        <p className="py-6 text-sm text-muted-foreground">
          {m.admin_proxies_servers_firewall_rules_empty()}
        </p>
      ) : (
        <Table variant="pane">
          <TableCaption className="sr-only">
            {m.admin_proxies_servers_firewall_rules_caption({
              backend: firewallBackendLabel(inspection.backend),
            })}
          </TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">
                {m.admin_proxies_servers_firewall_col_protocol()}
              </TableHead>
              <TableHead scope="col">
                {m.admin_proxies_servers_firewall_col_port()}
              </TableHead>
              <TableHead scope="col">
                {m.admin_proxies_servers_firewall_col_action()}
              </TableHead>
              <TableHead scope="col">
                {m.admin_proxies_servers_firewall_col_family()}
              </TableHead>
              <TableHead scope="col">
                {m.admin_proxies_servers_firewall_col_source()}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {inspection.rules.map((rule, index) => (
              <TableRow
                key={`${rule.family}:${rule.protocol}:${rule.port ?? "any"}:${rule.portEnd ?? ""}:${rule.action}:${rule.source ?? ""}:${index}`}
              >
                <TableCell className="font-mono text-xs uppercase">
                  {rule.protocol}
                </TableCell>
                <TableCell className="font-mono text-xs tabular-nums">
                  {formatFirewallPort(rule)}
                </TableCell>
                <TableCell>
                  <Badge variant={actionTone(rule.action)} size="sm">
                    {actionLabel(rule.action)}
                  </Badge>
                </TableCell>
                <TableCell className="text-xs">
                  {familyLabel(rule.family)}
                </TableCell>
                <TableCell className="max-w-64 truncate font-mono text-xs">
                  {rule.source ?? m.admin_proxies_servers_firewall_source_any()}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

export function ServerFirewallPanel({
  server,
}: {
  server: ServerDTO;
}): React.ReactElement {
  const profileQuery = useQuery({
    queryKey: ["admin", "ssh-profile", server.id],
    queryFn: () => getSshProfile({ data: { serverId: server.id } }),
    retry: false,
  });
  const profile = profileQuery.data;
  const canInspect =
    server.enabled &&
    profile?.sshEnabled === true &&
    profile.connectionMode === "direct";
  const inspectionQuery = useQuery({
    queryKey: ["admin", "ssh-firewall", server.id],
    queryFn: () => inspectSshFirewallFn({ data: { serverId: server.id } }),
    enabled: canInspect,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: 15_000,
  });
  const sync = useMutation({
    mutationFn: () =>
      syncSshFirewallNodePortsFn({ data: { serverId: server.id } }),
  });
  const [jobId, setJobId] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);

  if (profileQuery.isPending) {
    return (
      <WorkspaceViewport
        scrollId={`server-${server.id}-firewall`}
        className="[--page-header-h:0px]"
      >
        <PageToolbar>
          <Skeleton className="h-4 w-40" />
          <Skeleton className="ms-auto h-7 w-28" />
        </PageToolbar>
        <TableSkeleton rows={5} columns={5} />
      </WorkspaceViewport>
    );
  }

  if (profileQuery.isError || !profile) {
    return (
      <WorkspaceViewport
        scrollId={`server-${server.id}-firewall`}
        className="[--page-header-h:0px]"
      >
        <PageContent>
          <FirewallUnavailable
            serverId={server.id}
            title={m.admin_proxies_servers_firewall_profile_missing_title()}
            description={m.admin_proxies_servers_firewall_profile_missing_description()}
          />
        </PageContent>
      </WorkspaceViewport>
    );
  }

  if (!server.enabled || !profile.sshEnabled) {
    return (
      <WorkspaceViewport
        scrollId={`server-${server.id}-firewall`}
        className="[--page-header-h:0px]"
      >
        <PageContent>
          <FirewallUnavailable
            serverId={server.id}
            title={m.admin_proxies_servers_firewall_profile_disabled_title()}
            description={m.admin_proxies_servers_firewall_profile_disabled_description()}
          />
        </PageContent>
      </WorkspaceViewport>
    );
  }

  if (profile.connectionMode !== "direct") {
    return (
      <WorkspaceViewport
        scrollId={`server-${server.id}-firewall`}
        className="[--page-header-h:0px]"
      >
        <PageContent>
          <FirewallUnavailable
            serverId={server.id}
            title={m.admin_proxies_servers_firewall_direct_required_title()}
            description={m.admin_proxies_servers_firewall_direct_required_description()}
          />
        </PageContent>
      </WorkspaceViewport>
    );
  }

  const data = inspectionQuery.data;
  const inspection = data?.inspection;
  const required = data?.required ?? [];
  const missing = data?.missing ?? [];
  const suggested = data?.suggestedCommands ?? [];
  const writeBlock = inspection ? firewallWriteBlock(inspection) : null;
  const notice = writeBlockNotice(writeBlock);
  const missingSet = missingPortSet(missing);
  const sudoMissing = profile.privilegeProfile !== "full_sudo";
  const syncReady =
    inspection !== undefined &&
    !sudoMissing &&
    writeBlock === null &&
    missing.length > 0;
  const syncTone =
    missing.length > 0 ? (`warning` as const) : (`success` as const);

  const requestSync = useLockFn(async () => {
    if (!inspection || !syncReady) return;
    setSyncError(null);
    setJobId(null);
    const ok = await Confirm.call({
      title: m.admin_proxies_servers_firewall_sync_confirm_title(),
      description: m.admin_proxies_servers_firewall_sync_confirm_description({
        count: missing.length,
        backend: firewallBackendLabel(inspection.backend),
      }),
      confirmLabel: m.admin_proxies_servers_firewall_sync_action(),
      cancelLabel: m.admin_proxies_servers_form_cancel(),
      destructive: true,
      onConfirm: async () => {
        try {
          const result = await sync.mutateAsync();
          const resultJobId = "jobId" in result ? result.jobId : null;
          if (typeof resultJobId === "string") setJobId(resultJobId);
          if (result.status === "applied") {
            toastManager.add({
              type: "success",
              title: m.admin_proxies_servers_firewall_sync_success({
                count: result.result.added.length,
              }),
            });
          } else if (result.status === "in_sync") {
            toastManager.add({
              type: "info",
              title: m.admin_proxies_servers_firewall_sync_already(),
            });
          } else if (result.status !== "manual_required") {
            setSyncError(result.errorCode ?? "internal");
          }
          await inspectionQuery.refetch();
        } catch (error) {
          setSyncError(firewallErrorCode(error));
        }
      },
    });
    return ok;
  });

  const copyCommands = async () => {
    if (suggested.length === 0) return;
    setCopying(true);
    try {
      await navigator.clipboard.writeText(suggested.join("\n"));
      toastManager.add({
        type: "success",
        title: m.admin_proxies_servers_firewall_copied(),
      });
    } catch {
      toastManager.add({
        type: "error",
        title: m.admin_proxies_servers_firewall_copy_failed(),
      });
    } finally {
      setCopying(false);
    }
  };

  const syncStatus: string | undefined = sync.data?.status;
  const appliedCount =
    sync.data && "result" in sync.data && sync.data.result
      ? sync.data.result.added.length
      : missing.length;

  return (
    <WorkspaceViewport
      scrollId={`server-${server.id}-firewall`}
      className="[--page-header-h:0px]"
    >
      <PageToolbar>
        {inspection ? (
          <>
            <Badge variant="outline" size="sm" className="font-mono">
              {firewallBackendLabel(inspection.backend)}
            </Badge>
            <Badge
              variant={inspection.active ? "success" : "warning"}
              size="sm"
            >
              {inspection.active
                ? m.admin_proxies_servers_firewall_state_active()
                : m.admin_proxies_servers_firewall_state_inactive()}
            </Badge>
            <Badge variant="secondary" size="sm" className="max-sm:hidden">
              {inspection.writable
                ? m.admin_proxies_servers_firewall_write_mode_managed()
                : m.admin_proxies_servers_firewall_write_mode_read_only()}
            </Badge>
            <span className="truncate text-xs text-muted-foreground max-xl:hidden">
              {m.admin_proxies_servers_firewall_default_incoming()}:{" "}
              {inspection.defaultIncoming ?? "—"}
            </span>
          </>
        ) : null}
        <Button
          size="xs"
          variant="ghost"
          className="ms-auto"
          loading={inspectionQuery.isFetching}
          onClick={() => void inspectionQuery.refetch()}
        >
          <RefreshCwIcon aria-hidden />
          <span className="max-lg:sr-only">
            {inspection
              ? m.admin_proxies_servers_firewall_refresh()
              : m.admin_proxies_servers_firewall_inspect()}
          </span>
        </Button>
      </PageToolbar>

      {inspectionQuery.isPending && !inspection ? (
        <PageContent>
          <Skeleton className="h-36 w-full" />
          <TableSkeleton rows={5} columns={5} />
        </PageContent>
      ) : inspectionQuery.isError || !inspection ? (
        <PageContent>
          <Alert variant="error">
            <ShieldAlertIcon aria-hidden />
            <AlertTitle>
              {m.admin_proxies_servers_firewall_inspect_error_title()}
            </AlertTitle>
            <AlertDescription>
              <span>
                {m.admin_proxies_servers_firewall_inspect_error_description()}
              </span>
              <Button
                size="sm"
                variant="outline"
                className="self-start"
                onClick={() => void inspectionQuery.refetch()}
              >
                {m.admin_proxies_servers_firewall_refresh()}
              </Button>
            </AlertDescription>
          </Alert>
        </PageContent>
      ) : (
        <PageContent>
          <div className="grid gap-4 xl:grid-cols-[minmax(0,1.55fr)_minmax(20rem,1fr)]">
            <Card className="min-w-0">
              <CardHeader className="border-b py-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-col gap-1">
                    <CardTitle className="text-sm font-semibold">
                      {m.admin_proxies_servers_firewall_sync_title()}
                    </CardTitle>
                    <CardDescription>
                      {m.admin_proxies_servers_firewall_sync_description()}
                    </CardDescription>
                  </div>
                  <Badge variant={syncTone} size="sm">
                    {missing.length > 0
                      ? m.admin_proxies_servers_firewall_sync_missing({
                          count: missing.length,
                        })
                      : m.admin_proxies_servers_firewall_sync_in_sync()}
                  </Badge>
                </div>
              </CardHeader>
              <CardPanel className="flex flex-col gap-4">
                {sudoMissing ? (
                  <Alert variant="warning">
                    <ShieldAlertIcon aria-hidden />
                    <AlertTitle>
                      {m.admin_proxies_servers_firewall_full_sudo_required()}
                    </AlertTitle>
                  </Alert>
                ) : notice ? (
                  <Alert
                    variant={writeBlock === "no_firewall" ? "info" : "warning"}
                  >
                    <ShieldAlertIcon aria-hidden />
                    <AlertTitle>{notice.title}</AlertTitle>
                    <AlertDescription>{notice.description}</AlertDescription>
                  </Alert>
                ) : null}

                <div className="flex flex-col gap-3">
                  {groupRequiredPorts(required).map((group) => (
                    <div key={group.protocol} className="flex flex-col gap-2">
                      <span className="text-xs font-medium text-muted-foreground">
                        {group.protocol.toUpperCase()}
                      </span>
                      <div className="grid gap-2 sm:grid-cols-2 2xl:grid-cols-3">
                        {group.ports.map((entry) => (
                          <RequiredPortTile
                            key={requiredPortKey(entry)}
                            entry={entry}
                            missing={missingSet.has(requiredPortKey(entry))}
                          />
                        ))}
                      </div>
                    </div>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-2 border-t pt-4">
                  <Button
                    disabled={!syncReady}
                    loading={sync.isPending}
                    onClick={() => void requestSync()}
                  >
                    <TimerResetIcon aria-hidden />
                    {m.admin_proxies_servers_firewall_sync_action()}
                  </Button>
                  <span className="text-xs text-muted-foreground">
                    {m.admin_proxies_servers_firewall_reason_ssh()}
                  </span>
                </div>

                {syncError ? (
                  <Alert variant="error">
                    <ShieldAlertIcon aria-hidden />
                    <AlertTitle>
                      {syncError === "step_up_required"
                        ? m.admin_proxies_servers_firewall_step_up_required()
                        : syncError === "full_sudo_required"
                          ? m.admin_proxies_servers_firewall_full_sudo_required()
                          : m.admin_proxies_servers_firewall_sync_error({
                              code: syncError,
                            })}
                    </AlertTitle>
                  </Alert>
                ) : null}

                <SshOperationProgress
                  serverId={server.id}
                  kind="firewall_sync_node_ports"
                  pending={sync.isPending}
                  jobId={jobId}
                  title={m.admin_proxies_servers_firewall_job_title()}
                  stageLabel={firewallStageLabel}
                />

                {syncStatus === "applied" ? (
                  <Alert variant="success">
                    <CheckCircle2Icon aria-hidden />
                    <AlertTitle>
                      {m.admin_proxies_servers_firewall_sync_success({
                        count: appliedCount,
                      })}
                    </AlertTitle>
                  </Alert>
                ) : syncStatus === "in_sync" ? (
                  <Alert variant="info">
                    <CheckCircle2Icon aria-hidden />
                    <AlertTitle>
                      {m.admin_proxies_servers_firewall_sync_already()}
                    </AlertTitle>
                  </Alert>
                ) : syncStatus === "failed" ||
                  syncStatus === "rolled_back" ||
                  syncStatus === "cancelled" ? (
                  <Alert variant="error">
                    <ShieldAlertIcon aria-hidden />
                    <AlertTitle>
                      {m.admin_proxies_servers_firewall_sync_failed()}
                    </AlertTitle>
                  </Alert>
                ) : null}
              </CardPanel>
            </Card>

            <SafetyRails />
          </div>

          <RulesTable inspection={inspection} />

          {suggested.length > 0 ? (
            <Card className="min-w-0">
              <CardHeader className="border-b py-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-col gap-1">
                    <CardTitle className="text-sm font-semibold">
                      {m.admin_proxies_servers_firewall_suggested_title()}
                    </CardTitle>
                    <CardDescription>
                      {m.admin_proxies_servers_firewall_suggested_description()}
                    </CardDescription>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    loading={copying}
                    onClick={() => void copyCommands()}
                  >
                    <CopyIcon aria-hidden />
                    {m.admin_proxies_servers_firewall_copy_commands()}
                  </Button>
                </div>
              </CardHeader>
              <CardPanel>
                <pre className="overflow-x-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs leading-relaxed">
                  {suggested.join("\n")}
                </pre>
              </CardPanel>
            </Card>
          ) : null}
        </PageContent>
      )}
    </WorkspaceViewport>
  );
}
