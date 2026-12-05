import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { toastManager } from "@/components/ui/toast";
import type {
  ServerTrafficDTO,
  ServerTrafficQuotaInput,
} from "@/lib/server-traffic-schema";
import { m } from "@/paraglide/messages";
import { ADMIN_OVERVIEW_QUERY_KEY } from "@/query/admin-overview";
import {
  alignServerTrafficUsage,
  deleteServerTrafficQuota,
  getServerTraffic,
  resetServerTrafficPeriod,
  resumeServerTraffic,
  saveServerTrafficQuota,
  SERVER_TRAFFIC_QUERY_KEY,
  type ServerTrafficMutationResult,
  setServerTrafficBypass,
  suspendServerTraffic,
} from "@/query/server-traffic";
import { SERVERS_QUERY_KEY } from "@/query/servers";

/*
 * Data and mutations for the per-server traffic card. Every mutation returns
 * the fresh DTO, so the cache is updated in place first (no flash of stale
 * numbers) and the list/overview queries are invalidated where they exist.
 */

export const serverTrafficQueryKey = (serverId: string) =>
  [...SERVER_TRAFFIC_QUERY_KEY, serverId] as const;

export function useServerTraffic(serverId: string) {
  return useQuery({
    queryKey: serverTrafficQueryKey(serverId),
    queryFn: () => getServerTraffic({ data: { serverId } }),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}

/** Reason keys returned by the server, translated at the call site. */
export function trafficFailureMessage(
  reason: "no_quota" | "conflict" | undefined,
): string {
  switch (reason) {
    case "no_quota":
      return m.admin_servers_traffic_error_no_quota();
    case "conflict":
      return m.admin_servers_traffic_error_conflict();
    default:
      return m.admin_servers_traffic_error_generic();
  }
}

/**
 * Shared mutation plumbing: cache the returned DTO, invalidate dependent
 * reads and surface translated failures as a toast. Mutations that need a
 * special success message pass `successTitle`.
 */
export function useServerTrafficMutations(serverId: string) {
  const queryClient = useQueryClient();

  const applyResult = (
    result: ServerTrafficMutationResult,
    successTitle: () => string,
  ): ServerTrafficMutationResult => {
    if (result.ok) {
      queryClient.setQueryData(
        serverTrafficQueryKey(serverId),
        result.traffic satisfies ServerTrafficDTO,
      );
      void queryClient.invalidateQueries({ queryKey: SERVERS_QUERY_KEY });
      void queryClient.invalidateQueries({
        queryKey: ADMIN_OVERVIEW_QUERY_KEY,
      });
      void queryClient.invalidateQueries({
        queryKey: [...SERVER_TRAFFIC_QUERY_KEY, "summaries"],
      });
      toastManager.add({ type: "success", title: successTitle() });
      return result;
    }
    toastManager.add({
      type: "error",
      title: trafficFailureMessage(result.reason),
    });
    return result;
  };

  const onError = () => {
    toastManager.add({
      type: "error",
      title: m.admin_servers_traffic_error_generic(),
    });
  };

  const saveQuota = useMutation({
    mutationFn: (input: ServerTrafficQuotaInput) =>
      saveServerTrafficQuota({ data: input }),
    onSuccess: (result) =>
      applyResult(result, m.admin_servers_traffic_toast_saved),
    onError,
  });

  const align = useMutation({
    mutationFn: (providerUsedBytes: number) =>
      alignServerTrafficUsage({ data: { serverId, providerUsedBytes } }),
    onSuccess: (result) =>
      applyResult(result, m.admin_servers_traffic_toast_aligned),
    onError,
  });

  const bypass = useMutation({
    mutationFn: (enabled: boolean) =>
      setServerTrafficBypass({ data: { serverId, bypass: enabled } }),
    onSuccess: (result) =>
      applyResult(result, m.admin_servers_traffic_toast_bypass),
    onError,
  });

  const suspend = useMutation({
    mutationFn: () => suspendServerTraffic({ data: { serverId } }),
    onSuccess: (result) =>
      applyResult(result, m.admin_servers_traffic_toast_suspended),
    onError,
  });

  const resume = useMutation({
    mutationFn: () => resumeServerTraffic({ data: { serverId } }),
    onSuccess: (result) =>
      applyResult(
        result,
        result.ok && result.bypassed
          ? m.admin_servers_traffic_toast_resumed_bypassed
          : m.admin_servers_traffic_toast_resumed,
      ),
    onError,
  });

  const resetPeriod = useMutation({
    mutationFn: (keepAdjustment: boolean) =>
      resetServerTrafficPeriod({ data: { serverId, keepAdjustment } }),
    onSuccess: (result) =>
      applyResult(result, m.admin_servers_traffic_toast_reset),
    onError,
  });

  const remove = useMutation({
    mutationFn: () => deleteServerTrafficQuota({ data: { serverId } }),
    onSuccess: async (result) => {
      if (!result.ok) {
        toastManager.add({
          type: "error",
          title: trafficFailureMessage(result.reason),
        });
        return;
      }
      queryClient.setQueryData(serverTrafficQueryKey(serverId), null);
      await queryClient.invalidateQueries({ queryKey: SERVERS_QUERY_KEY });
      await queryClient.invalidateQueries({
        queryKey: ADMIN_OVERVIEW_QUERY_KEY,
      });
      await queryClient.invalidateQueries({
        queryKey: [...SERVER_TRAFFIC_QUERY_KEY, "summaries"],
      });
      toastManager.add({
        type: "success",
        title: m.admin_servers_traffic_toast_removed(),
      });
    },
    onError,
  });

  return { saveQuota, align, bypass, suspend, resume, resetPeriod, remove };
}
