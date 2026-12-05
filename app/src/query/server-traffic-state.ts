import type { SuspendReason } from "@blossom/domain/server-traffic";
import { and, eq, ne, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";

import { type Database, db } from "@/db";
import { adminAuditLog } from "@/db/admin-audit-schema";
import { portForward } from "@/db/managed-network-schema";
import { configChange, node, server } from "@/db/proxy-schema";
import { serverTrafficQuota } from "@/db/server-traffic-schema";
import { notifyAgentConfigChanged } from "@/lib/agent-notifications";
import type { ServerChangePrevRow } from "@/lib/publish-gate";
import { recordConfigChange } from "@/query/config-change";
import { serverNotTrafficSuspended } from "@/query/server-traffic-serving";

/*
 * Server-only transition bookkeeping for host-traffic quota suspension.
 * `server_traffic_quota.suspended_at` is independent of `server.enabled`: a
 * suspended server stays connected but its compiled config is empty, and the
 * serving queries hide it and its relays. Unlike a passive serving filter, a
 * transition must still drive the agent to apply the new state and must leave
 * a publish-gate record the resume can replay.
 *
 * Affected servers are bounded to one hop:
 *  - the transitioning server itself;
 *  - enabled transit servers hosting an enabled `port_forward` whose target
 *    node lives on the transitioning server. Those transit compiles drop or
 *    restore the relay when the exit is suspended
 *    (`loadServerPortForwards` applies the exit's serving predicate).
 *  - the server's own port forwards are hosted on the server itself, already
 *    covered by the first item.
 * Managed peer links are deliberately NOT added: a suspended server keeps its
 * peer inbounds and outbounds so it stays a reachable link hop, and a frozen
 * peer intent on the other side does not reference the suspension, so a
 * directly connected peer's compiled config is unchanged. No transitive
 * closure is walked.
 *
 * One `server`-kind change is recorded with subjectId = the transitioning
 * server and linked to every affected server. `prevRow.enabled` mirrors the
 * enable/disable record in `updateServer`: a suspension records `true` (the
 * applied state was serving; the removal takes effect immediately through the
 * serving filter and the bump drives the empty compile), while a resume
 * records `false` (the applied state was empty while suspended; the gate
 * withholds the server's nodes and any relayed entrance until the new
 * revision is applied). The same change linked to a transit server makes the
 * relay gate see a pending change on that half of the relay; the per-node
 * server replay still keys on subjectId === serverId, so it never hides the
 * transit server's own nodes.
 *
 * The transition is idempotent for the same committed state change: it reads
 * the quota row first (a stale or opposite transition is a no-op) and skips
 * recording when the same episode marker is already present. The episode
 * marker is `suspended_at` for a suspension and `updated_at` for a resume.
 *
 * Everything after the quota mutation has already committed. Recording can
 * throw and is the caller's to isolate; the `config.notify` push and the
 * automatic-resume audit are best-effort and can never fail the transition.
 * The notifier is the same `notifyAgentConfigChanged` helper the admin server
 * functions use; it accepts this database handle, which is required when this
 * runs inside the Cloudflare `AgentSessionDO` `recordHostTraffic` path. The
 * Cloudflare realtime hub resolves there to the `AGENT_SESSION_DO` internal
 * notify route, so the DO itself can deliver the pushes; the returned ids
 * also let a caller with no hub dispatch them instead. A missing socket or
 * Durable Object only loses the best-effort push because the helper first
 * invalidates the cached desired revision, and the next status exchange
 * recompiles.
 */

export type ServerTrafficSuspensionChange = "suspended" | "resumed";

/**
 * Best-effort post-commit config push. The default uses the shared agent
 * notification helper; tests and alternate runtimes may inject one.
 */
export type ServerTrafficSuspensionNotifier = (
  serverIds: readonly string[],
  reason: string,
  database: Database,
) => Promise<void>;

export interface ApplyServerTrafficSuspensionChangeInput {
  serverId: string;
  change: ServerTrafficSuspensionChange;
  reason: SuspendReason;
  database?: Database;
}

export interface ApplyServerTrafficSuspensionChangeDependencies {
  notify?: ServerTrafficSuspensionNotifier;
}

export interface ApplyServerTrafficSuspensionChangeResult {
  /** Servers whose transition was recorded and whose push was attempted. */
  notifiedServerIds: string[];
}

const defaultNotifier: ServerTrafficSuspensionNotifier = (
  serverIds,
  reason,
  database,
) => notifyAgentConfigChanged(serverIds, reason, undefined, database);

function boundedError(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : "unknown error";
}

function logFailure(operation: string, serverId: string, error: unknown): void {
  console.warn(
    `[server-traffic-state] ${operation} failed for ${serverId}: ${boundedError(error)}`,
  );
}

/**
 * Enabled transit servers of port forwards that target a node on `serverId`.
 * Only a server whose own compile can change is returned: a disabled or
 * already-suspended transit serves no subscribers and `loadServerPortForwards`
 * returns nothing for it either.
 */
async function listAffectedTransitServerIds(
  database: Database,
  serverId: string,
): Promise<string[]> {
  const rows = await database
    .selectDistinct({ serverId: portForward.serverId })
    .from(portForward)
    .innerJoin(node, eq(node.id, portForward.targetNodeId))
    .innerJoin(server, eq(server.id, portForward.serverId))
    .where(
      and(
        eq(node.serverId, serverId),
        eq(portForward.enabled, true),
        ne(portForward.serverId, serverId),
        eq(server.enabled, true),
        serverNotTrafficSuspended(server.id),
      ),
    );
  return rows.map((row) => row.serverId).sort();
}

interface QuotaTransitionRow {
  suspendedAt: Date | null;
  suspendReason: SuspendReason | null;
  updatedAt: Date;
}

/**
 * Resolves the committed transition marker, or null when the quota row does
 * not currently match the requested change. A missing quota row never serves
 * a suspension, so it is always a no-op.
 */
function transitionMarker(
  row: QuotaTransitionRow,
  change: ServerTrafficSuspensionChange,
  reason: SuspendReason,
): string | null {
  if (change === "suspended") {
    if (row.suspendedAt === null || row.suspendReason !== reason) {
      return null;
    }
    return row.suspendedAt.toISOString();
  }
  if (row.suspendedAt !== null || row.suspendReason !== null) {
    return null;
  }
  return row.updatedAt.toISOString();
}

/** True when the same transition episode was already recorded. */
async function transitionAlreadyRecorded(
  database: Database,
  serverId: string,
  marker: string,
): Promise<boolean> {
  const [row] = await database
    .select({ id: configChange.id })
    .from(configChange)
    .where(
      and(
        eq(configChange.kind, "server"),
        eq(configChange.subjectId, serverId),
        sql`${configChange.prevRow}->>'trafficTransitionAt' = ${marker}`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

async function recordResumeAudit(
  database: Database,
  serverId: string,
  reason: SuspendReason,
): Promise<void> {
  try {
    await database.insert(adminAuditLog).values({
      id: randomUUID(),
      actorUserId: null,
      actorEmail: null,
      action: "server.traffic_resume",
      targetType: "server",
      targetId: serverId,
      status: "success",
      input: { serverId, reason },
      metadata: null,
      durationMs: 0,
    });
  } catch (error) {
    logFailure("resume audit", serverId, error);
  }
}

/**
 * Records the publish-gate transition for one committed quota suspension
 * change and pushes a best-effort `config.notify` to every affected server.
 * The caller must have already committed the quota row mutation; a state that
 * does not match the requested transition is a silent no-op.
 */
export async function applyServerTrafficSuspensionChange(
  input: ApplyServerTrafficSuspensionChangeInput,
  dependencies: ApplyServerTrafficSuspensionChangeDependencies = {},
): Promise<ApplyServerTrafficSuspensionChangeResult> {
  const database = input.database ?? db;
  const notify = dependencies.notify ?? defaultNotifier;

  const [quota] = await database
    .select({
      suspendedAt: serverTrafficQuota.suspendedAt,
      suspendReason: serverTrafficQuota.suspendReason,
      updatedAt: serverTrafficQuota.updatedAt,
    })
    .from(serverTrafficQuota)
    .where(eq(serverTrafficQuota.serverId, input.serverId));
  if (!quota) {
    return { notifiedServerIds: [] };
  }

  const marker = transitionMarker(quota, input.change, input.reason);
  if (marker === null) {
    return { notifiedServerIds: [] };
  }
  if (await transitionAlreadyRecorded(database, input.serverId, marker)) {
    return { notifiedServerIds: [] };
  }

  const transitServerIds = await listAffectedTransitServerIds(
    database,
    input.serverId,
  );
  const prevRow = {
    enabled: input.change === "suspended",
    trafficTransition: input.change,
    trafficTransitionAt: marker,
    trafficTransitionReason: input.reason,
  } satisfies ServerChangePrevRow;

  const change = await recordConfigChange(database, {
    kind: "server",
    subjectId: input.serverId,
    prevRow,
    serverIds: [input.serverId, ...transitServerIds],
  });
  if (change.changeId === null) {
    return { notifiedServerIds: [] };
  }

  if (input.change === "resumed" && input.reason === "quota_exhausted") {
    await recordResumeAudit(database, input.serverId, input.reason);
  }

  try {
    await notify(
      change.serverIds,
      input.change === "suspended"
        ? "server traffic suspended"
        : "server traffic resumed",
      database,
    );
  } catch (error) {
    for (const serverId of change.serverIds) {
      logFailure("config.notify", serverId, error);
    }
  }

  return { notifiedServerIds: change.serverIds };
}
