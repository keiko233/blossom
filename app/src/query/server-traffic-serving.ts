import type { ManagedStageIntent } from "@blossom/contracts/agent-config-v3";
import { type AnyColumn, eq, sql, type SQL } from "drizzle-orm";

import { type Database, db } from "@/db";
import { serverTrafficQuota } from "@/db/server-traffic-schema";

/*
 * SQL form of `isServerServable` from `@blossom/domain/server-traffic`: a
 * server serves when it is enabled and has no traffic suspension. Suspension
 * lives on `server_traffic_quota`, never on `server.enabled`, because a
 * disabled server loses its agent connection and could not be told to stop.
 * Every query that previously filtered on `server.enabled = true` to decide
 * what a server may advertise or serve must also apply this predicate.
 */

/**
 * A predicate that is true while `serverId` has no active traffic suspension.
 * Pass a column such as `server.id` or `node.serverId`. A server without a
 * quota row is never suspended.
 */
export function serverNotTrafficSuspended(serverId: AnyColumn | SQL): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM ${serverTrafficQuota}
    WHERE ${serverTrafficQuota.serverId} = ${serverId}
      AND ${serverTrafficQuota.suspendedAt} IS NOT NULL
  )`;
}

/** Whether `serverId` currently has a traffic suspension of any reason. */
export async function isServerTrafficSuspended(
  serverId: string,
  database: Database = db,
): Promise<boolean> {
  const [row] = await database
    .select({ suspendedAt: serverTrafficQuota.suspendedAt })
    .from(serverTrafficQuota)
    .where(eq(serverTrafficQuota.serverId, serverId));
  return row?.suspendedAt != null;
}

/**
 * Strips subscriber-facing listeners from a managed stage intent while
 * preserving peer plumbing, so a suspended server stops serving clients but
 * stays reachable as an inter-server link hop.
 */
export function stripSubscriberIntent(
  intent: ManagedStageIntent,
): ManagedStageIntent {
  const removedTags = new Set([
    ...intent.subscriberInbounds.map((inbound) => inbound.inboundTag),
    ...(intent.portForwards ?? []).map((forward) => forward.runtimeTag),
  ]);
  return {
    ...intent,
    subscriberInbounds: [],
    portForwards: [],
    // The stage was frozen with these tags required; a suspended server
    // deliberately omits them, so validation must not demand them back.
    stageExpectations: {
      ...intent.stageExpectations,
      requiredRuntimeTags: intent.stageExpectations.requiredRuntimeTags.filter(
        (tag) => !removedTags.has(tag),
      ),
    },
  };
}
