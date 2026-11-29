import { describe, expect, it } from "vitest";

import {
  applyFirewallChanges,
  assertAntiLockout,
  computeRequiredPorts,
  missingPorts,
  nodeTransportProtocols,
  parseFirewalldListAll,
  parseFirewallProbe,
  parseIptablesRules,
  parseNftRuleset,
  parseUfwStatus,
  renderBlossomNftTable,
  suggestedFirewallCommands,
} from "./ssh-firewall";
import { indexOfCall, scriptedSession } from "./ssh-test-session";

const UFW = `Status: active
Logging: on (low)
Default: deny (incoming), allow (outgoing), deny (routed)
New profiles: skip

To                         Action      From
--                         ------      ----
22/tcp                     ALLOW IN    Anywhere
443                        ALLOW IN    Anywhere
8000:8100/udp              ALLOW IN    203.0.113.0/24
22/tcp (v6)                ALLOW IN    Anywhere (v6)
`;

const NFT_FOREIGN_DROP = JSON.stringify({
  nftables: [
    { metainfo: { version: "1.0.9" } },
    { table: { family: "inet", name: "filter", handle: 1 } },
    {
      chain: {
        family: "inet",
        table: "filter",
        name: "input",
        hook: "input",
        policy: "drop",
      },
    },
    {
      rule: {
        family: "inet",
        table: "filter",
        chain: "input",
        expr: [
          {
            match: {
              op: "==",
              left: { payload: { protocol: "tcp", field: "dport" } },
              right: { set: [22, 443] },
            },
          },
          { accept: null },
        ],
      },
    },
  ],
});

const NFT_BLOSSOM_ONLY = JSON.stringify({
  nftables: [
    { table: { family: "inet", name: "blossom", handle: 7 } },
    {
      chain: {
        family: "inet",
        table: "blossom",
        name: "input",
        hook: "input",
        policy: "drop",
      },
    },
    {
      rule: {
        family: "inet",
        table: "blossom",
        chain: "input",
        expr: [
          {
            match: {
              op: "==",
              left: { payload: { protocol: "udp", field: "dport" } },
              right: { range: [8000, 8100] },
            },
          },
          { accept: null },
        ],
      },
    },
  ],
});

function probe(sections: Record<string, string>): string {
  return Object.entries({
    privilege: "sudo",
    systemd: "yes",
    ssh_ports: "22",
    ...sections,
  })
    .map(([key, value]) => `@@${key}\n${value}`)
    .join("\n");
}

describe("parsers", () => {
  it("parses ufw status verbose", () => {
    const parsed = parseUfwStatus(UFW);
    expect(parsed.active).toBe(true);
    expect(parsed.defaultIncoming).toBe("deny");
    expect(parsed.rules).toEqual([
      {
        protocol: "tcp",
        port: 22,
        portEnd: null,
        action: "allow",
        family: "ipv4",
        source: null,
      },
      {
        protocol: "any",
        port: 443,
        portEnd: null,
        action: "allow",
        family: "ipv4",
        source: null,
      },
      {
        protocol: "udp",
        port: 8000,
        portEnd: 8100,
        action: "allow",
        family: "ipv4",
        source: "203.0.113.0/24",
      },
      {
        protocol: "tcp",
        port: 22,
        portEnd: null,
        action: "allow",
        family: "ipv6",
        source: null,
      },
    ]);
  });

  it("parses firewalld ports and services", () => {
    const parsed = parseFirewalldListAll(
      "running\npublic (active)\n  services: ssh dhcpv6-client\n  ports: 8443/udp 9000-9010/tcp\n",
    );
    expect(parsed.active).toBe(true);
    expect(
      parsed.rules.map((rule) => [rule.port, rule.portEnd, rule.protocol]),
    ).toEqual([
      [8443, null, "udp"],
      [9000, 9010, "tcp"],
      [22, null, "tcp"],
    ]);
  });

  it("parses iptables -S with policy and families", () => {
    const parsed = parseIptablesRules(
      "4 -P INPUT DROP\n4 -A INPUT -p tcp -m tcp --dport 22 -j ACCEPT\n6 -A INPUT -p udp -m udp --dport 443 -j ACCEPT\n4 -A INPUT -s 10.0.0.0/8 -j DROP",
    );
    expect(parsed.defaultIncoming).toBe("deny");
    expect(parsed.rules[0]).toMatchObject({
      protocol: "tcp",
      port: 22,
      action: "allow",
      family: "ipv4",
    });
    expect(parsed.rules[1]).toMatchObject({
      protocol: "udp",
      port: 443,
      family: "ipv6",
    });
    expect(parsed.rules[2]).toMatchObject({
      action: "deny",
      source: "10.0.0.0/8",
      port: null,
    });
  });

  it("parses nft JSON: foreign drop chains, Blossom table and dport sets/ranges", () => {
    const foreign = parseNftRuleset(NFT_FOREIGN_DROP);
    expect(foreign.foreignDropChains).toEqual(["inet filter input"]);
    expect(foreign.blossomTable).toBe(false);
    expect(foreign.rules.map((rule) => rule.port)).toEqual([22, 443]);
    const blossom = parseNftRuleset(NFT_BLOSSOM_ONLY);
    expect(blossom.blossomTable).toBe(true);
    expect(blossom.foreignDropChains).toEqual([]);
    expect(blossom.rules[0]).toMatchObject({
      protocol: "udp",
      port: 8000,
      portEnd: 8100,
    });
  });
});

describe("detection", () => {
  it("prefers an active ufw and marks it writable", () => {
    const inspection = parseFirewallProbe(
      probe({ ufw: UFW, nft: NFT_FOREIGN_DROP }),
    );
    expect(inspection).toMatchObject({
      backend: "ufw",
      writable: true,
      sshPorts: [22],
    });
  });

  it("treats firewalld and iptables as read-only", () => {
    expect(
      parseFirewallProbe(probe({ firewalld: "running\n  ports: 22/tcp" })),
    ).toMatchObject({
      backend: "firewalld",
      writable: false,
    });
    expect(
      parseFirewallProbe(probe({ iptables: "4 -P INPUT DROP" })),
    ).toMatchObject({
      backend: "iptables",
      writable: false,
    });
  });

  it("refuses nft writes when a foreign table drops input", () => {
    expect(parseFirewallProbe(probe({ nft: NFT_FOREIGN_DROP }))).toMatchObject({
      backend: "nftables",
      writable: false,
      foreignDropChains: ["inet filter input"],
    });
    expect(parseFirewallProbe(probe({ nft: NFT_BLOSSOM_ONLY }))).toMatchObject({
      backend: "nftables",
      writable: true,
      blossomTable: true,
    });
    expect(parseFirewallProbe(probe({}))).toMatchObject({
      backend: "none",
      active: false,
    });
  });
});

describe("required ports", () => {
  it("maps protocols to TCP/UDP", () => {
    expect(nodeTransportProtocols("hysteria2")).toEqual(["udp"]);
    expect(nodeTransportProtocols("tuic")).toEqual(["udp"]);
    expect(nodeTransportProtocols("vless")).toEqual(["tcp"]);
    expect(
      nodeTransportProtocols("vless", { transport: { type: "quic" } }),
    ).toEqual(["udp"]);
    expect(nodeTransportProtocols("shadowsocks")).toEqual(["tcp", "udp"]);
    expect(nodeTransportProtocols("shadowsocks", { network: "tcp" })).toEqual([
      "tcp",
    ]);
  });

  it("covers SSH, nodes, port forwards, peer inbounds and ACME http-01", () => {
    const ports = computeRequiredPorts({
      sshPorts: [2222],
      nodes: [
        { id: "n1", protocol: "hysteria2", listenPort: 443, enabled: true },
        { id: "n2", protocol: "vless", listenPort: 443, enabled: true },
        { id: "n3", protocol: "trojan", listenPort: 9443, enabled: false },
      ],
      portForwards: [
        { id: "pf1", listenPort: 10000, network: "both", enabled: true },
      ],
      peerInbounds: [{ id: "p1", listenPort: 20000, network: "udp" }],
      acmeHttp01: true,
    });
    expect(ports.map((entry) => `${entry.protocol}/${entry.port}`)).toEqual([
      "tcp/80",
      "tcp/443",
      "udp/443",
      "tcp/2222",
      "tcp/10000",
      "udp/10000",
      "udp/20000",
    ]);
    expect(ports.find((entry) => entry.port === 80)?.reasons).toEqual([
      "acme_http01",
    ]);
  });

  it("finds missing ports against existing rules", () => {
    const required = computeRequiredPorts({
      sshPorts: [22],
      nodes: [
        { id: "n1", protocol: "hysteria2", listenPort: 443, enabled: true },
      ],
      portForwards: [],
      peerInbounds: [],
      acmeHttp01: false,
    });
    const inspection = parseFirewallProbe(probe({ ufw: UFW }));
    // 443 (any) already allows UDP; 22/tcp is allowed.
    expect(missingPorts(inspection, required)).toEqual([]);
    expect(
      missingPorts(
        { active: true, defaultIncoming: "deny", rules: [] },
        required,
      ).map((entry) => entry.port),
    ).toEqual([22, 443]);
    expect(
      missingPorts(
        { active: false, defaultIncoming: null, rules: [] },
        required,
      ),
    ).toEqual([]);
  });

  it("enforces the anti-lockout guard", () => {
    expect(() =>
      assertAntiLockout([22], [{ port: 443, protocol: "tcp", reasons: [] }]),
    ).toThrow(expect.objectContaining({ code: "anti_lockout" }));
    expect(() => assertAntiLockout([], [])).toThrow(
      expect.objectContaining({ code: "ssh_port_unknown" }),
    );
  });

  it("suggests commands for read-only backends", () => {
    expect(
      suggestedFirewallCommands("firewalld", [
        { port: 443, protocol: "udp", reasons: [] },
      ]),
    ).toEqual([
      "sudo firewall-cmd --permanent --add-port=443/udp",
      "sudo firewall-cmd --reload",
    ]);
  });
});

describe("Blossom nft table", () => {
  it("is a default-drop allowlist with established/loopback/ICMP essentials", () => {
    const table = renderBlossomNftTable([
      { port: 22, protocol: "tcp", reasons: [] },
      { port: 443, protocol: "udp", reasons: [] },
    ]);
    expect(table).toMatch(/^table inet blossom \{/);
    expect(table).toContain("policy drop;");
    expect(table).toContain("ct state established,related accept");
    expect(table).toContain("meta l4proto ipv6-icmp accept");
    expect(table).toContain("tcp dport { 22 } accept");
    expect(table).toContain("udp dport { 443 } accept");
    expect(table).not.toMatch(/flush ruleset/);
  });
});

describe("applyFirewallChanges", () => {
  it("adds only missing ufw rules under an armed timer and removes only them on rollback", async () => {
    const session = scriptedSession([
      { match: /@@privilege/, stdout: probe({ ufw: UFW }) },
      {
        match: /systemctl is-active blossom-rollback-op1\.timer/,
        stdout: "active",
      },
    ]);
    const fresh = scriptedSession([
      {
        match: /ufw status verbose/,
        stdout: `${UFW}9443/udp                   ALLOW IN    Anywhere\n`,
      },
    ]);
    const result = await applyFirewallChanges({
      session,
      openVerifySession: async () => fresh,
      operationId: "op1",
      allow: [{ port: 9443, protocol: "udp", reasons: ["node:n1"] }],
    });
    expect(result.added).toEqual([
      { port: 9443, protocol: "udp", reasons: ["node:n1"] },
    ]);
    const arm = indexOfCall(session.calls, /systemd-run/);
    const add = indexOfCall(session.calls, /ufw allow 9443\/udp/);
    expect(arm).toBeLessThan(add);
    expect(session.calls[arm]!.command).toContain("ufw delete allow 9443/udp");
    expect(session.calls[arm]!.command).not.toContain("22/tcp");
    expect(indexOfCall(session.calls, /ufw (reset|disable)/)).toBe(-1);
  });

  it("replaces only table inet blossom and never touches the host ruleset", async () => {
    const session = scriptedSession([
      { match: /@@privilege/, stdout: probe({ nft: NFT_BLOSSOM_ONLY }) },
      {
        match: /systemctl is-active blossom-rollback-op2\.timer/,
        stdout: "active",
      },
    ]);
    const fresh = scriptedSession([
      {
        match: /nft -j list table inet blossom/,
        stdout: JSON.stringify({
          nftables: [
            {
              rule: {
                table: "blossom",
                expr: [
                  {
                    match: {
                      left: { payload: { protocol: "tcp", field: "dport" } },
                      right: { set: [22] },
                    },
                  },
                  { accept: null },
                ],
              },
            },
            {
              rule: {
                table: "blossom",
                expr: [
                  {
                    match: {
                      left: { payload: { protocol: "udp", field: "dport" } },
                      right: 443,
                    },
                  },
                  { accept: null },
                ],
              },
            },
          ],
        }),
      },
    ]);
    const result = await applyFirewallChanges({
      session,
      openVerifySession: async () => fresh,
      operationId: "op2",
      allow: [{ port: 443, protocol: "udp", reasons: ["node:n1"] }],
    });
    expect(result.backend).toBe("nftables");
    const all = session.calls.map((call) => call.command).join("\n");
    expect(all).not.toMatch(/flush ruleset|iptables-restore|nft flush/);
    const arm = indexOfCall(session.calls, /systemd-run/);
    expect(session.calls[arm]!.command).toContain(
      "nft delete table inet blossom",
    );
    const apply = session.calls.find((call) =>
      call.stdin?.startsWith("table inet blossom"),
    );
    expect(apply?.stdin).toContain("udp dport { 443 } accept");
    expect(apply?.stdin).toContain("tcp dport { 22 } accept");
  });

  it("rolls back when the fresh connection fails", async () => {
    const session = scriptedSession([
      { match: /@@privilege/, stdout: probe({ ufw: UFW }) },
      {
        match: /systemctl is-active blossom-rollback-op3\.timer/,
        stdout: "active",
      },
    ]);
    await expect(
      applyFirewallChanges({
        session,
        openVerifySession: async () => {
          throw new Error("timeout");
        },
        operationId: "op3",
        allow: [{ port: 9443, protocol: "udp", reasons: [] }],
      }),
    ).rejects.toMatchObject({
      code: "verify_connect_failed",
      status: "rolled_back",
    });
    expect(
      indexOfCall(
        session.calls,
        /systemctl start blossom-rollback-op3\.service/,
      ),
    ).toBeGreaterThan(0);
  });

  it("refuses read-only backends and foreign nft drops before arming", async () => {
    const backends: Record<string, string>[] = [
      { firewalld: "running" },
      { nft: NFT_FOREIGN_DROP },
      { iptables: "4 -P INPUT DROP" },
    ];
    for (const sections of backends) {
      const session = scriptedSession([
        { match: /@@privilege/, stdout: probe(sections) },
      ]);
      await expect(
        applyFirewallChanges({
          session,
          openVerifySession: async () => scriptedSession([]),
          operationId: "op4",
          allow: [],
        }),
      ).rejects.toBeTruthy();
      expect(indexOfCall(session.calls, /systemd-run/)).toBe(-1);
    }
  });
});
