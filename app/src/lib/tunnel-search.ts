import {
  GOST_TUNNEL_MODES,
  type GostTunnelMode,
} from "@blossom/domain/gost-tunnel";
import { z } from "zod";

export const TUNNEL_STATUS_FILTERS = [
  "all",
  "converged",
  "pending",
  "disabled",
] as const;
export type TunnelStatusFilter = (typeof TUNNEL_STATUS_FILTERS)[number];

export const TUNNEL_MODE_FILTERS = ["all", ...GOST_TUNNEL_MODES] as const;
export type TunnelModeFilter = (typeof TUNNEL_MODE_FILTERS)[number];

/**
 * URL search params for `/admin/networking/tunnels`. Defaults are omitted from
 * the URL (`undefined`) and invalid values recover cleanly via `.catch()`.
 */
export const tunnelSearchSchema = z.object({
  q: z
    .string()
    .transform((value) => {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    })
    .optional()
    .catch(undefined),
  host: z
    .string()
    .transform((value) => {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    })
    .optional()
    .catch(undefined),
  mode: z.enum(GOST_TUNNEL_MODES).optional().catch(undefined),
  status: z
    .enum(["converged", "pending", "disabled"])
    .optional()
    .catch(undefined),
  selected: z
    .string()
    .transform((value) => {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    })
    .optional()
    .catch(undefined),
});

export type TunnelSearch = z.infer<typeof tunnelSearchSchema>;

export interface TunnelFilter {
  q: string;
  host: string;
  mode: TunnelModeFilter;
  status: TunnelStatusFilter;
  selected: string | null;
}

export function searchToTunnelFilter(search: TunnelSearch): TunnelFilter {
  return {
    q: search.q ?? "",
    host: search.host ?? "",
    mode: search.mode ?? "all",
    status: search.status ?? "all",
    selected: search.selected ?? null,
  };
}

export interface TunnelFilterable {
  id: string;
  name: string;
  remark: string | null;
  enabled: boolean;
  mode: GostTunnelMode;
  entryServerId: string;
  entryServerName: string;
  entryServerAddress: string;
  listenPort: number;
  targetNodeName: string | null;
  targetAddress: string | null;
  affectedServerIds: readonly string[];
  converged: boolean;
}

export function tunnelLifecycleStatus(
  tunnel: Pick<TunnelFilterable, "enabled" | "converged">,
): "converged" | "pending" | "disabled" {
  if (!tunnel.enabled) return "disabled";
  return tunnel.converged ? "converged" : "pending";
}

export function filterTunnels<T extends TunnelFilterable>(
  tunnels: readonly T[],
  filter: Pick<TunnelFilter, "q" | "host" | "mode" | "status">,
): T[] {
  const needle = filter.q.trim().toLowerCase();

  return tunnels.filter((tunnel) => {
    if (
      filter.host &&
      tunnel.entryServerId !== filter.host &&
      !tunnel.affectedServerIds.includes(filter.host)
    ) {
      return false;
    }

    if (filter.mode !== "all" && tunnel.mode !== filter.mode) {
      return false;
    }

    if (filter.status !== "all") {
      if (tunnelLifecycleStatus(tunnel) !== filter.status) {
        return false;
      }
    }

    if (!needle) return true;

    return [
      tunnel.name,
      tunnel.remark ?? "",
      tunnel.entryServerName,
      tunnel.entryServerAddress,
      String(tunnel.listenPort),
      tunnel.targetNodeName ?? "",
      tunnel.targetAddress ?? "",
    ].some((field) => field.toLowerCase().includes(needle));
  });
}
