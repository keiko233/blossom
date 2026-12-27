import type { ServerSshProfileDTO } from "@blossom/contracts/ssh";
import { describe, expect, it } from "vitest";

import type { SshSecurityAudit } from "./ssh-hardening";
import {
  buildAgentInstallTimeline,
  extractAgentInstallErrorCode,
  isAgentInstallJobActive,
  sanitizeAgentInstallProgress,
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

  it("treats only recent non-terminal agent_install jobs as active", () => {
    const now = Date.parse("2026-12-27T15:00:00Z");
    expect(
      isAgentInstallJobActive(
        {
          kind: "agent_install",
          status: "running",
          startedAt: new Date(now - 60_000),
          createdAt: new Date(now - 60_000),
        },
        now,
      ),
    ).toBe(true);
    expect(
      isAgentInstallJobActive(
        {
          kind: "agent_install",
          status: "running",
          startedAt: new Date(now - 20 * 60_000),
          createdAt: new Date(now - 20 * 60_000),
        },
        now,
      ),
    ).toBe(false);
    expect(
      isAgentInstallJobActive(
        {
          kind: "agent_install",
          status: "succeeded",
          startedAt: new Date(now - 10_000),
          createdAt: new Date(now - 10_000),
        },
        now,
      ),
    ).toBe(false);
  });

  it("sanitizes progress payload and drops unknown or secret fields", () => {
    expect(
      sanitizeAgentInstallProgress({
        runtimeMode: "docker",
        architecture: "amd64",
        os: "Ubuntu 24.04",
        replace: false,
        grantId: "should-be-dropped",
        rawStdout: "secret",
        steps: [
          {
            key: "downloading_agent",
            status: "running",
            at: "2026-12-27T15:00:00.000Z",
          },
        ],
      }),
    ).toEqual({
      runtimeMode: "docker",
      architecture: "amd64",
      os: "Ubuntu 24.04",
      replace: false,
      steps: [
        {
          key: "downloading_agent",
          status: "running",
          at: "2026-12-27T15:00:00.000Z",
        },
      ],
    });
  });

  it("builds docker and systemd timelines with proxy fallback warnings", () => {
    const dockerSteps = buildAgentInstallTimeline({
      job: {
        status: "running",
        stage: "installing",
        errorCode: null,
        progressPayload: {
          runtimeMode: "docker",
          steps: [
            {
              key: "downloading_agent",
              status: "done",
              at: "2026-12-27T15:00:01.000Z",
            },
            {
              key: "github_proxy_fallback",
              status: "warning",
              at: "2026-12-27T15:00:02.000Z",
            },
            {
              key: "preparing_runtime",
              status: "running",
              at: "2026-12-27T15:00:03.000Z",
            },
          ],
        },
      },
      runtimeMode: "docker",
      agentConnected: false,
    });
    expect(dockerSteps.map((s) => `${s.key}:${s.state}`)).toEqual([
      "preflight:done",
      "downloading_agent:done",
      "github_proxy_fallback:warning",
      "preparing_runtime:running",
      "downloading_sing_box:pending",
      "enrolling_grant:pending",
      "starting_agent:pending",
      "waiting_hello:pending",
    ]);

    const systemdDone = buildAgentInstallTimeline({
      job: {
        status: "succeeded",
        stage: "done",
        errorCode: null,
        progressPayload: { runtimeMode: "systemd", steps: [] },
      },
      runtimeMode: "systemd",
      agentConnected: true,
    });
    expect(systemdDone.map((s) => `${s.key}:${s.state}`)).toEqual([
      "preflight:done",
      "downloading_agent:done",
      "downloading_sing_box:done",
      "enrolling_grant:done",
      "starting_agent:done",
      "waiting_hello:done",
    ]);
  });

  it("extracts recognizable error codes from serialized errors", () => {
    expect(
      extractAgentInstallErrorCode(
        new Error("Another host operation is in progress on this server"),
      ),
    ).toBe("operation_in_progress");
    expect(
      extractAgentInstallErrorCode(
        new Error("Step-up authentication required"),
      ),
    ).toBe("step_up_required");
    expect(extractAgentInstallErrorCode(new Error("boom"))).toBe(
      "start_failed",
    );
  });
});
