import { describe, expect, it } from "vitest";

import { saveGostTunnelSchema } from "./gost";

describe("gost contracts", () => {
  it("validates a multi-hop GOST tunnel fronting a Blossom sing-box exit node", () => {
    const parsed = saveGostTunnelSchema.safeParse({
      name: "HK -> JP MWSS Relay",
      entryServerId: "srv-hk",
      listenPort: 14443,
      network: "both",
      targetNodeId: "node-jp-vless",
      exposeInSubscription: true,
      hops: [
        {
          name: "JP Edge Relay",
          selectorStrategy: "round",
          endpoints: [
            {
              name: "jp-relay-1",
              serverId: "srv-jp",
              dialAddress: "jp.example.com",
              dialPort: 24443,
              listenPort: 24443,
              connectorType: "relay",
              dialerType: "mwss",
              transportOptions: {
                path: "/ws-tunnel",
                keepAlive: true,
              },
            },
          ],
        },
      ],
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects subscription projection without a target sing-box node or ambiguous targets", () => {
    const exposeExternal = saveGostTunnelSchema.safeParse({
      name: "External Relay",
      entryServerId: "srv-hk",
      listenPort: 14443,
      targetAddress: "198.51.100.10",
      targetPort: 443,
      exposeInSubscription: true,
    });
    expect(exposeExternal.success).toBe(false);

    const bothTargets = saveGostTunnelSchema.safeParse({
      name: "Ambiguous",
      entryServerId: "srv-hk",
      listenPort: 14443,
      targetNodeId: "node-1",
      targetAddress: "198.51.100.10",
      targetPort: 443,
    });
    expect(bothTargets.success).toBe(false);
  });
});
