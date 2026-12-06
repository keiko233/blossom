import { createFileRoute } from "@tanstack/react-router";

import { getServerEnv } from "@/lib/env";
import {
  authorizeMaintenanceRequest,
  NO_STORE_HEADERS,
} from "@/lib/maintenance-auth";
import { pruneServerHostTrafficLedger } from "@/query/server-host-traffic";
import {
  sweepServerTrafficPeriods,
  type ServerTrafficSweepResult,
} from "@/query/server-traffic-store";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const PRUNE_BATCH_SIZE = 1_000;
const PRUNE_MAX_BATCHES = 2;

function boundedLimit(value: string | null): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? Math.min(parsed, MAX_LIMIT)
    : DEFAULT_LIMIT;
}

/**
 * Scheduler-only, bounded quota-period sweep. There is deliberately no admin
 * cookie path: the maintenance token is independent of user sessions. The
 * caller chooses only how many due servers to scan, never a period boundary,
 * server id or billing input. Each rollover is one guarded SQL statement, and
 * a failure on one server is counted without aborting the rest.
 */
export interface ServerTrafficMaintenanceDependencies {
  token(): string | undefined;
  sweep(options: {
    limit: number;
    now: Date;
  }): Promise<ServerTrafficSweepResult>;
  prune(options: {
    now: Date;
    batchSize: number;
    maxBatches: number;
  }): Promise<number>;
}

const defaultDependencies: ServerTrafficMaintenanceDependencies = {
  token: () => getServerEnv().MAINTENANCE_TOKEN,
  sweep: (options) => sweepServerTrafficPeriods(options),
  prune: (options) => pruneServerHostTrafficLedger(options),
};

export async function handleServerTrafficMaintenance(
  request: Request,
  dependencies: ServerTrafficMaintenanceDependencies = defaultDependencies,
): Promise<Response> {
  const denied = authorizeMaintenanceRequest(request, dependencies.token());
  if (denied) {
    return denied;
  }
  const limit = boundedLimit(new URL(request.url).searchParams.get("limit"));
  const now = new Date();
  const swept = await dependencies.sweep({ limit, now });
  // Retention is housekeeping after the rollover sweep. It runs at most two
  // bounded batches and its failure never fails the sweep response.
  let pruned = 0;
  try {
    pruned = await dependencies.prune({
      now,
      batchSize: PRUNE_BATCH_SIZE,
      maxBatches: PRUNE_MAX_BATCHES,
    });
  } catch (error) {
    console.warn(
      `[server-traffic] host traffic prune failed: ${
        error instanceof Error ? error.message : "unknown error"
      }`,
    );
  }
  return Response.json(
    {
      scanned: swept.scanned,
      rolled: swept.rolled,
      resumed: swept.resumedServerIds.length,
      notified: new Set(swept.notifiedServerIds).size,
      errors: swept.errors,
      pruned,
      limit,
    },
    { headers: NO_STORE_HEADERS },
  );
}

export const Route = createFileRoute("/api/maintenance/server-traffic")({
  server: {
    handlers: {
      POST: ({ request }) => handleServerTrafficMaintenance(request),
      // Vercel Cron sends GET; external schedulers may use either. The token
      // check is identical, and the work is bounded per invocation.
      GET: ({ request }) => handleServerTrafficMaintenance(request),
    },
  },
});
