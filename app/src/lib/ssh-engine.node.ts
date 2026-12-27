import {
  SSH_HOST_KEY_ALGORITHMS,
  type PinnedHostKey,
  type SshChannel,
  type SshEngine,
  type SshExecOptions,
  type SshExecResult,
  type SshExecStream,
  type SshHostKeyAlgorithm,
  type SshOpenSessionOptions,
  type SshPtyChannel,
  type SshSession,
} from "@blossom/contracts/ssh";
import { Readable, Writable } from "node:stream";
import { Client, type ClientChannel } from "ssh2";

import { decryptSshSecret, sshCredentialMasterKey } from "@/lib/ssh-crypto";
import { SshEngineError } from "@/lib/ssh-engine-errors";
import {
  ed25519PrivateKeyToOpenSsh,
  sshFingerprintSha256,
} from "@/lib/ssh-keygen";

/**
 * Phase 1b engine for Node/Docker deployments: `ssh2` in-process, no external
 * relay. This module is only reachable through the `DEPLOY_TARGET=node` Vite
 * alias; it must never be imported by a Cloudflare or Vercel bundle.
 */

interface OpenSshSessionOptions extends SshOpenSessionOptions {
  /** Ephemeral bootstrap password; memory-only, never audited. */
  password?: string;
}

function toSshChannel(channel: ClientChannel): SshChannel {
  return {
    readable: Readable.toWeb(channel) as unknown as ReadableStream<Uint8Array>,
    writable: Writable.toWeb(channel) as unknown as WritableStream<Uint8Array>,
    async close() {
      channel.end();
      channel.destroy();
    },
  };
}

function hostKeyFingerprint(key: Buffer): string {
  return sshFingerprintSha256(key);
}

function parsePresentedHostKey(key: Buffer): PinnedHostKey | null {
  if (key.length < 4) return null;
  const typeLength = key.readUInt32BE(0);
  if (typeLength <= 0 || typeLength > key.length - 4) return null;
  const algorithm = key.subarray(4, 4 + typeLength).toString("utf8");
  if (!(SSH_HOST_KEY_ALGORITHMS as readonly string[]).includes(algorithm)) {
    return null;
  }
  return {
    algorithm: algorithm as SshHostKeyAlgorithm,
    publicKey: key.toString("base64"),
    fingerprintSha256: hostKeyFingerprint(key),
    source: "tofu",
    pinnedAt: new Date().toISOString(),
  };
}

function buildHostVerifier(options: OpenSshSessionOptions): {
  algorithms?: { serverHostKey: SshHostKeyAlgorithm[] };
  hostVerifier: (key: Buffer) => boolean;
} {
  const pinned = options.pinnedHostKeys;
  if (pinned.length === 0) {
    if (!options.allowTofu) {
      throw new SshEngineError(
        "host_key_mismatch",
        "No host keys are pinned for this server",
      );
    }
    return {
      hostVerifier: (key: Buffer) => {
        const captured = parsePresentedHostKey(key);
        if (!captured) return false;
        options.onHostKeyPinned?.(captured);
        return true;
      },
    };
  }
  return {
    algorithms: {
      serverHostKey: [...new Set(pinned.map((key) => key.algorithm))],
    },
    hostVerifier: (key: Buffer) => {
      const fingerprint = hostKeyFingerprint(key);
      return pinned.some(
        (pinnedKey) => pinnedKey.fingerprintSha256 === fingerprint,
      );
    },
  };
}

function connect(
  client: Client,
  config: Parameters<Client["connect"]>[0],
): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      client.removeListener("ready", onReady);
      reject(
        new SshEngineError(
          /timed out/i.test(error.message)
            ? "connect_timeout"
            : /handshake failed|host key|verification failed/i.test(
                  error.message,
                )
              ? "host_key_mismatch"
              : /authentication/i.test(error.message)
                ? "auth_failed"
                : "connect_refused",
          "Unable to establish the SSH connection",
        ),
      );
    };
    const onReady = () => {
      client.removeListener("error", onError);
      resolve();
    };
    client.once("error", onError);
    client.once("ready", onReady);
    client.connect(config);
  });
}

/** Loads and decrypts a stored static key. */
async function loadStaticPrivateKey(sshKeyId: string): Promise<string> {
  const { db } = await import("@/db");
  const { sshKey } = await import("@/db/ssh-schema");
  const { eq } = await import("drizzle-orm");
  const [row] = await db
    .select()
    .from(sshKey)
    .where(eq(sshKey.id, sshKeyId))
    .limit(1);
  if (!row) {
    throw new SshEngineError("auth_failed", "SSH key not found");
  }
  const rawKey = decryptSshSecret(
    row.privateKeyCiphertext,
    { kind: "ssh_key", id: row.id, version: row.keyVersion },
    sshCredentialMasterKey(),
  );
  // `ssh2` rejects PKCS#8 PEM for Ed25519; convert in memory to OpenSSH format.
  return row.algorithm === "ssh-ed25519"
    ? ed25519PrivateKeyToOpenSsh(rawKey)
    : rawKey;
}

export class NodeSshEngine implements SshEngine {
  async openSession(options: OpenSshSessionOptions): Promise<SshSession> {
    const verification = buildHostVerifier(options);
    if (options.password) {
      const client = new Client();
      await connect(client, {
        host: options.host,
        port: options.port,
        username: options.username,
        password: options.password,
        tryKeyboard: false,
        readyTimeout: options.connectTimeoutMs ?? 10_000,
        ...verification,
      });
      return new NodeSshSession(client);
    }
    if (options.authStrategy === "ca") {
      throw new SshEngineError(
        "unsupported",
        "Certificate authentication is no longer supported; switch this host to static_key",
      );
    }
    if (!options.sshKeyId) {
      throw new SshEngineError("auth_failed", "Static key id is required");
    }
    const privateKey = await loadStaticPrivateKey(options.sshKeyId);
    const client = new Client();
    await connect(client, {
      host: options.host,
      port: options.port,
      username: options.username,
      privateKey,
      readyTimeout: options.connectTimeoutMs ?? 10_000,
      ...verification,
    });
    return new NodeSshSession(client);
  }
}

class NodeSshSession implements SshSession {
  constructor(private readonly client: Client) {}

  exec(command: string, options: SshExecOptions = {}): Promise<SshExecResult> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error: Error | null, result?: SshExecResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result!);
      };
      const timer = setTimeout(
        () =>
          finish(new SshEngineError("connect_timeout", "SSH exec timed out")),
        options.timeoutMs ?? 30_000,
      );
      this.client.exec(command, (error, channel) => {
        if (error) {
          finish(new SshEngineError("internal", "SSH exec failed"));
          return;
        }
        const stdout: Uint8Array[] = [];
        const stderr: Uint8Array[] = [];
        channel.on("data", (chunk: Buffer) => stdout.push(chunk));
        channel.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
        channel.on("close", (code: number | null, signal: string | null) => {
          finish(null, {
            exitCode: code,
            exitSignal: signal,
            stdout: new Uint8Array(Buffer.concat(stdout)),
            stderr: new Uint8Array(Buffer.concat(stderr)),
          });
        });
        if (options.stdin !== undefined) channel.write(options.stdin);
        channel.end();
      });
    });
  }

  openPty(cols: number, rows: number): Promise<SshPtyChannel> {
    return new Promise((resolve, reject) => {
      this.client.shell(
        {
          term: "xterm-256color",
          cols,
          rows,
          width: cols * 8,
          height: rows * 16,
        },
        (error, channel) => {
          if (error) {
            reject(new SshEngineError("internal", "PTY channel failed"));
            return;
          }
          const base = toSshChannel(channel);
          resolve({
            ...base,
            async resize(nextCols: number, nextRows: number) {
              channel.setWindow(
                nextRows,
                nextCols,
                nextRows * 16,
                nextCols * 8,
              );
            },
            exited: new Promise((done) => {
              channel.on(
                "close",
                (code: number | null, signal: string | null) =>
                  done({ exitCode: code, exitSignal: signal }),
              );
            }),
          });
        },
      );
    });
  }

  execStream(command: string): Promise<SshExecStream> {
    return new Promise((resolve, reject) => {
      this.client.exec(command, (error, channel) => {
        if (error) {
          reject(new SshEngineError("internal", "SSH exec failed"));
          return;
        }
        resolve({
          ...toSshChannel(channel),
          exited: new Promise((done) => {
            channel.on("close", (code: number | null, signal: string | null) =>
              done({ exitCode: code, exitSignal: signal }),
            );
          }),
        });
      });
    });
  }

  /** The raw `sftp` subsystem as the login user; no `sudo sftp-server`. */
  openSftp(): Promise<SshChannel> {
    return new Promise((resolve, reject) => {
      this.client.subsys("sftp", (error, channel) => {
        if (error) {
          reject(new SshEngineError("internal", "SFTP subsystem failed"));
          return;
        }
        resolve(toSshChannel(channel));
      });
    });
  }

  directTcpip(targetHost: string, targetPort: number): Promise<SshChannel> {
    return new Promise((resolve, reject) => {
      this.client.forwardOut(
        "127.0.0.1",
        0,
        targetHost,
        targetPort,
        (error, channel) => {
          if (error) {
            reject(new SshEngineError("internal", "direct-tcpip failed"));
            return;
          }
          resolve(toSshChannel(channel));
        },
      );
    });
  }

  async close(): Promise<void> {
    this.client.end();
  }
}
