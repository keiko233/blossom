import type { JsonValue } from "@/orpc/proxy/schema";

export interface BuiltinPlaybookVarSpec {
  name: string;
  label: string;
  type: "string" | "boolean" | "number" | "select";
  defaultValue: string | boolean | number;
  options?: readonly string[];
  description: string;
}

export interface BuiltinPlaybookDefinition {
  slug: string;
  name: string;
  description: string;
  playbookFile: string;
  requiresStepUp: boolean;
  vars: readonly BuiltinPlaybookVarSpec[];
}

export const BUILTIN_PLAYBOOKS: readonly BuiltinPlaybookDefinition[] = [
  {
    slug: "onboard-ssh",
    name: "Onboard SSH CA & Baseline User",
    description:
      "Installs Blossom's active TrustedUserCAKeys, configures AuthorizedPrincipalsFile, and ensures the managed SSH user exists.",
    playbookFile: "onboard-ssh.yml",
    requiresStepUp: true,
    vars: [
      {
        name: "blossom_ssh_user",
        label: "Managed SSH User",
        type: "string",
        defaultValue: "blossom-ops",
        description: "POSIX account created for Blossom SSH CA access.",
      },
      {
        name: "disable_password_auth",
        label: "Disable Password Auth",
        type: "boolean",
        defaultValue: true,
        description: "Set PasswordAuthentication no in sshd_config.d.",
      },
    ],
  },
  {
    slug: "baseline-hardening",
    name: "OS & SSH Baseline Hardening",
    description:
      "Applies sshd hardening, sysctl BBR + network tuning, unattended security updates, and baseline nftables/ufw firewall rules.",
    playbookFile: "baseline-hardening.yml",
    requiresStepUp: true,
    vars: [
      {
        name: "enable_bbr",
        label: "Enable TCP BBR",
        type: "boolean",
        defaultValue: true,
        description: "Configure net.ipv4.tcp_congestion_control=bbr.",
      },
      {
        name: "ssh_port",
        label: "SSH Port",
        type: "number",
        defaultValue: 22,
        description: "SSH port allowed through host firewall.",
      },
    ],
  },
  {
    slug: "os-upgrade-reboot",
    name: "OS Security Upgrade & Safe Reboot",
    description:
      "Upgrades OS packages via apt/dnf, checks if a kernel reboot is required, and performs a controlled rolling reboot.",
    playbookFile: "os-upgrade-reboot.yml",
    requiresStepUp: true,
    vars: [
      {
        name: "allow_reboot",
        label: "Allow Automatic Reboot",
        type: "boolean",
        defaultValue: false,
        description:
          "Reboot host automatically when kernel update requires it.",
      },
      {
        name: "reboot_timeout",
        label: "Reboot Timeout (seconds)",
        type: "number",
        defaultValue: 300,
        description:
          "Maximum seconds to wait for host SSH recovery after reboot.",
      },
    ],
  },
  {
    slug: "deploy-blossom-agent",
    name: "Deploy Blossom Server Agent",
    description:
      "Installs Docker, pulls ghcr.io/keiko233/blossom/server-agent, and enrolls/replaces the proxy workload using a 15-minute OAuth grant.",
    playbookFile: "deploy-blossom-agent.yml",
    requiresStepUp: true,
    vars: [
      {
        name: "agent_image_tag",
        label: "Agent Image Tag",
        type: "string",
        defaultValue: "latest",
        description: "GHCR image tag for blossom/server-agent.",
      },
    ],
  },
  {
    slug: "deploy-gost-tunnel",
    name: "Deploy & Reconcile GOST v3 Tunnel Runtime",
    description:
      "Installs verified GOST v3 static binary, validates compiled per-host gost.json, and reconciles blossom-gost.service with LKG rollback.",
    playbookFile: "deploy-gost-tunnel.yml",
    requiresStepUp: false,
    vars: [
      {
        name: "gost_version",
        label: "GOST v3 Version",
        type: "string",
        defaultValue: "3.0.0",
        description: "Upstream go-gost/gost v3 release tag to install.",
      },
    ],
  },
  {
    slug: "rebuild-proxy-host",
    name: "Rebuild & Restore Proxy Host",
    description:
      "End-to-end host rebuild pipeline: guarded OS reinstall -> baseline hardening -> Blossom server-agent enrollment & config convergence.",
    playbookFile: "rebuild-proxy-host.yml",
    requiresStepUp: true,
    vars: [
      {
        name: "target_distro",
        label: "Target Distribution",
        type: "select",
        defaultValue: "debian-12",
        options: ["debian-12", "ubuntu-24.04", "alpine-3.20"],
        description: "Clean Linux distribution to install.",
      },
      {
        name: "confirm_destructive_reinstall",
        label: "Confirm Destructive Wipe",
        type: "boolean",
        defaultValue: false,
        description:
          "Must be true to execute the destructive rebuild pipeline.",
      },
    ],
  },
  {
    slug: "reinstall-os",
    name: "Reinstall OS (Cloud-Init / Reinstall Script)",
    description:
      "Triggers a clean Linux OS reinstall on target VPS hosts and waits for SSH reachability with fresh host key verification.",
    playbookFile: "reinstall-os.yml",
    requiresStepUp: true,
    vars: [
      {
        name: "target_distro",
        label: "Target Distribution",
        type: "select",
        defaultValue: "debian-12",
        options: ["debian-12", "ubuntu-24.04", "alpine-3.20"],
        description: "Clean Linux image to install on the target VPS.",
      },
      {
        name: "confirm_destructive_reinstall",
        label: "Confirm Destructive Wipe",
        type: "boolean",
        defaultValue: false,
        description: "Must be true to execute destructive OS reinstallation.",
      },
    ],
  },
] as const;

export function getBuiltinPlaybook(
  slug: string,
): BuiltinPlaybookDefinition | undefined {
  return BUILTIN_PLAYBOOKS.find((p) => p.slug === slug);
}

const SECRET_KEY_RE =
  /(password|passwd|secret|private_?key|token|passphrase|ssh_pass|become_pass|winrm_pass|api_?key|access_?key|credential|bearer|jwt|vault)/i;
const RESERVED_CONTROL_VAR_RE = /^(ansible_|blossom_)/i;
const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const MAX_EXTRA_VARS_BYTES = 16 * 1024;
const MAX_EXTRA_VARS_DEPTH = 6;
const MAX_EXTRA_VARS_NODES = 200;

/**
 * Validates that `extraVars` passed to an automation job or schedule do not
 * contain secret-like keys, Ansible/Blossom control overrides (`ansible_*`,
 * `blossom_*`), PEM private keys, or oversized payloads.
 */
export function assertSafeExtraVars(
  vars: Record<string, JsonValue> | Record<string, unknown>,
): void {
  const raw = JSON.stringify(vars);
  if (raw.length > MAX_EXTRA_VARS_BYTES) {
    throw new Error(
      `extraVars exceeds maximum size of ${MAX_EXTRA_VARS_BYTES} bytes`,
    );
  }
  let nodes = 0;
  function walk(value: unknown, depth: number): void {
    if (depth > MAX_EXTRA_VARS_DEPTH) {
      throw new Error(
        `extraVars exceeds maximum nesting depth of ${MAX_EXTRA_VARS_DEPTH}`,
      );
    }
    nodes++;
    if (nodes > MAX_EXTRA_VARS_NODES) {
      throw new Error(
        `extraVars exceeds maximum complexity of ${MAX_EXTRA_VARS_NODES} nodes`,
      );
    }
    if (typeof value === "string") {
      if (PEM_KEY_RE.test(value)) {
        throw new Error(
          "Private key material must not be passed in automation extraVars",
        );
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        if (SECRET_KEY_RE.test(k)) {
          throw new Error(
            `Secret-like key "${k}" is forbidden in extraVars; credentials are minted ephemerally by the control plane`,
          );
        }
        if (RESERVED_CONTROL_VAR_RE.test(k)) {
          throw new Error(
            `Control variable "${k}" cannot be overridden via extraVars`,
          );
        }
        walk(v, depth + 1);
      }
    }
  }
  walk(vars, 0);
}

const UNSAFE_CUSTOM_PLAYBOOK_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  reason: string;
}> = [
  {
    pattern: /\bconnection\s*:\s*['"]?local['"]?/i,
    reason: "Custom playbooks may not use connection: local",
  },
  {
    pattern: /\bdelegate_to\s*:\s*['"]?(localhost|127\.0\.0\.1|::1)['"]?/i,
    reason: "Custom playbooks may not delegate tasks to localhost",
  },
  {
    pattern: /\blocal_action\s*:/i,
    reason: "Custom playbooks may not use local_action",
  },
  {
    pattern:
      /\b(lookup|query)\s*\(\s*['"](env|pipe|file|lines|csvfile|password|ini)['"]/i,
    reason: "Custom playbooks may not use controller-side lookup plugins",
  },
  {
    pattern: PEM_KEY_RE,
    reason: "Custom playbooks may not embed private key material",
  },
];

/**
 * Static safety gate for admin-authored custom playbooks to prevent execution
 * on the isolated worker controller itself.
 */
export function assertSafeCustomPlaybookYaml(yamlContent: string): void {
  for (const { pattern, reason } of UNSAFE_CUSTOM_PLAYBOOK_PATTERNS) {
    if (pattern.test(yamlContent)) {
      throw new Error(reason);
    }
  }
}

/**
 * Redacts accidental private keys, SSH certs, or bearer tokens from streamed Ansible stdout.
 */
export function scrubAutomationOutput(text: string): string {
  return text
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[REDACTED PRIVATE KEY]",
    )
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*/g,
      "[REDACTED PRIVATE KEY]",
    )
    .replace(
      /ssh-ed25519-cert-v01@openssh\.com\s+[A-Za-z0-9+/=]+/g,
      "ssh-ed25519-cert-v01@openssh.com [REDACTED]",
    )
    .replace(/\b(egr|ags)_[A-Za-z0-9_-]{20,}\b/g, "$1_[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]");
}
