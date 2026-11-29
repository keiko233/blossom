import { and, eq, gt, lte } from "drizzle-orm";
import { randomUUID } from "node:crypto";

import type { Database } from "@/db";
import { serverOperationLock } from "@/db/ssh-schema";

/**
 * Per-server lease for high-risk host operations (firewall writes, `sshd`
 * hardening, agent installs). Every transition is ONE conditional statement,
 * so it is atomic on `neon-http` (no interactive transaction):
 *
 * - acquire: `INSERT ... ON CONFLICT (server_id) DO UPDATE ... WHERE
 *   expires_at <= now RETURNING`: a fresh row or an expired lease is taken,
 *   a live lease returns no row.
 * - renew: `UPDATE ... WHERE server_id AND operation_id AND expires_at > now`.
 * - release: `DELETE ... WHERE server_id AND operation_id`.
 *
 * A crashed holder simply lets its lease expire; the remote dead-man's switch
 * (not this lock) is what keeps the host safe in that case.
 */

export const SSH_OPERATION_LEASE_MS = 5 * 60_000;
export const SSH_OPERATION_RENEW_INTERVAL_MS = 60_000;

export interface OperationLease {
  serverId: string;
  operationId: string;
  operationType: string;
  expiresAt: Date;
}

export class ServerOperationLockedError extends Error {
  readonly code = "operation_in_progress";

  constructor(readonly serverId: string) {
    super("Another host operation is in progress on this server");
    this.name = "ServerOperationLockedError";
  }
}

export interface AcquireLeaseInput {
  serverId: string;
  operationType: string;
  userId: string | null;
  now: Date;
  leaseMs?: number;
  operationId?: string;
}

/** The single acquire statement; exported so tests can inspect its SQL. */
export function buildAcquireLeaseQuery(
  database: Database,
  input: AcquireLeaseInput & { operationId: string; expiresAt: Date },
) {
  const values = {
    serverId: input.serverId,
    operationId: input.operationId,
    operationType: input.operationType,
    lockedByUserId: input.userId,
    expiresAt: input.expiresAt,
    createdAt: input.now,
  };
  return database
    .insert(serverOperationLock)
    .values(values)
    .onConflictDoUpdate({
      target: serverOperationLock.serverId,
      set: {
        operationId: values.operationId,
        operationType: values.operationType,
        lockedByUserId: values.lockedByUserId,
        expiresAt: values.expiresAt,
        createdAt: values.createdAt,
      },
      setWhere: lte(serverOperationLock.expiresAt, input.now),
    })
    .returning();
}

export function buildRenewLeaseQuery(
  database: Database,
  lease: Pick<OperationLease, "serverId" | "operationId">,
  now: Date,
  expiresAt: Date,
) {
  return database
    .update(serverOperationLock)
    .set({ expiresAt })
    .where(
      and(
        eq(serverOperationLock.serverId, lease.serverId),
        eq(serverOperationLock.operationId, lease.operationId),
        gt(serverOperationLock.expiresAt, now),
      ),
    )
    .returning({ expiresAt: serverOperationLock.expiresAt });
}

export function buildReleaseLeaseQuery(
  database: Database,
  lease: Pick<OperationLease, "serverId" | "operationId">,
) {
  return database
    .delete(serverOperationLock)
    .where(
      and(
        eq(serverOperationLock.serverId, lease.serverId),
        eq(serverOperationLock.operationId, lease.operationId),
      ),
    );
}

/** Persistence port so the lease protocol is testable without a database. */
export interface OperationLeaseStore {
  acquire(
    input: AcquireLeaseInput & { operationId: string; expiresAt: Date },
  ): Promise<boolean>;
  renew(
    lease: Pick<OperationLease, "serverId" | "operationId">,
    now: Date,
    expiresAt: Date,
  ): Promise<boolean>;
  release(
    lease: Pick<OperationLease, "serverId" | "operationId">,
  ): Promise<void>;
}

export function createOperationLeaseStore(
  database: Database,
): OperationLeaseStore {
  return {
    async acquire(input) {
      const rows = await buildAcquireLeaseQuery(database, input);
      return rows[0]?.operationId === input.operationId;
    },
    async renew(lease, now, expiresAt) {
      const rows = await buildRenewLeaseQuery(database, lease, now, expiresAt);
      return rows.length === 1;
    },
    async release(lease) {
      await buildReleaseLeaseQuery(database, lease);
    },
  };
}

export async function acquireServerOperationLease(
  store: OperationLeaseStore,
  input: AcquireLeaseInput,
): Promise<OperationLease> {
  const operationId = input.operationId ?? randomUUID();
  const expiresAt = new Date(
    input.now.getTime() + (input.leaseMs ?? SSH_OPERATION_LEASE_MS),
  );
  const acquired = await store.acquire({ ...input, operationId, expiresAt });
  if (!acquired) throw new ServerOperationLockedError(input.serverId);
  return {
    serverId: input.serverId,
    operationId,
    operationType: input.operationType,
    expiresAt,
  };
}

export interface WithLeaseOptions {
  now?: () => Date;
  leaseMs?: number;
  renewIntervalMs?: number;
}

/**
 * Runs `operation` while holding the server's lease, renewing it in the
 * background and releasing it afterwards. A lost lease (renewal refused) is
 * reported through `signal` so long operations can stop at a safe point.
 */
export async function withServerOperationLease<T>(
  store: OperationLeaseStore,
  input: Omit<AcquireLeaseInput, "now">,
  operation: (lease: OperationLease, signal: AbortSignal) => Promise<T>,
  options: WithLeaseOptions = {},
): Promise<T> {
  const now = options.now ?? (() => new Date());
  const leaseMs = options.leaseMs ?? SSH_OPERATION_LEASE_MS;
  const lease = await acquireServerOperationLease(store, {
    ...input,
    now: now(),
    leaseMs,
  });
  const lost = new AbortController();
  const timer = setInterval(() => {
    const at = now();
    void store
      .renew(lease, at, new Date(at.getTime() + leaseMs))
      .then((renewed) => {
        if (!renewed)
          lost.abort(new ServerOperationLockedError(lease.serverId));
      })
      .catch(() => undefined);
  }, options.renewIntervalMs ?? SSH_OPERATION_RENEW_INTERVAL_MS);
  (timer as { unref?: () => void }).unref?.();
  try {
    return await operation(lease, lost.signal);
  } finally {
    clearInterval(timer);
    await store.release(lease).catch(() => undefined);
  }
}
