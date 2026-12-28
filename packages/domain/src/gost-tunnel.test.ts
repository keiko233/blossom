import { describe, expect, it } from "vitest";

import {
  deriveGostTunnelPortClaims,
  gostConnectorSupportsUdp,
  gostDialerCapability,
  resolveGostTunnelReceiverFirstServers,
  validateGostTunnelGraph,
} from "./gost-tunnel";

describe("gost-tunnel domain model", () => {
  it("derives port claims and receiver-first deployment order across multi-hop chains", () => {
    const claims = deriveGostTunnelPortClaims({
      tunnelId: "tun-1",
      entryServerId: "srv-entry",
      listenPort: 10443,
      hops: [
        {
          endpoints: [
            { id: "ep-mid", serverId: "srv-mid", listenPort: 20443 },
            { id: "ep-ext", serverId: null, listenPort: null },
          ],
        },
        {
          endpoints: [
            { id: "ep-exit", serverId: "srv-exit", listenPort: 30443 },
          ],
        },
      ],
    });

    expect(claims).toEqual([
      {
        serverId: "srv-entry",
        port: 10443,
        ownerKind: "gost_service",
        ownerId: "tun-1",
        role: "entry",
      },
      {
        serverId: "srv-mid",
        port: 20443,
        ownerKind: "gost_service",
        ownerId: "ep-mid",
        role: "relay_hop",
      },
      {
        serverId: "srv-exit",
        port: 30443,
        ownerKind: "gost_service",
        ownerId: "ep-exit",
        role: "relay_hop",
      },
    ]);

    expect(
      resolveGostTunnelReceiverFirstServers({
        entryServerId: "srv-entry",
        hops: [
          { endpoints: [{ id: "ep-mid", serverId: "srv-mid", listenPort: 1 }] },
          {
            endpoints: [{ id: "ep-exit", serverId: "srv-exit", listenPort: 2 }],
          },
        ],
      }),
    ).toEqual(["srv-exit", "srv-mid", "srv-entry"]);
  });

  it("enforces UDP compatibility when fronting QUIC sing-box nodes (hysteria2 / tuic)", () => {
    expect(gostConnectorSupportsUdp("relay")).toBe(true);
    expect(gostConnectorSupportsUdp("http")).toBe(false);
    expect(gostDialerCapability("mwss").usesTls).toBe(true);
    expect(gostDialerCapability("quic").udpNative).toBe(true);

    const tcpOnly = validateGostTunnelGraph({
      mode: "port_relay",
      entryServerId: "srv-hk",
      listenPort: 8443,
      network: "tcp",
      exposeInSubscription: true,
      targetNode: {
        id: "node-hy2",
        serverId: "srv-jp",
        listenPort: 443,
        protocol: "hysteria2",
      },
      hops: [
        {
          hopIndex: 1,
          endpoints: [
            {
              id: "ep-1",
              serverId: "srv-jp",
              listenPort: 9443,
              connectorType: "relay",
            },
          ],
        },
      ],
    });
    expect(tcpOnly).toEqual({
      ok: false,
      reason: "udp_target_requires_udp_network",
    });

    const httpConnector = validateGostTunnelGraph({
      mode: "port_relay",
      entryServerId: "srv-hk",
      listenPort: 8443,
      network: "both",
      exposeInSubscription: true,
      targetNode: {
        id: "node-tuic",
        serverId: "srv-jp",
        listenPort: 443,
        protocol: "tuic",
      },
      hops: [
        {
          hopIndex: 1,
          endpoints: [
            {
              id: "ep-1",
              serverId: "srv-jp",
              listenPort: 9443,
              connectorType: "http",
            },
          ],
        },
      ],
    });
    expect(httpConnector).toEqual({
      ok: false,
      reason: "udp_target_requires_udp_connector",
    });

    const valid = validateGostTunnelGraph({
      mode: "port_relay",
      entryServerId: "srv-hk",
      listenPort: 8443,
      network: "both",
      exposeInSubscription: true,
      targetNode: {
        id: "node-hy2",
        serverId: "srv-jp",
        listenPort: 443,
        protocol: "hysteria2",
      },
      hops: [
        {
          hopIndex: 1,
          endpoints: [
            {
              id: "ep-1",
              serverId: "srv-jp",
              listenPort: 9443,
              connectorType: "relay",
            },
          ],
        },
      ],
    });
    expect(valid).toEqual({ ok: true });
  });
});
