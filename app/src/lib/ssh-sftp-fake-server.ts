import type { SshChannel } from "@blossom/contracts/ssh";

/**
 * In-memory SFTP v3 server for tests. It speaks the wire format directly so
 * the client's framing, status mapping and handle lifecycle are exercised
 * end to end without an SSH host.
 */

type Node =
  | { kind: "file"; data: Uint8Array; mode: number }
  | { kind: "dir"; mode: number };

const STATUS = {
  OK: 0,
  EOF: 1,
  NO_SUCH_FILE: 2,
  PERMISSION_DENIED: 3,
  FAILURE: 4,
} as const;

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0);
  return out;
}

function u64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value));
  return out;
}

function str(value: string | Uint8Array): Uint8Array {
  const bytes =
    typeof value === "string" ? new TextEncoder().encode(value) : value;
  return concat([u32(bytes.length), bytes]);
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function createFakeSftpServer(options: {
  home?: string;
  files?: Record<string, string>;
  denyWrite?: (path: string) => boolean;
}) {
  const home = options.home ?? "/home/blossom-ops";
  const fs = new Map<string, Node>([
    ["/", { kind: "dir", mode: 0o755 }],
    ["/home", { kind: "dir", mode: 0o755 }],
    [home, { kind: "dir", mode: 0o750 }],
  ]);
  for (const [path, content] of Object.entries(options.files ?? {})) {
    const parts = path.split("/").filter(Boolean);
    for (let index = 1; index < parts.length; index += 1) {
      const dir = `/${parts.slice(0, index).join("/")}`;
      if (!fs.has(dir)) fs.set(dir, { kind: "dir", mode: 0o755 });
    }
    fs.set(path, {
      kind: "file",
      data: new TextEncoder().encode(content),
      mode: 0o644,
    });
  }
  const handles = new Map<
    string,
    { path: string; dir?: boolean; done?: boolean }
  >();
  let nextHandle = 1;
  const requests: number[] = [];

  const connect = (): SshChannel => {
    let toClient!: ReadableStreamDefaultController<Uint8Array>;
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        toClient = controller;
      },
    });
    const send = (type: number, body: Uint8Array) =>
      toClient.enqueue(
        concat([u32(body.length + 1), Uint8Array.of(type), body]),
      );
    const status = (id: number, code: number) =>
      send(101, concat([u32(id), u32(code), str(""), str("")]));
    const attrs = (node: Node) =>
      concat([
        u32(0x1 | 0x4 | 0x8),
        u64(node.kind === "file" ? node.data.length : 4096),
        u32((node.kind === "dir" ? 0o040000 : 0o100000) | node.mode),
        u32(0),
        u32(1_795_953_600),
      ]);

    let buffer = new Uint8Array(0);
    const handle = (packet: Uint8Array) => {
      const view = new DataView(
        packet.buffer,
        packet.byteOffset,
        packet.byteLength,
      );
      let offset = 1;
      const readU32 = () => {
        const value = view.getUint32(offset);
        offset += 4;
        return value;
      };
      const readU64 = () => {
        const value = Number(view.getBigUint64(offset));
        offset += 8;
        return value;
      };
      const readBytes = () => {
        const length = readU32();
        const value = packet.subarray(offset, offset + length);
        offset += length;
        return value;
      };
      const readStr = () => new TextDecoder().decode(readBytes());
      const type = packet[0]!;
      requests.push(type);
      if (type === 1) {
        send(2, u32(3));
        return;
      }
      const id = readU32();
      switch (type) {
        case 16: {
          const path = readStr();
          const resolved = path === "." ? home : path;
          send(
            104,
            concat([u32(id), u32(1), str(resolved), str(resolved), u32(0)]),
          );
          return;
        }
        case 7:
        case 17: {
          const node = fs.get(readStr());
          if (!node) return status(id, STATUS.NO_SUCH_FILE);
          return send(105, concat([u32(id), attrs(node)]));
        }
        case 11: {
          const path = readStr();
          if (fs.get(path)?.kind !== "dir")
            return status(id, STATUS.NO_SUCH_FILE);
          const key = String(nextHandle++);
          handles.set(key, { path, dir: true });
          return send(102, concat([u32(id), str(key)]));
        }
        case 12: {
          const entry = handles.get(new TextDecoder().decode(readBytes()));
          if (!entry || entry.done) return status(id, STATUS.EOF);
          entry.done = true;
          const prefix = entry.path === "/" ? "/" : `${entry.path}/`;
          const children = [...fs.entries()].filter(
            ([path]) =>
              path.startsWith(prefix) &&
              path !== entry.path &&
              !path.slice(prefix.length).includes("/"),
          );
          const names = [
            [".", fs.get(entry.path)!] as const,
            ...children.map(
              ([path, node]) => [path.slice(prefix.length), node] as const,
            ),
          ];
          return send(
            104,
            concat([
              u32(id),
              u32(names.length),
              ...names.flatMap(([name, node]) => [
                str(name),
                str(name),
                attrs(node),
              ]),
            ]),
          );
        }
        case 3: {
          const path = readStr();
          const flags = readU32();
          const write = (flags & 0x2) !== 0;
          if (write && options.denyWrite?.(path))
            return status(id, STATUS.PERMISSION_DENIED);
          const existing = fs.get(path);
          if (!existing && !(flags & 0x8))
            return status(id, STATUS.NO_SUCH_FILE);
          if (existing && flags & 0x20) return status(id, STATUS.FAILURE);
          if (!existing || flags & 0x10)
            fs.set(path, { kind: "file", data: new Uint8Array(), mode: 0o644 });
          const key = String(nextHandle++);
          handles.set(key, { path });
          return send(102, concat([u32(id), str(key)]));
        }
        case 5: {
          const entry = handles.get(new TextDecoder().decode(readBytes()));
          const position = readU64();
          const length = readU32();
          const node = entry ? fs.get(entry.path) : undefined;
          if (!node || node.kind !== "file") return status(id, STATUS.FAILURE);
          if (position >= node.data.length) return status(id, STATUS.EOF);
          return send(
            103,
            concat([
              u32(id),
              str(node.data.subarray(position, position + length)),
            ]),
          );
        }
        case 6: {
          const entry = handles.get(new TextDecoder().decode(readBytes()));
          const position = readU64();
          const data = readBytes();
          const node = entry ? fs.get(entry.path) : undefined;
          if (!node || node.kind !== "file") return status(id, STATUS.FAILURE);
          const next = new Uint8Array(
            Math.max(node.data.length, position + data.length),
          );
          next.set(node.data);
          next.set(data, position);
          node.data = next;
          return status(id, STATUS.OK);
        }
        case 4:
          handles.delete(new TextDecoder().decode(readBytes()));
          return status(id, STATUS.OK);
        case 14: {
          const path = readStr();
          if (fs.has(path)) return status(id, STATUS.FAILURE);
          fs.set(path, { kind: "dir", mode: 0o755 });
          return status(id, STATUS.OK);
        }
        case 18: {
          const from = readStr();
          const to = readStr();
          const node = fs.get(from);
          if (!node) return status(id, STATUS.NO_SUCH_FILE);
          fs.delete(from);
          fs.set(to, node);
          return status(id, STATUS.OK);
        }
        case 13:
        case 15: {
          const path = readStr();
          if (!fs.delete(path)) return status(id, STATUS.NO_SUCH_FILE);
          return status(id, STATUS.OK);
        }
        default:
          return status(id, 8);
      }
    };

    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        buffer = concat([buffer, chunk]);
        while (buffer.length >= 4) {
          const length = new DataView(
            buffer.buffer,
            buffer.byteOffset,
          ).getUint32(0);
          if (buffer.length < 4 + length) break;
          handle(buffer.slice(4, 4 + length));
          buffer = buffer.slice(4 + length);
        }
      },
    });

    let closed = false;
    return {
      readable,
      writable,
      async close() {
        if (closed) return;
        closed = true;
        try {
          toClient.close();
        } catch {
          // already closed
        }
      },
    };
  };
  return {
    connect,
    get channel() {
      return connect();
    },
    fs,
    requests,
    text: (path: string) => {
      const node = fs.get(path);
      return node?.kind === "file"
        ? new TextDecoder().decode(node.data)
        : undefined;
    },
  };
}
