import {
  GOST_CONNECTOR_TYPES,
  GOST_DIALER_TYPES,
  GOST_HANDLER_TYPES,
  GOST_LISTENER_TYPES,
  GOST_NETWORKS,
  GOST_SELECTOR_STRATEGIES,
  GOST_TUNNEL_MODES,
} from "@blossom/domain/gost-tunnel";
import {
  WORKLOAD_ENGINES,
  WORKLOAD_RECONCILE_STATES,
  WORKLOAD_RECONCILERS,
  WORKLOAD_RUNTIME_STATES,
} from "@blossom/domain/host-workloads";
import { LISTENER_CLAIM_OWNER_KINDS } from "@blossom/domain/managed-networking";
import { z } from "zod";

/**
 * Browser-safe validation contracts and DTOs for Host Workloads, Host Port
 * Governance, Redacted Config Previews, and GOST v3 Multi-Hop Tunnels.
 *
 * Secret ciphertexts and raw decrypted secrets NEVER appear in DTO outputs.
 */

export const gostTransportOptionsSchema = z
  .object({
    path: z.string().trim().min(1).max(256).optional(),
    host: z.string().trim().min(1).max(253).optional(),
    keepAlive: z.boolean().optional(),
    muxMaxStreams: z.number().int().min(1).max(4096).optional(),
    kcpMode: z.enum(["normal", "fast", "fast2", "fast3"]).optional(),
    grpcServiceName: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export type GostTransportOptions = z.infer<typeof gostTransportOptionsSchema>;

export const gostHopEndpointInputSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  name: z.string().trim().min(1).max(120),
  serverId: z.string().min(1).max(128).nullable().default(null),
  dialAddress: z.string().trim().min(1).max(253),
  dialPort: z.number().int().min(1).max(65535),
  listenAddress: z.string().trim().min(1).max(128).default("::"),
  listenPort: z.number().int().min(1).max(65535).nullable().default(null),
  connectorType: z.enum(GOST_CONNECTOR_TYPES).default("relay"),
  dialerType: z.enum(GOST_DIALER_TYPES).default("mwss"),
  tlsServerName: z.string().trim().min(1).max(253).nullable().default(null),
  certificateId: z.string().min(1).max(128).nullable().default(null),
  tlsSecure: z.boolean().default(false),
  transportOptions: gostTransportOptionsSchema.default({}),
  authUsername: z.string().trim().min(1).max(128).nullable().default(null),
  /**
   * Write-only optional plaintext secret when creating or rotating a hop's
   * authentication password. Leave undefined/empty on update to preserve the
   * existing encrypted secret, or set `clearAuthSecret: true` to remove it.
   */
  authSecret: z.string().min(8).max(512).optional(),
  clearAuthSecret: z.boolean().optional(),
});

export type GostHopEndpointInput = z.infer<typeof gostHopEndpointInputSchema>;

export const gostTunnelHopInputSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  name: z.string().trim().min(1).max(120),
  selectorStrategy: z.enum(GOST_SELECTOR_STRATEGIES).default("round"),
  maxFails: z.number().int().min(1).max(20).default(2),
  failTimeoutSeconds: z.number().int().min(5).max(600).default(30),
  endpoints: z.array(gostHopEndpointInputSchema).min(1).max(16),
});

export type GostTunnelHopInput = z.infer<typeof gostTunnelHopInputSchema>;

export const saveGostTunnelSchema = z
  .object({
    id: z.string().min(1).max(128).optional(),
    name: z.string().trim().min(1).max(120),
    remark: z.string().trim().max(500).nullable().default(null),
    enabled: z.boolean().default(true),
    mode: z.enum(GOST_TUNNEL_MODES).default("port_relay"),
    entryServerId: z.string().min(1).max(128),
    listenAddress: z.string().trim().min(1).max(128).default("::"),
    listenPort: z.number().int().min(1).max(65535),
    network: z.enum(GOST_NETWORKS).default("both"),
    handlerType: z.enum(GOST_HANDLER_TYPES).default("tcp"),
    listenerType: z.enum(GOST_LISTENER_TYPES).default("tcp"),
    entryAuthUsername: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .nullable()
      .default(null),
    entryAuthSecret: z.string().min(8).max(512).optional(),
    clearEntryAuthSecret: z.boolean().optional(),
    targetNodeId: z.string().min(1).max(128).nullable().default(null),
    targetAddress: z.string().trim().min(1).max(253).nullable().default(null),
    targetPort: z.number().int().min(1).max(65535).nullable().default(null),
    exposeInSubscription: z.boolean().default(false),
    subscriptionName: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .nullable()
      .default(null),
    hops: z.array(gostTunnelHopInputSchema).max(8).default([]),
  })
  .superRefine((val, ctx) => {
    if (val.mode === "port_relay") {
      const hasNode = val.targetNodeId !== null;
      const hasExternal = val.targetAddress !== null && val.targetPort !== null;
      if (hasNode === hasExternal) {
        ctx.addIssue({
          code: "custom",
          path: ["targetNodeId"],
          message:
            "Specify either a managed exit node or an external target address and port",
        });
      }
    }
    if (val.exposeInSubscription && val.targetNodeId === null) {
      ctx.addIssue({
        code: "custom",
        path: ["exposeInSubscription"],
        message:
          "Subscription projection requires targeting a Blossom sing-box exit node",
      });
    }
  });

export type SaveGostTunnelInput = z.infer<typeof saveGostTunnelSchema>;

export const deleteGostTunnelSchema = z.object({
  id: z.string().min(1).max(128),
});

export const deployGostTunnelSchema = z.object({
  tunnelId: z.string().min(1).max(128),
  method: z.enum(["ssh", "ansible"]).default("ssh"),
  checkMode: z.boolean().default(false),
});

export const syncHostGostWorkloadSchema = z.object({
  serverId: z.string().min(1).max(128),
  method: z.enum(["ssh", "ansible"]).default("ssh"),
  checkMode: z.boolean().default(false),
});

export const toggleHostWorkloadSchema = z.object({
  serverId: z.string().min(1).max(128),
  engine: z.enum(WORKLOAD_ENGINES),
  enabled: z.boolean(),
  reconciler: z.enum(WORKLOAD_RECONCILERS).optional(),
});

// --- DTOs (Secret-Free) -----------------------------------------------------

export interface GostHopEndpointDTO {
  id: string;
  hopId: string;
  name: string;
  serverId: string | null;
  serverName: string | null;
  dialAddress: string;
  dialPort: number;
  listenAddress: string;
  listenPort: number | null;
  connectorType: (typeof GOST_CONNECTOR_TYPES)[number];
  dialerType: (typeof GOST_DIALER_TYPES)[number];
  tlsServerName: string | null;
  certificateId: string | null;
  tlsSecure: boolean;
  transportOptions: GostTransportOptions;
  authUsername: string | null;
  hasAuthSecret: boolean;
}

export interface GostTunnelHopDTO {
  id: string;
  tunnelId: string;
  hopIndex: number;
  name: string;
  selectorStrategy: (typeof GOST_SELECTOR_STRATEGIES)[number];
  maxFails: number;
  failTimeoutSeconds: number;
  endpoints: GostHopEndpointDTO[];
}

export interface GostTunnelDTO {
  id: string;
  name: string;
  remark: string | null;
  enabled: boolean;
  mode: (typeof GOST_TUNNEL_MODES)[number];
  entryServerId: string;
  entryServerName: string;
  entryServerAddress: string;
  listenAddress: string;
  listenPort: number;
  network: (typeof GOST_NETWORKS)[number];
  handlerType: (typeof GOST_HANDLER_TYPES)[number];
  listenerType: (typeof GOST_LISTENER_TYPES)[number];
  entryAuthUsername: string | null;
  hasEntryAuthSecret: boolean;
  targetNodeId: string | null;
  targetNodeName: string | null;
  targetNodeProtocol: string | null;
  targetNodeServerId: string | null;
  targetNodeServerName: string | null;
  targetAddress: string | null;
  targetPort: number | null;
  exposeInSubscription: boolean;
  subscriptionName: string | null;
  revision: number;
  hops: GostTunnelHopDTO[];
  affectedServerIds: string[];
  converged: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface HostWorkloadDTO {
  id: string | null;
  serverId: string;
  engine: (typeof WORKLOAD_ENGINES)[number];
  tier: "builtin" | "extension_slot";
  instanceKey: string;
  reconciler: (typeof WORKLOAD_RECONCILERS)[number];
  enabled: boolean;
  desiredVersion: string | null;
  installedVersion: string | null;
  desiredConfigHash: string | null;
  appliedConfigHash: string | null;
  runtimeState: (typeof WORKLOAD_RUNTIME_STATES)[number];
  reconcileState: (typeof WORKLOAD_RECONCILE_STATES)[number];
  converged: boolean;
  systemdUnit: string;
  configPath: string;
  installPlaybookSlug: string | null;
  claimedPortCount: number;
  lastReconciledAt: string | null;
  lastJobId: string | null;
  lastError: string | null;
}

export interface HostPortAllocationEntry {
  port: number;
  protocol: "tcp" | "udp" | "both";
  source: (typeof LISTENER_CLAIM_OWNER_KINDS)[number] | "ssh" | "acme_http01";
  engine: (typeof WORKLOAD_ENGINES)[number] | "system";
  ownerId: string;
  ownerName: string;
  detail: string | null;
}

export interface HostRuntimeSummaryDTO {
  serverId: string;
  proxyEnabled: boolean;
  sshEnabled: boolean;
  workloads: HostWorkloadDTO[];
  portAllocations: HostPortAllocationEntry[];
  networking: {
    subscriberInboundCount: number;
    peerInboundCount: number;
    outgoingPeerLinkCount: number;
    incomingPeerLinkCount: number;
    portForwardCount: number;
    gostTunnelCount: number;
    gostRelayHopCount: number;
  };
  recentAutomationJobs: Array<{
    id: string;
    playbookSlug: string;
    status: string;
    checkMode: boolean;
    createdAt: string;
    finishedAt: string | null;
  }>;
}

export interface CompiledConfigPreviewDTO {
  serverId: string;
  engine: "sing-box" | "gost-v3";
  configHash: string;
  appliedConfigHash: string | null;
  inSync: boolean;
  serializedBytes: number;
  schemaValid: boolean;
  warnings: string[];
  /** Deterministically formatted JSON with all credentials & private keys redacted. */
  redactedJson: string;
}
