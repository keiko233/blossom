import { describe, expect, it } from "vitest";

import type { FirewallInspection, RequiredPort } from "./ssh-firewall";
import {
  firewallWriteBlock,
  formatFirewallPort,
  groupRequiredPorts,
  missingPortSet,
  parseFirewallReason,
  requiredPortKey,
} from "./ssh-firewall-view";

function inspection(
  overrides: Partial<FirewallInspection>,
): FirewallInspection {
  return {
    backend: "ufw",
    active: true,
    defaultIncoming: "deny",
    rules: [],
    writable: true,
    blossomTable: false,
    foreignDropChains: [],
    sshPorts: [22],
    privilege: "sudo",
    systemd: true,
    ...overrides,
  };
}

describe("firewall view helpers", () => {
  it("names each write blocker", () => {
    expect(firewallWriteBlock(inspection({}))).toBeNull();
    expect(
      firewallWriteBlock(inspection({ backend: "iptables", writable: false })),
    ).toBe("read_only_backend");
    expect(
      firewallWriteBlock(
        inspection({
          backend: "nftables",
          writable: false,
          foreignDropChains: ["inet filter input"],
        }),
      ),
    ).toBe("foreign_drop");
    expect(
      firewallWriteBlock(inspection({ writable: false, systemd: false })),
    ).toBe("systemd_required");
    expect(
      firewallWriteBlock(inspection({ writable: false, privilege: "none" })),
    ).toBe("privilege_required");
    expect(
      firewallWriteBlock(
        inspection({ backend: "none", active: false, writable: false }),
      ),
    ).toBe("no_firewall");
  });

  it("formats rule ports and groups required ports", () => {
    expect(
      formatFirewallPort({
        protocol: "tcp",
        port: 80,
        portEnd: 90,
        action: "allow",
        family: "any",
        source: null,
      }),
    ).toBe("80–90");
    const ports: RequiredPort[] = [
      { port: 443, protocol: "tcp", reasons: ["node:a"] },
      { port: 22, protocol: "tcp", reasons: ["ssh"] },
      { port: 443, protocol: "udp", reasons: ["node:b"] },
    ];
    expect(groupRequiredPorts(ports)).toEqual([
      {
        protocol: "tcp",
        ports: [ports[1], ports[0]],
      },
      { protocol: "udp", ports: [ports[2]] },
    ]);
    expect(requiredPortKey(ports[0]!)).toBe("tcp:443");
    expect([...missingPortSet([ports[2]!])]).toEqual(["udp:443"]);
  });

  it("parses port source reasons", () => {
    expect(parseFirewallReason("ssh")).toEqual({ kind: "ssh" });
    expect(parseFirewallReason("node:node-1")).toEqual({
      kind: "node",
      id: "node-1",
    });
    expect(parseFirewallReason("port_forward:forward-1")).toEqual({
      kind: "port_forward",
      id: "forward-1",
    });
    expect(parseFirewallReason("peer_inbound:peer-1")).toEqual({
      kind: "peer_inbound",
      id: "peer-1",
    });
    expect(parseFirewallReason("something:else")).toEqual({ kind: "other" });
    expect(parseFirewallReason("node:")).toEqual({ kind: "other" });
  });
});
