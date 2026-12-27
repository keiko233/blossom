import type { SshExecOptions } from "@blossom/contracts/ssh";
import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

import {
  normalizeHostArchitecture,
  parseAgentInstallPreflight,
  planAgentInstall,
  runSshAgentInstall,
  sshInstallerCommand,
  wrapInstallerForStdin,
} from "./ssh-agent-installer";
import { SshJobError } from "./ssh-job-runner";

const grantSecret = `egr_${"Q".repeat(43)}`;

function preflightOutput(overrides: Record<string, string> = {}): string {
  const sections: Record<string, string> = {
    uname_s: "Linux",
    uname_m: "x86_64",
    os_release: 'ID=ubuntu\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04 LTS"',
    systemd: "yes",
    docker: "yes",
    privilege: "root",
    agent: "absent",
    agent_active: "inactive",
    docker_agent: "absent",
    ...overrides,
  };
  return Object.entries(sections)
    .map(([key, value]) => `@@${key}\n${value}`)
    .join("\n");
}

describe("normalizeHostArchitecture", () => {
  it.each([
    ["x86_64", "amd64"],
    ["amd64", "amd64"],
    ["aarch64", "arm64"],
    ["arm64", "arm64"],
  ])("maps %s to %s", (raw, arch) => {
    expect(normalizeHostArchitecture(raw)).toEqual({
      supported: true,
      arch,
      raw,
    });
  });

  it.each([
    ["armv7l", "armv7"],
    ["armv6l", "armv7"],
    ["armv8l", "armv7"],
    ["i686", "386"],
    ["i386", "386"],
    ["riscv64", "riscv"],
    ["s390x", "unknown"],
  ])("refuses %s as %s", (raw, family) => {
    expect(normalizeHostArchitecture(raw)).toMatchObject({
      supported: false,
      family,
    });
  });
});

describe("preflight", () => {
  it("parses OS, architecture, systemd, docker, privilege and agent state", () => {
    expect(parseAgentInstallPreflight(preflightOutput())).toEqual({
      kernel: "Linux",
      os: { id: "ubuntu", versionId: "24.04", prettyName: "Ubuntu 24.04 LTS" },
      architecture: { supported: true, arch: "amd64", raw: "x86_64" },
      systemd: true,
      docker: true,
      privilege: "root",
      existingAgent: { installed: false, active: false },
    });
  });

  it("refuses unsupported hosts and non-root docker requests with explicit codes", () => {
    const cases: [
      Record<string, string>,
      string,
      ("docker" | "systemd") | undefined,
    ][] = [
      [{ uname_s: "FreeBSD" }, "unsupported_os", undefined],
      [{ uname_m: "armv7l" }, "unsupported_architecture", undefined],
      [{ uname_m: "i686" }, "unsupported_architecture", undefined],
      [{ uname_m: "riscv64" }, "unsupported_architecture", undefined],
      [{ systemd: "no" }, "systemd_required", "systemd"],
      [{ docker: "no" }, "docker_required", "docker"],
      [{ privilege: "sudo" }, "root_required_for_docker", "docker"],
      [{ privilege: "none" }, "sudo_required", "systemd"],
    ];
    for (const [overrides, code, runtimeMode] of cases) {
      const preflight = parseAgentInstallPreflight(preflightOutput(overrides));
      expect(() =>
        planAgentInstall(preflight, {
          hasActiveIdentity: false,
          confirmReplace: false,
          runtimeMode,
        }),
      ).toThrow(expect.objectContaining({ code }));
    }
  });

  it("requires confirmation to replace and detects existing docker agent", () => {
    const existing = parseAgentInstallPreflight(
      preflightOutput({ docker_agent: "true" }),
    );
    expect(existing.existingAgent).toEqual({ installed: true, active: true });
    expect(() =>
      planAgentInstall(existing, {
        hasActiveIdentity: true,
        confirmReplace: false,
      }),
    ).toThrow(SshJobError);
    expect(
      planAgentInstall(existing, {
        hasActiveIdentity: true,
        confirmReplace: true,
      }),
    ).toMatchObject({
      grantMode: "replace",
      replaceHostInstallation: true,
      runtimeMode: "docker",
    });
  });
});

describe("installer command", () => {
  it("never carries the grant and picks the requested mode flag", () => {
    const rootPlan = planAgentInstall(
      parseAgentInstallPreflight(preflightOutput()),
      {
        hasActiveIdentity: false,
        confirmReplace: false,
        runtimeMode: "docker",
      },
    );
    expect(sshInstallerCommand(rootPlan)).toBe("sh -s -- --docker");

    const systemdPlan = planAgentInstall(
      parseAgentInstallPreflight(preflightOutput({ privilege: "sudo" })),
      {
        hasActiveIdentity: false,
        confirmReplace: false,
        runtimeMode: "systemd",
      },
    );
    expect(sshInstallerCommand(systemdPlan)).toBe("sudo -n sh -s -- --host");
  });

  it("wraps the script so sh parses it fully before any child reads stdin", () => {
    const wrapped = wrapInstallerForStdin(
      "set -eu\nhead -c 1 >/dev/null || true\necho after\n",
    );
    const result = spawnSync("sh", ["-s", "--", "--host"], {
      input: wrapped,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("after\n");
  });
});

describe("runSshAgentInstall", () => {
  function fakeSession(installExit = 0) {
    const calls: { command: string; options?: SshExecOptions }[] = [];
    return {
      calls,
      exec: vi.fn(async (command: string, options?: SshExecOptions) => {
        calls.push({ command, options });
        const encoder = new TextEncoder();
        if (command.includes("@@uname_s")) {
          return {
            exitCode: 0,
            exitSignal: null,
            stdout: encoder.encode(preflightOutput()),
            stderr: new Uint8Array(),
          };
        }
        return {
          exitCode: installExit,
          exitSignal: null,
          stdout: new Uint8Array(),
          stderr: encoder.encode("installer noise"),
        };
      }),
    };
  }

  const base = {
    publicOrigin: "https://blossom.example.com",
    release: "latest",
    hasActiveIdentity: false,
    confirmReplace: false,
  };

  it("streams the bootstrap script on stdin for root docker mode", async () => {
    const session = fakeSession();
    const issueGrant = vi.fn(async (mode: "enroll" | "replace") => ({
      grantId: "grant-1",
      secret: grantSecret,
      mode,
      capabilities: [],
    }));
    const revokeGrant = vi.fn(async () => undefined);
    const result = await runSshAgentInstall({
      ...base,
      session,
      runtimeMode: "docker",
      issueGrant,
      revokeGrant,
    });
    expect(result).toMatchObject({
      grantId: "grant-1",
      grantMode: "enroll",
      architecture: "amd64",
      runtimeMode: "docker",
    });
    expect(issueGrant).toHaveBeenCalledWith("enroll");
    const install = session.calls[1]!;
    expect(install.command).toBe("sh -s -- --docker");
    expect(install.command).not.toContain(grantSecret);
    expect(String(install.options?.stdin)).toContain(
      `ENROLLMENT_GRANT='${grantSecret}'`,
    );
    expect(String(install.options?.stdin)).toMatch(/^\{\n#!\/bin\/sh/);
    expect(JSON.stringify(result)).not.toContain(grantSecret);
    expect(revokeGrant).not.toHaveBeenCalled();
  });

  it("revokes the unused grant when the installer fails", async () => {
    const session = fakeSession(1);
    const revokeGrant = vi.fn(async () => undefined);
    await expect(
      runSshAgentInstall({
        ...base,
        session,
        issueGrant: async (mode) => ({
          grantId: "grant-2",
          secret: grantSecret,
          mode,
          capabilities: [],
        }),
        revokeGrant,
      }),
    ).rejects.toMatchObject({ code: "install_failed" });
    expect(revokeGrant).toHaveBeenCalledWith("grant-2");
  });

  it("issues no grant when preflight refuses the host", async () => {
    const issueGrant = vi.fn();
    await expect(
      runSshAgentInstall({
        ...base,
        hasActiveIdentity: true,
        session: fakeSession(),
        issueGrant,
        revokeGrant: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "replace_confirmation_required" });
    expect(issueGrant).not.toHaveBeenCalled();
  });
});
