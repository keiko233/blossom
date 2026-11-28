import { type Database, db } from "@/db";
import { adminAuditLog } from "@/db/admin-audit-schema";
import { buildAdminAuditRow } from "@/lib/admin-audit";

export interface SshPtyActor {
  id: string;
  email: string | null;
  impersonatedBy?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

export interface SshPtySession {
  serverId: string;
  sessionId: string;
  cols: number;
  rows: number;
  startedAt: Date;
  actor: SshPtyActor;
}

export interface SshPtyClose {
  session: SshPtySession;
  reason: string;
  code?: number | null;
  signal?: string | null;
  closedAt?: Date;
}

function actorFields(actor: SshPtyActor) {
  return {
    actor: { id: actor.id, email: actor.email },
    impersonatedBy: actor.impersonatedBy ?? null,
    ip: actor.ip ?? null,
    userAgent: actor.userAgent ?? null,
  };
}

async function insert(
  row: ReturnType<typeof buildAdminAuditRow>,
  database?: Database,
): Promise<void> {
  await (database ?? db).insert(adminAuditLog).values(row);
}

/** Opening metadata only: no terminal bytes and never a password. */
export async function recordSshPtySessionOpen(
  session: SshPtySession,
  outcome: { failed: boolean; error?: unknown },
  database?: Database,
): Promise<void> {
  const row = buildAdminAuditRow({
    id: crypto.randomUUID(),
    action: "server.ssh_pty_open",
    meta: { targetType: "server", targetId: () => session.serverId },
    input: {
      sessionId: session.sessionId,
      cols: session.cols,
      rows: session.rows,
    },
    failed: outcome.failed,
    ...(outcome.error === undefined ? {} : { error: outcome.error }),
    ...actorFields(session.actor),
    durationMs: Date.now() - session.startedAt.getTime(),
  });
  await insert(row, database);
}

export async function recordSshPtySessionClose(
  close: SshPtyClose,
  database?: Database,
): Promise<void> {
  const closedAt = close.closedAt ?? new Date();
  const row = buildAdminAuditRow({
    id: crypto.randomUUID(),
    action: "server.ssh_pty_close",
    meta: {
      targetType: "server",
      targetId: () => close.session.serverId,
      metadata: () => ({
        reason: close.reason,
        ...(close.code === null || close.code === undefined
          ? {}
          : { code: close.code }),
        ...(close.signal === null || close.signal === undefined
          ? {}
          : { signal: close.signal }),
      }),
    },
    input: { sessionId: close.session.sessionId },
    failed: false,
    ...actorFields(close.session.actor),
    durationMs: closedAt.getTime() - close.session.startedAt.getTime(),
  });
  await insert(row, database);
}
