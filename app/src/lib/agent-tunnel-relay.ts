import { AGENT_TUNNEL_SUBPROTOCOL } from "@blossom/contracts/agent-tunnel";
import type { SshChannel } from "@blossom/contracts/ssh";

import {
  type AgentTunnelPeerHandler,
  getAgentTunnelBroker,
  type TunnelPeer,
} from "@/lib/agent-tunnel-broker";
import type { AgentTunnelClaim } from "@/lib/agent-tunnel-route";
import { attachCrosswsHooks, getRealtimeHub } from "@/lib/realtime-hub";

/**
 * Node/Vercel data-plane relay: completes the crossws upgrade, echoes
 * `blossom-tunnel.v1`, and hands text frames (control JSON) and binary
 * frames (opaque SSH bytes) to the in-process tunnel broker.
 */

interface TunnelWsPeer extends TunnelPeer {
  id: string;
}

interface TunnelWsMessage {
  rawData?: unknown;
  text(): string;
  uint8Array?(): Uint8Array;
}

export async function acceptAgentTunnel(
  request: Request,
  claim: AgentTunnelClaim,
): Promise<Response> {
  const response = new Response(null, {
    status: 426,
    headers: { Connection: "Upgrade", Upgrade: "websocket" },
  });
  let handler: AgentTunnelPeerHandler | undefined;
  return attachCrosswsHooks(response, request, {
    upgrade: () => ({ protocol: AGENT_TUNNEL_SUBPROTOCOL }),
    open: (peer: TunnelWsPeer) => {
      handler = claim.attach(peer);
    },
    message: (_peer: TunnelWsPeer, message: TunnelWsMessage) => {
      if (typeof message.rawData === "string") {
        handler?.onText(message.rawData);
      } else if (message.uint8Array) {
        handler?.onBinary(message.uint8Array());
      }
    },
    close: () => {
      handler?.onClose();
      handler = undefined;
    },
    error: () => {
      handler?.onClose();
      handler = undefined;
    },
  });
}

/**
 * Opens a `jump_agent` tunnel through this instance's live v2 session with
 * the jump server. Callers must have checked that the jump agent advertises
 * `ssh-tunnel-v1` and that the target is a registered server's SSH endpoint.
 */
export function openAgentTunnel(input: {
  jumpServerId: string;
  targetHost: string;
  targetPort: number;
}): Promise<SshChannel> {
  return getAgentTunnelBroker((serverId, payload) =>
    getRealtimeHub().sendTunnelRequest(serverId, payload),
  ).open(input);
}
