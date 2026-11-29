import type {
  SshChannel,
  SshEngine,
  SshExecOptions,
  SshExecResult,
  SshOpenSessionOptions,
  SshPtyChannel,
  SshSession,
} from "@blossom/contracts/ssh";

import { SshEngineError } from "@/lib/ssh-engine-errors";

/**
 * Phase 1a engine: the control plane talks to a registered
 * `server-agent gateway` over authenticated HTTP/WS. The gateway owns the
 * actual SSH socket, provides a stable egress IP, and calls back into
 * `/api/gateway/v1/*` for authority, certificate signing and remote signatures.
 *
 * The wire protocol here is intentionally small and versioned in the URL:
 *
 *   POST   /v1/sessions                 -> { sessionId }
 *   POST   /v1/sessions/:id/exec        -> { exitCode, exitSignal, stdout, stderr }
 *   DELETE /v1/sessions/:id
 *   WS     /v1/sessions/:id/{pty|sftp|tcp}
 *
 * Binary payloads use base64 in JSON so the control plane never depends on a
 * Node-only HTTP stack.
 */

export interface GatewaySshEngineOptions {
  baseUrl: string;
  token?: string;
}

interface OpenSessionResponse {
  sessionId: string;
}

interface ExecResponse {
  exitCode: number | null;
  exitSignal: string | null;
  stdout: string;
  stderr: string;
}

function trimBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function wsUrl(baseUrl: string, path: string): string {
  const url = new URL(trimBaseUrl(baseUrl));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`;
  return url.toString();
}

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

function websocketChannel(socket: WebSocket): SshChannel {
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      socket.binaryType = "arraybuffer";
      socket.addEventListener("message", (event) => {
        if (typeof event.data === "string") {
          controller.enqueue(new TextEncoder().encode(event.data));
          return;
        }
        controller.enqueue(
          event.data instanceof ArrayBuffer
            ? (new Uint8Array(event.data) as Uint8Array<ArrayBuffer>)
            : (new Uint8Array(
                event.data as ArrayBuffer,
              ) as Uint8Array<ArrayBuffer>),
        );
      });
      socket.addEventListener("close", () => controller.close());
      socket.addEventListener("error", () =>
        controller.error(new Error("SSH gateway stream failed")),
      );
    },
  });
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      socket.send(new Uint8Array(chunk).buffer);
    },
    close() {
      socket.close();
    },
  });
  return {
    readable,
    writable,
    async close() {
      if (socket.readyState === WebSocket.OPEN) socket.close();
    },
  };
}

export class GatewaySshEngine implements SshEngine {
  private readonly baseUrl: string;
  private readonly token: string | undefined;

  constructor(options: GatewaySshEngineOptions) {
    this.baseUrl = trimBaseUrl(options.baseUrl);
    this.token = options.token;
  }

  private async request(
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    if (!this.token) {
      throw new SshEngineError(
        "internal",
        "SSH_GATEWAY_TOKEN is required to use the gateway engine",
      );
    }
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(init.body === undefined
            ? {}
            : { "content-type": "application/json" }),
          ...init.headers,
        },
      });
    } catch {
      throw new SshEngineError("connect_refused", "SSH gateway is unreachable");
    }
    if (!response.ok) {
      throw new SshEngineError(
        response.status === 401 || response.status === 403
          ? "authorization_revoked"
          : "internal",
        "SSH gateway rejected the request",
      );
    }
    return response;
  }

  async openSession(options: SshOpenSessionOptions): Promise<SshSession> {
    const bootstrapPassword = (
      options as SshOpenSessionOptions & { password?: string }
    ).password;
    const response = await this.request("/v1/sessions", {
      method: "POST",
      body: JSON.stringify({
        serverId: options.serverId,
        host: options.host,
        port: options.port,
        username: options.username,
        authStrategy: options.authStrategy,
        sshKeyId: options.sshKeyId,
        pinnedHostKeys: options.pinnedHostKeys,
        connectTimeoutMs: options.connectTimeoutMs,
        ...(bootstrapPassword ? { password: bootstrapPassword } : {}),
      }),
      signal: options.signal,
    });
    const body = (await response.json()) as OpenSessionResponse;
    if (!body.sessionId) {
      throw new SshEngineError("internal", "SSH gateway returned no session");
    }
    return new GatewaySshSession(this, body.sessionId);
  }

  async exec(
    sessionId: string,
    command: string,
    options: SshExecOptions = {},
  ): Promise<SshExecResult> {
    const response = await this.request(
      `/v1/sessions/${encodeURIComponent(sessionId)}/exec`,
      {
        method: "POST",
        body: JSON.stringify({
          command,
          stdin:
            options.stdin === undefined
              ? undefined
              : typeof options.stdin === "string"
                ? bytesToBase64(new TextEncoder().encode(options.stdin))
                : bytesToBase64(options.stdin),
          timeoutMs: options.timeoutMs,
        }),
        signal: options.signal,
      },
    );
    const body = (await response.json()) as ExecResponse;
    return {
      exitCode: body.exitCode,
      exitSignal: body.exitSignal,
      stdout: base64ToBytes(body.stdout),
      stderr: base64ToBytes(body.stderr),
    };
  }

  openChannel(
    sessionId: string,
    kind: "pty" | "sftp" | "tcp",
    params: Record<string, string | number>,
  ): WebSocket {
    const url = new URL(
      wsUrl(
        this.baseUrl,
        `/v1/sessions/${encodeURIComponent(sessionId)}/${kind}`,
      ),
    );
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, String(value));
    }
    // A browser-compatible WebSocket cannot set arbitrary headers. Send the
    // bearer token as a subprotocol instead of a URL query parameter so it
    // never lands in proxy access logs.
    const socket = new WebSocket(url, [
      "blossom-gateway.v1",
      ...(this.token ? [`blossom-bearer.${this.token}`] : []),
    ]);
    return socket;
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.request(`/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
    }).catch(() => undefined);
  }
}

class GatewaySshSession implements SshSession {
  constructor(
    private readonly engine: GatewaySshEngine,
    private readonly sessionId: string,
  ) {}

  exec(command: string, options?: SshExecOptions): Promise<SshExecResult> {
    return this.engine.exec(this.sessionId, command, options);
  }

  async openPty(cols: number, rows: number): Promise<SshPtyChannel> {
    const socket = this.engine.openChannel(this.sessionId, "pty", {
      cols,
      rows,
    });
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener(
        "error",
        () => reject(new SshEngineError("internal", "PTY channel failed")),
        { once: true },
      );
    });
    const channel = websocketChannel(socket);
    return {
      ...channel,
      async resize(nextCols: number, nextRows: number) {
        if (socket.readyState !== WebSocket.OPEN) return;
        socket.send(
          JSON.stringify({
            type: "resize",
            cols: nextCols,
            rows: nextRows,
          }),
        );
      },
      exited: new Promise((resolve) => {
        socket.addEventListener("close", () =>
          resolve({ exitCode: null, exitSignal: null }),
        );
      }),
    };
  }

  async openSftp(): Promise<SshChannel> {
    const socket = this.engine.openChannel(this.sessionId, "sftp", {});
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener(
        "error",
        () => reject(new SshEngineError("internal", "SFTP channel failed")),
        { once: true },
      );
    });
    return websocketChannel(socket);
  }

  async directTcpip(
    targetHost: string,
    targetPort: number,
  ): Promise<SshChannel> {
    const socket = this.engine.openChannel(this.sessionId, "tcp", {
      host: targetHost,
      port: targetPort,
    });
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener(
        "error",
        () => reject(new SshEngineError("internal", "TCP channel failed")),
        { once: true },
      );
    });
    return websocketChannel(socket);
  }

  async close(): Promise<void> {
    await this.engine.closeSession(this.sessionId);
  }
}
