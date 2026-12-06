import type { ManagedStageIntent } from "@blossom/contracts/agent-config-v3";
import { managedStageIntentSchema } from "@blossom/contracts/agent-config-v3";
import { describe, expect, it } from "vitest";

import {
  isServerTrafficSuspended,
  stripSubscriberIntent,
} from "./server-traffic-serving";

function managedIntent(): ManagedStageIntent {
  return managedStageIntentSchema.parse({
    schemaVersion: 1,
    configVersionId: "mcv-1",
    serverId: "srv-1",
    version: 1,
    topologyGeneration: 1,
    subscriberInbounds: [
      {
        nodeId: "n1",
        inboundTag: "node-n1",
        protocol: "vless",
        listenPort: 443,
        tlsServerName: "edge.example.com",
        certificateId: null,
        settingsDigest: `sha256:${"1".repeat(64)}`,
      },
    ],
    peerInbounds: [
      {
        inboundId: "pin1",
        runtimeTag: "peer-in-pin1",
        protocol: "vless",
        listenAddress: "::",
        listenPort: 9443,
        advertisedAddress: "198.51.100.10",
        advertisedPort: 9443,
        tlsServerName: "peer.example.com",
        certificateId: null,
        certificateGeneration: null,
        certificateFingerprintSha256: null,
        admissions: [
          {
            linkId: "link-1",
            sourceServerId: "srv-2",
            credentialGeneration: 1,
          },
        ],
      },
    ],
    portForwards: [
      {
        forwardId: "pf1",
        runtimeTag: "relay-in-pf1",
        listenAddress: "::",
        listenPort: 7000,
        network: "both",
        overrideAddress: "203.0.113.10",
        overridePort: 443,
        outboundTag: null,
      },
    ],
    outbounds: [
      {
        outboundId: "pout1",
        runtimeTag: "peer-out-pout1",
        kind: "peer_link",
        dialOptions: {},
        linkId: "link-1",
        destinationServerId: "srv-2",
        destinationInboundId: "pin-remote",
        protocol: "trojan",
        serverAddress: "203.0.113.20",
        serverPort: 9443,
        tlsServerName: "peer.example.com",
        credentialGeneration: 1,
        trustMode: "none",
        trustedCertificates: [],
      },
    ],
    routingPolicy: {
      finalOutboundTag: "direct",
      rules: [
        {
          ruleId: "rule-1",
          inboundTags: ["node-n1", "relay-in-pf1"],
          action: "route",
          outboundTag: "peer-out-pout1",
        },
      ],
    },
    ruleSets: [],
    stageExpectations: {
      requiredRuntimeTags: [
        "node-n1",
        "relay-in-pf1",
        "peer-in-pin1",
        "peer-out-pout1",
      ],
      removedRuntimeTags: [],
    },
  });
}

describe("stripSubscriberIntent", () => {
  it("removes subscriber inbounds and port forwards but keeps peer plumbing", () => {
    const intent = managedIntent();
    const stripped = stripSubscriberIntent(intent);

    expect(stripped.subscriberInbounds).toEqual([]);
    expect(stripped.portForwards).toEqual([]);
    expect(stripped.peerInbounds).toEqual(intent.peerInbounds);
    expect(stripped.outbounds).toEqual(intent.outbounds);
    expect(stripped.routingPolicy).toEqual(intent.routingPolicy);
  });

  it("drops required runtime tags only for the stripped listeners", () => {
    const intent = managedIntent();
    const stripped = stripSubscriberIntent(intent);

    expect(stripped.stageExpectations.requiredRuntimeTags).toEqual([
      "peer-in-pin1",
      "peer-out-pout1",
    ]);
    expect(stripped.stageExpectations.removedRuntimeTags).toEqual(
      intent.stageExpectations.removedRuntimeTags,
    );
  });
});

describe("isServerTrafficSuspended", () => {
  function databaseWith(rows: { suspendedAt: Date | null }[]) {
    return {
      select: () => ({
        from: () => ({
          where: async () => rows,
        }),
      }),
    } as unknown as Parameters<typeof isServerTrafficSuspended>[1];
  }

  it("treats a missing quota row as not suspended", async () => {
    await expect(
      isServerTrafficSuspended("srv-1", databaseWith([])),
    ).resolves.toBe(false);
  });

  it("treats a null suspended_at as not suspended", async () => {
    await expect(
      isServerTrafficSuspended("srv-1", databaseWith([{ suspendedAt: null }])),
    ).resolves.toBe(false);
  });

  it("treats any non-null suspended_at as suspended", async () => {
    await expect(
      isServerTrafficSuspended(
        "srv-1",
        databaseWith([{ suspendedAt: new Date("2026-12-01T00:00:00Z") }]),
      ),
    ).resolves.toBe(true);
  });
});
