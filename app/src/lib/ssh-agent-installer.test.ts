import type { SshExecOptions } from "@blossom/contracts/ssh";
import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

import { parseApprovedAgentReleases } from "./agent-installer-release";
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
const release = parseApprovedAgentReleases([
  {
    schemaVersion: 1,
    version: "1.4.0",
    tag: "v1.4.0",
    installerContract: 1,
    agent: {
      capabilities: [
        "credentials-file-v1",
        "oauth-enrollment-cli-v1",
        "oauth-ws-v1",
      ],
      assets: {
        amd64: {
          url: "https://example.com/agent-amd64",
          sha256: "a".repeat(64),
        },
        arm64: {
          url: "https://example.com/agent-arm64",
          sha256: "b".repeat(64),
        },
      },
    },
    singBox: {
      version: "1.14.4",
      assets: {
        amd64: {
          url: "https://example.com/sb-amd64.tar.gz",
          sha256: "c".repeat(64),
        },
        arm64: {
          url: "https://example.com/sb-arm64.tar.gz",
          sha256: "d".repeat(64),
        },
      },
    },
  },
])[0]!;

function preflightOutput(overrides: Record<string, string> = {}): string {
  const sections: Record<string, string> = {
    uname_s: "Linux",
    uname_m: "x86_64",
    os_release: 'ID=ubuntu\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04 LTS"',
    systemd: "yes",
    privilege: "sudo",
    agent: "absent",
    agent_active: "inactive",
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
  it("parses OS, architecture, systemd, sudo and agent state", () => {
    expect(parseAgentInstallPreflight(preflightOutput())).toEqual({
      kernel: "Linux",
      os: { id: "ubuntu", versionId: "24.04", prettyName: "Ubuntu 24.04 LTS" },
      architecture: { supported: true, arch: "amd64", raw: "x86_64" },
      systemd: true,
      privilege: "sudo",
      existingAgent: { installed: false, active: false },
    });
  });

  it("refuses unsupported hosts with explicit codes", () => {
    const cases: [Record<string, string>, string][] = [
      [{ uname_s: "FreeBSD" }, "unsupported_os"],
      [{ uname_m: "armv7l" }, "unsupported_architecture"],
      [{ uname_m: "i686" }, "unsupported_architecture"],
      [{ uname_m: "riscv64" }, "unsupported_architecture"],
      [{ systemd: "no" }, "systemd_required"],
      [{ privilege: "none" }, "sudo_required"],
    ];
    for (const [overrides, code] of cases) {
      const preflight = parseAgentInstallPreflight(preflightOutput(overrides));
      expect(() =>
        planAgentInstall(preflight, {
          hasActiveIdentity: false,
          confirmReplace: false,
        }),
      ).toThrow(expect.objectContaining({ code }));
    }
  });

  it("requires confirmation to replace and picks the grant mode from the identity", () => {
    const existing = parseAgentInstallPreflight(
      preflightOutput({ agent: "present", agent_active: "active" }),
    );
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
    ).toMatchObject({ grantMode: "replace", replaceHostInstallation: true });
    // A stale host install without an identity enrolls fresh but still replaces files.
    expect(
      planAgentInstall(existing, {
        hasActiveIdentity: false,
        confirmReplace: true,
      }),
    ).toMatchObject({ grantMode: "enroll", replaceHostInstallation: true });
  });
});

describe("installer command", () => {
  it("never carries the grant and uses non-interactive sudo", () => {
    const plan = planAgentInstall(
      parseAgentInstallPreflight(preflightOutput()),
      {
        hasActiveIdentity: false,
        confirmReplace: false,
      },
    );
    expect(sshInstallerCommand(plan)).toBe("sudo -n sh -s -- --host");
    expect(
      sshInstallerCommand({
        ...plan,
        replaceHostInstallation: true,
        useSudo: false,
      }),
    ).toBe("env BLOSSOM_INSTALL_CONFIRM=replace sh -s -- --host");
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
    // `head` found no unread script bytes: the whole group was already parsed.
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
    serverId: "srv-1",
    release,
    hasActiveIdentity: false,
    confirmReplace: false,
  };

  it("streams the grant only on stdin and returns metadata", async () => {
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
      issueGrant,
      revokeGrant,
    });
    expect(result).toMatchObject({
      grantId: "grant-1",
      grantMode: "enroll",
      architecture: "amd64",
    });
    expect(issueGrant).toHaveBeenCalledWith("enroll");
    const install = session.calls[1]!;
    expect(install.command).toBe("sudo -n sh -s -- --host");
    expect(install.command).not.toContain(grantSecret);
    expect(String(install.options?.stdin)).toContain(
      `enrollment_grant='${grantSecret}'`,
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
