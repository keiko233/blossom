import { SSH_SFTP_TEXT_MAX_BYTES } from "@blossom/contracts/ssh-host-ops";
import { z } from "zod";

import type { AdminPtyAuthSession } from "@/lib/admin-pty-route";
import { getClientIp } from "@/lib/client-ip";
import {
  loadServerSshTarget,
  openServerSshSession,
  type ServerSshTarget,
} from "@/lib/ssh-server-session";
import {
  isSensitiveSftpPath,
  SftpClient,
  SftpError,
  sftpEntryFromStat,
  validateAuthorizedKeys,
} from "@/lib/ssh-sftp";
import { evaluateSshStepUp } from "@/lib/ssh-step-up";
import {
  recordSshSftpEvent,
  type SshSftpAuditEvent,
} from "@/query/ssh-sftp-audit";

/**
 * Login-user-only SFTP routes: `/api/admin/servers/$id/ssh/sftp/$op`.
 *
 * - GET  `list|stat|download|read` (`?path=`)
 * - POST `upload|write` (`?path=`, raw body), `mkdir|rename|delete` (JSON)
 *
 * Every response that carries remote bytes is untrusted: `nosniff`,
 * `Content-Security-Policy: sandbox`, `no-store`, `attachment` downloads with
 * RFC 5987 filenames, and `text/plain` (never HTML) for the bounded editor.
 * Sensitive paths (`~/.ssh/authorized_keys`, `/etc/ssh`, sudoers) are flagged
 * and writes to them need explicit confirmation; `authorized_keys` content is
 * validated so a write cannot lock the login user out. Mutations require a
 * same-origin request and a fresh step-up. The audit trail stores metadata
 * only, never file contents.
 */

export const SFTP_GET_OPS = ["list", "stat", "download", "read"] as const;
export const SFTP_POST_OPS = [
  "upload",
  "write",
  "mkdir",
  "rename",
  "delete",
] as const;
export type SftpOp =
  | (typeof SFTP_GET_OPS)[number]
  | (typeof SFTP_POST_OPS)[number];

/** Upper bound for a relayed upload; serverless platforms cap bodies lower. */
export const SFTP_UPLOAD_MAX_BYTES = 64 * 1024 * 1024;
export const SFTP_CONFIRM_SENSITIVE_HEADER = "x-blossom-confirm-sensitive";

export interface SshSftpRouteDependencies {
  authenticate(request: Request): Promise<AdminPtyAuthSession | null>;
  loadTarget(serverId: string): Promise<ServerSshTarget | null>;
  openClient(target: ServerSshTarget): Promise<SftpClient>;
  audit(event: SshSftpAuditEvent): Promise<void>;
}

const defaultDependencies: SshSftpRouteDependencies = {
  async authenticate(request) {
    const { getAuth } = await import("@/lib/auth");
    const session = await getAuth().api.getSession({
      headers: request.headers,
      query: { disableRefresh: true },
    });
    return session?.user.role === "admin" ? session : null;
  },
  loadTarget: (serverId) => loadServerSshTarget(serverId),
  async openClient(target) {
    const session = await openServerSshSession(target);
    try {
      const client = await SftpClient.open(await session.openSftp());
      const close = client.close.bind(client);
      client.close = async () => {
        await close();
        await session.close().catch(() => undefined);
      };
      return client;
    } catch (error) {
      await session.close().catch(() => undefined);
      throw error;
    }
  },
  audit: recordSshSftpEvent,
};

const UNTRUSTED_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "content-security-policy": "sandbox",
  "referrer-policy": "no-referrer",
} as const;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: UNTRUSTED_HEADERS });
}

function error(status: number, code: string): Response {
  return json({ error: code }, status);
}

/** `attachment` with an ASCII fallback and an RFC 5987 `filename*`. */
export function contentDisposition(filename: string): string {
  const name = filename.length > 0 ? filename : "download";
  const ascii =
    name.replace(/[^\x20-\x7e]|["\\%;]/g, "_").slice(0, 200) || "download";
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** Same-origin check for cookie-authenticated HTTP requests. */
export function isSameOriginRequest(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = request.headers.get("origin");
  if (!origin) return request.method === "GET";
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

const mkdirBodySchema = z
  .object({ path: z.string().min(1).max(4096) })
  .strict();
const renameBodySchema = z
  .object({
    from: z.string().min(1).max(4096),
    to: z.string().min(1).max(4096),
  })
  .strict();
const deleteBodySchema = z
  .object({
    path: z.string().min(1).max(4096),
    directory: z.boolean().default(false),
  })
  .strict();

function sftpStatus(code: SftpError["code"]): number {
  switch (code) {
    case "no_such_file":
      return 404;
    case "permission_denied":
      return 403;
    case "too_large":
      return 413;
    case "invalid_path":
    case "bad_message":
      return 400;
    case "unsupported":
      return 501;
    default:
      return 502;
  }
}

async function readBounded(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Counts streamed bytes and fails the stream past `max`. */
function boundedStream(
  body: ReadableStream<Uint8Array>,
  max: number,
): ReadableStream<Uint8Array> {
  let total = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.length;
        if (total > max) controller.error(new SftpError("too_large"));
        else controller.enqueue(chunk);
      },
    }),
  );
}

export async function handleSshSftpRequest(
  request: Request,
  options: { serverId: string; op: string },
  dependencies: SshSftpRouteDependencies = defaultDependencies,
): Promise<Response> {
  const isGet = request.method === "GET";
  const op = options.op as SftpOp;
  const allowed: readonly string[] = isGet ? SFTP_GET_OPS : SFTP_POST_OPS;
  if (!allowed.includes(op)) return error(404, "unknown_operation");
  if (!isSameOriginRequest(request)) return error(403, "cross_origin");

  const auth = await dependencies.authenticate(request);
  if (!auth || (auth.session.impersonatedBy ?? null) !== null)
    return error(403, "forbidden");
  if (!isGet && !evaluateSshStepUp(auth).ok)
    return error(403, "step_up_required");

  const target = await dependencies.loadTarget(options.serverId);
  if (!target) return error(404, "not_found");
  if (!target.serverEnabled || !target.sshEnabled)
    return error(409, "disabled");

  const url = new URL(request.url);
  const startedAt = new Date();
  const actor = {
    id: auth.user.id,
    email: auth.user.email ?? null,
    impersonatedBy: null,
    ip: getClientIp(request),
    userAgent: request.headers.get("user-agent"),
  };

  let client: SftpClient;
  try {
    client = await dependencies.openClient(target);
  } catch (cause) {
    const code =
      typeof cause === "object" &&
      cause !== null &&
      typeof (cause as { code?: unknown }).code === "string"
        ? (cause as { code: string }).code
        : "unavailable";
    return error(code === "unsupported" ? 501 : 502, code);
  }

  let audit: Omit<
    SshSftpAuditEvent,
    "failed" | "actor" | "startedAt" | "serverId"
  > | null = null;
  let keepOpen = false;
  let refusal: string | null = null;
  const refuse = (
    status: number,
    code: string,
    extra: Record<string, unknown> = {},
  ) => {
    refusal = code;
    return json({ error: code, ...extra }, status);
  };
  try {
    const pathParam = () => client.resolve(url.searchParams.get("path") ?? "~");
    const confirmed = () =>
      request.headers.get(SFTP_CONFIRM_SENSITIVE_HEADER) === "1" ||
      url.searchParams.get("confirmSensitive") === "1";

    switch (op) {
      case "list": {
        const path = pathParam();
        return json({
          path,
          home: client.homeDirectory,
          entries: await client.list(path),
        });
      }
      case "stat": {
        const path = pathParam();
        return json(
          sftpEntryFromStat(path, await client.stat(path, { follow: false })),
        );
      }
      case "download": {
        const path = pathParam();
        const attrs = await client.stat(path);
        audit = {
          op,
          path,
          bytes: attrs.size ?? undefined,
          sensitive: isSensitiveSftpPath(path),
        };
        const stream = await client.createReadStream(path);
        keepOpen = true;
        const reader = stream.getReader();
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { value, done } = await reader.read();
              if (done) {
                controller.close();
                await client.close();
              } else {
                controller.enqueue(value);
              }
            } catch (cause) {
              controller.error(cause);
              await client.close();
            }
          },
          async cancel() {
            await reader.cancel().catch(() => undefined);
            await client.close();
          },
        });
        await dependencies
          .audit({
            ...audit,
            serverId: target.serverId,
            failed: false,
            actor,
            startedAt,
          })
          .catch(() => undefined);
        audit = null;
        return new Response(body, {
          headers: {
            ...UNTRUSTED_HEADERS,
            "content-type": "application/octet-stream",
            "content-disposition": contentDisposition(
              path.split("/").pop() ?? "",
            ),
            ...(attrs.size === null
              ? {}
              : { "content-length": String(attrs.size) }),
          },
        });
      }
      case "read": {
        const path = pathParam();
        const sensitive = isSensitiveSftpPath(path);
        audit = { op, path, sensitive };
        const bytes = await client.readFile(path, SSH_SFTP_TEXT_MAX_BYTES);
        audit.bytes = bytes.length;
        return new Response(bytes, {
          headers: {
            ...UNTRUSTED_HEADERS,
            "content-type": "text/plain; charset=utf-8",
            "x-blossom-sensitive": sensitive ? "1" : "0",
          },
        });
      }
      case "write":
      case "upload": {
        const path = pathParam();
        const sensitive = isSensitiveSftpPath(path);
        audit = { op, path, sensitive };
        if (sensitive && !confirmed())
          return refuse(428, "sensitive_confirmation_required");
        const isAuthorizedKeys = /\/\.ssh\/authorized_keys2?$/.test(path);
        if (op === "upload") {
          if (isAuthorizedKeys) return refuse(409, "use_text_editor");
          if (!request.body) return refuse(400, "empty_body");
          audit.bytes = await client.writeFile(
            path,
            boundedStream(request.body, SFTP_UPLOAD_MAX_BYTES),
          );
          return json({ path, bytes: audit.bytes });
        }
        const type = request.headers.get("content-type") ?? "";
        if (!type.startsWith("text/plain"))
          return refuse(415, "text_plain_required");
        const bytes = await readBounded(request.body, SSH_SFTP_TEXT_MAX_BYTES);
        if (!bytes) return refuse(413, "too_large");
        if (isAuthorizedKeys) {
          const verdict = validateAuthorizedKeys(
            new TextDecoder().decode(bytes),
          );
          if (!verdict.ok)
            return refuse(422, "invalid_authorized_keys", {
              line: verdict.line,
            });
        }
        audit.bytes = await client.writeFile(path, bytes, {
          permissions: isAuthorizedKeys ? 0o600 : undefined,
        });
        return json({ path, bytes: audit.bytes });
      }
      case "mkdir": {
        const body = mkdirBodySchema.safeParse(
          await request.json().catch(() => null),
        );
        if (!body.success) return error(400, "invalid_request");
        const path = client.resolve(body.data.path);
        audit = { op, path, sensitive: isSensitiveSftpPath(path) };
        await client.mkdir(path);
        return json({ path });
      }
      case "rename": {
        const body = renameBodySchema.safeParse(
          await request.json().catch(() => null),
        );
        if (!body.success) return error(400, "invalid_request");
        const from = client.resolve(body.data.from);
        const to = client.resolve(body.data.to);
        const sensitive = isSensitiveSftpPath(from) || isSensitiveSftpPath(to);
        audit = { op, path: from, toPath: to, sensitive };
        if (sensitive && !confirmed())
          return refuse(428, "sensitive_confirmation_required");
        await client.rename(from, to);
        return json({ from, to });
      }
      case "delete": {
        const body = deleteBodySchema.safeParse(
          await request.json().catch(() => null),
        );
        if (!body.success) return error(400, "invalid_request");
        const path = client.resolve(body.data.path);
        const sensitive = isSensitiveSftpPath(path);
        audit = { op, path, sensitive };
        if (sensitive && !confirmed())
          return refuse(428, "sensitive_confirmation_required");
        if (body.data.directory) await client.rmdir(path);
        else await client.remove(path);
        return json({ path });
      }
    }
    return error(404, "unknown_operation");
  } catch (cause) {
    const code = cause instanceof SftpError ? cause.code : "failure";
    if (audit) {
      await dependencies
        .audit({
          ...audit,
          serverId: target.serverId,
          failed: true,
          errorCode: code,
          actor,
          startedAt,
        })
        .catch(() => undefined);
      audit = null;
    }
    return error(
      cause instanceof SftpError ? sftpStatus(cause.code) : 502,
      code,
    );
  } finally {
    if (audit) {
      await dependencies
        .audit({
          ...audit,
          serverId: target.serverId,
          failed: refusal !== null,
          ...(refusal === null ? {} : { errorCode: refusal }),
          actor,
          startedAt,
        })
        .catch(() => undefined);
    }
    if (!keepOpen) await client.close().catch(() => undefined);
  }
}
