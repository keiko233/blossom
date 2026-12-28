import type { GostTransportOptions } from "@blossom/contracts/gost";
import {
  type GostConnectorType,
  type GostDialerType,
  type GostHandlerType,
  type GostListenerType,
  type GostNetwork,
  type GostSelectorStrategy,
  type GostTunnelMode,
  gostDialerCapability,
} from "@blossom/domain/gost-tunnel";
import { canonicalizeWorkloadConfig } from "@blossom/domain/host-workloads";
import { and, eq, inArray } from "drizzle-orm";
import { createHash } from "node:crypto";

import { type Database, db } from "@/db";
import { gostHopEndpoint, gostTunnel, gostTunnelHop } from "@/db/gost-schema";
import {
  certificateMaterial,
  managedCertificate,
  node,
  server,
} from "@/db/proxy-schema";
import { decryptCertificateSecret } from "@/lib/certificate-crypto";
import { decryptGostCredential } from "@/lib/managed-credential-crypto";

const SAFE_CERTIFICATE_ID_RE = /^[A-Za-z0-9_-]+$/;

export interface GostTlsCertificateMaterial {
  certificateId: string;
  fullchainPem: string;
  privateKeyPem: string;
}

/**
 * Deterministic per-host GOST v3 JSON configuration compiler.
 *
 * Pure compilation logic (`compileHostGostConfig`, `hashCompiledGostConfig`,
 * `redactCompiledGostConfig`) has zero DB dependencies and is directly
 * unit-testable. `loadAndCompileHostGostConfig` hydrates enabled tunnels
 * touching a given `serverId` from PostgreSQL and decrypts stored auth secrets.
 */

export interface GostCompilerEndpoint {
  id: string;
  name: string;
  serverId: string | null;
  dialAddress: string;
  dialPort: number;
  listenAddress: string;
  listenPort: number | null;
  connectorType: GostConnectorType;
  dialerType: GostDialerType;
  tlsServerName: string | null;
  certificateId: string | null;
  tlsSecure: boolean;
  transportOptions: GostTransportOptions;
  authUsername: string | null;
  authPassword: string | null;
}

export interface GostCompilerHop {
  id: string;
  hopIndex: number;
  name: string;
  selectorStrategy: GostSelectorStrategy;
  maxFails: number;
  failTimeoutSeconds: number;
  endpoints: GostCompilerEndpoint[];
}

export interface GostCompilerTargetNode {
  id: string;
  serverId: string;
  listenPort: number;
  address: string | null;
  serverAddress: string;
}

export interface GostCompilerTunnel {
  id: string;
  name: string;
  enabled: boolean;
  mode: GostTunnelMode;
  entryServerId: string;
  listenAddress: string;
  listenPort: number;
  network: GostNetwork;
  handlerType: GostHandlerType;
  listenerType: GostListenerType;
  entryAuthUsername: string | null;
  entryAuthPassword: string | null;
  targetNode: GostCompilerTargetNode | null;
  targetAddress: string | null;
  targetPort: number | null;
  hops: GostCompilerHop[];
}

export interface GostAuthConfig {
  username: string;
  password: string;
}

export interface GostTlsConfig {
  serverName?: string;
  secure?: boolean;
  certFile?: string;
  keyFile?: string;
}

export interface GostServiceConfig {
  name: string;
  addr: string;
  handler: {
    type: string;
    chain?: string;
    auth?: GostAuthConfig;
  };
  listener: {
    type: string;
    tls?: GostTlsConfig;
    metadata?: Record<string, unknown>;
  };
  forwarder?: {
    nodes: Array<{
      name: string;
      addr: string;
    }>;
  };
}

export interface GostChainNodeConfig {
  name: string;
  addr: string;
  connector: {
    type: string;
    auth?: GostAuthConfig;
  };
  dialer: {
    type: string;
    tls?: GostTlsConfig;
    metadata?: Record<string, unknown>;
  };
}

export interface GostChainHopConfig {
  name: string;
  selector: {
    strategy: GostSelectorStrategy;
    maxFails: number;
    failTimeout: string;
  };
  nodes: GostChainNodeConfig[];
}

export interface GostChainConfig {
  name: string;
  hops: GostChainHopConfig[];
}

export interface CompiledGostConfig {
  services: GostServiceConfig[];
  chains?: GostChainConfig[];
}

export function formatHostPort(host: string, port: number): string {
  const trimmed = host.trim();
  if (trimmed === "") {
    return `:${port}`;
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return `${trimmed}:${port}`;
  }
  if (trimmed.includes(":")) {
    return `[${trimmed}]:${port}`;
  }
  return `${trimmed}:${port}`;
}

function buildTransportMetadata(
  dialerType: GostDialerType,
  options: GostTransportOptions | undefined,
): Record<string, unknown> {
  if (!options) return {};
  const cap = gostDialerCapability(dialerType);
  const metadata: Record<string, unknown> = {};

  if (cap.supportsWebSocketPath) {
    if (options.path) metadata.path = options.path;
    if (options.host) metadata.host = options.host;
  }
  if (cap.supportsMux) {
    if (options.keepAlive !== undefined) metadata.keepAlive = options.keepAlive;
    if (options.muxMaxStreams !== undefined) {
      metadata.maxStreams = options.muxMaxStreams;
    }
  }
  if (dialerType === "kcp" && options.kcpMode) {
    metadata.mode = options.kcpMode;
  }
  if (dialerType === "grpc" && options.grpcServiceName) {
    metadata.serviceName = options.grpcServiceName;
  }
  return metadata;
}

function resolvePortRelayTargetAddr(
  tunnel: GostCompilerTunnel,
  sortedHops: readonly GostCompilerHop[],
): string {
  if (tunnel.targetNode) {
    const targetNode = tunnel.targetNode;
    if (sortedHops.length > 0) {
      const finalHop = sortedHops[sortedHops.length - 1]!;
      const shortCircuit =
        finalHop.endpoints.length > 0 &&
        finalHop.endpoints.every((ep) => ep.serverId === targetNode.serverId);
      if (shortCircuit) {
        return formatHostPort("127.0.0.1", targetNode.listenPort);
      }
    } else if (tunnel.entryServerId === targetNode.serverId) {
      return formatHostPort("127.0.0.1", targetNode.listenPort);
    }
    const targetHost = targetNode.address ?? targetNode.serverAddress;
    return formatHostPort(targetHost, targetNode.listenPort);
  }
  if (tunnel.targetAddress && tunnel.targetPort !== null) {
    return formatHostPort(tunnel.targetAddress, tunnel.targetPort);
  }
  throw new Error(
    `GOST port_relay tunnel ${tunnel.id} is missing both targetNode and targetAddress/targetPort`,
  );
}

/**
 * Compiles all enabled GOST tunnels affecting `serverId` into a deterministic
 * GOST v3 JSON configuration (`services` + optional `chains`).
 *
 * In GOST v3, multi-hop chains are driven from the entry host's `chains` array
 * (`hops: [hop1, hop2, ...]`). Each managed intermediate/exit relay host runs
 * a clean matching listener service (`relay` / `socks5` / `http` / `sni` /
 * `sshd`) without needing its own outbound chain.
 */
export function compileHostGostConfig(
  serverId: string,
  tunnels: readonly GostCompilerTunnel[],
): CompiledGostConfig {
  const services: GostServiceConfig[] = [];
  const chains: GostChainConfig[] = [];

  const enabledTunnels = [...tunnels]
    .filter((t) => t.enabled)
    .sort((a, b) => a.id.localeCompare(b.id));

  for (const tunnel of enabledTunnels) {
    const sortedHops = [...tunnel.hops].sort((a, b) => a.hopIndex - b.hopIndex);

    // 1. Managed relay hop listeners hosted on this server.
    for (const hop of sortedHops) {
      const sortedEndpoints = [...hop.endpoints].sort((a, b) =>
        a.id.localeCompare(b.id),
      );
      for (const endpoint of sortedEndpoints) {
        if (endpoint.serverId !== serverId || endpoint.listenPort === null) {
          continue;
        }
        const cap = gostDialerCapability(endpoint.dialerType);
        const handler: GostServiceConfig["handler"] = {
          type:
            endpoint.connectorType === "sshd" ? "sshd" : endpoint.connectorType,
        };
        if (endpoint.authUsername && endpoint.authPassword) {
          handler.auth = {
            username: endpoint.authUsername,
            password: endpoint.authPassword,
          };
        }

        const listenerTls: GostTlsConfig = {};
        if (cap.usesTls) {
          if (endpoint.tlsServerName) {
            listenerTls.serverName = endpoint.tlsServerName;
          }
          if (endpoint.certificateId) {
            if (!SAFE_CERTIFICATE_ID_RE.test(endpoint.certificateId)) {
              throw new Error(
                `Invalid certificateId: ${endpoint.certificateId}`,
              );
            }
            listenerTls.certFile = `/etc/blossom/gost/certs/${endpoint.certificateId}.crt`;
            listenerTls.keyFile = `/etc/blossom/gost/certs/${endpoint.certificateId}.key`;
          }
        }
        const listenerMetadata = buildTransportMetadata(
          endpoint.dialerType,
          endpoint.transportOptions,
        );
        const listener: GostServiceConfig["listener"] = {
          type: cap.matchingRelayListener,
          ...(Object.keys(listenerTls).length > 0 ? { tls: listenerTls } : {}),
          ...(Object.keys(listenerMetadata).length > 0
            ? { metadata: listenerMetadata }
            : {}),
        };

        services.push({
          name: `blossom-hop-${endpoint.id}`,
          addr: formatHostPort(endpoint.listenAddress, endpoint.listenPort),
          handler,
          listener,
        });
      }
    }

    // 2. Entry host services and chain definition.
    if (tunnel.entryServerId !== serverId) {
      continue;
    }

    let chainName: string | undefined;
    if (sortedHops.length > 0) {
      chainName = `chain-${tunnel.id}`;
      const compiledHops: GostChainHopConfig[] = sortedHops.map((hop) => {
        const sortedEndpoints = [...hop.endpoints].sort((a, b) =>
          a.id.localeCompare(b.id),
        );
        return {
          name: hop.name || `hop-${hop.hopIndex}`,
          selector: {
            strategy: hop.selectorStrategy,
            maxFails: hop.maxFails,
            failTimeout: `${hop.failTimeoutSeconds}s`,
          },
          nodes: sortedEndpoints.map((ep): GostChainNodeConfig => {
            const cap = gostDialerCapability(ep.dialerType);
            const connector: GostChainNodeConfig["connector"] = {
              type: ep.connectorType,
              ...(ep.authUsername && ep.authPassword
                ? {
                    auth: {
                      username: ep.authUsername,
                      password: ep.authPassword,
                    },
                  }
                : {}),
            };
            const dialerTls: GostTlsConfig = {};
            if (cap.usesTls) {
              if (ep.tlsServerName) dialerTls.serverName = ep.tlsServerName;
              if (ep.tlsSecure) dialerTls.secure = true;
            }
            const metadata = buildTransportMetadata(
              ep.dialerType,
              ep.transportOptions,
            );
            const dialer: GostChainNodeConfig["dialer"] = {
              type: ep.dialerType,
              ...(Object.keys(dialerTls).length > 0 ? { tls: dialerTls } : {}),
              ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
            };
            return {
              name: ep.name || `ep-${ep.id}`,
              addr: formatHostPort(ep.dialAddress, ep.dialPort),
              connector,
              dialer,
            };
          }),
        };
      });
      chains.push({ name: chainName, hops: compiledHops });
    }

    if (tunnel.mode === "port_relay") {
      const targetAddr = resolvePortRelayTargetAddr(tunnel, sortedHops);
      const protocols: ReadonlyArray<"tcp" | "udp"> =
        tunnel.network === "both" ? ["tcp", "udp"] : [tunnel.network];
      for (const proto of protocols) {
        services.push({
          name: `svc-${tunnel.id}-${proto}`,
          addr: formatHostPort(tunnel.listenAddress, tunnel.listenPort),
          handler: {
            type: proto,
            ...(chainName ? { chain: chainName } : {}),
          },
          listener: {
            type: proto,
          },
          forwarder: {
            nodes: [
              {
                name: "target",
                addr: targetAddr,
              },
            ],
          },
        });
      }
    } else {
      const handler: GostServiceConfig["handler"] = {
        type: tunnel.handlerType,
        ...(tunnel.entryAuthUsername && tunnel.entryAuthPassword
          ? {
              auth: {
                username: tunnel.entryAuthUsername,
                password: tunnel.entryAuthPassword,
              },
            }
          : {}),
        ...(chainName ? { chain: chainName } : {}),
      };
      services.push({
        name: `svc-${tunnel.id}`,
        addr: formatHostPort(tunnel.listenAddress, tunnel.listenPort),
        handler,
        listener: {
          type: tunnel.listenerType,
        },
      });
    }
  }

  services.sort((a, b) => a.name.localeCompare(b.name));
  chains.sort((a, b) => a.name.localeCompare(b.name));

  return chains.length > 0 ? { services, chains } : { services };
}

/** Deterministic SHA-256 digest of a compiled GOST v3 config. */
export function hashCompiledGostConfig(config: CompiledGostConfig): string {
  const canonical = canonicalizeWorkloadConfig(config);
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

const SECRET_KEY_PATTERN =
  /^(password|passwd|secret|private_?key|key|token|auth_str)$/i;
const PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/;

function redactValue(value: unknown, key?: string): unknown {
  if (typeof value === "string") {
    if (key && SECRET_KEY_PATTERN.test(key)) {
      return "[REDACTED]";
    }
    if (PEM_PRIVATE_KEY_PATTERN.test(value)) {
      return "[REDACTED]";
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactValue(v, k);
    }
    return out;
  }
  return value;
}

/** Deeply redacts all passwords, keys, and secret tokens for safe UI/API inspection. */
export function redactCompiledGostConfig(
  config: CompiledGostConfig,
): CompiledGostConfig {
  return redactValue(config) as CompiledGostConfig;
}

/**
 * Loads all enabled GOST tunnels touching `serverId` (as entry host or managed
 * relay hop host) from PostgreSQL, decrypts any stored auth secrets, and
 * compiles the host's deterministic `gost.json` and SHA-256 digest.
 */
export async function loadAndCompileHostGostConfig(
  serverId: string,
  database: Database = db,
): Promise<{
  config: CompiledGostConfig;
  configHash: string;
  serviceCount: number;
  chainCount: number;
  secrets: string[];
  tlsCertificates: GostTlsCertificateMaterial[];
}> {
  const [entryTunnels, hopEndpointsOnHost] = await Promise.all([
    database
      .select({ id: gostTunnel.id })
      .from(gostTunnel)
      .where(eq(gostTunnel.entryServerId, serverId)),
    database
      .select({ tunnelId: gostTunnelHop.tunnelId })
      .from(gostHopEndpoint)
      .innerJoin(gostTunnelHop, eq(gostTunnelHop.id, gostHopEndpoint.hopId))
      .where(eq(gostHopEndpoint.serverId, serverId)),
  ]);

  const tunnelIds = [
    ...new Set([
      ...entryTunnels.map((r) => r.id),
      ...hopEndpointsOnHost.map((r) => r.tunnelId),
    ]),
  ];
  if (tunnelIds.length === 0) {
    const empty: CompiledGostConfig = { services: [] };
    return {
      config: empty,
      configHash: hashCompiledGostConfig(empty),
      serviceCount: 0,
      chainCount: 0,
      secrets: [],
      tlsCertificates: [],
    };
  }

  const [tunnelRows, hopRows] = await Promise.all([
    database.select().from(gostTunnel).where(inArray(gostTunnel.id, tunnelIds)),
    database
      .select()
      .from(gostTunnelHop)
      .where(inArray(gostTunnelHop.tunnelId, tunnelIds)),
  ]);

  const enabledTunnelRows = tunnelRows.filter((t) => t.enabled);
  if (enabledTunnelRows.length === 0) {
    const empty: CompiledGostConfig = { services: [] };
    return {
      config: empty,
      configHash: hashCompiledGostConfig(empty),
      serviceCount: 0,
      chainCount: 0,
      secrets: [],
      tlsCertificates: [],
    };
  }

  const enabledTunnelIdSet = new Set(enabledTunnelRows.map((t) => t.id));
  const enabledHopRows = hopRows.filter((h) =>
    enabledTunnelIdSet.has(h.tunnelId),
  );
  const hopIds = enabledHopRows.map((h) => h.id);
  const targetNodeIds = [
    ...new Set(
      enabledTunnelRows
        .map((t) => t.targetNodeId)
        .filter((id): id is string => id !== null),
    ),
  ];

  const [endpointRows, targetNodeRows] = await Promise.all([
    hopIds.length > 0
      ? database
          .select()
          .from(gostHopEndpoint)
          .where(inArray(gostHopEndpoint.hopId, hopIds))
      : [],
    targetNodeIds.length > 0
      ? database
          .select({
            id: node.id,
            serverId: node.serverId,
            listenPort: node.listenPort,
            address: node.address,
            serverAddress: server.address,
          })
          .from(node)
          .innerJoin(server, eq(server.id, node.serverId))
          .where(inArray(node.id, targetNodeIds))
      : [],
  ]);

  const targetNodeById = new Map<string, GostCompilerTargetNode>(
    targetNodeRows.map((r) => [r.id, r]),
  );
  const endpointsByHop = new Map<string, GostCompilerEndpoint[]>();
  const secrets: string[] = [];

  for (const ep of endpointRows) {
    let authPassword: string | null = null;
    if (ep.authSecretCiphertext) {
      authPassword = decryptGostCredential(
        ep.authSecretCiphertext,
        "hop_endpoint",
        ep.id,
      );
      secrets.push(authPassword);
    }
    const list = endpointsByHop.get(ep.hopId) ?? [];
    list.push({
      id: ep.id,
      name: ep.name,
      serverId: ep.serverId,
      dialAddress: ep.dialAddress,
      dialPort: ep.dialPort,
      listenAddress: ep.listenAddress,
      listenPort: ep.listenPort,
      connectorType: ep.connectorType,
      dialerType: ep.dialerType,
      tlsServerName: ep.tlsServerName,
      certificateId: ep.certificateId,
      tlsSecure: ep.tlsSecure,
      transportOptions: ep.transportOptionsJson ?? {},
      authUsername: ep.authUsername,
      authPassword,
    });
    endpointsByHop.set(ep.hopId, list);
  }

  const hopsByTunnel = new Map<string, GostCompilerHop[]>();
  for (const hop of enabledHopRows) {
    const list = hopsByTunnel.get(hop.tunnelId) ?? [];
    list.push({
      id: hop.id,
      hopIndex: hop.hopIndex,
      name: hop.name,
      selectorStrategy: hop.selectorStrategy,
      maxFails: hop.maxFails,
      failTimeoutSeconds: hop.failTimeoutSeconds,
      endpoints: endpointsByHop.get(hop.id) ?? [],
    });
    hopsByTunnel.set(hop.tunnelId, list);
  }

  const compilerTunnels: GostCompilerTunnel[] = enabledTunnelRows.map((t) => {
    let entryAuthPassword: string | null = null;
    if (t.entryAuthSecretCiphertext) {
      entryAuthPassword = decryptGostCredential(
        t.entryAuthSecretCiphertext,
        "entry",
        t.id,
      );
      secrets.push(entryAuthPassword);
    }
    return {
      id: t.id,
      name: t.name,
      enabled: t.enabled,
      mode: t.mode,
      entryServerId: t.entryServerId,
      listenAddress: t.listenAddress,
      listenPort: t.listenPort,
      network: t.network,
      handlerType: t.handlerType,
      listenerType: t.listenerType,
      entryAuthUsername: t.entryAuthUsername,
      entryAuthPassword,
      targetNode: t.targetNodeId
        ? (targetNodeById.get(t.targetNodeId) ?? null)
        : null,
      targetAddress: t.targetAddress,
      targetPort: t.targetPort,
      hops: hopsByTunnel.get(t.id) ?? [],
    };
  });

  const referencedCertIds = [
    ...new Set(
      endpointRows
        .filter(
          (ep) =>
            ep.serverId === serverId &&
            ep.listenPort !== null &&
            ep.certificateId !== null &&
            gostDialerCapability(ep.dialerType).usesTls,
        )
        .map((ep) => ep.certificateId!),
    ),
  ].sort();

  for (const certId of referencedCertIds) {
    if (!SAFE_CERTIFICATE_ID_RE.test(certId)) {
      throw new Error(`Invalid certificateId: ${certId}`);
    }
  }

  const tlsCertificates: GostTlsCertificateMaterial[] = [];
  if (referencedCertIds.length > 0) {
    const certMaterialRows = await database
      .select({
        certificateId: managedCertificate.id,
        materialId: certificateMaterial.id,
        certificateCiphertext: certificateMaterial.certificateCiphertext,
        privateKeyCiphertext: certificateMaterial.privateKeyCiphertext,
      })
      .from(managedCertificate)
      .innerJoin(
        certificateMaterial,
        and(
          eq(certificateMaterial.certificateId, managedCertificate.id),
          eq(
            certificateMaterial.version,
            managedCertificate.activeMaterialVersion,
          ),
        ),
      )
      .where(inArray(managedCertificate.id, referencedCertIds));

    const certRowById = new Map(
      certMaterialRows.map((row) => [row.certificateId, row]),
    );
    for (const certId of referencedCertIds) {
      const row = certRowById.get(certId);
      if (!row) continue;
      const fullchainPem = decryptCertificateSecret(
        row.certificateCiphertext,
        `certificate:${row.materialId}:certificate`,
      );
      const privateKeyPem = decryptCertificateSecret(
        row.privateKeyCiphertext,
        `certificate:${row.materialId}:private-key`,
      );
      secrets.push(privateKeyPem);
      tlsCertificates.push({
        certificateId: certId,
        fullchainPem,
        privateKeyPem,
      });
    }
  }

  const config = compileHostGostConfig(serverId, compilerTunnels);
  return {
    config,
    configHash: hashCompiledGostConfig(config),
    serviceCount: config.services.length,
    chainCount: config.chains?.length ?? 0,
    secrets,
    tlsCertificates,
  };
}
