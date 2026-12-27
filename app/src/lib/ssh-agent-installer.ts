import type { AgentEnrollmentMode } from "@/db/agent-identity-schema";
import { renderAgentBootstrapScript } from "@/lib/agent-bootstrap";
import type { AgentInstallerArchitecture } from "@/lib/agent-installer-release";
import { execText, splitProbeSections, type SshExecutor } from "@/lib/ssh-exec";
import { SshJobError } from "@/lib/ssh-job-runner";

/**
 * One-click server-agent install over SSH.
 *
 * 1. A read-only preflight detects OS, architecture, systemd, docker,
 *    privilege, and any existing installation.
 * 2. A 15-minute enrollment grant is issued just in time.
 * 3. `agent-bootstrap-template.sh` is rendered with that grant and streamed
 *    over the exec channel's **stdin** to `sh -s -- --docker` (root only) or
 *    `sh -s -- --host` (systemd). The grant never appears in argv (`ps`),
 *    shell history, or `/tmp`. Wrapping in `{ ... }` ensures the shell parses
 *    the entire script before any child process can read from stdin.
 * 4. A failed install revokes the unused grant.
 */

export const SSH_AGENT_INSTALL_TIMEOUT_MS = 10 * 60_000;

export type AgentInstallRuntimeMode = "docker" | "systemd";

/** Read-only probe; no command here changes host state. */
export const SSH_AGENT_PREFLIGHT_SCRIPT = [
  "echo @@uname_s; uname -s",
  "echo @@uname_m; uname -m",
  "echo @@os_release; grep -E '^(ID|VERSION_ID|PRETTY_NAME)=' /etc/os-release 2>/dev/null || true",
  "echo @@systemd; if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then echo yes; else echo no; fi",
  "echo @@docker; if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then echo yes; else echo no; fi",
  'echo @@privilege; if [ "$(id -u)" -eq 0 ]; then echo root; elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then echo sudo; else echo none; fi',
  "echo @@agent; if [ -e /etc/blossom-agent/installation.json ] || [ -e /usr/local/lib/blossom-agent/server-agent ]; then echo present; else echo absent; fi",
  "echo @@agent_active; systemctl is-active blossom-agent 2>/dev/null || true",
  "echo @@docker_agent; if command -v docker >/dev/null 2>&1; then docker inspect -f '{{.State.Running}}' blossom-agent 2>/dev/null || echo absent; else echo absent; fi",
].join("\n");

export type HostArchitecture =
  | { supported: true; arch: AgentInstallerArchitecture; raw: string }
  | {
      supported: false;
      family: "armv7" | "386" | "riscv" | "unknown";
      raw: string;
    };

/** Maps `uname -m` to a release architecture; 32-bit ARM, x86 and RISC-V are refused. */
export function normalizeHostArchitecture(
  unameMachine: string,
): HostArchitecture {
  const raw = unameMachine.trim();
  const value = raw.toLowerCase();
  if (value === "x86_64" || value === "amd64") {
    return { supported: true, arch: "amd64", raw };
  }
  if (value === "aarch64" || value === "arm64" || value === "armv8l") {
    return value === "armv8l"
      ? { supported: false, family: "armv7", raw }
      : { supported: true, arch: "arm64", raw };
  }
  if (/^(armv[4-7]|arm$|armhf|armel)/.test(value)) {
    return { supported: false, family: "armv7", raw };
  }
  if (/^(i[3-6]86|x86$|386$)/.test(value)) {
    return { supported: false, family: "386", raw };
  }
  if (value.startsWith("riscv")) {
    return { supported: false, family: "riscv", raw };
  }
  return { supported: false, family: "unknown", raw };
}

export interface AgentInstallPreflight {
  kernel: string;
  os: {
    id: string | null;
    versionId: string | null;
    prettyName: string | null;
  };
  architecture: HostArchitecture;
  systemd: boolean;
  docker: boolean;
  privilege: "root" | "sudo" | "none";
  existingAgent: { installed: boolean; active: boolean };
}

function osReleaseValue(section: string, key: string): string | null {
  const line = section.split("\n").find((entry) => entry.startsWith(`${key}=`));
  if (!line) return null;
  const value = line
    .slice(key.length + 1)
    .trim()
    .replace(/^"(.*)"$/, "$1");
  return value.length > 0 ? value.slice(0, 128) : null;
}

export function parseAgentInstallPreflight(
  output: string,
): AgentInstallPreflight {
  const sections = splitProbeSections(output);
  const osRelease = sections.get("os_release") ?? "";
  const privilege = sections.get("privilege");
  const dockerAgent = sections.get("docker_agent") ?? "absent";
  const hostInstalled = sections.get("agent") === "present";
  const hostActive = sections.get("agent_active") === "active";
  const dockerInstalled = dockerAgent === "true" || dockerAgent === "false";
  const dockerActive = dockerAgent === "true";
  return {
    kernel: (sections.get("uname_s") ?? "").slice(0, 64),
    os: {
      id: osReleaseValue(osRelease, "ID"),
      versionId: osReleaseValue(osRelease, "VERSION_ID"),
      prettyName: osReleaseValue(osRelease, "PRETTY_NAME"),
    },
    architecture: normalizeHostArchitecture(sections.get("uname_m") ?? ""),
    systemd: sections.get("systemd") === "yes",
    docker: sections.get("docker") === "yes",
    privilege:
      privilege === "root" || privilege === "sudo" ? privilege : "none",
    existingAgent: {
      installed: hostInstalled || dockerInstalled,
      active: hostActive || dockerActive,
    },
  };
}

export interface AgentInstallPlan {
  /** Grant mode: `replace` only when the server has an active identity. */
  grantMode: AgentEnrollmentMode;
  /** The host already has an installation the installer must replace. */
  replaceHostInstallation: boolean;
  architecture: AgentInstallerArchitecture;
  runtimeMode: AgentInstallRuntimeMode;
  useSudo: boolean;
}

/** Refuses unsupported hosts and unconfirmed replacements before any grant exists. */
export function planAgentInstall(
  preflight: AgentInstallPreflight,
  options: {
    hasActiveIdentity: boolean;
    confirmReplace: boolean;
    runtimeMode?: AgentInstallRuntimeMode;
  },
): AgentInstallPlan {
  if (preflight.kernel !== "Linux") {
    throw new SshJobError(
      "unsupported_os",
      "The installer supports Linux only",
    );
  }
  if (!preflight.architecture.supported) {
    throw new SshJobError(
      "unsupported_architecture",
      `Unsupported CPU architecture (${preflight.architecture.family}); only amd64 and arm64 are released`,
    );
  }
  const runtimeMode: AgentInstallRuntimeMode =
    options.runtimeMode ??
    (preflight.privilege === "root" ? "docker" : "systemd");
  if (runtimeMode === "docker") {
    if (preflight.privilege !== "root") {
      throw new SshJobError(
        "root_required_for_docker",
        "Docker deployment requires root SSH access; use systemd mode instead",
      );
    }
    if (!preflight.docker) {
      throw new SshJobError(
        "docker_required",
        "Docker is not installed or running on this host; install Docker or choose systemd mode",
      );
    }
  } else {
    if (!preflight.systemd) {
      throw new SshJobError(
        "systemd_required",
        "The native agent requires systemd",
      );
    }
    if (preflight.privilege === "none") {
      throw new SshJobError(
        "sudo_required",
        "The SSH user needs root or passwordless sudo to install the agent",
      );
    }
  }
  const replacing =
    preflight.existingAgent.installed || options.hasActiveIdentity;
  if (replacing && !options.confirmReplace) {
    throw new SshJobError(
      "replace_confirmation_required",
      "An agent already exists; confirm replacement to continue",
    );
  }
  return {
    grantMode: options.hasActiveIdentity ? "replace" : "enroll",
    replaceHostInstallation: preflight.existingAgent.installed,
    architecture: preflight.architecture.arch,
    runtimeMode,
    useSudo: preflight.privilege === "sudo",
  };
}

/** The fixed remote command; the script (and grant) arrive on stdin only. */
export function sshInstallerCommand(plan: AgentInstallPlan): string {
  const modeFlag = plan.runtimeMode === "docker" ? "--docker" : "--host";
  const prefix = plan.useSudo ? "sudo -n " : "";
  return `${prefix}sh -s -- ${modeFlag}`;
}

/** Wraps the installer in one compound command; see the module comment. */
export function wrapInstallerForStdin(script: string): string {
  return `{\n${script.replace(/\n?$/, "\n")}}\n`;
}

export interface IssuedEnrollmentGrant {
  grantId: string;
  secret: string;
  mode: AgentEnrollmentMode;
  capabilities: readonly string[];
}

export interface SshAgentInstallDependencies {
  session: SshExecutor;
  publicOrigin: string;
  release?: string | null;
  runtimeMode?: AgentInstallRuntimeMode;
  hasActiveIdentity: boolean;
  confirmReplace: boolean;
  issueGrant(mode: AgentEnrollmentMode): Promise<IssuedEnrollmentGrant>;
  revokeGrant(grantId: string): Promise<void>;
  progress?(stage: string, payload?: unknown): Promise<void>;
}

export interface SshAgentInstallResult {
  grantId: string;
  grantMode: AgentEnrollmentMode;
  architecture: AgentInstallerArchitecture;
  runtimeMode: AgentInstallRuntimeMode;
  replacedHostInstallation: boolean;
  os: AgentInstallPreflight["os"];
}

export async function runSshAgentInstall(
  dependencies: SshAgentInstallDependencies,
): Promise<SshAgentInstallResult> {
  const progress = dependencies.progress ?? (async () => undefined);
  await progress("preflight");
  const probe = await execText(
    dependencies.session,
    SSH_AGENT_PREFLIGHT_SCRIPT,
  );
  if (probe.exitCode !== 0) {
    throw new SshJobError(
      "preflight_failed",
      "The host preflight could not run",
    );
  }
  const preflight = parseAgentInstallPreflight(probe.stdout);
  const plan = planAgentInstall(preflight, {
    hasActiveIdentity: dependencies.hasActiveIdentity,
    confirmReplace: dependencies.confirmReplace,
    runtimeMode: dependencies.runtimeMode,
  });
  await progress("preflight_passed", {
    architecture: plan.architecture,
    runtimeMode: plan.runtimeMode,
    os: preflight.os.id,
    replace: plan.replaceHostInstallation,
  });

  const grant = await dependencies.issueGrant(plan.grantMode);
  let script: string;
  try {
    script = renderAgentBootstrapScript({
      publicOrigin: dependencies.publicOrigin,
      enrollmentGrant: grant.secret,
      release: dependencies.release ?? "latest",
    });
  } catch (error) {
    await dependencies.revokeGrant(grant.grantId).catch(() => undefined);
    throw error;
  }

  await progress("installing", {
    grantId: grant.grantId,
    runtimeMode: plan.runtimeMode,
  });
  const result = await dependencies.session.exec(sshInstallerCommand(plan), {
    stdin: wrapInstallerForStdin(script),
    timeoutMs: SSH_AGENT_INSTALL_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) {
    await dependencies.revokeGrant(grant.grantId).catch(() => undefined);
    throw new SshJobError(
      "install_failed",
      "The installer exited with an error; the unused grant was revoked",
    );
  }
  await progress("installed", { grantId: grant.grantId });
  return {
    grantId: grant.grantId,
    grantMode: plan.grantMode,
    architecture: plan.architecture,
    runtimeMode: plan.runtimeMode,
    replacedHostInstallation: plan.replaceHostInstallation,
    os: preflight.os,
  };
}
