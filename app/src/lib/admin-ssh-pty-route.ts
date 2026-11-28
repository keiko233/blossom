import type { PinnedHostKey, SshAuthStrategy } from "@blossom/contracts/ssh";
import { eq } from "drizzle-orm";

import { db } from "@/db";
import { server } from "@/db/proxy-schema";
import { serverSshProfile } from "@/db/ssh-schema";
import {
  isSameOriginWebSocket,
  isWebSocketUpgrade,
  type AdminPtyAuthSession,
} from "@/lib/admin-pty-route";
import { acceptAdminSshPty } from "@/lib/admin-ssh-pty-relay";
import { getAuth } from "@/lib/auth";
import { getClientIp } from "@/lib/client-ip";
import { clampPtyDimensions, isValidPtySessionId } from "@/lib/pty-protocol";
import {
  getSshRuntimeCapabilities,
  type SshEngineKind,
} from "@/lib/ssh-engine";
import { evaluateSshStepUp } from "@/lib/ssh-step-up";
import { resolveSshTargetIp } from "@/lib/ssh-target";
import {
  recordSshPtySessionOpen,
  type SshPtySession,
} from "@/query/ssh-pty-audit";

export type AdminSshPtyAuthSession = AdminPtyAuthSession;

export interface AdminSshPtyServerState {
  serverId: string;
  serverEnabled: boolean;
  sshEnabled: boolean;
  host: string;
  port: number;
  username: string;
  authStrategy: SshAuthStrategy;
  sshKeyId: string | null;
  pinnedHostKeys: PinnedHostKey[];
}

export interface AdminSshPtyAcceptContext {
  serverId: string;
  sessionId: string;
  cols: number;
  rows: number;
  authSessionId: string;
  connect: {
    host: string;
    port: number;
    username: string;
    authStrategy: SshAuthStrategy;
    sshKeyId?: string;
    pinnedHostKeys: readonly PinnedHostKey[];
  };
  session: SshPtySession;
  isAuthorized: () => Promise<boolean>;
}

export interface AdminSshPtyRouteDependencies {
  authenticate(request: Request): Promise<AdminSshPtyAuthSession | null>;
  loadServer(serverId: string): Promise<AdminSshPtyServerState | null>;
  resolveHost(host: string): Promise<string>;
  accept(
    request: Request,
    context: AdminSshPtyAcceptContext,
  ): Promise<Response>;
  recordOpen(
    session: SshPtySession,
    outcome: { failed: boolean; error?: unknown },
  ): Promise<void>;
}

const defaultDependencies: AdminSshPtyRouteDependencies = {
  async authenticate(request) {
    const session = await getAuth().api.getSession({
      headers: request.headers,
      query: { disableRefresh: true },
    });
    return session?.user.role === "admin" ? session : null;
  },
  async loadServer(serverId) {
    const [row] = await db
      .select({
        serverId: server.id,
        serverEnabled: server.enabled,
        sshEnabled: serverSshProfile.sshEnabled,
        host: serverSshProfile.host,
        port: serverSshProfile.port,
        username: serverSshProfile.username,
        authStrategy: serverSshProfile.authStrategy,
        sshKeyId: serverSshProfile.sshKeyId,
        pinnedHostKeys: serverSshProfile.pinnedHostKeys,
      })
      .from(server)
      .innerJoin(serverSshProfile, eq(serverSshProfile.serverId, server.id))
      .where(eq(server.id, serverId))
      .limit(1);
    return row ?? null;
  },
  resolveHost: resolveSshTargetIp,
  accept: acceptAdminSshPty,
  recordOpen: recordSshPtySessionOpen,
};

function plain(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

function isImpersonated(auth: AdminSshPtyAuthSession): boolean {
  return (
    auth.session.impersonatedBy !== null &&
    auth.session.impersonatedBy !== undefined
  );
}

async function loadAuthorized(
  request: Request,
  serverId: string,
  dependencies: AdminSshPtyRouteDependencies,
): Promise<
  | { ok: true; auth: AdminSshPtyAuthSession; row: AdminSshPtyServerState }
  | { ok: false; response: Response }
> {
  const auth = await dependencies.authenticate(request);
  if (!auth || isImpersonated(auth)) {
    return { ok: false, response: plain(403, "Forbidden") };
  }
  const row = await dependencies.loadServer(serverId);
  if (!row) return { ok: false, response: plain(404, "Not found") };
  return { ok: true, auth, row };
}

/**
 * Readiness probe for the SSH terminal panel. A failed WebSocket upgrade is
 * opaque to browsers, so the panel asks here first.
 */
export async function handleAdminSshPtyStatus(
  request: Request,
  options: { serverId: string },
  dependencies: AdminSshPtyRouteDependencies = defaultDependencies,
): Promise<Response> {
  const loaded = await loadAuthorized(request, options.serverId, dependencies);
  if (!loaded.ok) return loaded.response;
  if (!loaded.row.serverEnabled || !loaded.row.sshEnabled) {
    return Response.json(
      { available: false, reason: "disabled" },
      { headers: { "cache-control": "no-store" } },
    );
  }
  const capabilities = getSshRuntimeCapabilities();
  if (!capabilities.serverSshSupported) {
    return Response.json(
      { available: false, reason: "unsupported" },
      { headers: { "cache-control": "no-store" } },
    );
  }
  const stepUp = evaluateSshStepUp(loaded.auth);
  return Response.json(
    {
      available: true,
      engineKind: capabilities.engineKind satisfies SshEngineKind,
      stepUpRequired: !stepUp.ok,
    },
    { headers: { "cache-control": "no-store" } },
  );
}

/**
 * Admin SSH terminal upgrade. The first browser frame must be `auth` (and may
 * carry an ephemeral bootstrap password); that password is kept in memory only,
 * never written to the audit trail. Every 30 seconds the relay re-reads the
 * admin session and profile switches and closes with `authorization_revoked`.
 */
export async function handleAdminSshPtyRequest(
  request: Request,
  options: { serverId: string },
  dependencies: AdminSshPtyRouteDependencies = defaultDependencies,
): Promise<Response> {
  if (!isWebSocketUpgrade(request)) {
    return plain(426, "WebSocket upgrade required");
  }
  if (!isSameOriginWebSocket(request)) {
    return plain(403, "Cross-origin WebSocket denied");
  }
  const loaded = await loadAuthorized(request, options.serverId, dependencies);
  if (!loaded.ok) return loaded.response;
  const { auth, row } = loaded;
  if (!row.serverEnabled || !row.sshEnabled) {
    return Response.json(
      { error: "disabled" },
      { status: 409, headers: { "cache-control": "no-store" } },
    );
  }
  const stepUp = evaluateSshStepUp(auth);
  if (!stepUp.ok) {
    return Response.json(
      { error: "step_up_required" },
      { status: 403, headers: { "cache-control": "no-store" } },
    );
  }
  if (!getSshRuntimeCapabilities().serverSshSupported) {
    return Response.json(
      { error: "unsupported" },
      { status: 409, headers: { "cache-control": "no-store" } },
    );
  }

  let host: string;
  try {
    host = await dependencies.resolveHost(row.host);
  } catch {
    return plain(403, "SSH target is not permitted");
  }

  const url = new URL(request.url);
  const sessionId = url.searchParams.get("sessionId") ?? "";
  if (!isValidPtySessionId(sessionId)) {
    return plain(400, "Invalid session id");
  }
  const dimensions = clampPtyDimensions(
    Number(url.searchParams.get("cols")),
    Number(url.searchParams.get("rows")),
  );
  const session: SshPtySession = {
    serverId: row.serverId,
    sessionId,
    cols: dimensions.cols,
    rows: dimensions.rows,
    startedAt: new Date(),
    actor: {
      id: auth.user.id,
      email: auth.user.email,
      impersonatedBy: auth.session.impersonatedBy ?? null,
      ip: getClientIp(request),
      userAgent: request.headers.get("user-agent"),
    },
  };

  try {
    const response = await dependencies.accept(request, {
      serverId: row.serverId,
      sessionId,
      cols: dimensions.cols,
      rows: dimensions.rows,
      authSessionId: auth.session.id,
      connect: {
        host,
        port: row.port,
        username: row.username,
        authStrategy: row.authStrategy,
        sshKeyId: row.sshKeyId ?? undefined,
        pinnedHostKeys: row.pinnedHostKeys,
      },
      session,
      isAuthorized: async () => {
        const current = await loadAuthorized(
          request,
          row.serverId,
          dependencies,
        );
        return (
          current.ok &&
          current.row.serverEnabled &&
          current.row.sshEnabled &&
          current.auth.session.id === auth.session.id
        );
      },
    });
    const failed = response.status !== 101 && response.status !== 426;
    await dependencies
      .recordOpen(session, { failed })
      .catch((error: unknown) => {
        console.warn("SSH PTY open audit failed", error);
      });
    return response;
  } catch (error) {
    await dependencies
      .recordOpen(session, { failed: true, error })
      .catch((auditError: unknown) => {
        console.warn("SSH PTY open audit failed", auditError);
      });
    console.warn("SSH PTY upgrade failed", error);
    return plain(503, "SSH terminal unavailable");
  }
}
