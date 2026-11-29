import type { SshChannel } from "@blossom/contracts/ssh";
import {
  SSH_SFTP_TEXT_MAX_BYTES,
  type SshSftpEntry,
} from "@blossom/contracts/ssh-host-ops";

/**
 * A small SFTP v3 client (draft-ietf-secsh-filexfer-02) over the raw `sftp`
 * subsystem channel from `SshSession.openSftp()`. It always runs as the SSH
 * login user: Blossom never starts `sudo sftp-server`, so the remote OS
 * enforces that user's permissions. Remote status messages are never echoed;
 * failures map to the normalized {@link SftpErrorCode}s.
 */

const FXP = {
  INIT: 1,
  VERSION: 2,
  OPEN: 3,
  CLOSE: 4,
  READ: 5,
  WRITE: 6,
  LSTAT: 7,
  OPENDIR: 11,
  READDIR: 12,
  REMOVE: 13,
  MKDIR: 14,
  RMDIR: 15,
  REALPATH: 16,
  STAT: 17,
  RENAME: 18,
  STATUS: 101,
  HANDLE: 102,
  DATA: 103,
  NAME: 104,
  ATTRS: 105,
} as const;

const FX_OK = 0;
const FX_EOF = 1;
const ATTR_SIZE = 0x1;
const ATTR_UIDGID = 0x2;
const ATTR_PERMISSIONS = 0x4;
const ATTR_ACMODTIME = 0x8;
const ATTR_EXTENDED = 0x80000000;

export const SFTP_OPEN = {
  READ: 0x1,
  WRITE: 0x2,
  CREAT: 0x8,
  TRUNC: 0x10,
  EXCL: 0x20,
} as const;

/** Largest incoming packet accepted; READ requests stay far below it. */
const MAX_PACKET_BYTES = 256 * 1024;
export const SFTP_CHUNK_BYTES = 32 * 1024;

export type SftpErrorCode =
  | "no_such_file"
  | "permission_denied"
  | "failure"
  | "bad_message"
  | "connection_lost"
  | "unsupported"
  | "too_large"
  | "invalid_path";

const STATUS_CODES: Record<number, SftpErrorCode> = {
  2: "no_such_file",
  3: "permission_denied",
  4: "failure",
  5: "bad_message",
  6: "connection_lost",
  7: "connection_lost",
  8: "unsupported",
};

export class SftpError extends Error {
  constructor(readonly code: SftpErrorCode) {
    super(`SFTP ${code.replaceAll("_", " ")}`);
    this.name = "SftpError";
  }
}

export interface SftpAttributes {
  size: number | null;
  uid: number | null;
  gid: number | null;
  permissions: number | null;
  mtime: number | null;
}

// --- Encoding ---

class Writer {
  private parts: Uint8Array[] = [];

  byte(value: number): this {
    this.parts.push(Uint8Array.of(value));
    return this;
  }

  uint32(value: number): this {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value >>> 0);
    this.parts.push(bytes);
    return this;
  }

  uint64(value: number): this {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigUint64(0, BigInt(value));
    this.parts.push(bytes);
    return this;
  }

  string(value: string | Uint8Array): this {
    const bytes =
      typeof value === "string" ? new TextEncoder().encode(value) : value;
    this.uint32(bytes.length);
    this.parts.push(bytes);
    return this;
  }

  attrs(attrs: { permissions?: number } = {}): this {
    if (attrs.permissions === undefined) return this.uint32(0);
    return this.uint32(ATTR_PERMISSIONS).uint32(attrs.permissions);
  }

  packet(type: number): Uint8Array {
    const body = concat(this.parts);
    const out = new Uint8Array(5 + body.length);
    new DataView(out.buffer).setUint32(0, body.length + 1);
    out[4] = type;
    out.set(body, 5);
    return out;
  }
}

class Reader {
  private offset = 0;
  private readonly view: DataView;

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private need(length: number): void {
    if (this.offset + length > this.bytes.length)
      throw new SftpError("bad_message");
  }

  uint32(): number {
    this.need(4);
    const value = this.view.getUint32(this.offset);
    this.offset += 4;
    return value;
  }

  uint64(): number {
    this.need(8);
    const value = this.view.getBigUint64(this.offset);
    this.offset += 8;
    return Number(value);
  }

  bytesString(): Uint8Array {
    const length = this.uint32();
    this.need(length);
    const value = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  string(): string {
    return new TextDecoder().decode(this.bytesString());
  }

  attrs(): SftpAttributes {
    const flags = this.uint32();
    const attrs: SftpAttributes = {
      size: null,
      uid: null,
      gid: null,
      permissions: null,
      mtime: null,
    };
    if (flags & ATTR_SIZE) attrs.size = this.uint64();
    if (flags & ATTR_UIDGID) {
      attrs.uid = this.uint32();
      attrs.gid = this.uint32();
    }
    if (flags & ATTR_PERMISSIONS) attrs.permissions = this.uint32();
    if (flags & ATTR_ACMODTIME) {
      this.uint32();
      attrs.mtime = this.uint32();
    }
    if (flags & ATTR_EXTENDED) {
      const count = this.uint32();
      for (let index = 0; index < count; index += 1) {
        this.bytesString();
        this.bytesString();
      }
    }
    return attrs;
  }
}

function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// --- Paths ---

/** Normalizes a POSIX path; `~` and relative paths resolve against `home`. */
export function normalizeSftpPath(input: string, home: string): string {
  if (input.length === 0 || input.length > 4096 || input.includes("\0")) {
    throw new SftpError("invalid_path");
  }
  const base =
    input === "~" || input.startsWith("~/")
      ? `${home}/${input.slice(2)}`
      : input;
  const absolute = base.startsWith("/") ? base : `${home}/${base}`;
  const segments: string[] = [];
  for (const segment of absolute.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

/** Files whose edits can lock Blossom (or the operator) out of the host. */
export function isSensitiveSftpPath(path: string): boolean {
  return (
    /\/\.ssh(\/(authorized_keys2?|config|rc|environment|id_[^/]+))?$/.test(
      path,
    ) ||
    /^\/etc\/ssh(\/|$)/.test(path) ||
    /^\/etc\/sudoers(\.d)?(\/|$)/.test(path)
  );
}

const AUTHORIZED_KEY_LINE =
  /^(?:\S+\s+)?(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com|ssh-ed25519-cert-v01@openssh\.com|cert-authority\s+\S+)\s+[A-Za-z0-9+/]+={0,2}(?:\s.*)?$/;

/**
 * Validates an `authorized_keys` body before it is written: every
 * non-comment line must be a key, and at least one key must remain so the
 * write cannot lock the login user out.
 */
export function validateAuthorizedKeys(
  text: string,
): { ok: true } | { ok: false; line: number | null } {
  let keys = 0;
  const lines = text.split("\n");
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (!AUTHORIZED_KEY_LINE.test(line)) return { ok: false, line: index + 1 };
    keys += 1;
  }
  return keys > 0 ? { ok: true } : { ok: false, line: null };
}

// --- Client ---

interface Pending {
  resolve(packet: { type: number; body: Reader }): void;
  reject(error: Error): void;
}

export class SftpClient {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private buffer = new Uint8Array(0);
  private closed = false;
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private versionWaiter: Pending | null = null;
  private home = "/";

  private constructor(private readonly channel: SshChannel) {
    this.writer = channel.writable.getWriter();
    void this.readLoop();
  }

  static async open(channel: SshChannel): Promise<SftpClient> {
    const client = new SftpClient(channel);
    const version = new Promise<{ type: number; body: Reader }>(
      (resolve, reject) => {
        client.versionWaiter = { resolve, reject };
      },
    );
    await client.send(new Writer().uint32(3).packet(FXP.INIT));
    const reply = await version;
    if (reply.type !== FXP.VERSION) throw new SftpError("bad_message");
    client.home = await client.realpath(".");
    return client;
  }

  get homeDirectory(): string {
    return this.home;
  }

  resolve(path: string): string {
    return normalizeSftpPath(path, this.home);
  }

  private async send(packet: Uint8Array): Promise<void> {
    if (this.closed) throw new SftpError("connection_lost");
    await this.writer.write(packet);
  }

  private async readLoop(): Promise<void> {
    const reader = this.channel.readable.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        this.buffer = concat([this.buffer, value]);
        while (this.buffer.length >= 4) {
          const length = new DataView(
            this.buffer.buffer,
            this.buffer.byteOffset,
          ).getUint32(0);
          if (length < 1 || length > MAX_PACKET_BYTES)
            throw new SftpError("bad_message");
          if (this.buffer.length < 4 + length) break;
          const packet = this.buffer.subarray(4, 4 + length);
          this.buffer = this.buffer.slice(4 + length);
          this.dispatch(packet);
        }
      }
      this.fail(new SftpError("connection_lost"));
    } catch (error) {
      this.fail(
        error instanceof SftpError ? error : new SftpError("connection_lost"),
      );
    } finally {
      reader.releaseLock();
    }
  }

  private dispatch(packet: Uint8Array): void {
    const type = packet[0]!;
    const body = new Reader(packet.subarray(1));
    if (type === FXP.VERSION) {
      this.versionWaiter?.resolve({ type, body });
      this.versionWaiter = null;
      return;
    }
    const id = body.uint32();
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    pending.resolve({ type, body });
  }

  private fail(error: Error): void {
    this.closed = true;
    this.versionWaiter?.reject(error);
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  private async request(type: number, build: (writer: Writer) => Writer) {
    const id = this.nextId++;
    const reply = new Promise<{ type: number; body: Reader }>(
      (resolve, reject) => {
        this.pending.set(id, { resolve, reject });
      },
    );
    await this.send(build(new Writer().uint32(id)).packet(type));
    return reply;
  }

  private static statusOf(reply: { type: number; body: Reader }): number {
    if (reply.type !== FXP.STATUS) throw new SftpError("bad_message");
    return reply.body.uint32();
  }

  private static expectOk(reply: { type: number; body: Reader }): void {
    const code = SftpClient.statusOf(reply);
    if (code !== FX_OK) throw new SftpError(STATUS_CODES[code] ?? "failure");
  }

  private static expect(
    reply: { type: number; body: Reader },
    type: number,
  ): Reader {
    if (reply.type === FXP.STATUS) {
      const code = reply.body.uint32();
      throw new SftpError(STATUS_CODES[code] ?? "failure");
    }
    if (reply.type !== type) throw new SftpError("bad_message");
    return reply.body;
  }

  async realpath(path: string): Promise<string> {
    const body = SftpClient.expect(
      await this.request(FXP.REALPATH, (w) => w.string(path)),
      FXP.NAME,
    );
    if (body.uint32() < 1) throw new SftpError("bad_message");
    return body.string();
  }

  async stat(
    path: string,
    options: { follow?: boolean } = {},
  ): Promise<SftpAttributes> {
    const type = options.follow === false ? FXP.LSTAT : FXP.STAT;
    return SftpClient.expect(
      await this.request(type, (w) => w.string(path)),
      FXP.ATTRS,
    ).attrs();
  }

  private async openHandle(
    path: string,
    flags: number,
    permissions?: number,
  ): Promise<Uint8Array> {
    const reply = await this.request(FXP.OPEN, (w) =>
      w
        .string(path)
        .uint32(flags)
        .attrs(permissions === undefined ? {} : { permissions }),
    );
    return SftpClient.expect(reply, FXP.HANDLE).bytesString().slice();
  }

  private async closeHandle(handle: Uint8Array): Promise<void> {
    SftpClient.expectOk(await this.request(FXP.CLOSE, (w) => w.string(handle)));
  }

  async list(
    path: string,
    options: { limit?: number } = {},
  ): Promise<SshSftpEntry[]> {
    const limit = options.limit ?? 5000;
    const reply = await this.request(FXP.OPENDIR, (w) => w.string(path));
    const handle = SftpClient.expect(reply, FXP.HANDLE).bytesString().slice();
    const entries: SshSftpEntry[] = [];
    try {
      while (entries.length < limit) {
        const next = await this.request(FXP.READDIR, (w) => w.string(handle));
        if (next.type === FXP.STATUS) {
          const code = next.body.uint32();
          if (code === FX_EOF) break;
          throw new SftpError(STATUS_CODES[code] ?? "failure");
        }
        const body = SftpClient.expect(next, FXP.NAME);
        const count = body.uint32();
        for (let index = 0; index < count; index += 1) {
          const name = body.string();
          body.string();
          const attrs = body.attrs();
          if (name === "." || name === "..") continue;
          const child = path === "/" ? `/${name}` : `${path}/${name}`;
          entries.push(toEntry(name, child, attrs));
        }
      }
    } finally {
      await this.closeHandle(handle).catch(() => undefined);
    }
    return entries.sort((a, b) =>
      a.type === b.type
        ? a.name.localeCompare(b.name)
        : a.type === "directory"
          ? -1
          : 1,
    );
  }

  /** Streams a file in fixed chunks; the stream closes the handle at the end. */
  async createReadStream(path: string): Promise<ReadableStream<Uint8Array>> {
    const handle = await this.openHandle(path, SFTP_OPEN.READ);
    let offset = 0;
    let done = false;
    const finish = async () => {
      if (done) return;
      done = true;
      await this.closeHandle(handle).catch(() => undefined);
    };
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const reply = await this.request(FXP.READ, (w) =>
          w.string(handle).uint64(offset).uint32(SFTP_CHUNK_BYTES),
        );
        if (reply.type === FXP.STATUS) {
          const code = reply.body.uint32();
          await finish();
          if (code === FX_EOF) controller.close();
          else controller.error(new SftpError(STATUS_CODES[code] ?? "failure"));
          return;
        }
        const data = SftpClient.expect(reply, FXP.DATA).bytesString().slice();
        offset += data.length;
        controller.enqueue(data);
      },
      cancel: finish,
    });
  }

  /** Reads at most `maxBytes`; larger files fail with `too_large`. */
  async readFile(
    path: string,
    maxBytes = SSH_SFTP_TEXT_MAX_BYTES,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const attrs = await this.stat(path);
    if (attrs.size !== null && attrs.size > maxBytes)
      throw new SftpError("too_large");
    const stream = await this.createReadStream(path);
    const reader = stream.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > maxBytes) {
          await reader.cancel();
          throw new SftpError("too_large");
        }
        parts.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return concat(parts);
  }

  /** Writes a stream (or bytes) to `path`, truncating; returns bytes written. */
  async writeFile(
    path: string,
    data: Uint8Array | ReadableStream<Uint8Array>,
    options: {
      maxBytes?: number;
      exclusive?: boolean;
      permissions?: number;
    } = {},
  ): Promise<number> {
    const flags =
      SFTP_OPEN.WRITE |
      SFTP_OPEN.CREAT |
      (options.exclusive ? SFTP_OPEN.EXCL : SFTP_OPEN.TRUNC);
    const handle = await this.openHandle(
      path,
      flags,
      options.permissions ?? 0o644,
    );
    let offset = 0;
    try {
      const write = async (chunk: Uint8Array) => {
        for (let start = 0; start < chunk.length; start += SFTP_CHUNK_BYTES) {
          const part = chunk.subarray(start, start + SFTP_CHUNK_BYTES);
          if (
            options.maxBytes !== undefined &&
            offset + part.length > options.maxBytes
          ) {
            throw new SftpError("too_large");
          }
          SftpClient.expectOk(
            await this.request(FXP.WRITE, (w) =>
              w.string(handle).uint64(offset).string(part),
            ),
          );
          offset += part.length;
        }
      };
      if (data instanceof Uint8Array) {
        await write(data);
      } else {
        const reader = data.getReader();
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            await write(value);
          }
        } finally {
          reader.releaseLock();
        }
      }
    } finally {
      await this.closeHandle(handle).catch(() => undefined);
    }
    return offset;
  }

  async mkdir(path: string): Promise<void> {
    SftpClient.expectOk(
      await this.request(FXP.MKDIR, (w) =>
        w.string(path).attrs({ permissions: 0o755 }),
      ),
    );
  }

  async rename(from: string, to: string): Promise<void> {
    SftpClient.expectOk(
      await this.request(FXP.RENAME, (w) => w.string(from).string(to)),
    );
  }

  async remove(path: string): Promise<void> {
    SftpClient.expectOk(await this.request(FXP.REMOVE, (w) => w.string(path)));
  }

  async rmdir(path: string): Promise<void> {
    SftpClient.expectOk(await this.request(FXP.RMDIR, (w) => w.string(path)));
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.writer.close().catch(() => undefined);
    await this.channel.close().catch(() => undefined);
  }
}

const S_IFMT = 0o170000;

function toEntry(
  name: string,
  path: string,
  attrs: SftpAttributes,
): SshSftpEntry {
  const kind = attrs.permissions === null ? null : attrs.permissions & S_IFMT;
  const type =
    kind === 0o040000
      ? "directory"
      : kind === 0o100000
        ? "file"
        : kind === 0o120000
          ? "symlink"
          : "other";
  return {
    name,
    path,
    type,
    size: attrs.size,
    mode: attrs.permissions === null ? null : attrs.permissions & 0o7777,
    modifiedAt:
      attrs.mtime === null ? null : new Date(attrs.mtime * 1000).toISOString(),
    sensitive: isSensitiveSftpPath(path),
  };
}

export function sftpEntryFromStat(
  path: string,
  attrs: SftpAttributes,
): SshSftpEntry {
  return toEntry(path.split("/").pop() || "/", path, attrs);
}
