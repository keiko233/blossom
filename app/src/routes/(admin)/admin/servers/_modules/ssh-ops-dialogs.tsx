"use client";

import type { ServerSshProfileDTO } from "@blossom/contracts/ssh";
import type { SshJobDTO } from "@blossom/contracts/ssh-host-ops";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cva } from "class-variance-authority";
import {
  AlertTriangleIcon,
  BotIcon,
  CheckCircle2Icon,
  CircleIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  XCircleIcon,
} from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";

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
import { Checkbox } from "@/components/ui/checkbox";
import { Confirm } from "@/components/ui/confirm";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { StatusDot } from "@/components/ui/status-dot";
import { toastManager } from "@/components/ui/toast";
import { useLockFn } from "@/hooks/use-lock-fn";
import { currentIdentities } from "@/lib/agent-connection";
import { formatDateTime } from "@/lib/format";
import type { SshSecurityAudit } from "@/lib/ssh-hardening";
import {
  buildAgentInstallTimeline,
  extractAgentInstallErrorCode,
  isAgentInstallJobActive,
  isSshJobTerminal,
  sshFindingTone,
  sshHardeningAckRequired,
  sshHardeningBlock,
  type AgentInstallTimelineKey,
  type AgentInstallTimelineState,
  type SshHardeningBlock,
} from "@/lib/ssh-ops-view";
import { m } from "@/paraglide/messages";
import {
  AGENT_IDENTITY_QUERY_KEY,
  getAgentIdentityState,
} from "@/query/agent-identity";
import { SERVERS_QUERY_KEY } from "@/query/servers";
import {
  applySshHardeningFn,
  getSshJobFn,
  installSshAgentFn,
  listServerSshJobsFn,
  runSshSecurityAuditFn,
} from "@/query/ssh-ops";
import { getSshSecurityAuditSnapshot } from "@/query/ssh-profiles";

import { useServerList } from "./use-server-list";

type JobStageLabels = (stage: string) => string;

const terminalStatuses: ReadonlySet<SshJobDTO["status"]> = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "rolled_back",
]);

function jobTone(
  status: SshJobDTO["status"],
): "success" | "warning" | "error" | "outline" {
  switch (status) {
    case "succeeded":
      return "success";
    case "running":
      return "warning";
    case "failed":
    case "rolled_back":
      return "error";
    default:
      return "outline";
  }
}

function jobStatusLabel(status: SshJobDTO["status"]): string {
  switch (status) {
    case "queued":
      return m.admin_proxies_servers_ssh_ops_job_status_queued();
    case "running":
      return m.admin_proxies_servers_ssh_ops_job_status_running();
    case "succeeded":
      return m.admin_proxies_servers_ssh_ops_job_status_succeeded();
    case "failed":
      return m.admin_proxies_servers_ssh_ops_job_status_failed();
    case "cancelled":
      return m.admin_proxies_servers_ssh_ops_job_status_cancelled();
    case "rolled_back":
      return m.admin_proxies_servers_ssh_ops_job_status_rolled_back();
  }
}

export function SshJobProgress({
  jobId,
  title,
  stageLabel,
}: {
  jobId: string;
  title: string;
  stageLabel: JobStageLabels;
}): React.ReactElement {
  const jobQuery = useQuery({
    queryKey: ["admin", "ssh-job", jobId],
    queryFn: () => getSshJobFn({ data: { jobId } }),
    retry: false,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status && terminalStatuses.has(status) ? false : 1_000;
    },
  });

  if (jobQuery.isPending) {
    return (
      <div className="flex flex-col gap-2" role="status" aria-busy="true">
        <Skeleton className="h-3 w-28" />
        <Skeleton className="h-3 w-56" />
      </div>
    );
  }
  if (jobQuery.isError || !jobQuery.data) {
    return (
      <p className="text-xs text-muted-foreground" role="alert">
        {m.admin_proxies_servers_ssh_ops_job_load_error()}
      </p>
    );
  }

  const job = jobQuery.data;
  return (
    <div
      className="flex flex-col gap-2"
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium">{title}</span>
        <Badge variant={jobTone(job.status)} size="sm">
          {jobStatusLabel(job.status)}
        </Badge>
        {job.stage ? (
          <span className="min-w-0 truncate text-xs text-muted-foreground">
            {stageLabel(job.stage)}
          </span>
        ) : null}
      </div>
      <span className="truncate font-mono text-[0.6875rem] text-muted-foreground">
        {job.id}
      </span>
      {job.errorCode ? (
        <span className="font-mono text-xs text-destructive-foreground">
          {m.admin_proxies_servers_ssh_ops_job_error({
            code: job.errorCode,
          })}
        </span>
      ) : null}
      {job.completedAt ? (
        <span className="text-xs text-muted-foreground tabular-nums">
          {formatDateTime(job.completedAt)}
        </span>
      ) : null}
    </div>
  );
}

/**
 * The server function stays open for the whole SSH job, so the browser learns
 * the job id only when the request finishes. While the mutation is pending,
 * poll the server's recent jobs to expose the live stage; once the id arrives,
 * follow that exact job to its terminal state.
 */
export function SshOperationProgress({
  serverId,
  kind,
  pending,
  jobId,
  title,
  stageLabel,
}: {
  serverId: string;
  kind: SshJobDTO["kind"];
  pending: boolean;
  jobId: string | null;
  title: string;
  stageLabel: JobStageLabels;
}): React.ReactElement | null {
  const activeQuery = useQuery({
    queryKey: ["admin", "ssh-jobs", serverId],
    queryFn: () => listServerSshJobsFn({ data: { serverId } }),
    enabled: pending && jobId === null,
    retry: false,
    refetchInterval: pending && jobId === null ? 1_000 : false,
  });
  const running = activeQuery.data?.find(
    (job) => job.kind === kind && !terminalStatuses.has(job.status),
  );
  const resolvedJobId = jobId ?? running?.id ?? null;

  if (resolvedJobId) {
    return (
      <SshJobProgress
        jobId={resolvedJobId}
        title={title}
        stageLabel={stageLabel}
      />
    );
  }
  if (!pending) return null;
  return (
    <div className="flex flex-col gap-2" role="status" aria-busy="true">
      <Skeleton className="h-3 w-28" />
      <Skeleton className="h-3 w-56" />
    </div>
  );
}

function PreflightRow({
  ok,
  label,
  muted = false,
}: {
  ok: boolean;
  label: string;
  muted?: boolean;
}): React.ReactElement {
  return (
    <li className="flex items-center gap-2 text-sm">
      <StatusDot tone={ok ? "success" : muted ? "muted" : "danger"} />
      <span className={ok ? "text-foreground" : "text-muted-foreground"}>
        {label}
      </span>
    </li>
  );
}

const installStageLabel: JobStageLabels = (stage) => {
  switch (stage) {
    case "preflight":
      return m.admin_proxies_servers_ssh_ops_agent_install_stage_preflight();
    case "preflight_passed":
      return m.admin_proxies_servers_ssh_ops_agent_install_stage_preflight_passed();
    case "installing":
      return m.admin_proxies_servers_ssh_ops_agent_install_stage_installing();
    case "installed":
      return m.admin_proxies_servers_ssh_ops_agent_install_stage_installed();
    case "done":
      return m.admin_proxies_servers_ssh_ops_agent_install_stage_done();
    default:
      return m.admin_proxies_servers_ssh_ops_job_stage_unknown({ stage });
  }
};

const installStepRowVariants = cva(
  "flex items-start gap-2.5 py-2 text-sm transition-colors",
  {
    variants: {
      state: {
        pending: "text-muted-foreground",
        running: "text-foreground font-medium",
        done: "text-foreground",
        warning: "text-warning-foreground",
        error: "text-destructive-foreground",
      },
    },
  },
);

function installStepLabel(key: AgentInstallTimelineKey): string {
  switch (key) {
    case "preflight":
      return m.admin_proxies_servers_ssh_ops_agent_install_step_preflight();
    case "downloading_agent":
      return m.admin_proxies_servers_ssh_ops_agent_install_step_downloading_agent();
    case "github_proxy_fallback":
      return m.admin_proxies_servers_ssh_ops_agent_install_step_github_proxy_fallback();
    case "ghcr_proxy_fallback":
      return m.admin_proxies_servers_ssh_ops_agent_install_step_ghcr_proxy_fallback();
    case "preparing_runtime":
      return m.admin_proxies_servers_ssh_ops_agent_install_step_preparing_runtime();
    case "downloading_sing_box":
      return m.admin_proxies_servers_ssh_ops_agent_install_step_downloading_sing_box();
    case "enrolling_grant":
      return m.admin_proxies_servers_ssh_ops_agent_install_step_enrolling_grant();
    case "starting_agent":
      return m.admin_proxies_servers_ssh_ops_agent_install_step_starting_agent();
    case "waiting_hello":
      return m.admin_proxies_servers_ssh_ops_agent_install_step_waiting_hello();
  }
}

function installErrorDescription(code: string): string {
  switch (code) {
    case "operation_in_progress":
      return m.admin_proxies_servers_ssh_ops_agent_install_error_operation_in_progress();
    case "docker_required":
      return m.admin_proxies_servers_ssh_ops_agent_install_error_docker_required();
    case "root_required_for_docker":
      return m.admin_proxies_servers_ssh_ops_agent_install_error_root_required_for_docker();
    case "systemd_required":
      return m.admin_proxies_servers_ssh_ops_agent_install_error_systemd_required();
    case "sudo_required":
      return m.admin_proxies_servers_ssh_ops_agent_install_error_sudo_required();
    case "unsupported_os":
      return m.admin_proxies_servers_ssh_ops_agent_install_error_unsupported_os();
    case "unsupported_architecture":
      return m.admin_proxies_servers_ssh_ops_agent_install_error_unsupported_architecture();
    case "replace_confirmation_required":
      return m.admin_proxies_servers_ssh_ops_agent_install_error_replace_confirmation_required();
    case "enrollment_failed":
      return m.admin_proxies_servers_ssh_ops_agent_install_error_enrollment_failed();
    case "service_inactive":
      return m.admin_proxies_servers_ssh_ops_agent_install_error_service_inactive();
    case "sing_box_resolve_failed":
      return m.admin_proxies_servers_ssh_ops_agent_install_error_sing_box_resolve_failed();
    case "missing_tool":
      return m.admin_proxies_servers_ssh_ops_agent_install_error_missing_tool();
    case "install_timeout":
      return m.admin_proxies_servers_ssh_ops_agent_install_error_install_timeout();
    case "preflight_failed":
      return m.admin_proxies_servers_ssh_ops_agent_install_error_preflight_failed();
    case "step_up_required":
      return m.admin_proxies_servers_ssh_ops_agent_install_error_step_up_required();
    case "full_sudo_required":
      return m.admin_proxies_servers_ssh_ops_agent_install_error_full_sudo_required();
    default:
      return m.admin_proxies_servers_ssh_ops_agent_install_start_error({
        code,
      });
  }
}

function TimelineStepIcon({
  state,
}: {
  state: AgentInstallTimelineState;
}): React.ReactElement {
  switch (state) {
    case "done":
      return (
        <CheckCircle2Icon
          className="mt-0.5 size-4 shrink-0 text-success-foreground"
          aria-hidden
        />
      );
    case "running":
      return (
        <Spinner className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
      );
    case "warning":
      return (
        <AlertTriangleIcon
          className="mt-0.5 size-4 shrink-0 text-warning-foreground"
          aria-hidden
        />
      );
    case "error":
      return (
        <XCircleIcon
          className="mt-0.5 size-4 shrink-0 text-destructive-foreground"
          aria-hidden
        />
      );
    case "pending":
      return (
        <CircleIcon
          className="mt-0.5 size-4 shrink-0 text-muted-foreground/50"
          aria-hidden
        />
      );
  }
}

function AgentInstallTimeline({
  job,
  runtimeMode,
  agentConnected,
}: {
  job: SshJobDTO | null;
  runtimeMode: "docker" | "systemd";
  agentConnected: boolean;
}): React.ReactElement {
  const steps = buildAgentInstallTimeline({
    job,
    runtimeMode,
    agentConnected,
  });
  const progress = job?.progressPayload ?? null;
  const hostFacts = [
    progress?.os ?? null,
    progress?.architecture ?? null,
    progress?.runtimeMode ?? runtimeMode,
  ].filter((part): part is string => Boolean(part));
  const status: SshJobDTO["status"] = job?.status ?? "queued";

  return (
    <div
      data-slot="agent-install-timeline"
      className="flex flex-col gap-3 border-t pt-4"
      role="status"
      aria-live="polite"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium">
            {m.admin_proxies_servers_ssh_ops_agent_install_job_title()}
          </span>
          <Badge variant={jobTone(status)} size="sm">
            {jobStatusLabel(status)}
          </Badge>
          {job?.stage ? (
            <span className="min-w-0 truncate text-xs text-muted-foreground">
              {installStageLabel(job.stage)}
            </span>
          ) : null}
        </div>
        {job?.completedAt ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            {formatDateTime(job.completedAt)}
          </span>
        ) : job?.startedAt ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            {formatDateTime(job.startedAt)}
          </span>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {hostFacts.length > 0 ? (
          <span className="font-mono">{hostFacts.join(" · ")}</span>
        ) : null}
        {job?.id ? (
          <span className="truncate font-mono text-[0.6875rem]">{job.id}</span>
        ) : null}
      </div>

      <ol className="flex flex-col divide-y">
        {steps.map((step) => (
          <li
            key={step.key}
            data-slot="agent-install-step"
            data-state={step.state}
            className={installStepRowVariants({ state: step.state })}
          >
            <TimelineStepIcon state={step.state} />
            <span className="min-w-0 flex-1">{installStepLabel(step.key)}</span>
            {step.at ? (
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                {formatDateTime(step.at)}
              </span>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

export function SshAgentInstallCard({
  serverId,
  profile,
}: {
  serverId: string;
  profile: ServerSshProfileDTO;
}): React.ReactElement {
  const queryClient = useQueryClient();
  const { data: servers } = useServerList();
  const liveServer = servers?.find((row) => row.id === serverId);
  const identityQuery = useQuery({
    queryKey: [...AGENT_IDENTITY_QUERY_KEY, serverId],
    queryFn: () => getAgentIdentityState({ data: { serverId } }),
    refetchInterval: 5_000,
  });
  const identities = identityQuery.data?.identities ?? [];
  const { active, pending } = currentIdentities(identities);
  const [initialActiveGeneration, setInitialActiveGeneration] = useState<
    number | null | undefined
  >(undefined);
  const [jobId, setJobId] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const invalidatedJobIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (initialActiveGeneration !== undefined || !identityQuery.data) return;
    setInitialActiveGeneration(active?.generation ?? null);
  }, [active?.generation, identityQuery.data, initialActiveGeneration]);

  const hasAgentTraffic = Boolean(
    liveServer?.lastSeenAt || liveServer?.wsConnectedAt,
  );
  const connectedNow = active !== null && hasAgentTraffic;
  const installReady =
    profile.sshEnabled &&
    profile.status === "ready" &&
    profile.connectionMode === "direct" &&
    profile.privilegeProfile === "full_sudo" &&
    pending === null;

  const isRootUser = profile.username === "root";
  const [runtimeMode, setRuntimeMode] = useState<"docker" | "systemd">(
    isRootUser ? "docker" : "systemd",
  );
  const effectiveRuntimeMode = isRootUser ? runtimeMode : "systemd";

  const install = useMutation({
    mutationFn: (confirmReplace: boolean) =>
      installSshAgentFn({
        data: {
          serverId,
          release: null,
          runtimeMode: effectiveRuntimeMode,
          confirmReplace,
        },
      }),
  });

  const jobsQuery = useQuery({
    queryKey: ["admin", "ssh-jobs", serverId],
    queryFn: () => listServerSshJobsFn({ data: { serverId } }),
    retry: false,
    refetchInterval: (query) => {
      const latest = query.state.data?.find(
        (job) => job.kind === "agent_install",
      );
      if (install.isPending) return 1_000;
      return latest && isAgentInstallJobActive(latest) ? 1_000 : false;
    },
  });

  const latestInstallJob =
    jobsQuery.data?.find((job) => job.kind === "agent_install") ?? null;
  const activeInstallJob =
    latestInstallJob && isAgentInstallJobActive(latestInstallJob)
      ? latestInstallJob
      : null;
  const trackedJobId =
    jobId ?? activeInstallJob?.id ?? latestInstallJob?.id ?? null;

  const trackedJobQuery = useQuery({
    queryKey: ["admin", "ssh-job", trackedJobId],
    queryFn: () => getSshJobFn({ data: { jobId: trackedJobId! } }),
    enabled: trackedJobId !== null,
    retry: false,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (data && isSshJobTerminal(data.status)) return false;
      if (data && !isAgentInstallJobActive(data)) return false;
      return 1_000;
    },
  });

  const displayedJob =
    trackedJobQuery.data ??
    (trackedJobId && latestInstallJob?.id === trackedJobId
      ? latestInstallJob
      : activeInstallJob);
  const isBusy = install.isPending || activeInstallJob !== null;

  useEffect(() => {
    if (!displayedJob) return;
    if (
      displayedJob.status !== "succeeded" &&
      displayedJob.status !== "rolled_back"
    ) {
      return;
    }
    if (invalidatedJobIdRef.current === displayedJob.id) return;
    invalidatedJobIdRef.current = displayedJob.id;
    void queryClient.invalidateQueries({
      queryKey: [...AGENT_IDENTITY_QUERY_KEY, serverId],
    });
    void queryClient.invalidateQueries({ queryKey: SERVERS_QUERY_KEY });
  }, [displayedJob, queryClient, serverId]);

  const start = useLockFn(async () => {
    if (isBusy || !installReady) return;
    let replace = false;
    if (active !== null) {
      const ok = await Confirm.call({
        title: m.admin_proxies_servers_ssh_ops_agent_install_confirm_title(),
        description:
          m.admin_proxies_servers_ssh_ops_agent_install_confirm_description(),
        confirmLabel:
          m.admin_proxies_servers_ssh_ops_agent_install_confirm_label(),
        cancelLabel: m.admin_proxies_servers_form_cancel(),
      });
      if (!ok) return;
      replace = true;
    }

    setErrorCode(null);
    setJobId(null);
    void queryClient.invalidateQueries({
      queryKey: ["admin", "ssh-jobs", serverId],
    });

    try {
      const result = await install.mutateAsync(replace);
      setJobId(result.jobId);
      void queryClient.invalidateQueries({
        queryKey: ["admin", "ssh-jobs", serverId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["admin", "ssh-job", result.jobId],
      });
      if (result.status === "succeeded") {
        toastManager.add({
          type: "success",
          title: m.admin_proxies_servers_ssh_ops_agent_install_finished(),
        });
      } else {
        setErrorCode(result.errorCode ?? "internal");
      }
    } catch (error) {
      setErrorCode(extractAgentInstallErrorCode(error));
      void queryClient.invalidateQueries({
        queryKey: ["admin", "ssh-jobs", serverId],
      });
    }
  });

  const displayErrorCode = install.isPending
    ? null
    : (errorCode ??
      (displayedJob &&
      (displayedJob.status === "failed" ||
        displayedJob.status === "rolled_back" ||
        displayedJob.status === "cancelled")
        ? (displayedJob.errorCode ?? "internal")
        : null));
  const displayStatus =
    install.isPending && !activeInstallJob
      ? "running"
      : (displayedJob?.status ?? install.data?.status);
  const newGenerationActive =
    active !== null &&
    initialActiveGeneration !== undefined &&
    (initialActiveGeneration === null ||
      active.generation > initialActiveGeneration);
  const agentConnected =
    displayStatus === "succeeded" &&
    (newGenerationActive || connectedNow) &&
    hasAgentTraffic;

  return (
    <Card
      className="min-w-0"
      render={<section aria-labelledby="ssh-agent-install-title" />}
    >
      <CardHeader className="border-b py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1">
            <CardTitle
              id="ssh-agent-install-title"
              className="flex items-center gap-2 text-sm font-semibold"
            >
              <BotIcon className="size-4" aria-hidden />
              {m.admin_proxies_servers_ssh_ops_agent_install_title()}
            </CardTitle>
            <CardDescription>
              {m.admin_proxies_servers_ssh_ops_agent_install_description()}
            </CardDescription>
          </div>
          {connectedNow ? (
            <Badge variant="success" size="sm">
              <CheckCircle2Icon aria-hidden />
              {m.admin_proxies_servers_ssh_ops_agent_install_connected()}
            </Badge>
          ) : null}
        </div>
      </CardHeader>
      <CardPanel className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            {m.admin_proxies_servers_ssh_ops_agent_install_preflight_title()}
          </span>
          <ul className="flex flex-col gap-1.5">
            <PreflightRow
              ok={profile.sshEnabled && profile.status === "ready"}
              label={
                profile.sshEnabled && profile.status === "ready"
                  ? m.admin_proxies_servers_ssh_ops_agent_install_preflight_ssh()
                  : m.admin_proxies_servers_ssh_ops_agent_install_preflight_ssh_missing()
              }
            />
            <PreflightRow
              ok={profile.connectionMode === "direct"}
              label={
                profile.connectionMode === "direct"
                  ? m.admin_proxies_servers_ssh_ops_agent_install_preflight_direct()
                  : m.admin_proxies_servers_ssh_ops_agent_install_preflight_direct_missing()
              }
            />
            <PreflightRow
              ok={profile.privilegeProfile === "full_sudo"}
              label={
                profile.privilegeProfile === "full_sudo"
                  ? m.admin_proxies_servers_ssh_ops_agent_install_preflight_sudo()
                  : m.admin_proxies_servers_ssh_ops_agent_install_preflight_sudo_missing()
              }
            />
            <PreflightRow
              ok={pending === null}
              muted={pending === null && active !== null}
              label={
                pending !== null
                  ? m.admin_proxies_servers_ssh_ops_agent_install_preflight_pending()
                  : active !== null
                    ? m.admin_proxies_servers_ssh_ops_agent_install_preflight_agent_active(
                        { generation: active.generation },
                      )
                    : m.admin_proxies_servers_ssh_ops_agent_install_preflight_agent()
              }
            />
            <PreflightRow
              ok
              muted
              label={m.admin_proxies_servers_ssh_ops_agent_install_preflight_release()}
            />
          </ul>
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            {m.admin_proxies_servers_ssh_ops_agent_runtime_label()}
          </span>
          <div className="flex flex-wrap gap-2">
            {isRootUser ? (
              <Button
                type="button"
                size="sm"
                disabled={isBusy}
                aria-pressed={effectiveRuntimeMode === "docker"}
                variant={
                  effectiveRuntimeMode === "docker" ? "default" : "outline"
                }
                onClick={() => setRuntimeMode("docker")}
              >
                {m.admin_proxies_servers_ssh_ops_agent_runtime_docker()}
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              disabled={isBusy}
              aria-pressed={effectiveRuntimeMode === "systemd"}
              variant={
                effectiveRuntimeMode === "systemd" ? "default" : "outline"
              }
              onClick={() => setRuntimeMode("systemd")}
            >
              {m.admin_proxies_servers_ssh_ops_agent_runtime_systemd()}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            {!isRootUser
              ? m.admin_proxies_servers_ssh_ops_agent_runtime_root_note()
              : effectiveRuntimeMode === "docker"
                ? m.admin_proxies_servers_ssh_ops_agent_install_mode_docker_note()
                : m.admin_proxies_servers_ssh_ops_agent_install_mode_systemd_note()}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            loading={isBusy}
            disabled={!installReady || isBusy}
            onClick={() => void start()}
          >
            <RefreshCwIcon aria-hidden />
            {active !== null
              ? m.admin_proxies_servers_ssh_ops_agent_install_replace_action()
              : m.admin_proxies_servers_ssh_ops_agent_install_action()}
          </Button>
          {!installReady ? (
            <Button
              variant="outline"
              render={
                <Link
                  to="/admin/servers/$serverId/connection"
                  params={{ serverId }}
                />
              }
            >
              {m.admin_proxies_servers_ssh_ops_agent_install_go_connection()}
            </Button>
          ) : null}
        </div>

        {displayErrorCode ? (
          <Alert
            variant={displayStatus === "rolled_back" ? "warning" : "error"}
          >
            <ShieldAlertIcon aria-hidden />
            <AlertTitle>
              {displayStatus === "rolled_back"
                ? m.admin_proxies_servers_ssh_ops_agent_install_rolled_back()
                : m.admin_proxies_servers_ssh_ops_agent_install_failed({
                    code: displayErrorCode,
                  })}
            </AlertTitle>
            {displayStatus !== "rolled_back" ? (
              <AlertDescription className="flex flex-col gap-1">
                <span>{installErrorDescription(displayErrorCode)}</span>
                <span className="font-mono text-xs text-muted-foreground">
                  {m.admin_proxies_servers_ssh_ops_job_error({
                    code: displayErrorCode,
                  })}
                </span>
              </AlertDescription>
            ) : null}
          </Alert>
        ) : null}

        {install.isPending || displayedJob ? (
          <AgentInstallTimeline
            job={install.isPending && !activeInstallJob ? null : displayedJob}
            runtimeMode={effectiveRuntimeMode}
            agentConnected={agentConnected}
          />
        ) : null}

        {agentConnected ? (
          <Alert variant="success">
            <CheckCircle2Icon aria-hidden />
            <AlertTitle>
              {m.admin_proxies_servers_ssh_ops_agent_install_connected()}
            </AlertTitle>
            <AlertDescription>
              {m.admin_proxies_servers_ssh_ops_agent_install_connected_description()}
            </AlertDescription>
          </Alert>
        ) : displayStatus === "succeeded" ? (
          <Alert variant="info">
            <BotIcon aria-hidden />
            <AlertTitle>
              {m.admin_proxies_servers_ssh_ops_agent_install_waiting()}
            </AlertTitle>
            <AlertDescription>
              {m.admin_proxies_servers_ssh_ops_agent_install_pending()}
            </AlertDescription>
          </Alert>
        ) : null}
      </CardPanel>
    </Card>
  );
}

const hardeningStageLabel: JobStageLabels = (stage) => {
  switch (stage) {
    case "audit":
      return m.admin_proxies_servers_ssh_ops_hardening_stage_audit();
    case "arm":
      return m.admin_proxies_servers_ssh_ops_hardening_stage_arm();
    case "write":
      return m.admin_proxies_servers_ssh_ops_hardening_stage_write();
    case "validate":
      return m.admin_proxies_servers_ssh_ops_hardening_stage_validate();
    case "reload":
      return m.admin_proxies_servers_ssh_ops_hardening_stage_reload();
    case "verify":
      return m.admin_proxies_servers_ssh_ops_hardening_stage_verify();
    case "commit":
      return m.admin_proxies_servers_ssh_ops_hardening_stage_commit();
    case "done":
      return m.admin_proxies_servers_ssh_ops_hardening_stage_done();
    default:
      return m.admin_proxies_servers_ssh_ops_job_stage_unknown({ stage });
  }
};

type StoredSshAudit = SshSecurityAudit & { auditedAt?: string };

function hardeningBlockLabel(block: SshHardeningBlock): string | null {
  switch (block) {
    case null:
      return null;
    case "ssh_not_ready":
      return m.admin_proxies_servers_ssh_ops_hardening_unsupported_ssh();
    case "direct_required":
      return m.admin_proxies_servers_ssh_ops_hardening_unsupported_direct();
    case "full_sudo_required":
      return m.admin_proxies_servers_ssh_ops_hardening_unsupported_profile();
    case "no_audit":
      return m.admin_proxies_servers_ssh_ops_hardening_unsupported_audit();
    case "systemd_required":
      return m.admin_proxies_servers_ssh_ops_hardening_unsupported_systemd();
    case "privilege_required":
      return m.admin_proxies_servers_ssh_ops_hardening_unsupported_privilege();
    case "include_conflict":
      return m.admin_proxies_servers_ssh_ops_hardening_unsupported_include();
    case "effective_unavailable":
      return m.admin_proxies_servers_ssh_ops_hardening_unsupported_unknown();
  }
}

function findingLabel(id: string): string {
  switch (id) {
    case "effective_config_unavailable":
      return m.admin_proxies_servers_ssh_ops_hardening_finding_effective_config();
    case "permit_empty_passwords":
      return m.admin_proxies_servers_ssh_ops_hardening_finding_empty_passwords();
    case "password_authentication_enabled":
      return m.admin_proxies_servers_ssh_ops_hardening_finding_password_auth();
    case "root_login_with_password":
      return m.admin_proxies_servers_ssh_ops_hardening_finding_root_password();
    case "root_login_with_key":
      return m.admin_proxies_servers_ssh_ops_hardening_finding_root_key();
    case "keyboard_interactive_enabled":
      return m.admin_proxies_servers_ssh_ops_hardening_finding_keyboard_auth();
    case "other_users_authorized_keys":
      return m.admin_proxies_servers_ssh_ops_hardening_finding_other_keys();
    case "recent_password_logins":
      return m.admin_proxies_servers_ssh_ops_hardening_finding_recent_logins();
    case "ssh_socket_activation":
      return m.admin_proxies_servers_ssh_ops_hardening_finding_socket_activation();
    case "dropin_not_included":
      return m.admin_proxies_servers_ssh_ops_hardening_finding_dropin_not_included();
    case "dropin_overridden":
      return m.admin_proxies_servers_ssh_ops_hardening_finding_dropin_overridden();
    default:
      return m.admin_proxies_servers_ssh_ops_hardening_finding_unknown({ id });
  }
}

function severityLabel(
  severity: SshSecurityAudit["findings"][number]["severity"],
): string {
  switch (severity) {
    case "critical":
      return m.admin_proxies_servers_ssh_ops_hardening_severity_critical();
    case "high":
      return m.admin_proxies_servers_ssh_ops_hardening_severity_high();
    case "medium":
      return m.admin_proxies_servers_ssh_ops_hardening_severity_medium();
    case "info":
      return m.admin_proxies_servers_ssh_ops_hardening_severity_info();
  }
}

function PolicyValue({
  label,
  value,
}: {
  label: string;
  value: string | null;
}): React.ReactElement {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="truncate font-mono text-sm">
        {value ?? m.admin_proxies_servers_ssh_ops_hardening_value_unknown()}
      </dd>
    </div>
  );
}

export function SshHardeningCard({
  serverId,
  profile,
  serverEnabled,
}: {
  serverId: string;
  profile: ServerSshProfileDTO;
  serverEnabled: boolean;
}): React.ReactElement {
  const queryClient = useQueryClient();
  const snapshotQuery = useQuery({
    queryKey: ["admin", "ssh-security-audit", serverId],
    queryFn: () => getSshSecurityAuditSnapshot({ data: { serverId } }),
    retry: false,
  });
  const [auditOverride, setAuditOverride] = useState<StoredSshAudit | null>(
    null,
  );
  const [auditError, setAuditError] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const isRootLogin = profile.username === "root";
  const [disablePasswordAuthentication, setDisablePasswordAuthentication] =
    useState(true);
  const [blockRootLogin, setBlockRootLogin] = useState(!isRootLogin);
  const [acknowledgePasswordLogins, setAcknowledgePasswordLogins] =
    useState(false);

  const snapshot = snapshotQuery.data?.snapshot as StoredSshAudit | null;
  const audit = auditOverride ?? snapshot;
  const auditMutation = useMutation({
    mutationFn: () => runSshSecurityAuditFn({ data: { serverId } }),
  });
  const applyMutation = useMutation({
    mutationFn: (input: {
      disablePasswordAuthentication: boolean;
      permitRootLogin: "no" | "prohibit-password";
      acknowledgePasswordLogins: boolean;
    }) =>
      applySshHardeningFn({
        data: {
          serverId,
          disablePasswordAuthentication: input.disablePasswordAuthentication,
          permitRootLogin: input.permitRootLogin,
          acknowledgePasswordLogins: input.acknowledgePasswordLogins,
        },
      }),
  });

  const runAudit = useLockFn(async () => {
    setAuditError(null);
    try {
      const result = await auditMutation.mutateAsync();
      if (result.status === "succeeded" && "audit" in result) {
        setAuditOverride({
          ...result.audit,
          auditedAt: new Date().toISOString(),
        });
        await queryClient.invalidateQueries({
          queryKey: ["admin", "ssh-security-audit", serverId],
        });
      } else {
        setAuditError(result.errorCode ?? "internal");
      }
    } catch {
      setAuditError("start_failed");
    }
  });

  const block = sshHardeningBlock({
    profile,
    serverEnabled,
    audit: audit ?? null,
  });
  const ackRequired = sshHardeningAckRequired(
    audit,
    disablePasswordAuthentication,
  );
  const canApply =
    block === null &&
    (!ackRequired || acknowledgePasswordLogins) &&
    !applyMutation.isPending;

  const requestApply = useLockFn(async () => {
    if (!canApply) return;
    setApplyError(null);
    setJobId(null);
    await Confirm.call({
      title: m.admin_proxies_servers_ssh_ops_hardening_confirm_title(),
      description:
        m.admin_proxies_servers_ssh_ops_hardening_confirm_description(),
      confirmLabel: m.admin_proxies_servers_ssh_ops_hardening_confirm_label(),
      cancelLabel: m.admin_proxies_servers_form_cancel(),
      onConfirm: async () => {
        try {
          const result = await applyMutation.mutateAsync({
            disablePasswordAuthentication,
            permitRootLogin:
              isRootLogin || !blockRootLogin ? "prohibit-password" : "no",
            acknowledgePasswordLogins,
          });
          setJobId(result.jobId);
          if (result.status === "succeeded") {
            toastManager.add({
              type: "success",
              title: m.admin_proxies_servers_ssh_ops_hardening_success(),
            });
            await queryClient.invalidateQueries({
              queryKey: ["admin", "ssh-security-audit", serverId],
            });
          }
        } catch {
          setApplyError("start_failed");
        }
      },
    });
  });

  const applyStatus = applyMutation.data?.status;
  const blockedLabel = hardeningBlockLabel(block);

  return (
    <Card
      className="min-w-0"
      render={<section aria-labelledby="ssh-hardening-title" />}
    >
      <CardHeader className="border-b py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1">
            <CardTitle
              id="ssh-hardening-title"
              className="flex items-center gap-2 text-sm font-semibold"
            >
              <ShieldCheckIcon className="size-4" aria-hidden />
              {m.admin_proxies_servers_ssh_ops_hardening_title()}
            </CardTitle>
            <CardDescription>
              {m.admin_proxies_servers_ssh_ops_hardening_description()}
            </CardDescription>
          </div>
          <Button
            size="sm"
            variant="outline"
            loading={auditMutation.isPending}
            disabled={
              !serverEnabled ||
              !profile.sshEnabled ||
              profile.status !== "ready" ||
              profile.connectionMode !== "direct"
            }
            onClick={() => void runAudit()}
          >
            <RefreshCwIcon aria-hidden />
            {audit
              ? m.admin_proxies_servers_ssh_ops_hardening_run_audit_again()
              : m.admin_proxies_servers_ssh_ops_hardening_run_audit()}
          </Button>
        </div>
      </CardHeader>
      <CardPanel className="flex flex-col gap-4">
        {snapshotQuery.isPending && !audit ? (
          <div className="flex flex-col gap-2" role="status" aria-busy="true">
            <Skeleton className="h-4 w-44" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : null}

        {auditError ? (
          <Alert variant="error">
            <ShieldAlertIcon aria-hidden />
            <AlertTitle>
              {m.admin_proxies_servers_ssh_ops_hardening_audit_error({
                code: auditError,
              })}
            </AlertTitle>
          </Alert>
        ) : null}

        {!audit && !snapshotQuery.isPending ? (
          <p className="text-sm text-muted-foreground">
            {m.admin_proxies_servers_ssh_ops_hardening_audit_empty()}
          </p>
        ) : null}

        {audit ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              {audit.auditedAt ? (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {m.admin_proxies_servers_ssh_ops_hardening_audited_at({
                    date: formatDateTime(audit.auditedAt),
                  })}
                </span>
              ) : null}
              <Badge variant="outline" size="sm">
                {audit.privilege}
              </Badge>
              <Badge variant={audit.systemd ? "success" : "warning"} size="sm">
                {audit.systemd
                  ? m.admin_proxies_servers_ssh_ops_hardening_systemd()
                  : m.admin_proxies_servers_ssh_ops_hardening_no_systemd()}
              </Badge>
            </div>

            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                {m.admin_proxies_servers_ssh_ops_hardening_effective_title()}
              </span>
              <dl className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                <PolicyValue
                  label={m.admin_proxies_servers_ssh_ops_hardening_password_auth()}
                  value={audit.effective.passwordAuthentication}
                />
                <PolicyValue
                  label={m.admin_proxies_servers_ssh_ops_hardening_keyboard_auth()}
                  value={audit.effective.kbdInteractiveAuthentication}
                />
                <PolicyValue
                  label={m.admin_proxies_servers_ssh_ops_hardening_root_login()}
                  value={audit.effective.permitRootLogin}
                />
                <PolicyValue
                  label={m.admin_proxies_servers_ssh_ops_hardening_empty_passwords()}
                  value={audit.effective.permitEmptyPasswords}
                />
                <PolicyValue
                  label={m.admin_proxies_servers_ssh_ops_hardening_pubkey_auth()}
                  value={audit.effective.pubkeyAuthentication}
                />
              </dl>
            </div>

            {!audit.includeOrder.ok || audit.earlierDropins.length > 0 ? (
              <Alert variant="warning">
                <ShieldAlertIcon aria-hidden />
                <AlertTitle>
                  {m.admin_proxies_servers_ssh_ops_hardening_conflict_title()}
                </AlertTitle>
                <AlertDescription>
                  {m.admin_proxies_servers_ssh_ops_hardening_conflict_description()}
                </AlertDescription>
              </Alert>
            ) : null}

            {audit.socketActivated ? (
              <p className="text-xs text-muted-foreground">
                {m.admin_proxies_servers_ssh_ops_hardening_socket_note()}
              </p>
            ) : null}

            <div className="grid gap-4 border-t pt-4 md:grid-cols-2">
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-muted-foreground">
                  {m.admin_proxies_servers_ssh_ops_hardening_other_keys()}
                </span>
                {audit.otherUsersWithAuthorizedKeys.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    {m.admin_proxies_servers_ssh_ops_hardening_no_other_keys()}
                  </p>
                ) : (
                  <ul className="flex flex-col gap-1.5">
                    {audit.otherUsersWithAuthorizedKeys.map((entry) => (
                      <li
                        key={entry.user}
                        className="flex items-center justify-between gap-3 text-sm"
                      >
                        <span className="truncate font-mono">{entry.user}</span>
                        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                          {m.admin_proxies_servers_ssh_ops_hardening_key_count({
                            count: entry.keys,
                          })}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-muted-foreground">
                  {m.admin_proxies_servers_ssh_ops_hardening_recent_logins()}
                </span>
                {audit.recentPasswordLogins.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    {m.admin_proxies_servers_ssh_ops_hardening_no_recent_logins()}
                  </p>
                ) : (
                  <ul className="flex flex-col gap-1.5">
                    {audit.recentPasswordLogins.map((entry) => (
                      <li
                        key={entry.user}
                        className="flex items-center justify-between gap-3 text-sm"
                      >
                        <span className="truncate font-mono">{entry.user}</span>
                        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                          {m.admin_proxies_servers_ssh_ops_hardening_login_count(
                            {
                              count: entry.count,
                            },
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            <div className="flex flex-col gap-2 border-t pt-4">
              <span className="text-xs font-medium text-muted-foreground">
                {m.admin_proxies_servers_ssh_ops_hardening_findings_title()}
              </span>
              {audit.findings.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {m.admin_proxies_servers_ssh_ops_hardening_findings_empty()}
                </p>
              ) : (
                <ul className="flex flex-col divide-y">
                  {audit.findings.map((finding) => (
                    <li
                      key={finding.id}
                      className="flex items-start justify-between gap-3 py-2 first:pt-0 last:pb-0"
                    >
                      <span className="min-w-0 text-sm">
                        {findingLabel(finding.id)}
                      </span>
                      <Badge
                        variant={sshFindingTone(finding.severity)}
                        size="sm"
                        className="shrink-0"
                      >
                        {severityLabel(finding.severity)}
                      </Badge>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <fieldset className="flex flex-col gap-3 border-t pt-4">
              <legend className="text-sm font-semibold">
                {m.admin_proxies_servers_ssh_ops_hardening_safe_apply_title()}
              </legend>
              <label className="flex items-start gap-2 text-sm">
                <Checkbox
                  checked={disablePasswordAuthentication}
                  disabled={block !== null}
                  onCheckedChange={(checked) =>
                    setDisablePasswordAuthentication(checked === true)
                  }
                />
                <span>
                  {m.admin_proxies_servers_ssh_ops_hardening_disable_password()}
                </span>
              </label>
              <label className="flex items-start gap-2 text-sm">
                <Checkbox
                  checked={isRootLogin ? false : blockRootLogin}
                  disabled={block !== null || isRootLogin}
                  onCheckedChange={(checked) =>
                    setBlockRootLogin(checked === true)
                  }
                />
                <span className="flex flex-col gap-0.5">
                  <span>
                    {m.admin_proxies_servers_ssh_ops_hardening_block_root()}
                  </span>
                  {isRootLogin ? (
                    <span className="text-xs text-muted-foreground">
                      {m.admin_proxies_servers_ssh_ops_hardening_root_locked_note()}
                    </span>
                  ) : null}
                </span>
              </label>
              {ackRequired ? (
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    checked={acknowledgePasswordLogins}
                    disabled={block !== null}
                    onCheckedChange={(checked) =>
                      setAcknowledgePasswordLogins(checked === true)
                    }
                  />
                  <span>
                    {m.admin_proxies_servers_ssh_ops_hardening_ack_logins()}
                  </span>
                </label>
              ) : null}
              {ackRequired ? (
                <p className="text-xs text-warning-foreground">
                  {m.admin_proxies_servers_ssh_ops_hardening_ack_required()}
                </p>
              ) : null}
              {disablePasswordAuthentication ? (
                <p className="text-xs text-muted-foreground">
                  {m.admin_proxies_servers_ssh_ops_hardening_password_note()}
                </p>
              ) : null}
            </fieldset>

            {blockedLabel ? (
              <Alert variant="warning">
                <ShieldAlertIcon aria-hidden />
                <AlertTitle>{blockedLabel}</AlertTitle>
              </Alert>
            ) : null}

            <Alert variant="warning">
              <ShieldAlertIcon aria-hidden />
              <AlertTitle>
                {m.admin_proxies_servers_ssh_ops_hardening_rollback_note()}
              </AlertTitle>
            </Alert>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="default"
                loading={applyMutation.isPending}
                disabled={!canApply}
                onClick={() => void requestApply()}
              >
                <ShieldCheckIcon aria-hidden />
                {m.admin_proxies_servers_ssh_ops_hardening_apply()}
              </Button>
            </div>

            {applyError ? (
              <Alert variant="error">
                <ShieldAlertIcon aria-hidden />
                <AlertTitle>
                  {m.admin_proxies_servers_ssh_ops_hardening_apply_error({
                    code: applyError,
                  })}
                </AlertTitle>
              </Alert>
            ) : null}

            <SshOperationProgress
              serverId={serverId}
              kind="hardening_apply"
              pending={applyMutation.isPending}
              jobId={jobId}
              title={m.admin_proxies_servers_ssh_ops_hardening_job_title()}
              stageLabel={hardeningStageLabel}
            />

            {applyStatus === "succeeded" ? (
              <Alert variant="success">
                <CheckCircle2Icon aria-hidden />
                <AlertTitle>
                  {m.admin_proxies_servers_ssh_ops_hardening_success()}
                </AlertTitle>
              </Alert>
            ) : applyStatus === "rolled_back" ? (
              <Alert variant="warning">
                <ShieldAlertIcon aria-hidden />
                <AlertTitle>
                  {m.admin_proxies_servers_ssh_ops_hardening_rolled_back()}
                </AlertTitle>
              </Alert>
            ) : applyStatus === "failed" ? (
              <Alert variant="error">
                <ShieldAlertIcon aria-hidden />
                <AlertTitle>
                  {m.admin_proxies_servers_ssh_ops_hardening_failed({
                    code: applyMutation.data?.errorCode ?? "internal",
                  })}
                </AlertTitle>
              </Alert>
            ) : null}
          </>
        ) : null}
      </CardPanel>
    </Card>
  );
}
