/**
 * @deprecated Prefer the idempotent Ansible playbook `worker/playbooks/baseline-hardening.yml`
 * executed via the isolated `ansible-worker` for fleet-wide SSH & OS hardening.
 * Kept temporarily for single-host legacy fallback.
 */
import {
  execText,
  shellQuote,
  splitProbeSections,
  type SshExecutor,
} from "@/lib/ssh-exec";
import { SshJobError } from "@/lib/ssh-job-runner";
import {
  armRollback,
  disarmRollback,
  type PrivilegePrefix,
  triggerRollback,
} from "@/lib/ssh-rollback";

/**
 * `sshd` security audit (read-only) and dead-man-switch hardening.
 *
 * Hardening writes exactly one Blossom-owned drop-in,
 * `/etc/ssh/sshd_config.d/00-blossom-hardening.conf`. `sshd` uses the FIRST
 * value it reads for most keywords, so the `00-` prefix wins over
 * `50-cloud-init.conf`, but only if no conflicting directive appears in
 * `sshd_config` before its `Include` line or in a drop-in sorting earlier;
 * both are checked before any write. The effective result is then verified
 * with `sshd -T -C ...` on a fresh SSH connection.
 */

export const SSHD_HARDENING_PATH =
  "/etc/ssh/sshd_config.d/00-blossom-hardening.conf";
const SSHD_HARDENING_FILE = "00-blossom-hardening.conf";
const SSHD_DROPIN_DIR = "/etc/ssh/sshd_config.d";

/** Directives Blossom manages; also the set checked for conflicts. */
export const SSHD_MANAGED_DIRECTIVES = [
  "PasswordAuthentication",
  "KbdInteractiveAuthentication",
  "ChallengeResponseAuthentication",
  "PermitEmptyPasswords",
  "PermitRootLogin",
  "PubkeyAuthentication",
] as const;

const DIRECTIVE_PATTERN = SSHD_MANAGED_DIRECTIVES.join("|");

/** Read-only probe. Uses `sudo -n` only when it is passwordless. */
export const SSH_SECURITY_AUDIT_SCRIPT = [
  'if [ "$(id -u)" -eq 0 ]; then S=""; elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then S="sudo -n"; else S=""; fi',
  'echo @@privilege; if [ "$(id -u)" -eq 0 ]; then echo root; elif [ -n "$S" ]; then echo sudo; else echo none; fi',
  "echo @@systemd; if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then echo yes; else echo no; fi",
  "echo @@login_user; id -un",
  "echo @@sshd_t; $S sshd -T 2>/dev/null | head -c 65536",
  `echo @@sshd_config; grep -nE '^[[:space:]]*(Include|Match|${DIRECTIVE_PATTERN})[[:space:]]' /etc/ssh/sshd_config 2>/dev/null`,
  `echo @@dropins; for f in ${SSHD_DROPIN_DIR}/*.conf; do [ -f "$f" ] || continue; grep -HiE '^[[:space:]]*(${DIRECTIVE_PATTERN})[[:space:]]' "$f" 2>/dev/null || echo "$f:"; done`,
  'echo @@authorized_keys; for d in /root /home/*; do f="$d/.ssh/authorized_keys"; if $S test -f "$f" 2>/dev/null; then n=$($S grep -cvE \'^[[:space:]]*(#|$)\' "$f" 2>/dev/null || echo 0); echo "${d##*/} $n"; fi; done',
  "echo @@password_logins; { $S journalctl --no-pager -o cat --since '-14 days' -u ssh -u sshd 2>/dev/null; $S cat /var/log/auth.log /var/log/secure 2>/dev/null; } | grep -o 'Accepted password for [^ ]*' | sed 's/^Accepted password for //' | sort | uniq -c | head -n 50",
  "echo @@ssh_socket; systemctl is-active ssh.socket 2>/dev/null || true",
  'echo @@ssh_service; for u in ssh.service sshd.service; do if systemctl cat "$u" >/dev/null 2>&1; then echo "$u"; fi; done',
].join("\n");

/** `sshd -T` output: lowercase keyword -> values in file order. */
export function parseSshdEffectiveConfig(text: string): Map<string, string[]> {
  const config = new Map<string, string[]>();
  for (const line of text.split("\n")) {
    const match = /^([a-z0-9]+)\s+(.*)$/.exec(line.trim());
    if (!match) continue;
    const values = config.get(match[1]!) ?? [];
    values.push(match[2]!.trim());
    config.set(match[1]!, values);
  }
  return config;
}

export interface SshdConfigLine {
  line: number;
  keyword: string;
  value: string;
}

/** `grep -n` output of the main config: `<line>:<directive> <value>`. */
export function parseSshdConfigLines(text: string): SshdConfigLine[] {
  const lines: SshdConfigLine[] = [];
  for (const raw of text.split("\n")) {
    const match = /^(\d+):\s*(\S+)\s+(.*)$/.exec(raw);
    if (!match) continue;
    lines.push({
      line: Number(match[1]),
      keyword: match[2]!.toLowerCase(),
      value: match[3]!.trim(),
    });
  }
  return lines;
}

export type SshdIncludeCheck =
  | { ok: true }
  | {
      ok: false;
      reason: "no_include" | "conflict_before_include";
      directives: string[];
    };

/**
 * The drop-in only takes effect if `sshd_config` includes
 * `sshd_config.d/*.conf` before any top-level managed directive. Directives
 * inside a `Match` block are conditional and do not count as top-level.
 */
export function checkSshdIncludeOrder(
  lines: readonly SshdConfigLine[],
): SshdIncludeCheck {
  const managed = new Set(
    SSHD_MANAGED_DIRECTIVES.map((name) => name.toLowerCase()),
  );
  const conflicts: string[] = [];
  for (const entry of lines) {
    if (entry.keyword === "match") break;
    if (
      entry.keyword === "include" &&
      /sshd_config\.d\/\*?\.?conf|sshd_config\.d\/\*/.test(entry.value)
    ) {
      return conflicts.length === 0
        ? { ok: true }
        : {
            ok: false,
            reason: "conflict_before_include",
            directives: conflicts,
          };
    }
    if (managed.has(entry.keyword)) conflicts.push(entry.keyword);
  }
  return { ok: false, reason: "no_include", directives: conflicts };
}

/** Drop-ins sorting before Blossom's file that set a managed directive. */
export function earlierConflictingDropins(text: string): string[] {
  const files = new Set<string>();
  for (const raw of text.split("\n")) {
    const match = /^(\/[^:]+\.conf):(.*)$/.exec(raw.trim());
    if (!match || match[2]!.trim() === "") continue;
    const name = match[1]!.split("/").pop()!;
    if (name !== SSHD_HARDENING_FILE && name < SSHD_HARDENING_FILE)
      files.add(name);
  }
  return [...files].sort();
}

export type AuditSeverity = "critical" | "high" | "medium" | "info";

export interface SshSecurityFinding {
  id: string;
  severity: AuditSeverity;
  detail?: Record<string, string | number | boolean | string[]>;
}

export interface SshSecurityAudit {
  privilege: "root" | "sudo" | "none";
  systemd: boolean;
  effectiveConfigAvailable: boolean;
  effective: {
    passwordAuthentication: string | null;
    kbdInteractiveAuthentication: string | null;
    permitRootLogin: string | null;
    permitEmptyPasswords: string | null;
    pubkeyAuthentication: string | null;
    ports: number[];
  };
  includeOrder: SshdIncludeCheck;
  earlierDropins: string[];
  otherUsersWithAuthorizedKeys: { user: string; keys: number }[];
  recentPasswordLogins: { user: string; count: number }[];
  socketActivated: boolean;
  sshServiceUnit: "ssh.service" | "sshd.service" | null;
  findings: SshSecurityFinding[];
  hardeningSupported: boolean;
}

function first(config: Map<string, string[]>, key: string): string | null {
  return config.get(key)?.[0]?.toLowerCase() ?? null;
}

export function parseSshSecurityAudit(output: string): SshSecurityAudit {
  const sections = splitProbeSections(output);
  const privilegeText = sections.get("privilege");
  const privilege =
    privilegeText === "root" || privilegeText === "sudo"
      ? privilegeText
      : "none";
  const config = parseSshdEffectiveConfig(sections.get("sshd_t") ?? "");
  const loginUser = sections.get("login_user") ?? "";
  const otherUsers = (sections.get("authorized_keys") ?? "")
    .split("\n")
    .map((line) => /^(\S+)\s+(\d+)$/.exec(line.trim()))
    .flatMap((match) =>
      match && match[1] !== loginUser && Number(match[2]) > 0
        ? [{ user: match[1]!, keys: Number(match[2]) }]
        : [],
    );
  const passwordLogins = (sections.get("password_logins") ?? "")
    .split("\n")
    .map((line) => /^(\d+)\s+(\S+)$/.exec(line.trim()))
    .flatMap((match) =>
      match ? [{ user: match[2]!, count: Number(match[1]) }] : [],
    );
  const service = (sections.get("ssh_service") ?? "").split("\n")[0]?.trim();
  const effective = {
    passwordAuthentication: first(config, "passwordauthentication"),
    kbdInteractiveAuthentication:
      first(config, "kbdinteractiveauthentication") ??
      first(config, "challengeresponseauthentication"),
    permitRootLogin: first(config, "permitrootlogin"),
    permitEmptyPasswords: first(config, "permitemptypasswords"),
    pubkeyAuthentication: first(config, "pubkeyauthentication"),
    ports: (config.get("port") ?? [])
      .map(Number)
      .filter((port) => Number.isInteger(port) && port > 0),
  };
  const includeOrder = checkSshdIncludeOrder(
    parseSshdConfigLines(sections.get("sshd_config") ?? ""),
  );
  const earlierDropins = earlierConflictingDropins(
    sections.get("dropins") ?? "",
  );
  const systemd = sections.get("systemd") === "yes";

  const findings: SshSecurityFinding[] = [];
  if (config.size === 0)
    findings.push({ id: "effective_config_unavailable", severity: "info" });
  if (effective.permitEmptyPasswords === "yes") {
    findings.push({ id: "permit_empty_passwords", severity: "critical" });
  }
  if (effective.passwordAuthentication === "yes") {
    findings.push({ id: "password_authentication_enabled", severity: "high" });
  }
  if (effective.permitRootLogin === "yes") {
    findings.push({ id: "root_login_with_password", severity: "high" });
  } else if (
    effective.permitRootLogin === "prohibit-password" ||
    effective.permitRootLogin === "without-password"
  ) {
    findings.push({ id: "root_login_with_key", severity: "info" });
  }
  if (effective.kbdInteractiveAuthentication === "yes") {
    findings.push({ id: "keyboard_interactive_enabled", severity: "medium" });
  }
  if (otherUsers.length > 0) {
    findings.push({
      id: "other_users_authorized_keys",
      severity: "info",
      detail: { users: otherUsers.map((entry) => entry.user) },
    });
  }
  const passwordLoginCount = passwordLogins.reduce(
    (sum, entry) => sum + entry.count,
    0,
  );
  if (passwordLoginCount > 0) {
    findings.push({
      id: "recent_password_logins",
      severity: "medium",
      detail: {
        count: passwordLoginCount,
        users: passwordLogins.map((entry) => entry.user),
      },
    });
  }
  const socketActivated = sections.get("ssh_socket") === "active";
  if (socketActivated)
    findings.push({ id: "ssh_socket_activation", severity: "info" });
  if (!includeOrder.ok) {
    findings.push({
      id:
        includeOrder.reason === "no_include"
          ? "dropin_not_included"
          : "dropin_overridden",
      severity: "info",
      detail: { directives: includeOrder.directives },
    });
  }

  return {
    privilege,
    systemd,
    effectiveConfigAvailable: config.size > 0,
    effective,
    includeOrder,
    earlierDropins,
    otherUsersWithAuthorizedKeys: otherUsers,
    recentPasswordLogins: passwordLogins,
    socketActivated,
    sshServiceUnit:
      service === "ssh.service" || service === "sshd.service" ? service : null,
    findings,
    hardeningSupported:
      systemd &&
      privilege !== "none" &&
      includeOrder.ok &&
      earlierDropins.length === 0,
  };
}

export async function runSshSecurityAudit(
  session: SshExecutor,
): Promise<SshSecurityAudit> {
  const result = await execText(session, SSH_SECURITY_AUDIT_SCRIPT);
  if (result.exitCode !== 0) {
    throw new SshJobError("audit_failed", "The security audit could not run");
  }
  return parseSshSecurityAudit(result.stdout);
}

// --- Hardening ---

export interface SshHardeningPolicy {
  disablePasswordAuthentication: boolean;
  permitRootLogin: "no" | "prohibit-password";
}

/** Desired effective `sshd -T` values (lowercase keyword -> value). */
export function desiredSshdValues(
  policy: SshHardeningPolicy,
): Record<string, string> {
  return {
    ...(policy.disablePasswordAuthentication
      ? { passwordauthentication: "no", kbdinteractiveauthentication: "no" }
      : {}),
    permitemptypasswords: "no",
    permitrootlogin: policy.permitRootLogin,
    pubkeyauthentication: "yes",
  };
}

export function renderSshdHardeningConfig(
  policy: SshHardeningPolicy,
  operationId: string,
): string {
  const lines = [
    `# Managed by Blossom (operation ${operationId.replace(/[^A-Za-z0-9_-]/g, "")}).`,
    "# Removing this file and reloading sshd restores the previous policy.",
    "PubkeyAuthentication yes",
    "PermitEmptyPasswords no",
    `PermitRootLogin ${policy.permitRootLogin}`,
  ];
  if (policy.disablePasswordAuthentication) {
    lines.push("PasswordAuthentication no", "KbdInteractiveAuthentication no");
  }
  return `${lines.join("\n")}\n`;
}

/** Compares effective values from `sshd -T -C` with the desired ones. */
export function diffEffectiveSshd(
  effectiveText: string,
  desired: Record<string, string>,
): string[] {
  const effective = parseSshdEffectiveConfig(effectiveText);
  return Object.entries(desired)
    .filter(([key, value]) => {
      const actual = first(effective, key);
      if (key === "permitrootlogin" && value === "prohibit-password") {
        return actual !== "prohibit-password" && actual !== "without-password";
      }
      return actual !== value;
    })
    .map(([key]) => key);
}

function backupPath(operationId: string): string {
  return `/etc/ssh/.blossom-hardening-${operationId.replace(/[^A-Za-z0-9_-]/g, "")}.bak`;
}

const RELOAD_SSHD =
  "if systemctl is-active --quiet ssh.service; then systemctl reload ssh.service; elif systemctl is-active --quiet sshd.service; then systemctl reload sshd.service; fi";

/** Restore: put back the previous drop-in (or remove ours) and reload. */
export function sshdRestoreScript(operationId: string): string {
  const backup = backupPath(operationId);
  return [
    `if [ -f ${backup} ]; then mv -f ${backup} ${SSHD_HARDENING_PATH}; else rm -f ${SSHD_HARDENING_PATH}; fi`,
    RELOAD_SSHD,
  ].join("; ");
}

export interface SshHardeningDependencies {
  session: SshExecutor;
  /** Opens a NEW connection; verification must not reuse `session`. */
  openVerifySession(): Promise<SshExecutor & { close(): Promise<void> }>;
  operationId: string;
  loginUser: string;
  policy: SshHardeningPolicy;
  /** Required when the audit found recent password logins. */
  acknowledgePasswordLogins: boolean;
  progress?(stage: string, payload?: unknown): Promise<void>;
}

export interface SshHardeningResult {
  applied: Record<string, string>;
  audit: SshSecurityAudit;
}

export async function applySshHardening(
  dependencies: SshHardeningDependencies,
): Promise<SshHardeningResult> {
  const progress = dependencies.progress ?? (async () => undefined);
  const { session, operationId, policy } = dependencies;
  await progress("audit");
  const audit = await runSshSecurityAudit(session);
  if (!audit.systemd) {
    throw new SshJobError(
      "systemd_required",
      "1-click hardening requires systemd for the rollback timer; use the manual commands instead",
    );
  }
  if (audit.privilege === "none") {
    throw new SshJobError(
      "sudo_required",
      "Hardening requires root or passwordless sudo",
    );
  }
  if (!audit.includeOrder.ok) {
    throw new SshJobError(
      audit.includeOrder.reason === "no_include"
        ? "dropin_not_included"
        : "dropin_overridden",
      "sshd_config would override the Blossom drop-in; fix the Include order first",
    );
  }
  if (audit.earlierDropins.length > 0) {
    throw new SshJobError(
      "dropin_overridden",
      "An earlier sshd drop-in sets a managed directive",
    );
  }
  if (
    policy.disablePasswordAuthentication &&
    audit.recentPasswordLogins.length > 0 &&
    !dependencies.acknowledgePasswordLogins
  ) {
    throw new SshJobError(
      "password_logins_present",
      "Recent password logins exist; acknowledge them before disabling passwords",
    );
  }
  const sudo: PrivilegePrefix = audit.privilege === "root" ? "" : "sudo -n ";
  const desired = desiredSshdValues(policy);

  await progress("arm");
  const armed = await armRollback(
    session,
    operationId,
    sshdRestoreScript(operationId),
    sudo,
  );
  try {
    await progress("write");
    const backup = backupPath(operationId);
    const write = await execText(
      session,
      `${sudo}sh -c ${shellQuote(
        `set -e; umask 022; mkdir -p ${SSHD_DROPIN_DIR}; if [ -f ${SSHD_HARDENING_PATH} ]; then cp -p ${SSHD_HARDENING_PATH} ${backup}; fi; cat > ${SSHD_HARDENING_PATH}.tmp; mv -f ${SSHD_HARDENING_PATH}.tmp ${SSHD_HARDENING_PATH}`,
      )}`,
      { stdin: renderSshdHardeningConfig(policy, operationId) },
    );
    if (write.exitCode !== 0)
      throw new SshJobError("write_failed", "Could not write the sshd drop-in");

    await progress("validate");
    const test = await execText(session, `${sudo}sshd -t`);
    if (test.exitCode !== 0)
      throw new SshJobError(
        "sshd_test_failed",
        "sshd -t rejected the configuration",
      );

    await progress("reload");
    const reload = await execText(
      session,
      `${sudo}sh -c ${shellQuote(RELOAD_SSHD)}`,
    );
    if (reload.exitCode !== 0)
      throw new SshJobError("reload_failed", "sshd could not be reloaded");

    await progress("verify");
    const fresh = await dependencies.openVerifySession().catch(() => {
      throw new SshJobError(
        "verify_connect_failed",
        "A fresh SSH connection failed after the change",
      );
    });
    try {
      const effective = await execText(
        fresh,
        `set -- $SSH_CONNECTION; ${sudo}sshd -T -C user=${shellQuote(dependencies.loginUser)},host="$1",addr="$1",laddr="$3",lport="$4"`,
      );
      const mismatched =
        effective.exitCode === 0
          ? diffEffectiveSshd(effective.stdout, desired)
          : ["sshd_t"];
      if (mismatched.length > 0) {
        throw new SshJobError(
          "verify_mismatch",
          "Effective sshd settings did not match the policy",
        );
      }
    } finally {
      await fresh.close().catch(() => undefined);
    }

    await progress("commit");
    await disarmRollback(session, armed, sudo);
    await execText(session, `${sudo}rm -f ${backup}`).catch(() => undefined);
    return { applied: desired, audit };
  } catch (error) {
    await triggerRollback(session, armed, sudo);
    if (error instanceof SshJobError && error.status === "rolled_back")
      throw error;
    const code = error instanceof SshJobError ? error.code : "apply_failed";
    throw new SshJobError(code, "Hardening was rolled back", "rolled_back");
  }
}
