import { describe, expect, it } from "vitest";

import {
  compileHostGostConfig,
  formatHostPort,
  type GostCompilerTunnel,
  hashCompiledGostConfig,
  redactCompiledGostConfig,
} from "./gost-compiler";

function makeTunnel(
  overrides: Partial<GostCompilerTunnel> = {},
): GostCompilerTunnel {
  return {
    id: "tun-1",
    name: "HK -> JP Relay",
    enabled: true,
    mode: "port_relay",
    entryServerId: "srv-entry",
    listenAddress: "::",
    listenPort: 18443,
    network: "both",
    handlerType: "tcp",
    listenerType: "tcp",
    entryAuthUsername: null,
    entryAuthPassword: null,
    targetNode: {
      id: "node-exit",
      serverId: "srv-exit",
      listenPort: 443,
      address: null,
      serverAddress: "exit.example.com",
    },
    targetAddress: null,
    targetPort: null,
    hops: [
      {
        id: "hop-1",
        hopIndex: 1,
        name: "Exit Relay",
        selectorStrategy: "round",
        maxFails: 2,
        failTimeoutSeconds: 30,
        endpoints: [
          {
            id: "ep-1",
            name: "JP-MWSS",
            serverId: "srv-exit",
            dialAddress: "exit.example.com",
            dialPort: 24443,
            listenAddress: "::",
            listenPort: 24443,
            connectorType: "relay",
            dialerType: "mwss",
            tlsServerName: "exit.example.com",
            certificateId: "cert-1",
            tlsSecure: true,
            transportOptions: {
              path: "/ws-tunnel",
              host: "exit.example.com",
              keepAlive: true,
            },
            authUsername: "relay-user",
            authPassword: "super-secret-hop-password",
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe("formatHostPort", () => {
  it("formats IPv4, hostname, IPv6, and empty wildcard cleanly", () => {
    expect(formatHostPort("127.0.0.1", 443)).toBe("127.0.0.1:443");
    expect(formatHostPort("example.com", 8443)).toBe("example.com:8443");
    expect(formatHostPort("::", 8443)).toBe("[::]:8443");
    expect(formatHostPort("[::1]", 8443)).toBe("[::1]:8443");
    expect(formatHostPort("2001:db8::1", 443)).toBe("[2001:db8::1]:443");
    expect(formatHostPort("", 443)).toBe(":443");
  });
});

describe("compileHostGostConfig", () => {
  it("compiles entry host services + chain with sing-box localhost short-circuit", () => {
    const tunnel = makeTunnel();
    const compiled = compileHostGostConfig("srv-entry", [tunnel]);

    expect(compiled.chains).toHaveLength(1);
    expect(compiled.chains![0]).toEqual({
      name: "chain-tun-1",
      hops: [
        {
          name: "Exit Relay",
          selector: { strategy: "round", maxFails: 2, failTimeout: "30s" },
          nodes: [
            {
              name: "JP-MWSS",
              addr: "exit.example.com:24443",
              connector: {
                type: "relay",
                auth: {
                  username: "relay-user",
                  password: "super-secret-hop-password",
                },
              },
              dialer: {
                type: "mwss",
                tls: { serverName: "exit.example.com", secure: true },
                metadata: {
                  path: "/ws-tunnel",
                  host: "exit.example.com",
                  keepAlive: true,
                },
              },
            },
          ],
        },
      ],
    });

    expect(compiled.services).toEqual([
      {
        name: "svc-tun-1-tcp",
        addr: "[::]:18443",
        handler: { type: "tcp", chain: "chain-tun-1" },
        listener: { type: "tcp" },
        forwarder: {
          nodes: [{ name: "target", addr: "127.0.0.1:443" }],
        },
      },
      {
        name: "svc-tun-1-udp",
        addr: "[::]:18443",
        handler: { type: "udp", chain: "chain-tun-1" },
        listener: { type: "udp" },
        forwarder: {
          nodes: [{ name: "target", addr: "127.0.0.1:443" }],
        },
      },
    ]);
  });

  it("compiles managed relay hop listener on the exit server without a chain", () => {
    const tunnel = makeTunnel();
    const compiled = compileHostGostConfig("srv-exit", [tunnel]);

    expect(compiled.chains).toBeUndefined();
    expect(compiled.services).toEqual([
      {
        name: "blossom-hop-ep-1",
        addr: "[::]:24443",
        handler: {
          type: "relay",
          auth: {
            username: "relay-user",
            password: "super-secret-hop-password",
          },
        },
        listener: {
          type: "mwss",
          tls: {
            serverName: "exit.example.com",
            certFile: "/etc/blossom/gost/certs/cert-1.crt",
            keyFile: "/etc/blossom/gost/certs/cert-1.key",
          },
          metadata: {
            path: "/ws-tunnel",
            host: "exit.example.com",
            keepAlive: true,
          },
        },
      },
    ]);
  });

  it("uses external target address when final hop is not on the target node server", () => {
    const tunnel = makeTunnel({
      network: "tcp",
      hops: [
        {
          id: "hop-mid",
          hopIndex: 1,
          name: "Mid Hop",
          selectorStrategy: "fifo",
          maxFails: 3,
          failTimeoutSeconds: 45,
          endpoints: [
            {
              id: "ep-mid",
              name: "SG",
              serverId: "srv-mid",
              dialAddress: "sg.example.com",
              dialPort: 9443,
              listenAddress: "::",
              listenPort: 9443,
              connectorType: "relay",
              dialerType: "quic",
              tlsServerName: "sg.example.com",
              certificateId: null,
              tlsSecure: false,
              transportOptions: {},
              authUsername: null,
              authPassword: null,
            },
          ],
        },
      ],
    });
    const compiled = compileHostGostConfig("srv-entry", [tunnel]);
    expect(compiled.services).toHaveLength(1);
    expect(compiled.services[0]!.name).toBe("svc-tun-1-tcp");
    expect(compiled.services[0]!.forwarder).toEqual({
      nodes: [{ name: "target", addr: "exit.example.com:443" }],
    });
  });

  it("compiles multi-hop chains in hopIndex order and emits standalone services", () => {
    const tunnel = makeTunnel({
      id: "tun-standalone",
      mode: "standalone_service",
      handlerType: "socks5",
      listenerType: "tls",
      entryAuthUsername: "proxy-user",
      entryAuthPassword: "entry-secret-password",
      targetNode: null,
      targetAddress: null,
      targetPort: null,
      hops: [
        {
          id: "hop-2",
          hopIndex: 2,
          name: "Hop 2",
          selectorStrategy: "rand",
          maxFails: 1,
          failTimeoutSeconds: 15,
          endpoints: [
            {
              id: "ep-2",
              name: "Exit",
              serverId: "srv-exit",
              dialAddress: "exit.example.com",
              dialPort: 9002,
              listenAddress: "::",
              listenPort: 9002,
              connectorType: "relay",
              dialerType: "grpc",
              tlsServerName: "exit.example.com",
              certificateId: null,
              tlsSecure: false,
              transportOptions: { grpcServiceName: "TunnelSvc" },
              authUsername: null,
              authPassword: null,
            },
          ],
        },
        {
          id: "hop-1",
          hopIndex: 1,
          name: "Hop 1",
          selectorStrategy: "round",
          maxFails: 2,
          failTimeoutSeconds: 30,
          endpoints: [
            {
              id: "ep-1",
              name: "Mid",
              serverId: "srv-mid",
              dialAddress: "mid.example.com",
              dialPort: 9001,
              listenAddress: "::",
              listenPort: 9001,
              connectorType: "relay",
              dialerType: "kcp",
              tlsServerName: null,
              certificateId: null,
              tlsSecure: false,
              transportOptions: { kcpMode: "fast2" },
              authUsername: null,
              authPassword: null,
            },
          ],
        },
      ],
    });

    const entryCompiled = compileHostGostConfig("srv-entry", [tunnel]);
    expect(entryCompiled.chains![0]!.hops.map((h) => h.name)).toEqual([
      "Hop 1",
      "Hop 2",
    ]);
    expect(entryCompiled.chains![0]!.hops[0]!.nodes[0]!.dialer).toEqual({
      type: "kcp",
      metadata: { mode: "fast2" },
    });
    expect(entryCompiled.chains![0]!.hops[1]!.nodes[0]!.dialer).toEqual({
      type: "grpc",
      tls: { serverName: "exit.example.com" },
      metadata: { serviceName: "TunnelSvc" },
    });
    expect(entryCompiled.services).toEqual([
      {
        name: "svc-tun-standalone",
        addr: "[::]:18443",
        handler: {
          type: "socks5",
          auth: {
            username: "proxy-user",
            password: "entry-secret-password",
          },
          chain: "chain-tun-standalone",
        },
        listener: { type: "tls" },
      },
    ]);

    // Mid-hop server only gets its own relay listener, not a chain.
    const midCompiled = compileHostGostConfig("srv-mid", [tunnel]);
    expect(midCompiled.chains).toBeUndefined();
    expect(midCompiled.services).toHaveLength(1);
    expect(midCompiled.services[0]!.name).toBe("blossom-hop-ep-1");
  });

  it("ignores disabled tunnels and produces identical hash across input orderings", () => {
    const t1 = makeTunnel({ id: "tun-a" });
    const t2 = makeTunnel({
      id: "tun-b",
      listenPort: 18444,
      hops: [],
      targetNode: null,
      targetAddress: "203.0.113.10",
      targetPort: 8080,
    });
    const disabled = makeTunnel({ id: "tun-c", enabled: false });

    const c1 = compileHostGostConfig("srv-entry", [t1, t2, disabled]);
    const c2 = compileHostGostConfig("srv-entry", [disabled, t2, t1]);
    expect(hashCompiledGostConfig(c1)).toBe(hashCompiledGostConfig(c2));
    expect(hashCompiledGostConfig(c1)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("redacts all passwords and preserves structure in redactCompiledGostConfig", () => {
    const tunnel = makeTunnel();
    const entryConfig = compileHostGostConfig("srv-entry", [tunnel]);
    const redacted = redactCompiledGostConfig(entryConfig);
    const serialized = JSON.stringify(redacted);

    expect(serialized).not.toContain("super-secret-hop-password");
    expect(serialized).toContain("[REDACTED]");
    expect(redacted.chains![0]!.hops[0]!.nodes[0]!.connector.auth).toEqual({
      username: "relay-user",
      password: "[REDACTED]",
    });
    // Original object is not mutated.
    expect(
      entryConfig.chains![0]!.hops[0]!.nodes[0]!.connector.auth?.password,
    ).toBe("super-secret-hop-password");
  });

  it("rejects unsafe certificateId values containing path traversal characters", () => {
    const badTunnel = makeTunnel({
      hops: [
        {
          id: "hop-1",
          hopIndex: 1,
          name: "Bad Cert Hop",
          selectorStrategy: "round",
          maxFails: 2,
          failTimeoutSeconds: 30,
          endpoints: [
            {
              id: "ep-1",
              name: "Bad",
              serverId: "srv-exit",
              dialAddress: "exit.example.com",
              dialPort: 24443,
              listenAddress: "::",
              listenPort: 24443,
              connectorType: "relay",
              dialerType: "mwss",
              tlsServerName: "exit.example.com",
              certificateId: "../etc/passwd",
              tlsSecure: true,
              transportOptions: {},
              authUsername: null,
              authPassword: null,
            },
          ],
        },
      ],
    });

    expect(() => compileHostGostConfig("srv-exit", [badTunnel])).toThrow(
      "Invalid certificateId",
    );
  });
});
