import { describe, expect, it } from "vitest";

import {
  AGENT_SSH_TUNNEL_CAPABILITY,
  AGENT_TUNNEL_CREDIT_GRANT_THRESHOLD,
  AGENT_TUNNEL_ERROR_CODES,
  AGENT_TUNNEL_ID_HEADER,
  AGENT_TUNNEL_MAX_FRAME_BYTES,
  AGENT_TUNNEL_SUBPROTOCOL,
  AGENT_TUNNEL_TOKEN_HEADER,
  AGENT_TUNNEL_WINDOW_BYTES,
  agentWsV2TunnelRequestPayloadSchema,
  encodeAgentTunnelCredit,
  parseAgentTunnelAgentFrame,
} from "./agent-tunnel";
import {
  AGENT_WS_V2_SSH_TUNNEL_CAPABILITY,
  createAgentWsV2Frame,
  encodeAgentWsV2Frame,
  parseAgentWsV2Frame,
} from "./agent-ws-v2";

describe("ssh-tunnel-v1 constants", () => {
  it("match crates/blossom-ssh-tunnel/src/wire.rs", () => {
    expect(AGENT_SSH_TUNNEL_CAPABILITY).toBe("ssh-tunnel-v1");
    expect(AGENT_WS_V2_SSH_TUNNEL_CAPABILITY).toBe("ssh-tunnel-v1");
    expect(AGENT_TUNNEL_SUBPROTOCOL).toBe("blossom-tunnel.v1");
    expect(AGENT_TUNNEL_ID_HEADER).toBe("x-blossom-tunnel-id");
    expect(AGENT_TUNNEL_TOKEN_HEADER).toBe("x-blossom-tunnel-token");
    expect(AGENT_TUNNEL_WINDOW_BYTES).toBe(262_144);
    expect(AGENT_TUNNEL_MAX_FRAME_BYTES).toBe(32_768);
    expect(AGENT_TUNNEL_CREDIT_GRANT_THRESHOLD).toBe(65_536);
  });
});

describe("tunnel.request", () => {
  const payload = {
    tunnelId: "tun-1",
    targetHost: "10.0.0.5",
    targetPort: 22,
    tunnelToken: "tt_0123456789abcdef",
  };

  it("round-trips the payload session_tests.rs sends", () => {
    const text = encodeAgentWsV2Frame(
      createAgentWsV2Frame("tunnel.request", payload),
    );
    expect(parseAgentWsV2Frame(text, "control-plane")).toMatchObject({
      ok: true,
      message: { kind: "tunnel.request", payload },
    });
    expect(parseAgentWsV2Frame(text, "agent")).toMatchObject({
      ok: false,
      code: "invalid-direction",
    });
  });

  it("applies TunnelRequest::check bounds", () => {
    for (const invalid of [
      { ...payload, tunnelId: "" },
      { ...payload, tunnelId: "a/b" },
      { ...payload, tunnelId: "x".repeat(129) },
      { ...payload, targetHost: "" },
      { ...payload, targetPort: 0 },
      { ...payload, tunnelToken: "x".repeat(15) },
      { ...payload, tunnelToken: "has space in token" },
    ]) {
      expect(
        agentWsV2TunnelRequestPayloadSchema.safeParse(invalid).success,
      ).toBe(false);
    }
    expect(
      agentWsV2TunnelRequestPayloadSchema.safeParse({
        ...payload,
        tunnelId: "tun:1.a_b-c",
      }).success,
    ).toBe(true);
  });
});

describe("data-plane frames", () => {
  it("parse the exact JSON agent_frames_use_the_documented_json_shape pins", () => {
    expect(
      parseAgentTunnelAgentFrame(
        '{"type":"tunnel.ready","tunnelId":"tun-1","window":262144,"maxFrameBytes":32768}',
      ),
    ).toEqual({
      kind: "frame",
      frame: {
        type: "tunnel.ready",
        tunnelId: "tun-1",
        window: 262_144,
        maxFrameBytes: 32_768,
      },
    });
    expect(
      parseAgentTunnelAgentFrame('{"type":"tunnel.credit","bytes":65536}'),
    ).toEqual({
      kind: "frame",
      frame: { type: "tunnel.credit", bytes: 65_536 },
    });
    expect(
      parseAgentTunnelAgentFrame(
        '{"type":"tunnel.error","tunnelId":"tun-1","code":"banner_mismatch"}',
      ),
    ).toEqual({
      kind: "frame",
      frame: {
        type: "tunnel.error",
        tunnelId: "tun-1",
        code: "banner_mismatch",
      },
    });
  });

  it("ignores future types and rejects malformed known frames", () => {
    expect(
      parseAgentTunnelAgentFrame('{"type":"tunnel.future","x":1}'),
    ).toEqual({
      kind: "unknown",
    });
    for (const bad of [
      "not json",
      '{"bytes":1}',
      '{"type":"tunnel.credit"}',
      '{"type":"tunnel.credit","bytes":0}',
      '{"type":"tunnel.credit","bytes":4294967296}',
      '{"type":"tunnel.error","tunnelId":"tun-1","code":"nope"}',
    ]) {
      expect(parseAgentTunnelAgentFrame(bad), bad).toEqual({ kind: "invalid" });
    }
  });

  it("encodes credit exactly as parse_peer_frame expects", () => {
    expect(encodeAgentTunnelCredit(4096)).toBe(
      '{"type":"tunnel.credit","bytes":4096}',
    );
  });

  it("knows every TunnelErrorCode spelling", () => {
    expect(AGENT_TUNNEL_ERROR_CODES).toHaveLength(17);
    expect(AGENT_TUNNEL_ERROR_CODES).toContain("flow_control_violation");
    expect(AGENT_TUNNEL_ERROR_CODES).toContain("agent_shutdown");
  });
});
