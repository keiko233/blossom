/**
 * Portable GOST v3 Tunnel & Multi-Hop Chain Domain Model.
 *
 * Models GOST v3 `services` (Listener + Handler + Forwarder) and `chains`
 * (ordered Hops -> Endpoints with Connector + Dialer + Selector), including
 * protocol capabilities, port-claim derivation across entry and managed relay
 * hosts, and compatibility checks when fronting a Blossom sing-box exit node.
 */

export const GOST_TUNNEL_MODES = ["port_relay", "standalone_service"] as const;
export type GostTunnelMode = (typeof GOST_TUNNEL_MODES)[number];

export const GOST_NETWORKS = ["tcp", "udp", "both"] as const;
export type GostNetwork = (typeof GOST_NETWORKS)[number];

export const GOST_HANDLER_TYPES = [
  "tcp",
  "udp",
  "auto",
  "socks5",
  "http",
  "relay",
] as const;
export type GostHandlerType = (typeof GOST_HANDLER_TYPES)[number];

export const GOST_LISTENER_TYPES = [
  "tcp",
  "udp",
  "tls",
  "mtls",
  "ws",
  "wss",
  "mws",
  "mwss",
  "quic",
  "kcp",
  "h2",
  "grpc",
  "ssh",
] as const;
export type GostListenerType = (typeof GOST_LISTENER_TYPES)[number];

export const GOST_CONNECTOR_TYPES = [
  "relay",
  "socks5",
  "http",
  "sni",
  "sshd",
] as const;
export type GostConnectorType = (typeof GOST_CONNECTOR_TYPES)[number];

export const GOST_DIALER_TYPES = [
  "wss",
  "mwss",
  "tls",
  "mtls",
  "quic",
  "kcp",
  "ws",
  "mws",
  "h2",
  "grpc",
  "ssh",
  "tcp",
] as const;
export type GostDialerType = (typeof GOST_DIALER_TYPES)[number];

export const GOST_SELECTOR_STRATEGIES = ["round", "rand", "fifo"] as const;
export type GostSelectorStrategy = (typeof GOST_SELECTOR_STRATEGIES)[number];

export interface GostDialerCapability {
  dialer: GostDialerType;
  usesTls: boolean;
  supportsMux: boolean;
  supportsWebSocketPath: boolean;
  udpNative: boolean;
  matchingRelayListener: GostListenerType;
}

export const GOST_DIALER_CAPABILITIES: Readonly<
  Record<GostDialerType, GostDialerCapability>
> = {
  wss: {
    dialer: "wss",
    usesTls: true,
    supportsMux: false,
    supportsWebSocketPath: true,
    udpNative: false,
    matchingRelayListener: "wss",
  },
  mwss: {
    dialer: "mwss",
    usesTls: true,
    supportsMux: true,
    supportsWebSocketPath: true,
    udpNative: false,
    matchingRelayListener: "mwss",
  },
  tls: {
    dialer: "tls",
    usesTls: true,
    supportsMux: false,
    supportsWebSocketPath: false,
    udpNative: false,
    matchingRelayListener: "tls",
  },
  mtls: {
    dialer: "mtls",
    usesTls: true,
    supportsMux: true,
    supportsWebSocketPath: false,
    udpNative: false,
    matchingRelayListener: "mtls",
  },
  quic: {
    dialer: "quic",
    usesTls: true,
    supportsMux: true,
    supportsWebSocketPath: false,
    udpNative: true,
    matchingRelayListener: "quic",
  },
  kcp: {
    dialer: "kcp",
    usesTls: false,
    supportsMux: true,
    supportsWebSocketPath: false,
    udpNative: true,
    matchingRelayListener: "kcp",
  },
  ws: {
    dialer: "ws",
    usesTls: false,
    supportsMux: false,
    supportsWebSocketPath: true,
    udpNative: false,
    matchingRelayListener: "ws",
  },
  mws: {
    dialer: "mws",
    usesTls: false,
    supportsMux: true,
    supportsWebSocketPath: true,
    udpNative: false,
    matchingRelayListener: "mws",
  },
  h2: {
    dialer: "h2",
    usesTls: true,
    supportsMux: true,
    supportsWebSocketPath: true,
    udpNative: false,
    matchingRelayListener: "h2",
  },
  grpc: {
    dialer: "grpc",
    usesTls: true,
    supportsMux: true,
    supportsWebSocketPath: false,
    udpNative: false,
    matchingRelayListener: "grpc",
  },
  ssh: {
    dialer: "ssh",
    usesTls: false,
    supportsMux: true,
    supportsWebSocketPath: false,
    udpNative: false,
    matchingRelayListener: "ssh",
  },
  tcp: {
    dialer: "tcp",
    usesTls: false,
    supportsMux: false,
    supportsWebSocketPath: false,
    udpNative: false,
    matchingRelayListener: "tcp",
  },
};

export function gostDialerCapability(
  dialer: GostDialerType,
): GostDialerCapability {
  return GOST_DIALER_CAPABILITIES[dialer];
}

/**
 * Whether a GOST connector carries UDP frames across a hop. `relay` and
 * `socks5` multiplex/associate UDP over the underlying stream or datagram
 * dialer; `http`, `sni`, and `sshd` are TCP-only.
 */
export function gostConnectorSupportsUdp(
  connector: GostConnectorType,
): boolean {
  return connector === "relay" || connector === "socks5";
}

export interface GostPortClaimSpec {
  serverId: string;
  port: number;
  ownerKind: "gost_service";
  ownerId: string;
  role: "entry" | "relay_hop";
}

export interface GostTunnelClaimInput {
  tunnelId: string;
  entryServerId: string;
  listenPort: number;
  hops: ReadonlyArray<{
    endpoints: ReadonlyArray<{
      id: string;
      serverId: string | null;
      listenPort: number | null;
    }>;
  }>;
}

/**
 * Derives every host port reservation (`listener_claim`) required by a GOST
 * tunnel: the entry listener port on `entryServerId`, plus each managed hop
 * endpoint's relay `listenPort` on its managed `serverId`.
 */
export function deriveGostTunnelPortClaims(
  input: GostTunnelClaimInput,
): GostPortClaimSpec[] {
  const claims: GostPortClaimSpec[] = [
    {
      serverId: input.entryServerId,
      port: input.listenPort,
      ownerKind: "gost_service",
      ownerId: input.tunnelId,
      role: "entry",
    },
  ];
  for (const hop of input.hops) {
    for (const endpoint of hop.endpoints) {
      if (endpoint.serverId && endpoint.listenPort !== null) {
        claims.push({
          serverId: endpoint.serverId,
          port: endpoint.listenPort,
          ownerKind: "gost_service",
          ownerId: endpoint.id,
          role: "relay_hop",
        });
      }
    }
  }
  return claims;
}

/**
 * Collects every distinct Blossom host (`serverId`) whose compiled `gost.json`
 * is affected by a tunnel (entry host + any managed relay hop hosts).
 * Ordered receiver-first (furthest hop -> ... -> hop 1 -> entry host) so
 * deployments always bring up downstream relay listeners before upstream chains.
 */
export function resolveGostTunnelReceiverFirstServers(
  input: Pick<GostTunnelClaimInput, "entryServerId" | "hops">,
): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const push = (serverId: string) => {
    if (!seen.has(serverId)) {
      seen.add(serverId);
      ordered.push(serverId);
    }
  };
  for (let i = input.hops.length - 1; i >= 0; i--) {
    const hop = input.hops[i]!;
    for (const endpoint of hop.endpoints) {
      if (endpoint.serverId) push(endpoint.serverId);
    }
  }
  push(input.entryServerId);
  return ordered;
}

const UDP_ONLY_SINGBOX_PROTOCOLS = new Set(["hysteria", "hysteria2", "tuic"]);

export type GostTargetValidationReason =
  | "duplicate_claim_on_same_host"
  | "self_target_collision"
  | "udp_target_requires_udp_network"
  | "udp_target_requires_udp_connector"
  | "managed_hop_missing_listen_port"
  | "subscription_expose_requires_target_node";

export interface ValidateGostTunnelInput {
  mode: GostTunnelMode;
  entryServerId: string;
  listenPort: number;
  network: GostNetwork;
  exposeInSubscription: boolean;
  targetNode: {
    id: string;
    serverId: string;
    listenPort: number;
    protocol: string;
  } | null;
  hops: ReadonlyArray<{
    hopIndex: number;
    endpoints: ReadonlyArray<{
      id: string;
      serverId: string | null;
      listenPort: number | null;
      connectorType: GostConnectorType;
    }>;
  }>;
}

export function validateGostTunnelGraph(
  input: ValidateGostTunnelInput,
): { ok: true } | { ok: false; reason: GostTargetValidationReason } {
  if (input.exposeInSubscription && !input.targetNode) {
    return { ok: false, reason: "subscription_expose_requires_target_node" };
  }

  for (const hop of input.hops) {
    for (const ep of hop.endpoints) {
      if (ep.serverId !== null && ep.listenPort === null) {
        return { ok: false, reason: "managed_hop_missing_listen_port" };
      }
    }
  }

  // Check intra-tunnel `(serverId, port)` collisions (e.g. entry & hop on same host+port).
  const claims = deriveGostTunnelPortClaims({
    tunnelId: "__draft__",
    entryServerId: input.entryServerId,
    listenPort: input.listenPort,
    hops: input.hops,
  });
  const seenHostPort = new Set<string>();
  for (const claim of claims) {
    const key = `${claim.serverId}:${claim.port}`;
    if (seenHostPort.has(key)) {
      return { ok: false, reason: "duplicate_claim_on_same_host" };
    }
    seenHostPort.add(key);
  }

  if (input.targetNode) {
    if (
      input.targetNode.serverId === input.entryServerId &&
      input.targetNode.listenPort === input.listenPort
    ) {
      return { ok: false, reason: "self_target_collision" };
    }

    if (UDP_ONLY_SINGBOX_PROTOCOLS.has(input.targetNode.protocol)) {
      if (input.network === "tcp") {
        return { ok: false, reason: "udp_target_requires_udp_network" };
      }
      for (const hop of input.hops) {
        for (const ep of hop.endpoints) {
          if (!gostConnectorSupportsUdp(ep.connectorType)) {
            return { ok: false, reason: "udp_target_requires_udp_connector" };
          }
        }
      }
    }
  }

  return { ok: true };
}
