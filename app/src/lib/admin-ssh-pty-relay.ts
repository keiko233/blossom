import type { SshOpenSessionOptions, SshSession } from "@blossom/contracts/ssh";

import type { AdminSshPtyAcceptContext } from "@/lib/admin-ssh-pty-route";
import { attachCrosswsHooks } from "@/lib/realtime-hub";
import { getSshEngine } from "@/lib/ssh-engine";
import {
  encodeSshPtyFrame,
  parseSshPtyBrowserFrame,
} from "@/lib/ssh-pty-protocol";
import { recordSshPtySessionClose } from "@/query/ssh-pty-audit";

/**
 * Node/Vercel relay that owns one in-process SSH PTY per browser socket. The
 * first browser frame must be `auth`; a bootstrap password is used for the
 * single `openSession` call and never retained, logged or audited.
 */

interface SshPtyPeer {
  id: string;
  send(data: string | Uint8Array): unknown;
  close(code?: number, reason?: string): void;
}

interface SshPtyMessage {
  text(): string;
}

const AUTH_TIMEOUT_MS = 10_000;
const REVALIDATE_INTERVAL_MS = 30_000;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

class SshPtyRelay {
  private session: SshSession | undefined;
  private pty: Awaited<ReturnType<SshSession["openPty"]>> | undefined;
  private writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  private authTimer: ReturnType<typeof setTimeout> | undefined;
  private revalidateTimer: ReturnType<typeof setInterval> | undefined;
  private finished = false;
  private started = false;

  constructor(
    private readonly peer: SshPtyPeer,
    private readonly context: AdminSshPtyAcceptContext,
  ) {}

  start(): void {
    this.authTimer = setTimeout(() => {
      void this.finish("authorization_revoked", 1008);
    }, AUTH_TIMEOUT_MS);
    (this.authTimer as { unref?: () => void }).unref?.();
  }

  async handleMessage(message: SshPtyMessage): Promise<void> {
    if (this.finished) return;
    const frame = parseSshPtyBrowserFrame(message.text());
    if (!frame) {
      await this.finish("protocol_error", 1008);
      return;
    }
    if (frame.type === "auth") {
      if (this.started) return;
      this.started = true;
      if (this.authTimer) {
        clearTimeout(this.authTimer);
        this.authTimer = undefined;
      }
      await this.connect(frame.password);
      return;
    }
    if (!this.started || !this.pty || !this.writer) {
      await this.finish("protocol_error", 1008);
      return;
    }
    if (frame.type === "input") {
      await this.writer.write(base64ToBytes(frame.data));
      return;
    }
    if (frame.type === "resize") {
      await this.pty.resize(frame.cols, frame.rows);
      return;
    }
    await this.finish("closed", 1000);
  }

  async handleBrowserClose(): Promise<void> {
    await this.finish("browser_closed", 1000, true);
  }

  private async connect(password?: string): Promise<void> {
    try {
      this.session = await getSshEngine().openSession({
        serverId: this.context.serverId,
        ...this.context.connect,
        // The Node engine accepts this optional bootstrap credential; the
        // gateway engine forwards it without persisting it.
        ...(password ? { password } : {}),
      } as SshOpenSessionOptions & {
        password?: string;
      });
      this.pty = await this.session.openPty(
        this.context.cols,
        this.context.rows,
      );
      this.writer = this.pty.writable.getWriter();
      void this.readLoop();
      void this.pty.exited.then((exit) => {
        if (this.finished) return;
        this.peer.send(
          encodeSshPtyFrame({
            type: "exit",
            code: exit.exitCode,
            signal: exit.exitSignal,
            reason: "closed",
          }),
        );
        void this.finish("closed", 1000, false);
      });
      this.revalidateTimer = setInterval(() => {
        void this.revalidate();
      }, REVALIDATE_INTERVAL_MS);
      (this.revalidateTimer as { unref?: () => void }).unref?.();
    } catch {
      await this.finish("connect_failed", 1011);
    }
  }

  private async readLoop(): Promise<void> {
    if (!this.pty) return;
    const reader = this.pty.readable.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done || this.finished) break;
        if (value) {
          this.peer.send(
            encodeSshPtyFrame({
              type: "output",
              data: bytesToBase64(value),
            }),
          );
        }
      }
    } catch {
      if (!this.finished) await this.finish("stream_failed", 1011);
    } finally {
      reader.releaseLock();
    }
  }

  private async revalidate(): Promise<void> {
    if (this.finished) return;
    const authorized = await this.context.isAuthorized().catch(() => false);
    if (!authorized) {
      await this.finish("authorization_revoked", 1008);
    }
  }

  private async finish(
    reason: string,
    closeCode: number,
    closePeer = true,
  ): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    if (this.authTimer) clearTimeout(this.authTimer);
    if (this.revalidateTimer) clearInterval(this.revalidateTimer);
    try {
      await this.writer?.close();
    } catch {
      // The channel may already be closed.
    }
    await this.session?.close().catch(() => undefined);
    await recordSshPtySessionClose({
      session: this.context.session,
      reason,
    }).catch((error: unknown) => {
      console.warn("SSH PTY close audit failed", error);
    });
    if (closePeer) {
      try {
        this.peer.close(closeCode, reason);
      } catch {
        // Already closed.
      }
    }
  }
}

export async function acceptAdminSshPty(
  request: Request,
  context: AdminSshPtyAcceptContext,
): Promise<Response> {
  const response = new Response(null, {
    status: 426,
    headers: { Connection: "Upgrade", Upgrade: "websocket" },
  });
  let relay: SshPtyRelay | undefined;
  return attachCrosswsHooks(response, request, {
    open: (peer) => {
      relay = new SshPtyRelay(peer, context);
      relay.start();
    },
    message: async (_peer, message) => {
      await relay?.handleMessage(message);
    },
    close: async () => {
      const current = relay;
      relay = undefined;
      await current?.handleBrowserClose();
    },
    error: (_peer, error) => {
      console.warn("SSH PTY websocket error", error);
    },
  });
}
