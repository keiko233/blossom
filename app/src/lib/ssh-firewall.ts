/**
 * @deprecated Prefer Ansible firewall tasks in `worker/playbooks/baseline-hardening.yml`
 * executed via the isolated `ansible-worker` for declarative host firewall management.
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
 * Host firewall adapter (spec §5.3, Phase 5).
 *
 * - Detection and parsing for `ufw`, `firewalld`, `nftables` and `iptables`.
 * - Writes only for `ufw` (Blossom adds `allow` rules and removes only those
 *   on rollback) and `nftables` (Blossom manages ONLY its own
 *   `table inet blossom`; rollback deletes or restores that table and never
 *   flushes or restores the host ruleset, so Docker, fail2ban and kube-proxy
 *   rules are untouched). `firewalld` and `iptables` are read-only and get
 *   copyable commands instead.
 * - Every write runs under the remote dead-man switch and an anti-lockout
 *   guard: the active SSH port is always part of the allowed set.
 *
 * nftables note: an `accept` in one base chain does not override a `drop` in
 * another table's chain on the same hook. Blossom's table therefore acts as
 * the host's allowlist only when no foreign base chain drops input traffic;
 * otherwise the plan is refused as `nft_foreign_drop` (read-only).
 */

export const FIREWALL_BACKENDS = [
  "ufw",
  "firewalld",
  "nftables",
  "iptables",
  "none",
] as const;
export type FirewallBackend = (typeof FIREWALL_BACKENDS)[number];
export type PortProtocol = "tcp" | "udp";

export interface FirewallRule {
  protocol: PortProtocol | "any";
  port: number | null;
  portEnd: number | null;
  action: "allow" | "deny" | "reject" | "limit";
  family: "ipv4" | "ipv6" | "any";
  source: string | null;
}

export interface FirewallInspection {
  backend: FirewallBackend;
  active: boolean;
  defaultIncoming: "allow" | "deny" | "reject" | null;
  rules: FirewallRule[];
  writable: boolean;
  blossomTable: boolean;
  foreignDropChains: string[];
  sshPorts: number[];
  privilege: "root" | "sudo" | "none";
  systemd: boolean;
}

export const BLOSSOM_NFT_TABLE = "blossom";
const BLOSSOM_NFT_PERSIST_PATH = "/etc/blossom/nftables-blossom.nft";
const BLOSSOM_NFT_UNIT = "blossom-nftables.service";

// --- Probe ---

export const SSH_FIREWALL_PROBE_SCRIPT = [
  'if [ "$(id -u)" -eq 0 ]; then S=""; elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then S="sudo -n"; else S=""; fi',
  'echo @@privilege; if [ "$(id -u)" -eq 0 ]; then echo root; elif [ -n "$S" ]; then echo sudo; else echo none; fi',
  "echo @@systemd; if [ -d /run/systemd/system ]; then echo yes; else echo no; fi",
  "echo @@ufw; if command -v ufw >/dev/null 2>&1; then $S ufw status verbose 2>/dev/null || echo unavailable; fi",
  "echo @@firewalld; if command -v firewall-cmd >/dev/null 2>&1; then $S firewall-cmd --state 2>/dev/null && $S firewall-cmd --list-all 2>/dev/null; fi",
  "echo @@nft; if command -v nft >/dev/null 2>&1; then $S nft -j list ruleset 2>/dev/null | head -c 2097152; fi",
  "echo @@iptables; if command -v iptables >/dev/null 2>&1; then $S iptables -S INPUT 2>/dev/null | sed 's/^/4 /'; $S ip6tables -S INPUT 2>/dev/null | sed 's/^/6 /'; fi",
  'echo @@ssh_ports; $S sshd -T 2>/dev/null | awk \'$1=="port"{print $2}\'; set -- $SSH_CONNECTION; [ -n "$4" ] && echo "$4"',
].join("\n");

// --- Parsers ---

function parsePortSpec(
  spec: string,
): { port: number; portEnd: number | null } | null {
  const match = /^(\d+)(?:[:-](\d+))?$/.exec(spec);
  if (!match) return null;
  const port = Number(match[1]);
  const end = match[2] ? Number(match[2]) : null;
  if (port < 1 || port > 65535 || (end !== null && (end < port || end > 65535)))
    return null;
  return { port, portEnd: end };
}

/** `ufw status verbose`. */
export function parseUfwStatus(text: string): {
  active: boolean;
  defaultIncoming: FirewallInspection["defaultIncoming"];
  rules: FirewallRule[];
} {
  const active = /^Status:\s+active/m.test(text);
  const defaults = /^Default:\s+(allow|deny|reject)\s+\(incoming\)/m.exec(text);
  const rules: FirewallRule[] = [];
  for (const line of text.split("\n")) {
    const match =
      /^(\S+?)(?:\/(tcp|udp))?(\s+\(v6\))?\s+(ALLOW|DENY|REJECT|LIMIT)\s+IN\s+(.+?)\s*(?:#.*)?$/.exec(
        line.trim(),
      );
    if (!match) continue;
    const ports = parsePortSpec(match[1]!);
    if (!ports && !/^[A-Za-z]/.test(match[1]!)) continue;
    const from = match[5]!.replace(/\s*\(v6\)$/, "").trim();
    rules.push({
      protocol: (match[2] as PortProtocol | undefined) ?? "any",
      port: ports?.port ?? null,
      portEnd: ports?.portEnd ?? null,
      action: match[4]!.toLowerCase() as FirewallRule["action"],
      family: match[3] || /\(v6\)/.test(match[5]!) ? "ipv6" : "ipv4",
      source: from === "Anywhere" ? null : from,
    });
  }
  return {
    active,
    defaultIncoming: (defaults?.[1] as "allow" | "deny" | "reject") ?? null,
    rules,
  };
}

const FIREWALLD_SERVICES: Record<string, [number, PortProtocol][]> = {
  ssh: [[22, "tcp"]],
  http: [[80, "tcp"]],
  https: [
    [443, "tcp"],
    [443, "udp"],
  ],
};

/** `firewall-cmd --state` + `--list-all`. */
export function parseFirewalldListAll(text: string): {
  active: boolean;
  rules: FirewallRule[];
} {
  const active = /^running$/m.test(text);
  const rules: FirewallRule[] = [];
  const allow = (
    port: number,
    portEnd: number | null,
    protocol: PortProtocol,
  ) =>
    rules.push({
      protocol,
      port,
      portEnd,
      action: "allow",
      family: "any",
      source: null,
    });
  const ports = /^\s*ports:\s*(.*)$/m.exec(text)?.[1] ?? "";
  for (const entry of ports.split(/\s+/).filter(Boolean)) {
    const [spec, protocol] = entry.split("/");
    const parsed = spec ? parsePortSpec(spec) : null;
    if (parsed && (protocol === "tcp" || protocol === "udp"))
      allow(parsed.port, parsed.portEnd, protocol);
  }
  const services = /^\s*services:\s*(.*)$/m.exec(text)?.[1] ?? "";
  for (const service of services.split(/\s+/).filter(Boolean)) {
    for (const [port, protocol] of FIREWALLD_SERVICES[service] ?? [])
      allow(port, null, protocol);
  }
  return { active, rules };
}

/** `iptables -S INPUT` / `ip6tables -S INPUT`, each line prefixed `4 ` or `6 `. */
export function parseIptablesRules(text: string): {
  defaultIncoming: FirewallInspection["defaultIncoming"];
  rules: FirewallRule[];
} {
  let defaultIncoming: FirewallInspection["defaultIncoming"] = null;
  const rules: FirewallRule[] = [];
  for (const line of text.split("\n")) {
    const match = /^([46]) (.*)$/.exec(line.trim());
    if (!match) continue;
    const family = match[1] === "4" ? "ipv4" : "ipv6";
    const body = match[2]!;
    const policy = /^-P INPUT (ACCEPT|DROP|REJECT)/.exec(body);
    if (policy && family === "ipv4") {
      defaultIncoming =
        policy[1] === "ACCEPT"
          ? "allow"
          : policy[1] === "DROP"
            ? "deny"
            : "reject";
      continue;
    }
    if (!body.startsWith("-A INPUT")) continue;
    const target = /-j (ACCEPT|DROP|REJECT)/.exec(body)?.[1];
    if (!target) continue;
    const protocol = /-p (tcp|udp)/.exec(body)?.[1] as PortProtocol | undefined;
    const dport = /--dports? (\S+)/.exec(body)?.[1];
    const ports = dport ? parsePortSpec(dport.split(",")[0]!) : null;
    rules.push({
      protocol: protocol ?? "any",
      port: ports?.port ?? null,
      portEnd: ports?.portEnd ?? null,
      action:
        target === "ACCEPT" ? "allow" : target === "DROP" ? "deny" : "reject",
      family,
      source: /-s (\S+)/.exec(body)?.[1] ?? null,
    });
  }
  return { defaultIncoming, rules };
}

interface NftJsonRuleset {
  nftables?: Record<string, unknown>[];
}

/** `nft -j list ruleset`: Blossom table presence, foreign drops, and dport accepts. */
export function parseNftRuleset(text: string): {
  blossomTable: boolean;
  foreignDropChains: string[];
  rules: FirewallRule[];
  empty: boolean;
} {
  let parsed: NftJsonRuleset;
  try {
    parsed = JSON.parse(text || "{}") as NftJsonRuleset;
  } catch {
    return {
      blossomTable: false,
      foreignDropChains: [],
      rules: [],
      empty: true,
    };
  }
  const items = parsed.nftables ?? [];
  let blossomTable = false;
  const foreignDropChains: string[] = [];
  const rules: FirewallRule[] = [];
  let objects = 0;
  for (const item of items) {
    if (item.table) {
      objects += 1;
      const table = item.table as { name?: string; family?: string };
      if (table.name === BLOSSOM_NFT_TABLE && table.family === "inet")
        blossomTable = true;
    }
    if (item.chain) {
      const chain = item.chain as {
        table?: string;
        family?: string;
        name?: string;
        hook?: string;
        policy?: string;
      };
      if (
        chain.hook === "input" &&
        chain.policy === "drop" &&
        chain.table !== BLOSSOM_NFT_TABLE
      ) {
        foreignDropChains.push(`${chain.family} ${chain.table} ${chain.name}`);
      }
    }
    if (item.rule) {
      const rule = item.rule as {
        table?: string;
        expr?: Record<string, unknown>[];
      };
      const exprs = rule.expr ?? [];
      const verdict = exprs.find(
        (expr) => "accept" in expr || "drop" in expr || "reject" in expr,
      );
      if (!verdict) continue;
      for (const expr of exprs) {
        const match = expr.match as
          | {
              left?: { payload?: { protocol?: string; field?: string } };
              right?: unknown;
            }
          | undefined;
        const payload = match?.left?.payload;
        if (!payload || payload.field !== "dport") continue;
        if (payload.protocol !== "tcp" && payload.protocol !== "udp") continue;
        const right = match!.right;
        const values: unknown[] =
          typeof right === "object" && right !== null && "set" in right
            ? ((right as { set: unknown[] }).set ?? [])
            : [right];
        for (const value of values) {
          const range =
            typeof value === "object" && value !== null && "range" in value
              ? (value as { range: [number, number] }).range
              : null;
          const port = typeof value === "number" ? value : range?.[0];
          if (typeof port !== "number") continue;
          rules.push({
            protocol: payload.protocol,
            port,
            portEnd: range?.[1] ?? null,
            action:
              "accept" in verdict
                ? "allow"
                : "drop" in verdict
                  ? "deny"
                  : "reject",
            family: "any",
            source: null,
          });
        }
      }
    }
  }
  return { blossomTable, foreignDropChains, rules, empty: objects === 0 };
}

export function parseFirewallProbe(output: string): FirewallInspection {
  const sections = splitProbeSections(output);
  const privilegeText = sections.get("privilege");
  const privilege: FirewallInspection["privilege"] =
    privilegeText === "root" || privilegeText === "sudo"
      ? privilegeText
      : "none";
  const systemd = sections.get("systemd") === "yes";
  const sshPorts = [
    ...new Set(
      (sections.get("ssh_ports") ?? "")
        .split("\n")
        .map((line) => Number(line.trim()))
        .filter((port) => Number.isInteger(port) && port > 0 && port <= 65535),
    ),
  ];
  const base = {
    privilege,
    systemd,
    sshPorts,
    blossomTable: false,
    foreignDropChains: [] as string[],
  };
  const canWrite = systemd && privilege !== "none";

  const ufwText = sections.get("ufw") ?? "";
  if (ufwText && ufwText !== "unavailable") {
    const ufw = parseUfwStatus(ufwText);
    if (ufw.active) {
      return { ...base, backend: "ufw", ...ufw, writable: canWrite };
    }
  }
  const firewalldText = sections.get("firewalld") ?? "";
  if (firewalldText) {
    const firewalld = parseFirewalldListAll(firewalldText);
    if (firewalld.active) {
      return {
        ...base,
        backend: "firewalld",
        active: true,
        defaultIncoming: "deny",
        rules: firewalld.rules,
        writable: false,
      };
    }
  }
  const nft = parseNftRuleset(sections.get("nft") ?? "");
  if (!nft.empty) {
    return {
      ...base,
      backend: "nftables",
      active: true,
      defaultIncoming:
        nft.foreignDropChains.length > 0 || nft.blossomTable ? "deny" : "allow",
      rules: nft.rules,
      blossomTable: nft.blossomTable,
      foreignDropChains: nft.foreignDropChains,
      writable: canWrite && nft.foreignDropChains.length === 0,
    };
  }
  const iptables = parseIptablesRules(sections.get("iptables") ?? "");
  if (
    iptables.rules.length > 0 ||
    (iptables.defaultIncoming && iptables.defaultIncoming !== "allow")
  ) {
    return {
      ...base,
      backend: "iptables",
      active: true,
      defaultIncoming: iptables.defaultIncoming,
      rules: iptables.rules,
      writable: false,
    };
  }
  return {
    ...base,
    backend: "none",
    active: false,
    defaultIncoming: null,
    rules: [],
    writable: false,
  };
}

export async function inspectFirewall(
  session: SshExecutor,
): Promise<FirewallInspection> {
  const result = await execText(session, SSH_FIREWALL_PROBE_SCRIPT);
  if (result.exitCode !== 0) {
    throw new SshJobError(
      "firewall_probe_failed",
      "The firewall probe could not run",
    );
  }
  return parseFirewallProbe(result.stdout);
}

// --- Required ports ---

export interface RequiredPort {
  port: number;
  protocol: PortProtocol;
  reasons: string[];
}

export type PortNetwork = "tcp" | "udp" | "both";

export interface RequiredPortSources {
  sshPorts: readonly number[];
  nodes: readonly {
    id: string;
    protocol: string;
    listenPort: number;
    enabled: boolean;
    settings?: Record<string, unknown> | null;
  }[];
  portForwards: readonly {
    id: string;
    listenPort: number;
    network: PortNetwork;
    enabled: boolean;
  }[];
  peerInbounds: readonly {
    id: string;
    listenPort: number;
    network: PortNetwork;
  }[];
  acmeHttp01: boolean;
}

const UDP_ONLY_PROTOCOLS = new Set([
  "hysteria",
  "hysteria2",
  "tuic",
  "wireguard",
]);

/** TCP/UDP a sing-box inbound needs, from its protocol and settings. */
export function nodeTransportProtocols(
  protocol: string,
  settings?: Record<string, unknown> | null,
): PortProtocol[] {
  if (UDP_ONLY_PROTOCOLS.has(protocol)) return ["udp"];
  const transport = settings?.transport as { type?: unknown } | undefined;
  if (transport?.type === "quic") return ["udp"];
  if (protocol === "shadowsocks") {
    const network = settings?.network;
    if (network === "tcp") return ["tcp"];
    if (network === "udp") return ["udp"];
    return ["tcp", "udp"];
  }
  return ["tcp"];
}

function networkProtocols(network: PortNetwork): PortProtocol[] {
  return network === "both" ? ["tcp", "udp"] : [network];
}

/**
 * Every port the host must accept, across IPv4 and IPv6 (rules are written
 * family-agnostic). The SSH ports are always included (anti-lockout).
 */
export function computeRequiredPorts(
  sources: RequiredPortSources,
): RequiredPort[] {
  const ports = new Map<string, RequiredPort>();
  const add = (port: number, protocol: PortProtocol, reason: string) => {
    const key = `${protocol}/${port}`;
    const entry = ports.get(key) ?? { port, protocol, reasons: [] };
    if (!entry.reasons.includes(reason)) entry.reasons.push(reason);
    ports.set(key, entry);
  };
  for (const port of sources.sshPorts) add(port, "tcp", "ssh");
  for (const node of sources.nodes) {
    if (!node.enabled) continue;
    for (const protocol of nodeTransportProtocols(
      node.protocol,
      node.settings,
    )) {
      add(node.listenPort, protocol, `node:${node.id}`);
    }
  }
  for (const forward of sources.portForwards) {
    if (!forward.enabled) continue;
    for (const protocol of networkProtocols(forward.network)) {
      add(forward.listenPort, protocol, `port_forward:${forward.id}`);
    }
  }
  for (const peer of sources.peerInbounds) {
    for (const protocol of networkProtocols(peer.network)) {
      add(peer.listenPort, protocol, `peer_inbound:${peer.id}`);
    }
  }
  if (sources.acmeHttp01) add(80, "tcp", "acme_http01");
  return [...ports.values()].sort(
    (a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol),
  );
}

function ruleAllows(
  rule: FirewallRule,
  port: number,
  protocol: PortProtocol,
): boolean {
  if (rule.action !== "allow" && rule.action !== "limit") return false;
  if (rule.source !== null) return false;
  if (rule.protocol !== "any" && rule.protocol !== protocol) return false;
  if (rule.port === null) return false;
  return port >= rule.port && port <= (rule.portEnd ?? rule.port);
}

/** Required ports the current rules do not already allow. */
export function missingPorts(
  inspection: Pick<FirewallInspection, "active" | "defaultIncoming" | "rules">,
  required: readonly RequiredPort[],
): RequiredPort[] {
  if (!inspection.active || inspection.defaultIncoming === "allow") return [];
  return required.filter(
    (entry) =>
      !inspection.rules.some((rule) =>
        ruleAllows(rule, entry.port, entry.protocol),
      ),
  );
}

/** Copyable commands for read-only backends. */
export function suggestedFirewallCommands(
  backend: FirewallBackend,
  ports: readonly RequiredPort[],
): string[] {
  switch (backend) {
    case "firewalld":
      return [
        ...ports.map(
          (entry) =>
            `sudo firewall-cmd --permanent --add-port=${entry.port}/${entry.protocol}`,
        ),
        "sudo firewall-cmd --reload",
      ];
    case "iptables":
      return ports.flatMap((entry) => [
        `sudo iptables -I INPUT -p ${entry.protocol} --dport ${entry.port} -j ACCEPT`,
        `sudo ip6tables -I INPUT -p ${entry.protocol} --dport ${entry.port} -j ACCEPT`,
      ]);
    case "ufw":
      return ports.map(
        (entry) =>
          `sudo ufw allow ${entry.port}/${entry.protocol} comment 'blossom'`,
      );
    default:
      return [];
  }
}

// --- Writes ---

/** Blossom's whole table: default-drop allowlist with anti-lockout essentials. */
export function renderBlossomNftTable(
  allowed: readonly RequiredPort[],
): string {
  const set = (protocol: PortProtocol) =>
    [
      ...new Set(
        allowed
          .filter((entry) => entry.protocol === protocol)
          .map((entry) => entry.port),
      ),
    ].sort((a, b) => a - b);
  const tcp = set("tcp");
  const udp = set("udp");
  const lines = [
    `table inet ${BLOSSOM_NFT_TABLE} {`,
    "  chain input {",
    "    type filter hook input priority filter - 1; policy drop;",
    "    ct state established,related accept",
    "    ct state invalid drop",
    '    iifname "lo" accept',
    "    meta l4proto icmp accept",
    "    meta l4proto ipv6-icmp accept",
  ];
  if (tcp.length > 0) lines.push(`    tcp dport { ${tcp.join(", ")} } accept`);
  if (udp.length > 0) lines.push(`    udp dport { ${udp.join(", ")} } accept`);
  lines.push("  }", "}");
  return `${lines.join("\n")}\n`;
}

/** Throws unless every active SSH port stays allowed. */
export function assertAntiLockout(
  sshPorts: readonly number[],
  allowed: readonly RequiredPort[],
): void {
  if (sshPorts.length === 0) {
    throw new SshJobError(
      "ssh_port_unknown",
      "The active SSH port could not be determined",
    );
  }
  for (const port of sshPorts) {
    if (
      !allowed.some((entry) => entry.protocol === "tcp" && entry.port === port)
    ) {
      throw new SshJobError(
        "anti_lockout",
        "The plan would block the active SSH port",
      );
    }
  }
}

export interface FirewallApplyDependencies {
  session: SshExecutor;
  openVerifySession(): Promise<SshExecutor & { close(): Promise<void> }>;
  operationId: string;
  /** Ports to allow (merged with the SSH ports). */
  allow: readonly RequiredPort[];
  progress?(stage: string, payload?: unknown): Promise<void>;
}

export interface FirewallApplyResult {
  backend: "ufw" | "nftables";
  added: RequiredPort[];
  allowed: RequiredPort[];
}

function ufwRuleSpec(entry: RequiredPort): string {
  return `${entry.port}/${entry.protocol}`;
}

/** Applies firewall changes under the dead-man switch; see the module comment. */
export async function applyFirewallChanges(
  dependencies: FirewallApplyDependencies,
): Promise<FirewallApplyResult> {
  const progress = dependencies.progress ?? (async () => undefined);
  const { session, operationId } = dependencies;
  await progress("inspect");
  const inspection = await inspectFirewall(session);
  if (inspection.backend === "firewalld" || inspection.backend === "iptables") {
    throw new SshJobError(
      "firewall_read_only",
      "This firewall is read-only in Blossom; use the suggested commands",
    );
  }
  if (
    inspection.backend === "nftables" &&
    inspection.foreignDropChains.length > 0
  ) {
    throw new SshJobError(
      "nft_foreign_drop",
      "Another nftables table drops input traffic; Blossom will not edit it",
    );
  }
  if (!inspection.systemd) {
    throw new SshJobError(
      "systemd_required",
      "Firewall writes require systemd for the rollback timer",
    );
  }
  if (inspection.privilege === "none") {
    throw new SshJobError(
      "sudo_required",
      "Firewall writes require root or passwordless sudo",
    );
  }
  const sudo: PrivilegePrefix =
    inspection.privilege === "root" ? "" : "sudo -n ";
  const allowed = computeRequiredPorts({
    sshPorts: inspection.sshPorts,
    nodes: [],
    portForwards: [],
    peerInbounds: [],
    acmeHttp01: false,
  });
  for (const entry of dependencies.allow) {
    const existing = allowed.find(
      (candidate) =>
        candidate.port === entry.port && candidate.protocol === entry.protocol,
    );
    if (existing)
      existing.reasons.push(
        ...entry.reasons.filter((reason) => !existing.reasons.includes(reason)),
      );
    else allowed.push({ ...entry, reasons: [...entry.reasons] });
  }
  assertAntiLockout(inspection.sshPorts, allowed);

  if (inspection.backend === "ufw") {
    const added = missingPorts(inspection, allowed);
    if (added.length === 0) return { backend: "ufw", added: [], allowed };
    const restore = added
      .map((entry) => `ufw delete allow ${ufwRuleSpec(entry)}`)
      .join("; ");
    await progress("arm");
    const armed = await armRollback(session, operationId, restore, sudo);
    try {
      await progress("apply");
      for (const entry of added) {
        const result = await execText(
          session,
          `${sudo}ufw allow ${ufwRuleSpec(entry)} comment 'blossom'`,
        );
        if (result.exitCode !== 0)
          throw new SshJobError("apply_failed", "ufw refused a rule");
      }
      await progress("verify");
      await verifyFresh(dependencies, async (fresh) => {
        const status = await execText(fresh, `${sudo}ufw status verbose`);
        const after = parseUfwStatus(status.stdout);
        return (
          missingPorts({ ...after, active: after.active }, added).length === 0
        );
      });
      await progress("commit");
      await disarmRollback(session, armed, sudo);
      return { backend: "ufw", added, allowed };
    } catch (error) {
      await triggerRollback(session, armed, sudo);
      throw asRolledBack(error);
    }
  }

  // nftables (or no firewall yet): Blossom owns `table inet blossom` only.
  const table = renderBlossomNftTable(allowed);
  const backup = `/etc/blossom/.nftables-blossom-${operationId.replace(/[^A-Za-z0-9_-]/g, "")}.bak`;
  const restore = [
    `nft delete table inet ${BLOSSOM_NFT_TABLE} 2>/dev/null`,
    `if [ -f ${backup} ]; then nft -f ${backup}; fi`,
    "true",
  ].join("; ");
  await progress("arm");
  const armed = await armRollback(session, operationId, restore, sudo);
  try {
    await progress("apply");
    // Save the current Blossom table, then replace ONLY that table atomically.
    const apply = await execText(
      session,
      `${sudo}sh -c ${shellQuote(
        `set -e; umask 077; mkdir -p /etc/blossom; if nft list table inet ${BLOSSOM_NFT_TABLE} > ${backup}.tmp 2>/dev/null; then mv -f ${backup}.tmp ${backup}; else rm -f ${backup}.tmp; fi; { if nft list table inet ${BLOSSOM_NFT_TABLE} >/dev/null 2>&1; then echo "delete table inet ${BLOSSOM_NFT_TABLE}"; fi; cat; } | nft -f -`,
      )}`,
      { stdin: table },
    );
    if (apply.exitCode !== 0)
      throw new SshJobError("apply_failed", "nft rejected the Blossom table");
    await progress("verify");
    await verifyFresh(dependencies, async (fresh) => {
      const listed = await execText(
        fresh,
        `${sudo}nft -j list table inet ${BLOSSOM_NFT_TABLE}`,
      );
      if (listed.exitCode !== 0) return false;
      const parsed = parseNftRuleset(listed.stdout);
      return allowed.every((entry) =>
        parsed.rules.some((rule) =>
          ruleAllows(rule, entry.port, entry.protocol),
        ),
      );
    });
    await progress("commit");
    const persist = await execText(
      session,
      `${sudo}sh -c ${shellQuote(
        [
          "set -e; umask 022; mkdir -p /etc/blossom",
          `cat > ${BLOSSOM_NFT_PERSIST_PATH}.tmp; mv -f ${BLOSSOM_NFT_PERSIST_PATH}.tmp ${BLOSSOM_NFT_PERSIST_PATH}`,
          `printf '%s\\n' '[Unit]' 'Description=Blossom nftables table' 'Before=network-pre.target' 'Wants=network-pre.target' '[Service]' 'Type=oneshot' 'RemainAfterExit=yes' 'ExecStart=/bin/sh -c "nft delete table inet ${BLOSSOM_NFT_TABLE} 2>/dev/null; nft -f ${BLOSSOM_NFT_PERSIST_PATH}"' '[Install]' 'WantedBy=multi-user.target' > /etc/systemd/system/${BLOSSOM_NFT_UNIT}`,
          `systemctl daemon-reload; systemctl enable ${BLOSSOM_NFT_UNIT} >/dev/null 2>&1`,
          `rm -f ${backup}`,
        ].join("; "),
      )}`,
      { stdin: table },
    );
    if (persist.exitCode !== 0)
      throw new SshJobError(
        "persist_failed",
        "Could not persist the Blossom table",
      );
    await disarmRollback(session, armed, sudo);
    return {
      backend: "nftables",
      added: missingPorts(inspection, allowed),
      allowed,
    };
  } catch (error) {
    await triggerRollback(session, armed, sudo);
    throw asRolledBack(error);
  }
}

async function verifyFresh(
  dependencies: Pick<FirewallApplyDependencies, "openVerifySession">,
  check: (fresh: SshExecutor) => Promise<boolean>,
): Promise<void> {
  // A fresh connection proves the SSH port is still reachable.
  const fresh = await dependencies.openVerifySession().catch(() => {
    throw new SshJobError(
      "verify_connect_failed",
      "A fresh SSH connection failed after the change",
    );
  });
  try {
    if (!(await check(fresh))) {
      throw new SshJobError(
        "verify_mismatch",
        "The firewall state did not match the plan",
      );
    }
  } finally {
    await fresh.close().catch(() => undefined);
  }
}

function asRolledBack(error: unknown): SshJobError {
  if (error instanceof SshJobError && error.status === "rolled_back")
    return error;
  const code = error instanceof SshJobError ? error.code : "apply_failed";
  return new SshJobError(
    code,
    "The firewall change was rolled back",
    "rolled_back",
  );
}
