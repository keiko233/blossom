import { type Database, db } from "@/db";
import { adminAuditLog } from "@/db/admin-audit-schema";
import { buildAdminAuditRow } from "@/lib/admin-audit";

/**
 * Metadata-only audit for the SFTP routes: operation, path(s), byte count and
 * outcome. File contents (and therefore keys or secrets inside them) are
 * never recorded.
 */

export interface SshSftpAuditEvent {
  serverId: string;
  op: string;
  path: string;
  toPath?: string;
  bytes?: number;
  sensitive: boolean;
  failed: boolean;
  errorCode?: string;
  actor: {
    id: string;
    email: string | null;
    impersonatedBy?: string | null;
    ip?: string | null;
    userAgent?: string | null;
  };
  startedAt: Date;
}

export async function recordSshSftpEvent(
  event: SshSftpAuditEvent,
  database?: Database,
): Promise<void> {
  const row = buildAdminAuditRow({
    id: crypto.randomUUID(),
    action: "server.ssh_sftp",
    meta: {
      targetType: "server",
      targetId: () => event.serverId,
      metadata: () => ({
        op: event.op,
        sensitive: event.sensitive,
        ...(event.bytes === undefined ? {} : { bytes: event.bytes }),
        ...(event.errorCode === undefined
          ? {}
          : { errorCode: event.errorCode }),
      }),
    },
    input: {
      path: event.path,
      ...(event.toPath === undefined ? {} : { toPath: event.toPath }),
    },
    failed: event.failed,
    actor: { id: event.actor.id, email: event.actor.email },
    impersonatedBy: event.actor.impersonatedBy ?? null,
    ip: event.actor.ip ?? null,
    userAgent: event.actor.userAgent ?? null,
    durationMs: Date.now() - event.startedAt.getTime(),
  });
  await (database ?? db).insert(adminAuditLog).values(row);
}
