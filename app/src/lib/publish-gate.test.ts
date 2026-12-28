import { describe, expect, it } from "vitest";

import type { Node } from "@/db/proxy-schema";
import type { ResolvedNode } from "@/query/subscription-access";

import {
  applyGostTunnelOverlay,
  applyPortForwardOverlay,
  type GostTunnelRelayInput,
  type PortForwardRelayInput,
} from "./port-forward-relay";
import {
  applyPublishGate,
  type GateInput,
  type NodeChangePrevRow,
  type PendingConfigChange,
  type ServerChangePrevRow,
} from "./publish-gate";

const NOW = new Date("2026-08-09T00:00:00Z");
const FUTURE = new Date("2026-09-01T00:00:00Z");
const PAST = new Date("2026-08-01T00:00:00Z");

function makeNode(id: string, serverId: string, listenPort = 443): Node {
  return {
    id,
    name: `Node ${id}`,
    remark: null,
    tags: [],
    enabled: true,
    serverId,
    address: null,
    listenPort,
    protocol: "vless",
    certificateId: null,
    tlsServerName: null,
    settings: {},
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as Node;
}

function makeResolved(node: Node): ResolvedNode {
  return {
    node,
    server: {
      id: node.serverId,
      name: `Server ${node.serverId}`,
      address: "example.com",
    },
    address: "example.com",
    certificateKind: null,
  };
}

function makeSubscription(overrides: Partial<GateInput["subscription"]> = {}) {
  return {
    id: "sub-1",
    userId: "user-1",
    planId: "plan-1",
    status: "active" as const,
    expiresAt: FUTURE,
    credentialUuid: "uuid-new",
    credentialPassword: "password-new",
    ...overrides,
  };
}

function makeInput(overrides: Partial<GateInput> = {}): GateInput {
  return {
    now: NOW,
    subscription: makeSubscription(),
    user: { banned: null, banExpires: null },
    nodes: [],
    pending: [],
    planGroupIds: new Map([["plan-1", ["group-1"]]]),
    groupNodeIds: new Map(),
    ...overrides,
  };
}

function pending(
  change: Partial<PendingConfigChange> &
    Pick<PendingConfigChange, "kind" | "subjectId" | "serverId">,
): PendingConfigChange {
  return { prevRow: null, revisionSeq: 1, ...change };
}

describe("applyPublishGate", () => {
  it("passes everything through when nothing is pending", () => {
    const node = makeResolved(makeNode("n1", "srv-a"));
    const result = applyPublishGate(makeInput({ nodes: [node] }));
    expect(result.eligible).toBe(true);
    expect(result.nodes).toEqual([node]);
    expect(result.credentialsByNodeId.size).toBe(0);
  });

  it("replays the previous node snapshot while a node update is unapplied", () => {
    const before = makeNode("n1", "srv-a", 8000);
    const after = makeNode("n1", "srv-a", 8001);
    const prevRow: NodeChangePrevRow = {
      node: before,
      server: { id: "srv-a", name: "Server srv-a", address: "example.com" },
      certificateKind: null,
    };
    const result = applyPublishGate(
      makeInput({
        nodes: [makeResolved(after)],
        pending: [
          pending({
            kind: "node",
            subjectId: "n1",
            serverId: "srv-a",
            prevRow,
          }),
        ],
      }),
    );
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]!.node.listenPort).toBe(8000);
  });

  it("replays to the oldest unapplied snapshot when several changes queue up", () => {
    const oldest = makeNode("n1", "srv-a", 8000);
    const middle = makeNode("n1", "srv-a", 8001);
    const current = makeNode("n1", "srv-a", 8002);
    const snapshotOf = (node: Node): NodeChangePrevRow => ({
      node,
      server: { id: "srv-a", name: "Server srv-a", address: "example.com" },
      certificateKind: null,
    });
    const result = applyPublishGate(
      makeInput({
        nodes: [makeResolved(current)],
        pending: [
          pending({
            kind: "node",
            subjectId: "n1",
            serverId: "srv-a",
            revisionSeq: 3,
            prevRow: snapshotOf(middle),
          }),
          pending({
            kind: "node",
            subjectId: "n1",
            serverId: "srv-a",
            revisionSeq: 2,
            prevRow: snapshotOf(oldest),
          }),
        ],
      }),
    );
    expect(result.nodes[0]!.node.listenPort).toBe(8000);
  });

  it("does not replay a node whose change is pending on a different server", () => {
    const node = makeResolved(makeNode("n1", "srv-b", 8001));
    const result = applyPublishGate(
      makeInput({
        nodes: [node],
        pending: [
          pending({
            kind: "node",
            subjectId: "n1",
            serverId: "srv-a",
            prevRow: {
              node: makeNode("n1", "srv-b", 8000),
              server: {
                id: "srv-b",
                name: "Server srv-b",
                address: "example.com",
              },
              certificateKind: null,
            } satisfies NodeChangePrevRow,
          }),
        ],
      }),
    );
    expect(result.nodes[0]!.node.listenPort).toBe(8001);
  });

  it("withholds a newly created node until the agent applies it", () => {
    const result = applyPublishGate(
      makeInput({
        nodes: [makeResolved(makeNode("n1", "srv-a"))],
        pending: [
          pending({ kind: "node", subjectId: "n1", serverId: "srv-a" }),
        ],
      }),
    );
    expect(result.nodes).toHaveLength(0);
  });

  it("withholds a node whose enable transition is still unapplied", () => {
    const before = { ...makeNode("n1", "srv-a"), enabled: false };
    const prevRow: NodeChangePrevRow = {
      node: before,
      server: { id: "srv-a", name: "Server srv-a", address: "example.com" },
      certificateKind: null,
    };
    const result = applyPublishGate(
      makeInput({
        nodes: [makeResolved(makeNode("n1", "srv-a"))],
        pending: [
          pending({
            kind: "node",
            subjectId: "n1",
            serverId: "srv-a",
            prevRow,
          }),
        ],
      }),
    );
    expect(result.nodes).toHaveLength(0);
  });

  it("falls back to previous credentials per unapplied server", () => {
    const nodeA = makeResolved(makeNode("n1", "srv-a"));
    const nodeB = makeResolved(makeNode("n2", "srv-b"));
    const result = applyPublishGate(
      makeInput({
        nodes: [nodeA, nodeB],
        pending: [
          pending({
            kind: "credential",
            subjectId: "sub-1",
            serverId: "srv-a",
            prevRow: {
              credentialUuid: "uuid-old",
              credentialPassword: "password-old",
            },
          }),
        ],
      }),
    );
    expect(result.credentialsByNodeId.get("n1")).toEqual({
      uuid: "uuid-old",
      password: "password-old",
    });
    expect(result.credentialsByNodeId.has("n2")).toBe(false);
  });

  it("withholds nodes on servers where the subscription creation is unapplied", () => {
    const nodeA = makeResolved(makeNode("n1", "srv-a"));
    const nodeB = makeResolved(makeNode("n2", "srv-b"));
    const result = applyPublishGate(
      makeInput({
        nodes: [nodeA, nodeB],
        pending: [
          // prevRow null: the subscription (and its credentials) did not exist
          // in the applied state of srv-a.
          pending({
            kind: "credential",
            subjectId: "sub-1",
            serverId: "srv-a",
          }),
        ],
      }),
    );
    expect(result.nodes.map((resolved) => resolved.node.id)).toEqual(["n2"]);
  });

  it("withholds nodes newly granted via a group membership change", () => {
    const kept = makeResolved(makeNode("n1", "srv-a"));
    const added = makeResolved(makeNode("n2", "srv-a"));
    const result = applyPublishGate(
      makeInput({
        nodes: [kept, added],
        groupNodeIds: new Map([["group-1", ["n1", "n2"]]]),
        pending: [
          pending({
            kind: "authorization",
            subjectId: "group-1",
            serverId: "srv-a",
            prevRow: { nodeIds: ["n1"] },
          }),
        ],
      }),
    );
    expect(result.nodes.map((resolved) => resolved.node.id)).toEqual(["n1"]);
  });

  it("replays visibility against the previous plan after a plan switch", () => {
    const node = makeResolved(makeNode("n1", "srv-a"));
    const result = applyPublishGate(
      makeInput({
        nodes: [node],
        // Current plan-2 sees the node; previous plan-1 did not.
        subscription: makeSubscription({ planId: "plan-2" }),
        planGroupIds: new Map([
          ["plan-1", ["group-old"]],
          ["plan-2", ["group-1"]],
        ]),
        groupNodeIds: new Map([
          ["group-1", ["n1"]],
          ["group-old", []],
        ]),
        pending: [
          pending({
            kind: "authorization",
            subjectId: "sub-1",
            serverId: "srv-a",
            prevRow: {
              planId: "plan-1",
              status: "active",
              expiresAt: FUTURE.toISOString(),
            },
          }),
        ],
      }),
    );
    expect(result.nodes).toHaveLength(0);
  });

  it("marks a re-activated subscription ineligible until agents apply", () => {
    const node = makeResolved(makeNode("n1", "srv-a"));
    const result = applyPublishGate(
      makeInput({
        nodes: [node],
        pending: [
          pending({
            kind: "authorization",
            subjectId: "sub-1",
            serverId: "srv-a",
            prevRow: {
              planId: "plan-1",
              status: "cancelled",
              expiresAt: FUTURE.toISOString(),
            },
          }),
        ],
      }),
    );
    expect(result.eligible).toBe(false);
  });

  it("marks an expired-then-extended subscription ineligible until applied", () => {
    const node = makeResolved(makeNode("n1", "srv-a"));
    const result = applyPublishGate(
      makeInput({
        nodes: [node],
        pending: [
          pending({
            kind: "authorization",
            subjectId: "sub-1",
            serverId: "srv-a",
            prevRow: {
              planId: "plan-1",
              status: "active",
              expiresAt: PAST.toISOString(),
            },
          }),
        ],
      }),
    );
    expect(result.eligible).toBe(false);
  });

  it("marks an unbanned user ineligible until agents apply the unban", () => {
    const node = makeResolved(makeNode("n1", "srv-a"));
    const result = applyPublishGate(
      makeInput({
        nodes: [node],
        pending: [
          pending({
            kind: "authorization",
            subjectId: "user-1",
            serverId: "srv-a",
            prevRow: { banned: true, banExpires: null },
          }),
        ],
      }),
    );
    expect(result.eligible).toBe(false);
  });

  it("does not gate a ban (the safe direction)", () => {
    const node = makeResolved(makeNode("n1", "srv-a"));
    const result = applyPublishGate(
      makeInput({
        nodes: [node],
        user: { banned: true, banExpires: null },
        pending: [
          pending({
            kind: "authorization",
            subjectId: "user-1",
            serverId: "srv-a",
            prevRow: { banned: null, banExpires: null },
          }),
        ],
      }),
    );
    // The route's own eligibility check already refuses banned users; the
    // gate must not resurrect access here.
    expect(result.eligible).toBe(true);
  });

  it("hides nodes on a server whose enable transition is unapplied", () => {
    const node = makeResolved(makeNode("n1", "srv-a"));
    const result = applyPublishGate(
      makeInput({
        nodes: [node],
        pending: [
          pending({
            kind: "server",
            subjectId: "srv-a",
            serverId: "srv-a",
            prevRow: { enabled: false },
          }),
        ],
      }),
    );
    expect(result.nodes).toHaveLength(0);
  });

  describe("traffic suspension transitions", () => {
    const resumePrevRow = {
      enabled: false,
      trafficTransition: "resumed",
      trafficTransitionAt: "2026-12-05T12:00:00.000Z",
      trafficTransitionReason: "quota_exhausted",
    } satisfies ServerChangePrevRow;

    it("withholds a resumed server's nodes until the agent applies it", () => {
      const node = makeResolved(makeNode("n1", "srv-a"));
      const result = applyPublishGate(
        makeInput({
          nodes: [node],
          pending: [
            pending({
              kind: "server",
              subjectId: "srv-a",
              serverId: "srv-a",
              prevRow: resumePrevRow,
            }),
          ],
        }),
      );
      expect(result.nodes).toHaveLength(0);
    });

    it("treats manual and quota resumes identically", () => {
      const node = makeResolved(makeNode("n1", "srv-a"));
      const manual = applyPublishGate(
        makeInput({
          nodes: [node],
          pending: [
            pending({
              kind: "server",
              subjectId: "srv-a",
              serverId: "srv-a",
              prevRow: {
                ...resumePrevRow,
                trafficTransitionReason: "manual",
              } satisfies ServerChangePrevRow,
            }),
          ],
        }),
      );
      const quota = applyPublishGate(
        makeInput({
          nodes: [node],
          pending: [
            pending({
              kind: "server",
              subjectId: "srv-a",
              serverId: "srv-a",
              prevRow: resumePrevRow,
            }),
          ],
        }),
      );
      expect(manual.nodes).toEqual(quota.nodes);
      expect(manual.nodes).toHaveLength(0);
    });

    it("does not withhold unrelated nodes for a suspend record", () => {
      // A suspend is a removal: the serving queries already drop the suspended
      // server's nodes, while this record only bumps the revision seq.
      const unrelated = makeResolved(makeNode("n2", "srv-b"));
      const result = applyPublishGate(
        makeInput({
          nodes: [unrelated],
          pending: [
            pending({
              kind: "server",
              subjectId: "srv-a",
              serverId: "srv-a",
              prevRow: {
                enabled: true,
                trafficTransition: "suspended",
                trafficTransitionAt: "2026-12-05T12:00:00.000Z",
                trafficTransitionReason: "quota_exhausted",
              } satisfies ServerChangePrevRow,
            }),
          ],
        }),
      );
      expect(result.nodes).toEqual([unrelated]);
    });
  });

  it("ignores certificate changes (no client-facing difference)", () => {
    const node = makeResolved(makeNode("n1", "srv-a"));
    const result = applyPublishGate(
      makeInput({
        nodes: [node],
        pending: [
          pending({
            kind: "certificate",
            subjectId: "cert-1",
            serverId: "srv-a",
            prevRow: { desiredGeneration: 1 },
          }),
        ],
      }),
    );
    expect(result.nodes).toEqual([node]);
  });

  describe("L4 port forward relays", () => {
    const forward: PortForwardRelayInput = {
      id: "forward-1",
      runtimeTag: "relay-in-forward-1",
      name: "Relay A",
      listenPort: 8443,
      targetNodeId: "n1",
      enabled: true,
    };
    const transit = {
      id: "srv-transit",
      name: "Transit srv-transit",
      address: "transit.example",
      enabled: true,
    };

    function makeRelay(
      options: {
        transitEnabled?: boolean;
        exitEnabled?: boolean;
      } = {},
    ): ResolvedNode {
      const exit = makeResolved(makeNode("n1", "srv-exit"));
      return applyPortForwardOverlay(
        options.exitEnabled === false
          ? { ...exit, server: { ...exit.server, enabled: false } }
          : exit,
        forward,
        {
          ...transit,
          enabled: options.transitEnabled ?? true,
        },
      );
    }

    it("emits the transit endpoint when neither half is pending", () => {
      const relay = makeRelay();
      const result = applyPublishGate(makeInput({ nodes: [relay] }));
      expect(result.nodes).toHaveLength(1);
      expect(result.nodes[0]!.address).toBe("transit.example");
      expect(result.nodes[0]!.portOverride).toBe(8443);
      expect(result.nodes[0]!.nameOverride).toBe("Relay A");
    });

    it("withholds the relay until the transit port forward is applied", () => {
      const relay = makeRelay();
      const result = applyPublishGate(
        makeInput({
          nodes: [relay],
          pending: [
            pending({
              kind: "port_forward",
              subjectId: "forward-1",
              serverId: "srv-transit",
            }),
          ],
        }),
      );
      expect(result.nodes).toHaveLength(0);
    });

    it("withholds a resumed exit's relay until both linked changes apply", () => {
      const relay = makeRelay();
      const prevRow = {
        enabled: false,
        trafficTransition: "resumed",
        trafficTransitionAt: "2026-12-05T12:00:00.000Z",
        trafficTransitionReason: "quota_exhausted",
      } satisfies ServerChangePrevRow;
      const gated = applyPublishGate(
        makeInput({
          nodes: [relay],
          pending: [
            pending({
              kind: "server",
              subjectId: "srv-exit",
              serverId: "srv-exit",
              prevRow,
            }),
            pending({
              kind: "server",
              subjectId: "srv-exit",
              serverId: "srv-transit",
              prevRow,
            }),
          ],
        }),
      );
      expect(gated.nodes).toHaveLength(0);

      const applied = applyPublishGate(makeInput({ nodes: [relay] }));
      expect(applied.nodes).toHaveLength(1);
    });

    it("hides a suspended exit's relay immediately", () => {
      // The exit node disappears from the serving query on suspension; the
      // gate must not resurrect a relay if the transit side is still there.
      const relay = makeRelay();
      const result = applyPublishGate(
        makeInput({
          nodes: [relay],
          pending: [
            pending({
              kind: "server",
              subjectId: "srv-exit",
              serverId: "srv-exit",
              prevRow: {
                enabled: true,
                trafficTransition: "suspended",
                trafficTransitionAt: "2026-12-05T12:00:00.000Z",
                trafficTransitionReason: "quota_exhausted",
              } satisfies ServerChangePrevRow,
            }),
          ],
        }),
      );
      expect(result.nodes).toHaveLength(0);
    });

    it("withholds the relay until the exit node is applied", () => {
      const relay = makeRelay();
      const result = applyPublishGate(
        makeInput({
          nodes: [relay],
          pending: [
            pending({
              kind: "node",
              subjectId: "n1",
              serverId: "srv-exit",
              prevRow: {
                node: makeNode("n1", "srv-exit"),
                server: {
                  id: "srv-exit",
                  name: "Server srv-exit",
                  address: "exit.example",
                },
                certificateKind: null,
              } satisfies NodeChangePrevRow,
            }),
          ],
        }),
      );
      expect(result.nodes).toHaveLength(0);
    });

    it("hides the relay immediately when the transit server is disabled", () => {
      const relay = makeRelay({ transitEnabled: false });
      const result = applyPublishGate(makeInput({ nodes: [relay] }));
      expect(result.nodes).toHaveLength(0);
    });

    it("hides the relay immediately when the exit server is disabled", () => {
      const relay = makeRelay({ exitEnabled: false });
      const result = applyPublishGate(makeInput({ nodes: [relay] }));
      expect(result.nodes).toHaveLength(0);
    });
  });

  describe("GOST v3 tunnel relays", () => {
    const tunnel: GostTunnelRelayInput = {
      id: "tun-1",
      name: "HK -> JP GOST",
      subscriptionName: "HK GOST Express",
      listenPort: 18443,
      targetNodeId: "n1",
      enabled: true,
      exposeInSubscription: true,
    };
    const entryServer = {
      id: "srv-entry",
      name: "Entry srv-entry",
      address: "entry.example",
      enabled: true,
    };

    function makeGostRelay(
      options: {
        entryEnabled?: boolean;
        exitEnabled?: boolean;
        allHopsEnabled?: boolean;
        workloadsConverged?: boolean;
      } = {},
    ): ResolvedNode {
      const exit = makeResolved(makeNode("n1", "srv-exit"));
      return applyGostTunnelOverlay(
        options.exitEnabled === false
          ? { ...exit, server: { ...exit.server, enabled: false } }
          : exit,
        tunnel,
        {
          ...entryServer,
          enabled: options.entryEnabled ?? true,
        },
        {
          allHopsEnabled: options.allHopsEnabled ?? true,
          workloadsConverged: options.workloadsConverged ?? true,
          participatingServerIds: ["srv-exit", "srv-entry"],
        },
      );
    }

    it("emits the projected GOST endpoint when all workloads are converged and exit is applied", () => {
      const relay = makeGostRelay();
      const result = applyPublishGate(makeInput({ nodes: [relay] }));
      expect(result.nodes).toHaveLength(1);
      expect(result.nodes[0]!.address).toBe("entry.example");
      expect(result.nodes[0]!.portOverride).toBe(18443);
      expect(result.nodes[0]!.nameOverride).toBe("HK GOST Express");
    });

    it("withholds the projected GOST endpoint when GOST workloads are not converged", () => {
      const relay = makeGostRelay({ workloadsConverged: false });
      const result = applyPublishGate(makeInput({ nodes: [relay] }));
      expect(result.nodes).toHaveLength(0);
    });

    it("withholds the projected GOST endpoint when any hop or entry server is disabled", () => {
      expect(
        applyPublishGate(
          makeInput({ nodes: [makeGostRelay({ entryEnabled: false })] }),
        ).nodes,
      ).toHaveLength(0);
      expect(
        applyPublishGate(
          makeInput({ nodes: [makeGostRelay({ allHopsEnabled: false })] }),
        ).nodes,
      ).toHaveLength(0);
      expect(
        applyPublishGate(
          makeInput({ nodes: [makeGostRelay({ exitEnabled: false })] }),
        ).nodes,
      ).toHaveLength(0);
    });

    it("withholds the projected GOST endpoint while the exit sing-box node has pending changes", () => {
      const relay = makeGostRelay();
      const result = applyPublishGate(
        makeInput({
          nodes: [relay],
          pending: [
            pending({
              kind: "node",
              subjectId: "n1",
              serverId: "srv-exit",
              prevRow: {
                node: makeNode("n1", "srv-exit"),
                server: {
                  id: "srv-exit",
                  name: "Server srv-exit",
                  address: "exit.example",
                },
                certificateKind: null,
              } satisfies NodeChangePrevRow,
            }),
          ],
        }),
      );
      expect(result.nodes).toHaveLength(0);
    });
  });
});
