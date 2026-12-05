import { createServerFn } from "@tanstack/react-start";

import { fromInput } from "@/lib/admin-audit";
import { adminAudit } from "@/lib/admin-audit-middleware";
import { ensureAdmin } from "@/lib/ensure-admin";
import {
  alignServerTrafficUsageSchema,
  type ServerTrafficDTO,
  type ServerTrafficSummaryDTO,
  serverTrafficQuotaInputSchema,
  serverTrafficServerIdSchema,
  resetServerTrafficPeriodSchema,
  setServerTrafficBypassSchema,
} from "@/lib/server-traffic-schema";
import {
  alignServerTrafficUsageImpl,
  type DeleteServerTrafficQuotaResult,
  deleteServerTrafficQuotaImpl,
  getServerTrafficImpl,
  listServerTrafficSummariesImpl,
  resetServerTrafficPeriodImpl,
  resumeServerTrafficImpl,
  saveServerTrafficQuotaImpl,
  type ServerTrafficMutationResult,
  setServerTrafficBypassImpl,
  suspendServerTrafficImpl,
} from "@/query/server-traffic-service";

export type {
  DeleteServerTrafficQuotaResult,
  ServerTrafficMutationResult,
} from "@/query/server-traffic-service";

/*
 * Client-safe server-function surface for the per-server traffic UI. The
 * database-backed implementations live in `server-traffic-service.ts`; this
 * module holds only the query key and `createServerFn` values so the Start
 * compiler can replace them with RPC stubs instead of pulling `@/db` into the
 * client bundle. Same pattern as `server-metric-history.ts`.
 */

/** TanStack Query key for the per-server traffic detail. */
export const SERVER_TRAFFIC_QUERY_KEY = ["admin", "server-traffic"] as const;

export const getServerTraffic = createServerFn({ method: "GET" })
  .validator(serverTrafficServerIdSchema)
  .handler(async ({ data }): Promise<ServerTrafficDTO | null> => {
    await ensureAdmin();
    return getServerTrafficImpl({ serverId: data.serverId });
  });

export const listServerTrafficSummaries = createServerFn({
  method: "GET",
}).handler(async (): Promise<ServerTrafficSummaryDTO[]> => {
  await ensureAdmin();
  return listServerTrafficSummariesImpl();
});

export const saveServerTrafficQuota = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("server.traffic_save", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(serverTrafficQuotaInputSchema)
  .handler(async ({ data }): Promise<ServerTrafficMutationResult> => {
    await ensureAdmin();
    return saveServerTrafficQuotaImpl(data);
  });

export const deleteServerTrafficQuota = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("server.traffic_delete", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(serverTrafficServerIdSchema)
  .handler(async ({ data }): Promise<DeleteServerTrafficQuotaResult> => {
    await ensureAdmin();
    return deleteServerTrafficQuotaImpl(data);
  });

export const alignServerTrafficUsage = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("server.traffic_align", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(alignServerTrafficUsageSchema)
  .handler(async ({ data }): Promise<ServerTrafficMutationResult> => {
    await ensureAdmin();
    return alignServerTrafficUsageImpl(data);
  });

export const setServerTrafficBypass = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("server.traffic_bypass", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(setServerTrafficBypassSchema)
  .handler(async ({ data }): Promise<ServerTrafficMutationResult> => {
    await ensureAdmin();
    return setServerTrafficBypassImpl(data);
  });

export const suspendServerTraffic = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("server.traffic_suspend_admin", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(serverTrafficServerIdSchema)
  .handler(async ({ data }): Promise<ServerTrafficMutationResult> => {
    await ensureAdmin();
    return suspendServerTrafficImpl(data);
  });

export const resumeServerTraffic = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("server.traffic_resume_admin", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(serverTrafficServerIdSchema)
  .handler(async ({ data }): Promise<ServerTrafficMutationResult> => {
    await ensureAdmin();
    return resumeServerTrafficImpl(data);
  });

export const resetServerTrafficPeriod = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("server.traffic_period_reset", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(resetServerTrafficPeriodSchema)
  .handler(async ({ data }): Promise<ServerTrafficMutationResult> => {
    await ensureAdmin();
    return resetServerTrafficPeriodImpl(data);
  });
