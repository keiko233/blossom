import type { ServerSshProfileDTO } from "@blossom/contracts/ssh";
import { describe, expect, it } from "vitest";

import type { SshSecurityAudit } from "./ssh-hardening";
import {
  sshFindingTone,
  sshHardeningAckRequired,
  sshHardeningBlock,
} from "./ssh-ops-view";

function profile(
  overrides: Partial<ServerSshProfileDTO> = {},
): ServerSshProfileDTO {
  return {
    serverId: "server-1",
    sshEnabled: true,
    host: "203.0.113.10",
    port: 22,
    username: "blossom-ops",
    authStrategy: "ca",
    sshKeyId: null,
    privilegeProfile: "full_sudo",
    connectionMode: "direct",
    jumpServerId: null,
    pinnedHostKeys: [],
    status: "ready",
    detectedOs: null,
    detectedArch: null,
    detectedFirewall: null,
    lastConnectedAt: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

function audit(overrides: Partial<SshSecurityAudit> = {}): SshSecurityAudit {
  return {
    privilege: "sudo",
    systemd: true,
    effectiveConfigAvailable: true,
    effective: {
      passwordAuthentication: "yes",
      kbdInteractiveAuthentication: "yes",
      permitRootLogin: "yes",
      permitEmptyPasswords: "no",
      pubkeyAuthentication: "yes",
      ports: [22],
    },
    includeOrder: { ok: true },
    earlierDropins: [],
    otherUsersWithAuthorizedKeys: [],
    recentPasswordLogins: [],
    socketActivated: false,
    sshServiceUnit: "ssh.service",
    findings: [],
    hardeningSupported: true,
    ...overrides,
  };
}

describe("SSH host-operation view helpers", () => {
  it("requires a ready, direct full-sudo profile and a supported audit", () => {
    const ready = profile();
    const readyAudit = audit();
    expect(
      sshHardeningBlock({
        profile: ready,
        serverEnabled: true,
        audit: readyAudit,
      }),
    ).toBeNull();
    expect(
      sshHardeningBlock({
        profile: ready,
        serverEnabled: false,
        audit: readyAudit,
      }),
    ).toBe("ssh_not_ready");
    expect(
      sshHardeningBlock({
        profile: profile({ connectionMode: "browser_direct" }),
        serverEnabled: true,
        audit: readyAudit,
      }),
    ).toBe("direct_required");
    expect(
      sshHardeningBlock({
        profile: profile({ privilegeProfile: "read_only" }),
        serverEnabled: true,
        audit: readyAudit,
      }),
    ).toBe("full_sudo_required");
    expect(
      sshHardeningBlock({
        profile: ready,
        serverEnabled: true,
        audit: audit({ systemd: false }),
      }),
    ).toBe("systemd_required");
    expect(
      sshHardeningBlock({
        profile: ready,
        serverEnabled: true,
        audit: audit({ privilege: "none" }),
      }),
    ).toBe("privilege_required");
    expect(
      sshHardeningBlock({
        profile: ready,
        serverEnabled: true,
        audit: audit({
          includeOrder: { ok: false, reason: "no_include", directives: [] },
        }),
      }),
    ).toBe("include_conflict");
    expect(
      sshHardeningBlock({
        profile: ready,
        serverEnabled: true,
        audit: audit({ effectiveConfigAvailable: false }),
      }),
    ).toBe("effective_unavailable");
  });

  it("requires acknowledgement only when disabling passwords", () => {
    const withLogins = audit({
      recentPasswordLogins: [{ user: "admin", count: 2 }],
    });
    expect(sshHardeningAckRequired(withLogins, true)).toBe(true);
    expect(sshHardeningAckRequired(withLogins, false)).toBe(false);
    expect(sshHardeningAckRequired(audit(), true)).toBe(false);
    expect(sshHardeningAckRequired(null, true)).toBe(false);
  });

  it("maps finding severity to badge tones", () => {
    expect(sshFindingTone("critical")).toBe("error");
    expect(sshFindingTone("high")).toBe("error");
    expect(sshFindingTone("medium")).toBe("warning");
    expect(sshFindingTone("info")).toBe("outline");
  });
});
