import { z } from "zod";

import {
  SERVER_TRAFFIC_FILTER_VALUES,
  SERVER_TRAFFIC_SORT_VALUES,
  type ServerTrafficFilter,
  type ServerTrafficSort,
} from "@/lib/server-traffic-list";

export const SERVER_ROLE_FILTER_VALUES = ["all", "proxy", "ssh_only"] as const;
export type ServerRoleFilter = (typeof SERVER_ROLE_FILTER_VALUES)[number];

/**
 * URL search params of the servers workspace list. Defaults are left out of
 * the URL (undefined) and every field falls back to undefined on garbage
 * input, so a hand-edited link never breaks the workspace.
 */
export const serverListSearchSchema = z.object({
  q: z
    .string()
    .transform((value) => {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    })
    .optional()
    .catch(undefined),
  role: z.enum(SERVER_ROLE_FILTER_VALUES).optional().catch(undefined),
  traffic: z.enum(SERVER_TRAFFIC_FILTER_VALUES).optional().catch(undefined),
  sort: z.enum(SERVER_TRAFFIC_SORT_VALUES).optional().catch(undefined),
});

export type ServerListSearch = z.infer<typeof serverListSearchSchema>;

export interface ServerListFilter {
  q: string;
  role: ServerRoleFilter;
  traffic: ServerTrafficFilter;
  sort: ServerTrafficSort;
}

/** The list filter a set of search params stands for. */
export function searchToServerListFilter(
  search: ServerListSearch,
): ServerListFilter {
  return {
    q: search.q ?? "",
    role: search.role ?? "all",
    traffic: search.traffic ?? "all",
    sort: search.sort ?? "default",
  };
}
