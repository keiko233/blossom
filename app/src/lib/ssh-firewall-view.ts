import type {
  FirewallInspection,
  FirewallRule,
  RequiredPort,
} from "./ssh-firewall";

/**
 * Presentation helpers for the firewall pane. No network or SSH logic: the
 * backend inspection remains authoritative.
 */

export type FirewallWriteBlock =
  | "read_only_backend"
  | "foreign_drop"
  | "systemd_required"
  | "privilege_required"
  | "no_firewall"
  | null;

export function firewallWriteBlock(
  inspection: FirewallInspection,
): FirewallWriteBlock {
  if (inspection.writable) return null;
  if (inspection.backend === "firewalld" || inspection.backend === "iptables") {
    return "read_only_backend";
  }
  if (inspection.backend === "none") return "no_firewall";
  if (
    inspection.backend === "nftables" &&
    inspection.foreignDropChains.length
  ) {
    return "foreign_drop";
  }
  if (!inspection.systemd) return "systemd_required";
  if (inspection.privilege === "none") return "privilege_required";
  return inspection.backend === "ufw"
    ? "systemd_required"
    : "read_only_backend";
}

export function formatFirewallPort(rule: FirewallRule): string {
  if (rule.port === null) return "—";
  if (rule.portEnd !== null && rule.portEnd !== rule.port) {
    return `${rule.port}–${rule.portEnd}`;
  }
  return String(rule.port);
}

export function formatRequiredPort(entry: RequiredPort): string {
  return `${entry.port}/${entry.protocol}`;
}

export interface RequiredPortGroup {
  protocol: RequiredPort["protocol"];
  ports: RequiredPort[];
}

/** Stable TCP-then-UDP grouping for the port sync card. */
export function groupRequiredPorts(
  ports: readonly RequiredPort[],
): RequiredPortGroup[] {
  return (["tcp", "udp"] as const)
    .map((protocol) => ({
      protocol,
      ports: ports
        .filter((entry) => entry.protocol === protocol)
        .sort((left, right) => left.port - right.port),
    }))
    .filter((group) => group.ports.length > 0);
}

export function requiredPortKey(
  entry: Pick<RequiredPort, "port" | "protocol">,
) {
  return `${entry.protocol}:${entry.port}`;
}

export function missingPortSet(
  missing: readonly RequiredPort[],
): ReadonlySet<string> {
  return new Set(missing.map(requiredPortKey));
}

export function firewallBackendLabel(
  backend: FirewallInspection["backend"],
): string {
  return backend === "none" ? "none" : backend;
}

export type FirewallReason =
  | { kind: "ssh" }
  | { kind: "acme_http01" }
  | { kind: "existing" }
  | { kind: "manual" }
  | { kind: "node"; id: string }
  | { kind: "port_forward"; id: string }
  | { kind: "peer_inbound"; id: string }
  | { kind: "other" };

export function parseFirewallReason(reason: string): FirewallReason {
  switch (reason) {
    case "ssh":
    case "acme_http01":
    case "existing":
    case "manual":
      return { kind: reason };
    default: {
      const separator = reason.indexOf(":");
      if (separator < 1) return { kind: "other" };
      const kind = reason.slice(0, separator);
      const id = reason.slice(separator + 1);
      if (!id) return { kind: "other" };
      if (
        kind === "node" ||
        kind === "port_forward" ||
        kind === "peer_inbound"
      ) {
        return { kind, id };
      }
      return { kind: "other" };
    }
  }
}
