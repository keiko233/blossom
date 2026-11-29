import type { ServerSshProfileDTO } from "@blossom/contracts/ssh";

import type { AuditSeverity, SshSecurityAudit } from "./ssh-hardening";

/**
 * Presentation-only decisions for the SSH host-operation cards. The backend
 * remains authoritative; these helpers keep the disabled state and its
 * explanation deterministic and testable.
 */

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
