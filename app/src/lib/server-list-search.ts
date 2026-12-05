import { z } from "zod";

import {
  SERVER_TRAFFIC_FILTER_VALUES,
  SERVER_TRAFFIC_SORT_VALUES,
  type ServerTrafficFilter,
  type ServerTrafficSort,
} from "@/lib/server-traffic-list";

/**
 * URL search params of the servers workspace list. Defaults are left out of
 * the URL (undefined) and every field falls back to undefined on garbage
 * input, so a hand-edited link never breaks the workspace.
 */
export const serverListSearchSchema = z.object({
  traffic: z.enum(SERVER_TRAFFIC_FILTER_VALUES).optional().catch(undefined),
  sort: z.enum(SERVER_TRAFFIC_SORT_VALUES).optional().catch(undefined),
});

export type ServerListSearch = z.infer<typeof serverListSearchSchema>;

export interface ServerListFilter {
  traffic: ServerTrafficFilter;
  sort: ServerTrafficSort;
}

/** The list filter a set of search params stands for. */
export function searchToServerListFilter(
  search: ServerListSearch,
): ServerListFilter {
  return {
    traffic: search.traffic ?? "all",
    sort: search.sort ?? "default",
  };
}
