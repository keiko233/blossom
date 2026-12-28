/**
 * Pluggable Host Workload & Runtime Engine Catalog.
 *
 * Keeps Blossom extensible beyond a hardcoded `sing-box`-only host model while
 * remaining completely free of Node.js or database driver imports so domain
 * rules, Zod contracts, server compilers, and client UI share one vocabulary.
 */

export const WORKLOAD_ENGINES = [
  "sing-box",
  "gost-v3",
  "wireguard",
  "tailscale",
  "frp",
  "caddy",
] as const;
export type WorkloadEngine = (typeof WORKLOAD_ENGINES)[number];

/** Engines with first-class compilers and live reconcilers in Blossom today. */
export const ACTIVE_WORKLOAD_ENGINES = ["sing-box", "gost-v3"] as const;
export type ActiveWorkloadEngine = (typeof ACTIVE_WORKLOAD_ENGINES)[number];

export const WORKLOAD_RECONCILERS = [
  "server-agent",
  "ansible-systemd",
  "ssh-systemd",
] as const;
export type WorkloadReconciler = (typeof WORKLOAD_RECONCILERS)[number];

export const WORKLOAD_RUNTIME_STATES = [
  "unknown",
  "installing",
  "starting",
  "running",
  "stopped",
  "degraded",
  "failed",
  "crash_loop",
] as const;
export type WorkloadRuntimeState = (typeof WORKLOAD_RUNTIME_STATES)[number];

export const WORKLOAD_RECONCILE_STATES = [
  "synced",
  "pending",
  "applying",
  "failed",
] as const;
export type WorkloadReconcileState = (typeof WORKLOAD_RECONCILE_STATES)[number];

export type WorkloadAvailabilityTier = "builtin" | "extension_slot";

export interface WorkloadEngineDescriptor {
  engine: WorkloadEngine;
  tier: WorkloadAvailabilityTier;
  supportedReconcilers: readonly WorkloadReconciler[];
  defaultReconciler: WorkloadReconciler;
  defaultSystemdUnit: string;
  defaultConfigPath: string;
  installPlaybookSlug: string | null;
  supportsSubscriberEntrance: boolean;
  supportsTransitTunnel: boolean;
  supportsMeshOverlay: boolean;
  supportsConfigPreview: boolean;
}

export const WORKLOAD_ENGINE_CATALOG: Readonly<
  Record<WorkloadEngine, WorkloadEngineDescriptor>
> = {
  "sing-box": {
    engine: "sing-box",
    tier: "builtin",
    supportedReconcilers: ["server-agent"],
    defaultReconciler: "server-agent",
    defaultSystemdUnit: "blossom-sing-box.service",
    defaultConfigPath: "/var/lib/blossom-agent/config.json",
    installPlaybookSlug: "deploy-blossom-agent",
    supportsSubscriberEntrance: true,
    supportsTransitTunnel: true,
    supportsMeshOverlay: true,
    supportsConfigPreview: true,
  },
  "gost-v3": {
    engine: "gost-v3",
    tier: "builtin",
    supportedReconcilers: ["ssh-systemd", "ansible-systemd"],
    defaultReconciler: "ssh-systemd",
    defaultSystemdUnit: "blossom-gost.service",
    defaultConfigPath: "/etc/blossom/gost/config.json",
    installPlaybookSlug: "deploy-gost-tunnel",
    supportsSubscriberEntrance: false,
    supportsTransitTunnel: true,
    supportsMeshOverlay: true,
    supportsConfigPreview: true,
  },
  wireguard: {
    engine: "wireguard",
    tier: "extension_slot",
    supportedReconcilers: ["ansible-systemd", "ssh-systemd"],
    defaultReconciler: "ansible-systemd",
    defaultSystemdUnit: "wg-quick@blossom0.service",
    defaultConfigPath: "/etc/wireguard/blossom0.conf",
    installPlaybookSlug: null,
    supportsSubscriberEntrance: false,
    supportsTransitTunnel: true,
    supportsMeshOverlay: true,
    supportsConfigPreview: false,
  },
  tailscale: {
    engine: "tailscale",
    tier: "extension_slot",
    supportedReconcilers: ["ansible-systemd", "ssh-systemd"],
    defaultReconciler: "ansible-systemd",
    defaultSystemdUnit: "tailscaled.service",
    defaultConfigPath: "/var/lib/tailscale/tailscaled.state",
    installPlaybookSlug: null,
    supportsSubscriberEntrance: false,
    supportsTransitTunnel: false,
    supportsMeshOverlay: true,
    supportsConfigPreview: false,
  },
  frp: {
    engine: "frp",
    tier: "extension_slot",
    supportedReconcilers: ["ansible-systemd", "ssh-systemd"],
    defaultReconciler: "ansible-systemd",
    defaultSystemdUnit: "blossom-frps.service",
    defaultConfigPath: "/etc/blossom/frp/frps.toml",
    installPlaybookSlug: null,
    supportsSubscriberEntrance: false,
    supportsTransitTunnel: true,
    supportsMeshOverlay: false,
    supportsConfigPreview: false,
  },
  caddy: {
    engine: "caddy",
    tier: "extension_slot",
    supportedReconcilers: ["ansible-systemd", "ssh-systemd"],
    defaultReconciler: "ansible-systemd",
    defaultSystemdUnit: "caddy.service",
    defaultConfigPath: "/etc/caddy/Caddyfile",
    installPlaybookSlug: null,
    supportsSubscriberEntrance: false,
    supportsTransitTunnel: true,
    supportsMeshOverlay: false,
    supportsConfigPreview: false,
  },
};

export function isWorkloadEngine(value: string): value is WorkloadEngine {
  return (WORKLOAD_ENGINES as readonly string[]).includes(value);
}

export function isActiveWorkloadEngine(
  value: string,
): value is ActiveWorkloadEngine {
  return (ACTIVE_WORKLOAD_ENGINES as readonly string[]).includes(value);
}

export function getWorkloadEngineDescriptor(
  engine: WorkloadEngine,
): WorkloadEngineDescriptor {
  return WORKLOAD_ENGINE_CATALOG[engine];
}

export function listWorkloadEngineDescriptors(options?: {
  tier?: WorkloadAvailabilityTier;
}): WorkloadEngineDescriptor[] {
  const all = WORKLOAD_ENGINES.map((engine) => WORKLOAD_ENGINE_CATALOG[engine]);
  if (!options?.tier) return all;
  return all.filter((item) => item.tier === options.tier);
}

export interface WorkloadConvergenceCheckInput {
  enabled: boolean;
  desiredConfigHash: string | null;
  appliedConfigHash: string | null;
  runtimeState: WorkloadRuntimeState;
  reconcileState: WorkloadReconcileState;
}

/**
 * True only when a host workload is enabled, running, and its applied config
 * digest matches the latest desired config digest. Used by the Publish Gate to
 * withhold tunnel-projected subscription entrances until transit hops converge.
 */
export function isHostWorkloadConverged(
  input: WorkloadConvergenceCheckInput,
): boolean {
  if (!input.enabled) return false;
  if (input.runtimeState !== "running") return false;
  if (input.reconcileState !== "synced") return false;
  if (!input.desiredConfigHash || !input.appliedConfigHash) return false;
  return input.desiredConfigHash === input.appliedConfigHash;
}

/**
 * Canonical JSON serialization with lexicographically sorted object keys so
 * compiled workload configs hash deterministically across runtimes.
 */
export function canonicalizeWorkloadConfig(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeWorkloadConfig(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  const entries = keys.map(
    (key) =>
      `${JSON.stringify(key)}:${canonicalizeWorkloadConfig(record[key])}`,
  );
  return `{${entries.join(",")}}`;
}
