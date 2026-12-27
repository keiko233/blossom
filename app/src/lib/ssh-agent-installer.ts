import type { SshSession } from "@blossom/contracts/ssh";
import type {
  AgentInstallProgress,
  AgentInstallStepEntry,
  AgentInstallStepKey,
  AgentInstallStepStatus,
} from "@blossom/contracts/ssh-host-ops";

import type { AgentEnrollmentMode } from "@/db/agent-identity-schema";
import { renderAgentBootstrapScript } from "@/lib/agent-bootstrap";
import type { AgentInstallerArchitecture } from "@/lib/agent-installer-release";
import {
  decodeSshOutput,
  execText,
  splitProbeSections,
  type SshExecutor,
} from "@/lib/ssh-exec";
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

export type SshInstallSession = SshExecutor &
  Partial<Pick<SshSession, "execStream">>;

export type BootstrapMilestone =
  | { kind: "step"; key: AgentInstallStepKey; status: AgentInstallStepStatus }
  | { kind: "error"; code: string };

const MAX_PROGRESS_STEPS = 32;
const MAX_PENDING_LINE_LENGTH = 4096;
const encoder = new TextEncoder();

/**
 * Maps only fixed `[blossom] ...` lines emitted by `agent-bootstrap-template.sh`
 * to structured metadata. Raw remote output is never persisted or returned.
 */
export function parseBootstrapMilestone(
  rawLine: string,
): BootstrapMilestone | null {
  const line = rawLine.trim();
  const prefix = "[blossom] ";
  if (!line.startsWith(prefix)) return null;
  const message = line.slice(prefix.length);

  if (message.startsWith("error: ")) {
    const err = message.slice("error: ".length);
    if (err.startsWith("docker is required")) {
      return { kind: "error", code: "docker_required" };
    }
    if (err.startsWith("systemd is required")) {
      return { kind: "error", code: "systemd_required" };
    }
    if (err.startsWith("unsupported architecture")) {
      return { kind: "error", code: "unsupported_architecture" };
    }
    if (err.startsWith("run as root")) {
      return { kind: "error", code: "sudo_required" };
    }
    if (err.startsWith("cannot resolve the latest sing-box release")) {
      return { kind: "error", code: "sing_box_resolve_failed" };
    }
    if (err.startsWith("enrollment failed")) {
      return { kind: "error", code: "enrollment_failed" };
    }
    if (err.startsWith("blossom-agent did not become active")) {
      return { kind: "error", code: "service_inactive" };
    }
    if (err.startsWith("required tool missing")) {
      return { kind: "error", code: "missing_tool" };
    }
    return null;
  }

  if (message.startsWith("downloading server-agent")) {
    return { kind: "step", key: "downloading_agent", status: "running" };
  }
  if (
    message.startsWith("direct GitHub download failed") ||
    message.startsWith("using control-plane proxy for GitHub download") ||
    message.startsWith("direct GitHub release lookup failed") ||
    message.startsWith("using control-plane proxy for GitHub release lookup")
  ) {
    return { kind: "step", key: "github_proxy_fallback", status: "warning" };
  }
  if (message.startsWith("direct ghcr.io pull failed")) {
    return { kind: "step", key: "ghcr_proxy_fallback", status: "warning" };
  }
  if (message.startsWith("preparing the ")) {
    return { kind: "step", key: "preparing_runtime", status: "running" };
  }
  if (message.startsWith("downloading sing-box")) {
    return { kind: "step", key: "downloading_sing_box", status: "running" };
  }
  if (message.startsWith("redeeming the one-time enrollment grant")) {
    return { kind: "step", key: "enrolling_grant", status: "running" };
  }
  if (
    message.startsWith("container blossom-agent started") ||
    message.startsWith("installed server-agent ")
  ) {
    return { kind: "step", key: "starting_agent", status: "done" };
  }
  return null;
}

class InstallStepTracker {
  readonly steps: AgentInstallStepEntry[] = [];
  errorCode: string | null = null;

  constructor(private readonly now: () => Date = () => new Date()) {}

  applyLine(line: string): boolean {
    const milestone = parseBootstrapMilestone(line);
    if (!milestone) return false;
    if (milestone.kind === "error") {
      this.errorCode = milestone.code;
      return false;
    }

    const existingIndex = this.steps.findIndex(
      (entry) => entry.key === milestone.key,
    );
    const at = this.now().toISOString();

    if (milestone.status === "warning") {
      if (existingIndex >= 0) return false;
      if (this.steps.length >= MAX_PROGRESS_STEPS) return false;
      this.steps.push({ key: milestone.key, status: "warning", at });
      return true;
    }

    for (let i = 0; i < this.steps.length; i += 1) {
      const entry = this.steps[i]!;
      if (entry.key !== milestone.key && entry.status === "running") {
        this.steps[i] = { ...entry, status: "done" };
      }
    }

    if (existingIndex >= 0) {
      const current = this.steps[existingIndex]!;
      if (current.status === milestone.status) return false;
      this.steps[existingIndex] = { ...current, status: milestone.status, at };
      return true;
    }
    if (this.steps.length >= MAX_PROGRESS_STEPS) return false;
    this.steps.push({ key: milestone.key, status: milestone.status, at });
    return true;
  }

  finish(succeeded: boolean): void {
    for (let i = 0; i < this.steps.length; i += 1) {
      const entry = this.steps[i]!;
      if (entry.status === "running") {
        this.steps[i] = { ...entry, status: succeeded ? "done" : "error" };
      }
    }
  }

  snapshot(base: Omit<AgentInstallProgress, "steps">): AgentInstallProgress {
    return {
      ...base,
      steps: this.steps.map((entry) => ({ ...entry })),
    };
  }
}

async function runInstallerCommand(input: {
  session: SshInstallSession;
  command: string;
  stdin: string;
  onLine: (line: string) => void;
}): Promise<{ exitCode: number | null }> {
  if (!input.session.execStream) {
    const result = await input.session.exec(input.command, {
      stdin: input.stdin,
      timeoutMs: SSH_AGENT_INSTALL_TIMEOUT_MS,
    });
    const text = `${decodeSshOutput(result.stderr)}\n${decodeSshOutput(result.stdout)}`;
    for (const line of text.split(/\r?\n/)) {
      input.onLine(line);
    }
    return { exitCode: result.exitCode };
  }

  const stream = await input.session.execStream(`${input.command} 2>&1`);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void stream.close().catch(() => undefined);
  }, SSH_AGENT_INSTALL_TIMEOUT_MS);

  try {
    const writePromise = (async () => {
      const writer = stream.writable.getWriter();
      try {
        await writer.write(encoder.encode(input.stdin));
        await writer.close();
      } catch {
        // Remote may close stdin early on immediate error; exitCode reports failure.
      } finally {
        writer.releaseLock();
      }
    })();

    const readPromise = (async () => {
      const reader = stream.readable.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: false });
      let pendingLine = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          pendingLine += decoder.decode(value, { stream: true });
          const lines = pendingLine.split(/\r?\n/);
          pendingLine = lines.pop() ?? "";
          if (pendingLine.length > MAX_PENDING_LINE_LENGTH) {
            pendingLine = "";
          }
          for (const line of lines) {
            input.onLine(line);
          }
        }
        pendingLine += decoder.decode();
        if (pendingLine.length > 0) input.onLine(pendingLine);
      } finally {
        reader.releaseLock();
      }
    })();

    const [, , exit] = await Promise.all([
      writePromise,
      readPromise,
      stream.exited,
    ]);
    if (timedOut) {
      throw new SshJobError(
        "install_timeout",
        "The installer timed out; the unused grant was revoked",
      );
    }
    return { exitCode: exit.exitCode };
  } finally {
    clearTimeout(timer);
  }
}

export interface IssuedEnrollmentGrant {
  grantId: string;
  secret: string;
  mode: AgentEnrollmentMode;
  capabilities: readonly string[];
}

export interface SshAgentInstallDependencies {
  session: SshInstallSession;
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
  const baseProgress: Omit<AgentInstallProgress, "steps"> = {
    architecture: plan.architecture,
    runtimeMode: plan.runtimeMode,
    os: preflight.os.prettyName ?? preflight.os.id,
    replace: plan.replaceHostInstallation,
  };
  await progress("preflight_passed", baseProgress);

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

  const tracker = new InstallStepTracker();
  let progressChain = Promise.resolve();
  const enqueueProgress = (stage: string) => {
    const snapshot = tracker.snapshot(baseProgress);
    progressChain = progressChain
      .then(() => progress(stage, snapshot))
      .catch(() => undefined);
  };

  await progress("installing", tracker.snapshot(baseProgress));
  let exitCode: number | null;
  try {
    const result = await runInstallerCommand({
      session: dependencies.session,
      command: sshInstallerCommand(plan),
      stdin: wrapInstallerForStdin(script),
      onLine: (line) => {
        if (tracker.applyLine(line)) {
          enqueueProgress("installing");
        }
      },
    });
    exitCode = result.exitCode;
  } catch (error) {
    tracker.finish(false);
    await progressChain;
    await progress("installing", tracker.snapshot(baseProgress)).catch(
      () => undefined,
    );
    await dependencies.revokeGrant(grant.grantId).catch(() => undefined);
    throw error;
  }

  await progressChain;
  if (exitCode !== 0) {
    tracker.finish(false);
    await progress("installing", tracker.snapshot(baseProgress)).catch(
      () => undefined,
    );
    await dependencies.revokeGrant(grant.grantId).catch(() => undefined);
    throw new SshJobError(
      tracker.errorCode ?? "install_failed",
      "The installer exited with an error; the unused grant was revoked",
    );
  }
  tracker.finish(true);
  await progress("installed", tracker.snapshot(baseProgress));
  return {
    grantId: grant.grantId,
    grantMode: plan.grantMode,
    architecture: plan.architecture,
    runtimeMode: plan.runtimeMode,
    replacedHostInstallation: plan.replaceHostInstallation,
    os: preflight.os,
  };
}
