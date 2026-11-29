import {
  AGENT_TUNNEL_CREDIT_GRANT_THRESHOLD,
  AGENT_TUNNEL_MAX_FRAME_BYTES,
  type AgentTunnelErrorCode,
  type AgentWsV2TunnelRequestPayload,
  encodeAgentTunnelCredit,
  parseAgentTunnelAgentFrame,
} from "@blossom/contracts/agent-tunnel";
import type { SshChannel } from "@blossom/contracts/ssh";
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";

/**
 * Control-plane side of `jump_agent` tunnels (`ssh-tunnel-v1`).
 *
 * `openAgentTunnel` registers a pending tunnel (id + hashed single-use
 * token), sends `tunnel.request` over the jump agent's v2 control session,
 * and resolves once the agent's data-plane socket arrives on
 * `/api/agent/tunnel/ws` and reports `tunnel.ready`. The resulting
 * {@link SshChannel} carries opaque SSH bytes with lossless credit flow
 * control: the sender never exceeds the peer's credit (writes wait instead
 * of dropping), and consumed bytes are returned as `tunnel.credit` in
 * threshold-sized grants.
 *
 * The registry is in-process on purpose: the data-plane socket must land on
 * the same instance that requested it, and tunnel bytes are never relayed
 * through a lossy pub/sub backplane. A socket that reaches another instance
 * (or arrives after expiry) finds no pending entry and is refused.
 */

export const AGENT_TUNNEL_CONNECT_TIMEOUT_MS = 15_000;

/** The data-plane socket as the broker sees it (crossws peer or a test double). */
export interface TunnelPeer {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export class AgentTunnelError extends Error {
  constructor(
    readonly code: AgentTunnelErrorCode | "timeout" | "unavailable" | "closed",
  ) {
    super(`Agent tunnel failed: ${code}`);
    this.name = "AgentTunnelError";
  }
}

/** Sender credit: writes wait for `tunnel.credit` instead of exceeding it. */
export class TunnelSendCredit {
  private credit = 0;
  private waiters: (() => void)[] = [];

  grant(bytes: number): void {
    this.credit += bytes;
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  }

  get available(): number {
    return this.credit;
  }

  /** Resolves with how many bytes (1..want) may be sent now. */
  async take(want: number, signal: { closed: boolean }): Promise<number> {
    while (this.credit <= 0) {
      if (signal.closed) throw new AgentTunnelError("closed");
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    if (signal.closed) throw new AgentTunnelError("closed");
    const granted = Math.min(want, this.credit);
    this.credit -= granted;
    return granted;
  }

  wakeAll(): void {
    this.grant(0);
  }
}

/** Receiver window: returns credit once enough bytes were consumed. */
export class TunnelReceiveWindow {
  private outstanding: number;
  private consumedSinceGrant = 0;

  constructor(window: number) {
    this.outstanding = window;
  }

  /** Accounts an inbound frame; false when the peer exceeded our window. */
  receive(bytes: number): boolean {
    if (bytes > this.outstanding) return false;
    this.outstanding -= bytes;
    return true;
  }

  /** Accounts consumed bytes; returns a grant to send, or 0. */
  consume(bytes: number): number {
    this.consumedSinceGrant += bytes;
    if (this.consumedSinceGrant < AGENT_TUNNEL_CREDIT_GRANT_THRESHOLD) return 0;
    const grant = this.consumedSinceGrant;
    this.consumedSinceGrant = 0;
    this.outstanding += grant;
    return grant;
  }
}

interface PendingTunnel {
  tunnelId: string;
  serverId: string;
  tokenHash: Buffer;
  expiresAt: number;
  attach(peer: TunnelPeer): AgentTunnelPeerHandler;
  fail(error: AgentTunnelError): void;
}

export interface AgentTunnelPeerHandler {
  onText(text: string): void;
  onBinary(bytes: Uint8Array): void;
  onClose(): void;
}

function hashToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

export type SendTunnelRequest = (
  serverId: string,
  payload: AgentWsV2TunnelRequestPayload,
) => Promise<boolean>;

export class AgentTunnelBroker {
  private readonly pending = new Map<string, PendingTunnel>();

  constructor(
    private readonly sendRequest: SendTunnelRequest,
    private readonly options: {
      now?: () => number;
      connectTimeoutMs?: number;
    } = {},
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /**
   * Claims a pending tunnel for an authenticated data-plane upgrade. The
   * token is single-use: the entry is removed on the first claim, even when
   * the token is wrong, so it cannot be brute-forced.
   */
  claim(input: {
    serverId: string;
    tunnelId: string;
    token: string;
  }): PendingTunnel | null {
    const entry = this.pending.get(input.tunnelId);
    if (!entry) return null;
    this.pending.delete(input.tunnelId);
    const presented = hashToken(input.token);
    const valid =
      entry.serverId === input.serverId &&
      entry.expiresAt > this.now() &&
      presented.length === entry.tokenHash.length &&
      timingSafeEqual(presented, entry.tokenHash);
    if (!valid) {
      entry.fail(new AgentTunnelError("unavailable"));
      return null;
    }
    return entry;
  }

  /** Opens a tunnel through `jumpServerId` to `targetHost:targetPort`. */
  async open(input: {
    jumpServerId: string;
    targetHost: string;
    targetPort: number;
  }): Promise<SshChannel> {
    const tunnelId = `tun_${randomUUID()}`;
    const token = `tt_${randomBytes(32).toString("base64url")}`;
    const timeoutMs =
      this.options.connectTimeoutMs ?? AGENT_TUNNEL_CONNECT_TIMEOUT_MS;
    return new Promise<SshChannel>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        this.pending.delete(tunnelId);
        fail(new AgentTunnelError("timeout"));
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      const fail = (error: AgentTunnelError) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(error);
      };
      const entry: PendingTunnel = {
        tunnelId,
        serverId: input.jumpServerId,
        tokenHash: hashToken(token),
        expiresAt: this.now() + timeoutMs,
        fail,
        attach: (peer) =>
          createTunnelConnection(tunnelId, peer, {
            ready: (channel) => {
              clearTimeout(timer);
              if (settled) return;
              settled = true;
              resolve(channel);
            },
            fail,
          }),
      };
      this.pending.set(tunnelId, entry);
      this.sendRequest(input.jumpServerId, {
        tunnelId,
        targetHost: input.targetHost,
        targetPort: input.targetPort,
        tunnelToken: token,
      }).then(
        (sent) => {
          if (!sent) {
            this.pending.delete(tunnelId);
            fail(new AgentTunnelError("unavailable"));
          }
        },
        () => {
          this.pending.delete(tunnelId);
          fail(new AgentTunnelError("unavailable"));
        },
      );
    });
  }

  pendingCount(): number {
    return this.pending.size;
  }
}

/**
 * One data-plane connection. Before `tunnel.ready` only text frames are
 * valid; afterwards binary frames are SSH bytes within our window.
 */
function createTunnelConnection(
  tunnelId: string,
  peer: TunnelPeer,
  callbacks: {
    ready(channel: SshChannel): void;
    fail(error: AgentTunnelError): void;
  },
): AgentTunnelPeerHandler {
  const state = { closed: false, ready: false };
  const credit = new TunnelSendCredit();
  let window: TunnelReceiveWindow | null = null;
  let maxFrame = AGENT_TUNNEL_MAX_FRAME_BYTES;
  let inbound: ReadableStreamDefaultController<Uint8Array> | null = null;

  const shutdown = (code: number, reason: string, error?: AgentTunnelError) => {
    if (state.closed) return;
    state.closed = true;
    credit.wakeAll();
    try {
      if (error) {
        inbound?.error(error);
      } else {
        // Flush bytes the target already sent before reporting end of stream.
        while (queue.length > 0 && inbound) inbound.enqueue(queue.shift()!);
        inbound?.close();
      }
    } catch {
      // stream already finished
    }
    const wake = wakeReader;
    wakeReader = null;
    wake?.();
    try {
      peer.close(code, reason);
    } catch {
      // socket already closed
    }
    if (!state.ready) callbacks.fail(error ?? new AgentTunnelError("closed"));
  };

  // Inbound bytes wait here until the consumer pulls them; credit is only
  // returned for bytes actually pulled, so a slow reader slows the agent
  // down instead of growing an unbounded buffer.
  const queue: Uint8Array[] = [];
  let wakeReader: (() => void) | null = null;
  const deliver = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    const chunk = queue.shift()!;
    controller.enqueue(chunk);
    const grant = window?.consume(chunk.length) ?? 0;
    if (grant > 0 && !state.closed) peer.send(encodeAgentTunnelCredit(grant));
  };
  const readable = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        inbound = controller;
      },
      async pull(controller) {
        while (queue.length === 0) {
          if (state.closed) return;
          await new Promise<void>((resolve) => {
            wakeReader = resolve;
          });
        }
        deliver(controller);
      },
    },
    { highWaterMark: 0 },
  );
  const writable = new WritableStream<Uint8Array>({
    async write(chunk) {
      for (let offset = 0; offset < chunk.length;) {
        const want = Math.min(maxFrame, chunk.length - offset);
        const granted = await credit.take(want, state);
        peer.send(chunk.slice(offset, offset + granted));
        offset += granted;
      }
    },
    close() {
      shutdown(1000, "closed");
    },
    abort() {
      shutdown(1000, "closed");
    },
  });
  const channel: SshChannel = {
    readable,
    writable,
    async close() {
      shutdown(1000, "closed");
    },
  };

  return {
    onText(text) {
      const parsed = parseAgentTunnelAgentFrame(text);
      if (parsed.kind === "unknown") return;
      if (parsed.kind === "invalid") {
        shutdown(
          1002,
          "protocol_error",
          new AgentTunnelError("protocol_error"),
        );
        return;
      }
      const frame = parsed.frame;
      if (frame.type === "tunnel.ready") {
        if (state.ready || frame.tunnelId !== tunnelId) {
          shutdown(
            1002,
            "protocol_error",
            new AgentTunnelError("protocol_error"),
          );
          return;
        }
        state.ready = true;
        maxFrame = Math.min(frame.maxFrameBytes, AGENT_TUNNEL_MAX_FRAME_BYTES);
        credit.grant(frame.window);
        window = new TunnelReceiveWindow(frame.window);
        callbacks.ready(channel);
      } else if (frame.type === "tunnel.credit") {
        if (!state.ready) {
          shutdown(
            1002,
            "protocol_error",
            new AgentTunnelError("protocol_error"),
          );
          return;
        }
        credit.grant(frame.bytes);
      } else {
        shutdown(1000, frame.code, new AgentTunnelError(frame.code));
      }
    },
    onBinary(bytes) {
      if (!state.ready || !window || bytes.length === 0) {
        shutdown(
          1002,
          "protocol_error",
          new AgentTunnelError("protocol_error"),
        );
        return;
      }
      if (bytes.length > AGENT_TUNNEL_MAX_FRAME_BYTES) {
        shutdown(
          1009,
          "frame_too_large",
          new AgentTunnelError("frame_too_large"),
        );
        return;
      }
      if (!window.receive(bytes.length)) {
        shutdown(
          1008,
          "flow_control_violation",
          new AgentTunnelError("flow_control_violation"),
        );
        return;
      }
      queue.push(bytes);
      const wake = wakeReader;
      wakeReader = null;
      wake?.();
    },
    onClose() {
      shutdown(1000, "closed");
    },
  };
}

let broker: AgentTunnelBroker | undefined;

/** The process-wide broker, created with the hub's `tunnel.request` sender. */
export function getAgentTunnelBroker(
  sendRequest: SendTunnelRequest,
): AgentTunnelBroker {
  return (broker ??= new AgentTunnelBroker(sendRequest));
}

export function peekAgentTunnelBroker(): AgentTunnelBroker | undefined {
  return broker;
}
