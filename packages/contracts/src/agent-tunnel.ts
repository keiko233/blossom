import { z } from "zod";

/**
 * `jump_agent` SSH tunnels (`ssh-tunnel-v1`), matching
 * `crates/blossom-ssh-tunnel` and `crates/blossom-ws-v2`.
 *
 * Control: the control plane sends `tunnel.request` over the agent's v2
 * control session to an agent that advertised {@link AGENT_SSH_TUNNEL_CAPABILITY}.
 *
 * Data plane: the agent then opens one dedicated WebSocket per tunnel to
 * `/api/agent/tunnel/ws`, presenting its own agent bearer, the
 * {@link AGENT_TUNNEL_ID_HEADER} and the single-use
 * {@link AGENT_TUNNEL_TOKEN_HEADER}, and offering
 * {@link AGENT_TUNNEL_SUBPROTOCOL}, which the control plane must echo. Binary
 * messages carry opaque SSH bytes (1 to {@link AGENT_TUNNEL_MAX_FRAME_BYTES}
 * each, both directions) under lossless credit flow control; text messages
 * carry the JSON frames below. Unknown text types are ignored. Tunnel bytes
 * never travel on the control session.
 */

export const AGENT_SSH_TUNNEL_CAPABILITY = "ssh-tunnel-v1" as const;
export const AGENT_TUNNEL_SUBPROTOCOL = "blossom-tunnel.v1" as const;
export const AGENT_TUNNEL_ID_HEADER = "x-blossom-tunnel-id" as const;
export const AGENT_TUNNEL_TOKEN_HEADER = "x-blossom-tunnel-token" as const;

/** Initial send credit each side holds, in payload bytes. */
export const AGENT_TUNNEL_WINDOW_BYTES = 256 * 1024;
/** Largest binary payload in one message. */
export const AGENT_TUNNEL_MAX_FRAME_BYTES = 32 * 1024;
/** A receiver returns credit once this many consumed bytes accumulate. */
export const AGENT_TUNNEL_CREDIT_GRANT_THRESHOLD =
  AGENT_TUNNEL_WINDOW_BYTES / 4;

/** `TunnelRequest::check` in `crates/blossom-ws-v2/src/codec.rs`. */
export const agentTunnelIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/, "tunnel ids must be header-safe");

export const agentTunnelTokenSchema = z
  .string()
  .min(16)
  .max(1024)
  .regex(/^[\x21-\x7e]+$/, "tunnel tokens are printable ASCII");

/** `tunnel.request` (control plane -> agent). */
export const agentWsV2TunnelRequestPayloadSchema = z.object({
  tunnelId: agentTunnelIdSchema,
  targetHost: z.string().min(1).max(255),
  targetPort: z.number().int().min(1).max(65535),
  tunnelToken: agentTunnelTokenSchema,
});

export type AgentWsV2TunnelRequestPayload = z.infer<
  typeof agentWsV2TunnelRequestPayloadSchema
>;

/** `TunnelErrorCode` wire spellings; also used as the close reason. */
export const AGENT_TUNNEL_ERROR_CODES = [
  "capacity_exceeded",
  "port_not_allowed",
  "invalid_host",
  "obfuscated_address",
  "invalid_port",
  "target_blocked",
  "resolve_failed",
  "connect_timeout",
  "connect_failed",
  "banner_mismatch",
  "banner_timeout",
  "idle_timeout",
  "lifetime_exceeded",
  "flow_control_violation",
  "frame_too_large",
  "protocol_error",
  "agent_shutdown",
] as const;
export type AgentTunnelErrorCode = (typeof AGENT_TUNNEL_ERROR_CODES)[number];

const creditBytesSchema = z.number().int().min(1).max(0xffff_ffff);

/** Text frames the agent sends on the data plane. */
export const agentTunnelAgentFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("tunnel.ready"),
    tunnelId: agentTunnelIdSchema,
    window: creditBytesSchema,
    maxFrameBytes: z.number().int().min(1).max(AGENT_TUNNEL_MAX_FRAME_BYTES),
  }),
  z.object({ type: z.literal("tunnel.credit"), bytes: creditBytesSchema }),
  z.object({
    type: z.literal("tunnel.error"),
    tunnelId: agentTunnelIdSchema,
    code: z.enum(AGENT_TUNNEL_ERROR_CODES),
  }),
]);

export type AgentTunnelAgentFrame = z.infer<typeof agentTunnelAgentFrameSchema>;

export type AgentTunnelAgentFrameParse =
  | { kind: "frame"; frame: AgentTunnelAgentFrame }
  | { kind: "unknown" }
  | { kind: "invalid" };

/**
 * Parses an agent text frame. Unknown types are ignored for forward
 * compatibility; a known type with a bad payload is a protocol error.
 */
export function parseAgentTunnelAgentFrame(
  text: string,
): AgentTunnelAgentFrameParse {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { kind: "invalid" };
  }
  const type =
    typeof raw === "object" && raw !== null
      ? (raw as { type?: unknown }).type
      : undefined;
  if (typeof type !== "string") return { kind: "invalid" };
  if (!["tunnel.ready", "tunnel.credit", "tunnel.error"].includes(type)) {
    return { kind: "unknown" };
  }
  const parsed = agentTunnelAgentFrameSchema.safeParse(raw);
  return parsed.success
    ? { kind: "frame", frame: parsed.data }
    : { kind: "invalid" };
}

/** The only text frame the control plane sends: returned credit. */
export function encodeAgentTunnelCredit(bytes: number): string {
  return JSON.stringify({ type: "tunnel.credit", bytes });
}
