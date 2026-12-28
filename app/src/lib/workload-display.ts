import type { GostTunnelMode } from "@blossom/domain/gost-tunnel";
import type {
  WorkloadAvailabilityTier,
  WorkloadEngine,
  WorkloadReconciler,
  WorkloadReconcileState,
  WorkloadRuntimeState,
} from "@blossom/domain/host-workloads";
import type { ListenerClaimOwnerKind } from "@blossom/domain/managed-networking";

import { m } from "@/paraglide/messages";

export function workloadEngineDisplay(engine: WorkloadEngine | "system"): {
  name: string;
  description: string;
} {
  switch (engine) {
    case "sing-box":
      return {
        name: m.admin_workloads_engine_sing_box(),
        description: m.admin_workloads_engine_sing_box_desc(),
      };
    case "gost-v3":
      return {
        name: m.admin_workloads_engine_gost_v3(),
        description: m.admin_workloads_engine_gost_v3_desc(),
      };
    case "wireguard":
      return {
        name: m.admin_workloads_engine_wireguard(),
        description: m.admin_workloads_engine_wireguard_desc(),
      };
    case "tailscale":
      return {
        name: m.admin_workloads_engine_tailscale(),
        description: m.admin_workloads_engine_tailscale_desc(),
      };
    case "frp":
      return {
        name: m.admin_workloads_engine_frp(),
        description: m.admin_workloads_engine_frp_desc(),
      };
    case "caddy":
      return {
        name: m.admin_workloads_engine_caddy(),
        description: m.admin_workloads_engine_caddy_desc(),
      };
    case "system":
      return {
        name: m.admin_workloads_engine_system(),
        description: "",
      };
  }
}

export function workloadTierLabel(tier: WorkloadAvailabilityTier): string {
  return tier === "builtin"
    ? m.admin_workloads_tier_builtin()
    : m.admin_workloads_tier_extension_slot();
}

export function workloadReconcilerLabel(
  reconciler: WorkloadReconciler,
): string {
  switch (reconciler) {
    case "server-agent":
      return m.admin_workloads_reconciler_server_agent();
    case "ssh-systemd":
      return m.admin_workloads_reconciler_ssh_systemd();
    case "ansible-systemd":
      return m.admin_workloads_reconciler_ansible_systemd();
  }
}

export function workloadRuntimeStateLabel(state: WorkloadRuntimeState): string {
  switch (state) {
    case "running":
      return m.admin_workloads_runtime_running();
    case "stopped":
      return m.admin_workloads_runtime_stopped();
    case "starting":
      return m.admin_workloads_runtime_starting();
    case "installing":
      return m.admin_workloads_runtime_installing();
    case "degraded":
      return m.admin_workloads_runtime_degraded();
    case "failed":
      return m.admin_workloads_runtime_failed();
    case "crash_loop":
      return m.admin_workloads_runtime_crash_loop();
    case "unknown":
      return m.admin_workloads_runtime_unknown();
  }
}

export function workloadReconcileStateLabel(
  state: WorkloadReconcileState,
  options?: { enabled?: boolean; tier?: WorkloadAvailabilityTier },
): string {
  if (options?.tier === "extension_slot") {
    return m.admin_workloads_sync_extension();
  }
  if (options?.enabled === false) {
    return m.admin_workloads_sync_disabled();
  }
  switch (state) {
    case "synced":
      return m.admin_workloads_sync_synced();
    case "pending":
      return m.admin_workloads_sync_pending();
    case "applying":
      return m.admin_workloads_sync_applying();
    case "failed":
      return m.admin_workloads_sync_failed();
  }
}

export function portAllocationSourceLabel(
  source: ListenerClaimOwnerKind | "ssh" | "acme_http01",
): string {
  switch (source) {
    case "subscriber_inbound":
      return m.admin_workloads_port_source_subscriber_inbound();
    case "peer_inbound":
      return m.admin_workloads_port_source_peer_inbound();
    case "port_forward":
      return m.admin_workloads_port_source_port_forward();
    case "gost_service":
      return m.admin_workloads_port_source_gost_service();
    case "workload_service":
      return m.admin_workloads_port_source_workload_service();
    case "ssh":
      return m.admin_workloads_port_source_ssh();
    case "acme_http01":
      return m.admin_workloads_port_source_acme_http01();
  }
}

export function gostTunnelModeLabel(mode: GostTunnelMode): string {
  return mode === "port_relay"
    ? m.admin_tunnels_mode_port_relay()
    : m.admin_tunnels_mode_standalone_service();
}

export function gostOperationErrorLabel(reason: string): string {
  switch (reason) {
    case "port_conflict":
      return m.admin_tunnels_error_port_conflict();
    case "duplicate_claim_on_same_host":
      return m.admin_tunnels_error_duplicate_claim();
    case "self_target_collision":
      return m.admin_tunnels_error_self_target();
    case "udp_target_requires_udp_network":
      return m.admin_tunnels_error_udp_network();
    case "udp_target_requires_udp_connector":
      return m.admin_tunnels_error_udp_connector();
    case "managed_hop_missing_listen_port":
      return m.admin_tunnels_error_managed_port();
    case "subscription_expose_requires_target_node":
      return m.admin_tunnels_error_sub_target();
    case "ssh_not_configured":
      return m.admin_tunnels_error_ssh_not_configured();
    case "privilege_required":
    case "sudo_required":
      return m.admin_tunnels_error_privilege_required();
    case "service_inactive":
      return m.admin_tunnels_error_service_inactive();
    default:
      return m.admin_tunnels_error_generic();
  }
}

export function localizeConfigPreviewWarning(warning: string): string {
  if (warning === "gost_empty") {
    return m.admin_server_config_warn_gost_empty();
  }
  if (warning === "server_disabled") {
    return m.admin_server_config_warn_server_disabled();
  }
  if (warning === "proxy_disabled") {
    return m.admin_server_config_warn_proxy_disabled();
  }
  if (warning.startsWith("zero_subscribers:")) {
    const [, name = "", protocol = "", port = ""] = warning.split(":");
    return m.admin_server_config_warn_zero_subscribers({
      name,
      protocol,
      port,
    });
  }
  if (warning.startsWith("schema_invalid:")) {
    return m.admin_server_config_warn_schema_invalid({
      detail: warning.slice("schema_invalid:".length),
    });
  }
  return warning;
}
