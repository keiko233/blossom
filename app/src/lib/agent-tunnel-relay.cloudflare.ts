import type { SshChannel } from "@blossom/contracts/ssh";

import { AgentTunnelError } from "@/lib/agent-tunnel-broker";
import type { AgentTunnelClaim } from "@/lib/agent-tunnel-route";

/**
 * Cloudflare Workers have no in-process tunnel broker: a Worker cannot hold
 * the SSH engine end of a `jump_agent` tunnel. The data plane therefore
 * refuses here instead of accepting a socket nothing would read; a
 * `tunnelId`-keyed Durable Object relay is a later phase.
 */
export async function acceptAgentTunnel(
  _request: Request,
  _claim: AgentTunnelClaim,
): Promise<Response> {
  return new Response(
    "jump_agent tunnels are not available on this deployment",
    {
      status: 501,
      headers: { "cache-control": "no-store" },
    },
  );
}

export async function openAgentTunnel(_input: {
  jumpServerId: string;
  targetHost: string;
  targetPort: number;
}): Promise<SshChannel> {
  throw new AgentTunnelError("unavailable");
}
