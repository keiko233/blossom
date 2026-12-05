import { createFileRoute } from "@tanstack/react-router";

import { getServerEnv } from "@/lib/env";
import {
  authorizeMaintenanceRequest,
  NO_STORE_HEADERS,
} from "@/lib/maintenance-auth";
import {
  sweepServerTrafficPeriods,
  type ServerTrafficSweepResult,
} from "@/query/server-traffic-store";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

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
}

const defaultDependencies: ServerTrafficMaintenanceDependencies = {
  token: () => getServerEnv().MAINTENANCE_TOKEN,
  sweep: (options) => sweepServerTrafficPeriods(options),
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
  const swept = await dependencies.sweep({ limit, now: new Date() });
  return Response.json(
    {
      scanned: swept.scanned,
      rolled: swept.rolled,
      resumed: swept.resumedServerIds.length,
      errors: swept.errors,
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
