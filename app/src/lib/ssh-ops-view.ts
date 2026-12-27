import type { ServerSshProfileDTO } from "@blossom/contracts/ssh";
import {
  agentInstallProgressSchema,
  type AgentInstallProgress,
  type AgentInstallStepEntry,
  type AgentInstallStepKey,
  type SshJobDTO,
} from "@blossom/contracts/ssh-host-ops";

import type { AuditSeverity, SshSecurityAudit } from "./ssh-hardening";

/**
 * Presentation-only decisions for the SSH host-operation cards. The backend
 * remains authoritative; these helpers keep the disabled state and its
 * explanation deterministic and testable.
 */

export const SSH_AGENT_INSTALL_STALE_MS = 12 * 60_000;

const terminalJobStatuses: ReadonlySet<SshJobDTO["status"]> = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "rolled_back",
]);

export function isSshJobTerminal(status: SshJobDTO["status"]): boolean {
  return terminalJobStatuses.has(status);
}

/**
 * Treats a non-terminal `agent_install` job as active only within the install
 * timeout window so an orphaned row left by a crashed server cannot lock the
 * button forever.
 */
export function isAgentInstallJobActive(
  job: Pick<SshJobDTO, "kind" | "status" | "startedAt" | "createdAt">,
  nowMs: number = Date.now(),
): boolean {
  if (job.kind !== "agent_install" || isSshJobTerminal(job.status)) {
    return false;
  }
  const reference = job.startedAt ?? job.createdAt;
  const ageMs = nowMs - new Date(reference).getTime();
  return ageMs < SSH_AGENT_INSTALL_STALE_MS;
}

export function sanitizeAgentInstallProgress(
  raw: unknown,
): AgentInstallProgress | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  if (record.runtimeMode === "docker" || record.runtimeMode === "systemd") {
    picked.runtimeMode = record.runtimeMode;
  }
  if (record.architecture === "amd64" || record.architecture === "arm64") {
    picked.architecture = record.architecture;
  }
  if (typeof record.os === "string" || record.os === null) {
    picked.os = typeof record.os === "string" ? record.os.slice(0, 128) : null;
  }
  if (typeof record.replace === "boolean") {
    picked.replace = record.replace;
  }
  if (Array.isArray(record.steps)) {
    picked.steps = record.steps.slice(0, 32);
  }
  const parsed = agentInstallProgressSchema.safeParse(picked);
  return parsed.success ? parsed.data : null;
}

export type AgentInstallTimelineKey =
  | "preflight"
  | "downloading_agent"
  | "github_proxy_fallback"
  | "ghcr_proxy_fallback"
  | "preparing_runtime"
  | "downloading_sing_box"
  | "enrolling_grant"
  | "starting_agent"
  | "waiting_hello";

export type AgentInstallTimelineState =
  | "pending"
  | "running"
  | "done"
  | "warning"
  | "error";

export interface AgentInstallTimelineStep {
  key: AgentInstallTimelineKey;
  state: AgentInstallTimelineState;
  at?: string;
}

const DOCKER_BASE_STEPS: readonly AgentInstallTimelineKey[] = [
  "preflight",
  "downloading_agent",
  "preparing_runtime",
  "downloading_sing_box",
  "enrolling_grant",
  "starting_agent",
  "waiting_hello",
];

const SYSTEMD_BASE_STEPS: readonly AgentInstallTimelineKey[] = [
  "preflight",
  "downloading_agent",
  "downloading_sing_box",
  "enrolling_grant",
  "starting_agent",
  "waiting_hello",
];

/**
 * Derives a stable ordered step list from a tracked `agent_install` job (or a
 * freshly requested local install before the first poll returns).
 */
export function buildAgentInstallTimeline(input: {
  job: Pick<
    SshJobDTO,
    "status" | "stage" | "progressPayload" | "errorCode"
  > | null;
  runtimeMode: "docker" | "systemd";
  agentConnected: boolean;
}): AgentInstallTimelineStep[] {
  const { job, agentConnected } = input;
  const progress = job?.progressPayload ?? null;
  const mode = progress?.runtimeMode ?? input.runtimeMode;
  const baseKeys = mode === "docker" ? DOCKER_BASE_STEPS : SYSTEMD_BASE_STEPS;
  const recorded = new Map<AgentInstallStepKey, AgentInstallStepEntry>();
  for (const entry of progress?.steps ?? []) {
    recorded.set(entry.key, entry);
  }

  const orderedKeys: AgentInstallTimelineKey[] = [];
  for (const key of baseKeys) {
    if (key === "downloading_agent" && recorded.has("github_proxy_fallback")) {
      orderedKeys.push("downloading_agent", "github_proxy_fallback");
      continue;
    }
    if (key === "preparing_runtime" && recorded.has("ghcr_proxy_fallback")) {
      orderedKeys.push("preparing_runtime", "ghcr_proxy_fallback");
      continue;
    }
    orderedKeys.push(key);
  }

  const status = job?.status ?? "queued";
  const stage = job?.stage ?? "starting";
  const failed =
    status === "failed" || status === "cancelled" || status === "rolled_back";
  const succeeded = status === "succeeded";
  const preflightPassed =
    stage === "preflight_passed" ||
    stage === "installing" ||
    stage === "installed" ||
    stage === "done" ||
    succeeded ||
    recorded.size > 0;

  let errorAssigned = false;
  return orderedKeys.map((key) => {
    if (key === "preflight") {
      if (preflightPassed) return { key, state: "done" };
      if (failed) {
        errorAssigned = true;
        return { key, state: "error" };
      }
      return { key, state: "running" };
    }

    if (key === "waiting_hello") {
      if (agentConnected) return { key, state: "done" };
      if (succeeded || stage === "installed" || stage === "done") {
        return { key, state: "running" };
      }
      return { key, state: "pending" };
    }

    const entry = recorded.get(key);
    if (entry) {
      if (entry.status === "warning") {
        return { key, state: "warning", at: entry.at };
      }
      if (entry.status === "error") {
        errorAssigned = true;
        return { key, state: "error", at: entry.at };
      }
      if (entry.status === "done" || succeeded || stage === "installed") {
        return { key, state: "done", at: entry.at };
      }
      if (failed && entry.status === "running") {
        errorAssigned = true;
        return { key, state: "error", at: entry.at };
      }
      return { key, state: "running", at: entry.at };
    }

    if (succeeded || stage === "installed" || stage === "done") {
      return { key, state: "done" };
    }

    if (failed && !errorAssigned && preflightPassed) {
      errorAssigned = true;
      return { key, state: "error" };
    }

    // Before the first streamed line arrives during `installing`, mark the
    // first installer step as running so the operator sees live activity.
    if (
      !failed &&
      recorded.size === 0 &&
      (stage === "installing" || stage === "preflight_passed") &&
      key === "downloading_agent"
    ) {
      return { key, state: "running" };
    }

    return { key, state: "pending" };
  });
}

export function extractAgentInstallErrorCode(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[a-z0-9_]{1,64}$/.test(code)) {
      return code;
    }
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") {
      if (/another host operation is in progress/i.test(message)) {
        return "operation_in_progress";
      }
      if (/step-up authentication/i.test(message)) return "step_up_required";
      if (/full_sudo privilege profile/i.test(message)) {
        return "full_sudo_required";
      }
      if (/docker.*only available for root/i.test(message)) {
        return "root_required_for_docker";
      }
      if (/installer origin/i.test(message)) return "invalid_origin";
      if (/ssh profile not found/i.test(message)) return "ssh_not_found";
      if (/host operations currently require the direct/i.test(message)) {
        return "direct_required";
      }
      if (/ssh is disabled/i.test(message)) return "ssh_disabled";
    }
  }
  return "start_failed";
}

export type SshHardeningBlock =
  | "ssh_not_ready"
  | "direct_required"
  | "full_sudo_required"
  | "no_audit"
  | "systemd_required"
  | "privilege_required"
  | "include_conflict"
  | "effective_unavailable"
  | null;

export function sshHardeningBlock(input: {
  profile: Pick<
    ServerSshProfileDTO,
    "sshEnabled" | "status" | "connectionMode" | "privilegeProfile"
  >;
  serverEnabled: boolean;
  audit: SshSecurityAudit | null;
}): SshHardeningBlock {
  const { profile, serverEnabled, audit } = input;
  if (!serverEnabled || !profile.sshEnabled || profile.status !== "ready") {
    return "ssh_not_ready";
  }
  if (profile.connectionMode !== "direct") return "direct_required";
  if (profile.privilegeProfile !== "full_sudo") return "full_sudo_required";
  if (!audit) return "no_audit";
  if (!audit.systemd) return "systemd_required";
  if (audit.privilege === "none") return "privilege_required";
  if (!audit.includeOrder.ok || audit.earlierDropins.length > 0) {
    return "include_conflict";
  }
  if (!audit.effectiveConfigAvailable) return "effective_unavailable";
  return null;
}

/** The backend refuses to disable passwords until recent logins are acknowledged. */
export function sshHardeningAckRequired(
  audit: Pick<SshSecurityAudit, "recentPasswordLogins"> | null,
  disablePasswordAuthentication: boolean,
): boolean {
  return Boolean(
    disablePasswordAuthentication &&
    audit &&
    audit.recentPasswordLogins.length > 0,
  );
}

export function sshFindingTone(
  severity: AuditSeverity,
): "error" | "warning" | "outline" {
  switch (severity) {
    case "critical":
    case "high":
      return "error";
    case "medium":
      return "warning";
    case "info":
      return "outline";
  }
}
