import { useQuery } from "@tanstack/react-query";

import {
  listServerTrafficSummaries,
  SERVER_TRAFFIC_QUERY_KEY,
} from "@/query/server-traffic";
import { listServers, SERVERS_QUERY_KEY } from "@/query/servers";

/**
 * The admin server list, read by the sidebar and by the selected-server header.
 * Both mount together, so they share one query and one refresh interval.
 */
export function useServerList() {
  return useQuery({
    queryKey: SERVERS_QUERY_KEY,
    queryFn: () => listServers(),
    refetchInterval: 15_000,
  });
}

/**
 * Per-server quota summaries, a sibling of the list query. It runs in
 * parallel so a slow traffic read never delays the rows; a failed summary
 * read only hides the meters, never the servers.
 */
export function useServerTrafficSummaries() {
  return useQuery({
    queryKey: [...SERVER_TRAFFIC_QUERY_KEY, "summaries"],
    queryFn: () => listServerTrafficSummaries(),
    refetchInterval: 60_000,
  });
}
