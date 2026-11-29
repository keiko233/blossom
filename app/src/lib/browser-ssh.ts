/**
 * Browser-direct SSH support.
 *
 * Browsers cannot open TCP sockets, so `browser_direct` runs through the
 * loopback-only `server-agent local-bridge`. This module owns the browser side:
 * an ephemeral, non-extractable Ed25519 key, loopback permission probing, and
 * the bridge's first-frame ticket exchange. The SSH protocol itself is kept
 * behind the returned byte streams so a WASM engine can be attached without
 * ever exposing the signing key or the target ticket in a URL.
 */

export const BROWSER_SSH_BRIDGE_HOST = "127.0.0.1";
export const BROWSER_SSH_BRIDGE_PORT = 47_022;
export const BROWSER_SSH_BRIDGE_PATH = "/bridge/v1";
export const BROWSER_SSH_BRIDGE_CONNECT_TIMEOUT_MS = 10_000;

const ED25519 = "Ed25519" as const;
const SSH_ED25519 = "ssh-ed25519";

export type BrowserSshBridgeErrorCode =
  | "bridge_url_invalid"
  | "bridge_unreachable"
  | "bridge_auth_timeout"
  | "bridge_rejected"
  | "bridge_protocol_error"
  | "bridge_closed";

export class BrowserSshBridgeError extends Error {
  constructor(
    readonly code: BrowserSshBridgeErrorCode,
    message: string = code,
    readonly remoteCode?: string,
  ) {
    super(message);
    this.name = "BrowserSshBridgeError";
  }
}

export interface BrowserSshKeyPair {
  /** Private half is non-extractable and never leaves WebCrypto. */
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicKeyRaw: Uint8Array;
  publicKeyLine: string;
  fingerprintSha256: string;
}

export type BrowserSshBrowserFamily =
  | "chromium"
  | "firefox"
  | "safari"
  | "other";

export type LoopbackPermissionState = "granted" | "prompt" | "denied";

export interface BrowserSshCapabilities {
  secureContext: boolean;
  subtleCrypto: boolean;
  webSocket: boolean;
  ed25519: boolean;
}

export interface BrowserSshBridge {
  socket: WebSocket;
  bridgeUrl: string;
  keys: BrowserSshKeyPair;
  /** Resolves after the bridge confirms the ticket and starts relaying TCP. */
  ready: Promise<{ banner: Uint8Array }>;
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): void;
}

interface BridgeReadyFrame {
  type: "ready";
}

interface BridgeErrorFrame {
  type: "error";
  code?: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function base64NoPadding(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/=+$/, "");
}

function writeUint32(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value, false);
}

/** OpenSSH wire encoding for a string field. */
function sshString(bytes: Uint8Array): Uint8Array {
  const encoded = new TextEncoder().encode(SSH_ED25519);
  const output = new Uint8Array(4 + encoded.length + 4 + bytes.length);
  const view = new DataView(output.buffer);
  writeUint32(view, 0, encoded.length);
  output.set(encoded, 4);
  writeUint32(view, 4 + encoded.length, bytes.length);
  output.set(bytes, 8 + encoded.length);
  return output;
}

/**
 * Encodes the raw 32-byte Ed25519 public key as the OpenSSH public-key blob
 * (`string "ssh-ed25519" + string key`).
 */
export function encodeSshEd25519PublicKey(raw: Uint8Array): Uint8Array {
  if (raw.length !== 32) {
    throw new Error("Ed25519 public keys must be 32 bytes");
  }
  return sshString(raw);
}

/** SHA-256 fingerprint in the format `ssh-keygen -lf` prints. */
export async function sshEd25519FingerprintSha256(
  publicKeyBlob: Uint8Array,
): Promise<string> {
  const digestInput = publicKeyBlob.buffer.slice(
    publicKeyBlob.byteOffset,
    publicKeyBlob.byteOffset + publicKeyBlob.byteLength,
  ) as ArrayBuffer;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", digestInput),
  );
  return `SHA256:${base64NoPadding(digest)}`;
}

/**
 * Generates the ephemeral browser-direct key. The public half is exportable so
 * the control plane can sign a certificate; the private half stays
 * non-extractable inside WebCrypto.
 */
export async function generateBrowserSshKeyPair(): Promise<BrowserSshKeyPair> {
  const keyPair = (await crypto.subtle.generateKey({ name: ED25519 }, false, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const publicKeyRaw = new Uint8Array(
    await crypto.subtle.exportKey("raw", keyPair.publicKey),
  );
  const publicKeyBlob = encodeSshEd25519PublicKey(publicKeyRaw);
  const fingerprintSha256 = await sshEd25519FingerprintSha256(publicKeyBlob);

  return {
    privateKey: keyPair.privateKey,
    publicKey: keyPair.publicKey,
    publicKeyRaw,
    publicKeyLine: `${SSH_ED25519} ${bytesToBase64(publicKeyBlob)}`,
    fingerprintSha256,
  };
}

/** Returns a bridge URL only for an explicit loopback host. */
export function browserSshBridgeUrl(
  port = BROWSER_SSH_BRIDGE_PORT,
  host = BROWSER_SSH_BRIDGE_HOST,
): string {
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535 ||
    (host !== "127.0.0.1" && host !== "::1" && host !== "localhost")
  ) {
    throw new BrowserSshBridgeError("bridge_url_invalid");
  }
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return `ws://${formattedHost}:${port}${BROWSER_SSH_BRIDGE_PATH}`;
}

/**
 * `loopback-network` is a granular Local Network Access permission. Browsers
 * that reject the descriptor still prompt on the first user-gesture request,
 * so an unrecognized descriptor is treated as `prompt`.
 */
export async function queryLoopbackPermission(): Promise<LoopbackPermissionState> {
  if (typeof navigator === "undefined" || !navigator.permissions?.query) {
    return "prompt";
  }
  try {
    const status = await navigator.permissions.query({
      name: "loopback-network",
    } as unknown as PermissionDescriptor);
    return status.state;
  } catch {
    return "prompt";
  }
}

export function browserSshBrowserFamily(
  userAgent: string,
): BrowserSshBrowserFamily {
  if (/Edg\/|Chrome\/|Chromium\//i.test(userAgent)) return "chromium";
  if (/Firefox\//i.test(userAgent)) return "firefox";
  if (/Safari\//i.test(userAgent) && !/Chrome\//i.test(userAgent)) {
    return "safari";
  }
  return "other";
}

/**
 * Feature-detects the browser primitives browser-direct needs. Ed25519 support
 * is probed with a throwaway key because some browsers expose WebCrypto but do
 * not implement the curve.
 */
export async function probeBrowserSshCapabilities(): Promise<BrowserSshCapabilities> {
  if (typeof globalThis.crypto === "undefined") {
    return {
      secureContext: false,
      subtleCrypto: false,
      webSocket: false,
      ed25519: false,
    };
  }
  const secureContext =
    typeof window === "undefined" ? true : window.isSecureContext;
  const subtleCrypto = Boolean(globalThis.crypto.subtle);
  const webSocket = typeof WebSocket !== "undefined";
  let ed25519 = false;
  if (subtleCrypto) {
    try {
      await globalThis.crypto.subtle.generateKey({ name: ED25519 }, false, [
        "sign",
        "verify",
      ]);
      ed25519 = true;
    } catch {
      ed25519 = false;
    }
  }
  return { secureContext, subtleCrypto, webSocket, ed25519 };
}

function parseBridgeTextFrame(
  value: string,
): BridgeReadyFrame | BridgeErrorFrame {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new BrowserSshBridgeError("bridge_protocol_error");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new BrowserSshBridgeError("bridge_protocol_error");
  }
  const frame = parsed as { type?: unknown; code?: unknown };
  if (frame.type === "ready") {
    return { type: "ready" };
  }
  if (frame.type === "error" && typeof frame.code === "string") {
    return { type: "error", code: frame.code };
  }
  throw new BrowserSshBridgeError("bridge_protocol_error");
}

export interface OpenBrowserSshBridgeOptions {
  launchSecret: string;
  /** Compact JWS returned by `mintSshSessionTicket`. */
  targetTicket: string;
  bridgeUrl?: string;
  signal?: AbortSignal;
}

/**
 * Opens the local bridge and sends the launch secret + signed target ticket in
 * the first WebSocket frame. Binary frames remain raw TCP bytes for the SSH
 * engine; nothing secret is placed in the URL.
 */
export async function openBrowserSshBridge(
  options: OpenBrowserSshBridgeOptions,
): Promise<BrowserSshBridge> {
  const bridgeUrl = options.bridgeUrl ?? browserSshBridgeUrl();
  const keys = await generateBrowserSshKeyPair();
  const socket = new WebSocket(bridgeUrl);
  socket.binaryType = "arraybuffer";

  let readableController:
    | ReadableStreamDefaultController<Uint8Array>
    | undefined;
  let readyResolve: ((value: { banner: Uint8Array }) => void) | undefined;
  let readyReject: ((reason?: unknown) => void) | undefined;
  let bridgeReady = false;
  let banner = new Uint8Array();
  let closed = false;

  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      readableController = controller;
    },
  });
  const ready = new Promise<{ banner: Uint8Array }>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  const timeout = window.setTimeout(() => {
    if (bridgeReady) return;
    fail(new BrowserSshBridgeError("bridge_auth_timeout"));
  }, BROWSER_SSH_BRIDGE_CONNECT_TIMEOUT_MS);

  const fail = (error: BrowserSshBridgeError) => {
    if (closed) return;
    closed = true;
    window.clearTimeout(timeout);
    readyReject?.(error);
    readableController?.error(error);
    try {
      socket.close(1008, error.code);
    } catch {
      // The socket may already be closed.
    }
  };

  if (options.signal?.aborted) {
    fail(new BrowserSshBridgeError("bridge_closed"));
  } else {
    options.signal?.addEventListener(
      "abort",
      () => fail(new BrowserSshBridgeError("bridge_closed")),
      { once: true },
    );
  }

  socket.addEventListener("open", () => {
    if (closed) return;
    socket.send(
      JSON.stringify({
        type: "connect",
        secret: options.launchSecret,
        ticket: options.targetTicket,
      }),
    );
  });

  socket.addEventListener("message", (event) => {
    if (closed) return;
    if (typeof event.data === "string") {
      let frame: BridgeReadyFrame | BridgeErrorFrame;
      try {
        frame = parseBridgeTextFrame(event.data);
      } catch (error) {
        fail(
          error instanceof BrowserSshBridgeError
            ? error
            : new BrowserSshBridgeError("bridge_protocol_error"),
        );
        return;
      }
      if (frame.type === "error") {
        fail(
          new BrowserSshBridgeError("bridge_rejected", frame.code, frame.code),
        );
        return;
      }
      bridgeReady = true;
      window.clearTimeout(timeout);
      readyResolve?.({ banner });
      return;
    }
    let bytes: Uint8Array;
    if (event.data instanceof ArrayBuffer) {
      bytes = new Uint8Array(event.data);
    } else if (ArrayBuffer.isView(event.data)) {
      bytes = new Uint8Array(
        event.data.buffer,
        event.data.byteOffset,
        event.data.byteLength,
      );
    } else {
      fail(new BrowserSshBridgeError("bridge_protocol_error"));
      return;
    }
    if (!bridgeReady) {
      const combined = new Uint8Array(banner.length + bytes.length);
      combined.set(banner);
      combined.set(bytes, banner.length);
      banner = combined;
      return;
    }
    readableController?.enqueue(bytes);
  });

  socket.addEventListener("error", () => {
    fail(new BrowserSshBridgeError("bridge_unreachable"));
  });

  socket.addEventListener("close", () => {
    if (closed) return;
    closed = true;
    window.clearTimeout(timeout);
    readyReject?.(new BrowserSshBridgeError("bridge_closed"));
    readableController?.close();
  });

  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      if (closed || socket.readyState !== WebSocket.OPEN) {
        throw new BrowserSshBridgeError("bridge_closed");
      }
      const copy = new Uint8Array(chunk);
      socket.send(copy.buffer);
    },
    close() {
      if (socket.readyState === WebSocket.OPEN) {
        socket.close(1000, "browser_closed");
      }
    },
  });

  return {
    socket,
    bridgeUrl,
    keys,
    ready,
    readable,
    writable,
    close() {
      if (socket.readyState === WebSocket.OPEN) {
        socket.close(1000, "browser_closed");
      }
    },
  };
}

/**
 * The onboarding wizard may hand an ephemeral bootstrap secret to the first
 * terminal session after commit. It lives in a one-use in-memory map so it is
 * never sent through URL state, browser storage, or a server function.
 */
const ephemeralBootstrapPasswords = new Map<string, string>();

export function holdEphemeralSshBootstrapPassword(
  serverId: string,
  secret: string,
): void {
  if (!secret) return;
  ephemeralBootstrapPasswords.set(serverId, secret);
}

export function takeEphemeralSshBootstrapPassword(
  serverId: string,
): string | undefined {
  const secret = ephemeralBootstrapPasswords.get(serverId);
  ephemeralBootstrapPasswords.delete(serverId);
  return secret;
}

export function discardEphemeralSshBootstrapPassword(serverId: string): void {
  ephemeralBootstrapPasswords.delete(serverId);
}
