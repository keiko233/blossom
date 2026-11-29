import {
  AGENT_TUNNEL_ID_HEADER,
  AGENT_TUNNEL_SUBPROTOCOL,
  AGENT_TUNNEL_TOKEN_HEADER,
  agentTunnelIdSchema,
  agentTunnelTokenSchema,
} from "@blossom/contracts/agent-tunnel";

import type {
  AgentTunnelPeerHandler,
  TunnelPeer,
} from "@/lib/agent-tunnel-broker";
import { acceptAgentTunnel } from "@/lib/agent-tunnel-relay";
import {
  type AgentWsAuthentication,
  authenticateAgentWsRequest,
  isWebSocketUpgrade,
  rejectUpgrade,
} from "@/lib/agent-ws-route";

/**
 * `/api/agent/tunnel/ws`: the dedicated binary data plane of one
 * `jump_agent` tunnel (`crates/blossom-ssh-tunnel/src/wire.rs`).
 *
 * The upgrade must (1) offer `blossom-tunnel.v1`, which is echoed back,
 * (2) authenticate with the agent's own bearer (OAuth machine token or the
 * static backup token, exactly as `/api/agent/ws` accepts), and (3) present
 * `X-Blossom-Tunnel-Id` + the single-use `X-Blossom-Tunnel-Token` of a
 * `tunnel.request` this instance sent to THAT agent. Tunnel bytes never
 * travel on the control session.
 */

export interface AgentTunnelClaim {
  attach(peer: TunnelPeer): AgentTunnelPeerHandler;
}

export interface AgentTunnelRouteDependencies {
  authenticate(request: Request): Promise<AgentWsAuthentication | null>;
  claim(input: {
    serverId: string;
    tunnelId: string;
    token: string;
  }): AgentTunnelClaim | null;
  accept(request: Request, claim: AgentTunnelClaim): Promise<Response>;
}

async function defaultClaim(input: {
  serverId: string;
  tunnelId: string;
  token: string;
}): Promise<AgentTunnelClaim | null> {
  const { peekAgentTunnelBroker } = await import("@/lib/agent-tunnel-broker");
  return peekAgentTunnelBroker()?.claim(input) ?? null;
}

function plain(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

export function offersTunnelSubprotocol(header: string | null): boolean {
  return (header ?? "")
    .split(",")
    .map((token) => token.trim())
    .includes(AGENT_TUNNEL_SUBPROTOCOL);
}

export async function handleAgentTunnelWsRequest(
  request: Request,
  dependencies: Partial<AgentTunnelRouteDependencies> = {},
): Promise<Response> {
  const authenticate =
    dependencies.authenticate ??
    ((value: Request) => authenticateAgentWsRequest(value));
  const accept = dependencies.accept ?? acceptAgentTunnel;
  if (!isWebSocketUpgrade(request)) {
    return new Response("WebSocket upgrade required", {
      status: 426,
      headers: {
        "cache-control": "no-store",
        Connection: "Upgrade",
        Upgrade: "websocket",
      },
    });
  }
  if (!offersTunnelSubprotocol(request.headers.get("sec-websocket-protocol"))) {
    return rejectUpgrade(
      request,
      plain(400, `The ${AGENT_TUNNEL_SUBPROTOCOL} subprotocol is required`),
    );
  }
  const tunnelId = agentTunnelIdSchema.safeParse(
    request.headers.get(AGENT_TUNNEL_ID_HEADER),
  );
  const token = agentTunnelTokenSchema.safeParse(
    request.headers.get(AGENT_TUNNEL_TOKEN_HEADER),
  );
  if (!tunnelId.success || !token.success)
    return rejectUpgrade(request, plain(400, "Invalid tunnel headers"));

  const authentication = await authenticate(request);
  if (!authentication)
    return rejectUpgrade(request, plain(401, "Unauthorized"));

  const input = {
    serverId: authentication.server.id,
    tunnelId: tunnelId.data,
    token: token.data,
  };
  const claim = dependencies.claim
    ? dependencies.claim(input)
    : await defaultClaim(input);
  if (!claim)
    return rejectUpgrade(request, plain(404, "Unknown or expired tunnel"));
  try {
    return await accept(request, claim);
  } catch {
    return rejectUpgrade(request, plain(503, "Tunnel unavailable"));
  }
}
