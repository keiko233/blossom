import type { AgentWsV2TunnelRequestPayload } from "@blossom/contracts/agent-tunnel";
import { describe, expect, it, vi } from "vitest";

import {
  AgentTunnelBroker,
  type TunnelPeer,
  TunnelReceiveWindow,
  TunnelSendCredit,
} from "./agent-tunnel-broker";
import {
  handleAgentTunnelWsRequest,
  offersTunnelSubprotocol,
} from "./agent-tunnel-route";

function fakePeer() {
  const sent: (string | Uint8Array)[] = [];
  const closes: { code?: number; reason?: string }[] = [];
  const peer: TunnelPeer = {
    send: (data) => sent.push(data),
    close: (code, reason) => closes.push({ code, reason }),
  };
  return { peer, sent, closes };
}

async function openTunnel(options: { window?: number } = {}) {
  let request!: AgentWsV2TunnelRequestPayload;
  const broker = new AgentTunnelBroker(async (_serverId, payload) => {
    request = payload;
    return true;
  });
  const opening = broker.open({
    jumpServerId: "jump-1",
    targetHost: "10.0.0.5",
    targetPort: 22,
  });
  await Promise.resolve();
  const claim = broker.claim({
    serverId: "jump-1",
    tunnelId: request.tunnelId,
    token: request.tunnelToken,
  });
  if (!claim) throw new Error("claim failed");
  const { peer, sent, closes } = fakePeer();
  const handler = claim.attach(peer);
  handler.onText(
    JSON.stringify({
      type: "tunnel.ready",
      tunnelId: request.tunnelId,
      window: options.window ?? 262_144,
      maxFrameBytes: 32_768,
    }),
  );
  const channel = await opening;
  return { broker, request, handler, channel, sent, closes };
}

describe("flow control primitives", () => {
  it("never lets the sender exceed credit", async () => {
    const credit = new TunnelSendCredit();
    credit.grant(10);
    const signal = { closed: false };
    expect(await credit.take(25, signal)).toBe(10);
    let granted = 0;
    const waiting = credit.take(5, signal).then((value) => (granted = value));
    await Promise.resolve();
    expect(granted).toBe(0);
    credit.grant(3);
    await waiting;
    expect(granted).toBe(3);
  });

  it("detects window violations and grants credit at the threshold", () => {
    const window = new TunnelReceiveWindow(100_000);
    expect(window.receive(70_000)).toBe(true);
    expect(window.receive(40_000)).toBe(false);
    expect(window.consume(60_000)).toBe(0);
    expect(window.consume(10_000)).toBe(70_000);
    expect(window.receive(40_000)).toBe(true);
  });
});

describe("AgentTunnelBroker", () => {
  it("sends a tunnel.request the Rust codec accepts and resolves on tunnel.ready", async () => {
    const { request, channel } = await openTunnel();
    expect(request.tunnelId).toMatch(/^tun_[0-9a-f-]{36}$/);
    expect(request.tunnelToken.length).toBeGreaterThanOrEqual(16);
    expect(request).toMatchObject({ targetHost: "10.0.0.5", targetPort: 22 });
    expect(channel.readable).toBeInstanceOf(ReadableStream);
  });

  it("claims are single-use and bound to the jump server", async () => {
    let request!: AgentWsV2TunnelRequestPayload;
    const broker = new AgentTunnelBroker(
      async (_serverId, payload) => {
        request = payload;
        return true;
      },
      { connectTimeoutMs: 50 },
    );
    const opening = broker.open({
      jumpServerId: "jump-1",
      targetHost: "h",
      targetPort: 22,
    });
    await Promise.resolve();
    expect(
      broker.claim({
        serverId: "other",
        tunnelId: request.tunnelId,
        token: request.tunnelToken,
      }),
    ).toBeNull();
    // The failed claim consumed the entry; the right agent cannot reuse it.
    expect(
      broker.claim({
        serverId: "jump-1",
        tunnelId: request.tunnelId,
        token: request.tunnelToken,
      }),
    ).toBeNull();
    await expect(opening).rejects.toMatchObject({ code: "unavailable" });
  });

  it("times out when no agent connects and fails fast when the agent is offline", async () => {
    const slow = new AgentTunnelBroker(async () => true, {
      connectTimeoutMs: 10,
    });
    await expect(
      slow.open({ jumpServerId: "j", targetHost: "h", targetPort: 22 }),
    ).rejects.toMatchObject({
      code: "timeout",
    });
    expect(slow.pendingCount()).toBe(0);
    const offline = new AgentTunnelBroker(async () => false);
    await expect(
      offline.open({ jumpServerId: "j", targetHost: "h", targetPort: 22 }),
    ).rejects.toMatchObject({
      code: "unavailable",
    });
  });

  it("relays bytes within credit and returns credit only for pulled bytes", async () => {
    const { handler, channel, sent } = await openTunnel({ window: 100_000 });
    const writer = channel.writable.getWriter();
    await writer.write(new Uint8Array(100_000));
    // 32 KiB frames plus the remainder, all within the 100 000-byte credit.
    expect(
      sent.map((frame) => (typeof frame === "string" ? frame : frame.length)),
    ).toEqual([32_768, 32_768, 32_768, 1_696]);
    let wrote = false;
    const blocked = writer.write(new Uint8Array(10)).then(() => (wrote = true));
    await Promise.resolve();
    expect(wrote).toBe(false);
    handler.onText('{"type":"tunnel.credit","bytes":10}');
    await blocked;
    expect(wrote).toBe(true);

    for (let index = 0; index < 3; index += 1)
      handler.onBinary(new Uint8Array(30_000));
    expect(sent.filter((frame) => typeof frame === "string")).toEqual([]);
    const reader = channel.readable.getReader();
    await reader.read();
    await reader.read();
    await reader.read();
    expect(sent.filter((frame) => typeof frame === "string")).toEqual([
      '{"type":"tunnel.credit","bytes":90000}',
    ]);
  });

  it("closes on flow-control violations and oversized frames", async () => {
    const violating = await openTunnel({ window: 1000 });
    violating.handler.onBinary(new Uint8Array(1001));
    expect(violating.closes).toEqual([
      { code: 1008, reason: "flow_control_violation" },
    ]);
    const oversized = await openTunnel();
    oversized.handler.onBinary(new Uint8Array(32_769));
    expect(oversized.closes).toEqual([
      { code: 1009, reason: "frame_too_large" },
    ]);
  });

  it("surfaces tunnel.error codes", async () => {
    let request!: AgentWsV2TunnelRequestPayload;
    const broker = new AgentTunnelBroker(async (_serverId, payload) => {
      request = payload;
      return true;
    });
    const opening = broker.open({
      jumpServerId: "jump-1",
      targetHost: "h",
      targetPort: 22,
    });
    await Promise.resolve();
    const claim = broker.claim({
      serverId: "jump-1",
      tunnelId: request.tunnelId,
      token: request.tunnelToken,
    })!;
    const { peer } = fakePeer();
    claim.attach(peer).onText(
      JSON.stringify({
        type: "tunnel.error",
        tunnelId: request.tunnelId,
        code: "banner_mismatch",
      }),
    );
    await expect(opening).rejects.toMatchObject({ code: "banner_mismatch" });
  });
});

describe("/api/agent/tunnel/ws", () => {
  const server = { id: "jump-1" } as never;
  const authenticated = async () =>
    ({ server, credential: { kind: "static", tokenHash: "x" } }) as never;

  function upgrade(headers: Record<string, string>) {
    return new Request("https://blossom.example.com/api/agent/tunnel/ws", {
      headers: {
        upgrade: "websocket",
        "sec-websocket-protocol": "blossom-tunnel.v1",
        authorization: "Bearer agent-token",
        "x-blossom-tunnel-id": "tun_1",
        "x-blossom-tunnel-token": "tt_0123456789abcdef",
        ...headers,
      },
    });
  }

  it("authenticates the agent, claims by its own server id and accepts", async () => {
    const claim = vi.fn(() => ({ attach: vi.fn() }));
    const accept = vi.fn(async () => new Response(null, { status: 426 }));
    const response = await handleAgentTunnelWsRequest(upgrade({}), {
      authenticate: authenticated,
      claim,
      accept,
    });
    expect(response.status).toBe(426);
    expect(claim).toHaveBeenCalledWith({
      serverId: "jump-1",
      tunnelId: "tun_1",
      token: "tt_0123456789abcdef",
    });
    expect(accept).toHaveBeenCalled();
  });

  it("rejects missing subprotocol, bad headers, bad bearer and unknown tunnels", async () => {
    const accept = vi.fn();
    const cases: [
      Record<string, string>,
      Partial<Parameters<typeof handleAgentTunnelWsRequest>[1]>,
      number,
    ][] = [
      [{ "sec-websocket-protocol": "blossom-agent.v2" }, {}, 400],
      [{ "x-blossom-tunnel-token": "short" }, {}, 400],
      [{ "x-blossom-tunnel-id": "bad id" }, {}, 400],
      [{}, { authenticate: async () => null }, 401],
      [{}, { claim: () => null }, 404],
    ];
    for (const [headers, overrides, status] of cases) {
      const response = await handleAgentTunnelWsRequest(upgrade(headers), {
        authenticate: authenticated,
        claim: () => ({ attach: vi.fn() }) as never,
        accept,
        ...overrides,
      });
      expect(response.status, JSON.stringify(headers)).toBe(status);
    }
    expect(accept).not.toHaveBeenCalled();
  });

  it("parses the offered subprotocol list", () => {
    expect(offersTunnelSubprotocol("foo, blossom-tunnel.v1")).toBe(true);
    expect(offersTunnelSubprotocol(null)).toBe(false);
  });
});
