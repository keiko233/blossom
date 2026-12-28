import {
  deleteGostTunnelSchema,
  deployGostTunnelSchema,
  type GostHopEndpointDTO,
  type GostTunnelDTO,
  type GostTunnelHopDTO,
  saveGostTunnelSchema,
} from "@blossom/contracts/gost";
import {
  deriveGostTunnelPortClaims,
  resolveGostTunnelReceiverFirstServers,
  validateGostTunnelGraph,
} from "@blossom/domain/gost-tunnel";
import { isHostWorkloadConverged } from "@blossom/domain/host-workloads";
import { createServerFn } from "@tanstack/react-start";
import { and, asc, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";

import { db } from "@/db";
import { gostHopEndpoint, gostTunnel, gostTunnelHop } from "@/db/gost-schema";
import { listenerClaim, peerInbound } from "@/db/managed-network-schema";
import { managedCertificate, node, server } from "@/db/proxy-schema";
import { hostWorkload } from "@/db/workload-schema";
import { fromInput, fromResult } from "@/lib/admin-audit";
import { adminAudit } from "@/lib/admin-audit-middleware";
import { ensureAdmin } from "@/lib/ensure-admin";
import { encryptGostCredential } from "@/lib/managed-credential-crypto";
import { isUniqueViolation } from "@/lib/pg-error";
import { ensureSshStepUp } from "@/lib/ssh-step-up";
import { loadAndCompileHostGostConfig } from "@/orpc/proxy/gost-compiler";
import {
  gostValidationErrorMessage,
  queueGostAnsibleDeployment,
  reconcileHostGostOverSsh,
  refreshHostGostDesiredState,
} from "@/query/host-workloads-service";

export const GOST_TUNNELS_QUERY_KEY = [
  "admin",
  "networking",
  "gost-tunnels",
] as const;

class GostSaveAbortError extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = "GostSaveAbortError";
  }
}

export const listGostTunnels = createServerFn({ method: "GET" }).handler(
  async (): Promise<GostTunnelDTO[]> => {
    await ensureAdmin();

    const tunnels = await db
      .select()
      .from(gostTunnel)
      .orderBy(asc(gostTunnel.name), asc(gostTunnel.id));
    if (tunnels.length === 0) {
      return [];
    }

    const tunnelIds = tunnels.map((t) => t.id);
    const hops = await db
      .select()
      .from(gostTunnelHop)
      .where(inArray(gostTunnelHop.tunnelId, tunnelIds))
      .orderBy(asc(gostTunnelHop.hopIndex), asc(gostTunnelHop.id));

    const hopIds = hops.map((h) => h.id);
    const endpoints =
      hopIds.length > 0
        ? await db
            .select()
            .from(gostHopEndpoint)
            .where(inArray(gostHopEndpoint.hopId, hopIds))
            .orderBy(asc(gostHopEndpoint.name), asc(gostHopEndpoint.id))
        : [];

    const targetNodeIds = [
      ...new Set(
        tunnels
          .map((t) => t.targetNodeId)
          .filter((id): id is string => id !== null),
      ),
    ];
    const targetNodes =
      targetNodeIds.length > 0
        ? await db
            .select({
              id: node.id,
              name: node.name,
              protocol: node.protocol,
              serverId: node.serverId,
            })
            .from(node)
            .where(inArray(node.id, targetNodeIds))
        : [];

    const allServerIds = [
      ...new Set([
        ...tunnels.map((t) => t.entryServerId),
        ...endpoints
          .map((ep) => ep.serverId)
          .filter((id): id is string => id !== null),
        ...targetNodes.map((n) => n.serverId),
      ]),
    ];

    const [servers, workloads] = await Promise.all([
      allServerIds.length > 0
        ? db
            .select({
              id: server.id,
              name: server.name,
              address: server.address,
            })
            .from(server)
            .where(inArray(server.id, allServerIds))
        : [],
      allServerIds.length > 0
        ? db
            .select()
            .from(hostWorkload)
            .where(
              and(
                inArray(hostWorkload.serverId, allServerIds),
                eq(hostWorkload.engine, "gost-v3"),
                eq(hostWorkload.instanceKey, "default"),
              ),
            )
        : [],
    ]);

    const serverById = new Map(servers.map((s) => [s.id, s]));
    const nodeById = new Map(targetNodes.map((n) => [n.id, n]));
    const workloadByServerId = new Map(workloads.map((w) => [w.serverId, w]));

    // Compile live desired config hashes per unique participating GOST host so
    // `converged` reflects live graph state truthfully.
    const participatingServerIds = [
      ...new Set([
        ...tunnels.map((t) => t.entryServerId),
        ...endpoints
          .map((ep) => ep.serverId)
          .filter((id): id is string => id !== null),
      ]),
    ];
    const desiredHashEntries = await Promise.all(
      participatingServerIds.map(async (sid) => {
        const compiled = await loadAndCompileHostGostConfig(sid, db);
        return [sid, compiled.configHash] as const;
      }),
    );
    const desiredHashByServerId = new Map(desiredHashEntries);

    const endpointsByHop = new Map<string, GostHopEndpointDTO[]>();
    for (const ep of endpoints) {
      const list = endpointsByHop.get(ep.hopId) ?? [];
      const epServer = ep.serverId ? serverById.get(ep.serverId) : undefined;
      list.push({
        id: ep.id,
        hopId: ep.hopId,
        name: ep.name,
        serverId: ep.serverId,
        serverName: epServer?.name ?? null,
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
        hasAuthSecret: Boolean(ep.authSecretCiphertext),
      });
      endpointsByHop.set(ep.hopId, list);
    }

    const hopsByTunnel = new Map<string, GostTunnelHopDTO[]>();
    for (const hop of hops) {
      const list = hopsByTunnel.get(hop.tunnelId) ?? [];
      list.push({
        id: hop.id,
        tunnelId: hop.tunnelId,
        hopIndex: hop.hopIndex,
        name: hop.name,
        selectorStrategy: hop.selectorStrategy,
        maxFails: hop.maxFails,
        failTimeoutSeconds: hop.failTimeoutSeconds,
        endpoints: endpointsByHop.get(hop.id) ?? [],
      });
      hopsByTunnel.set(hop.tunnelId, list);
    }

    return tunnels.map((t): GostTunnelDTO => {
      const entryServer = serverById.get(t.entryServerId);
      const targetNode = t.targetNodeId
        ? nodeById.get(t.targetNodeId)
        : undefined;
      const targetNodeServer = targetNode
        ? serverById.get(targetNode.serverId)
        : undefined;
      const tunnelHops = hopsByTunnel.get(t.id) ?? [];
      const affectedServerIds = resolveGostTunnelReceiverFirstServers({
        entryServerId: t.entryServerId,
        hops: tunnelHops.map((h) => ({
          endpoints: h.endpoints.map((ep) => ({
            id: ep.id,
            serverId: ep.serverId,
            listenPort: ep.listenPort,
          })),
        })),
      });

      const converged =
        t.enabled &&
        affectedServerIds.every((sid) => {
          const wl = workloadByServerId.get(sid);
          const desiredHash = desiredHashByServerId.get(sid) ?? null;
          if (!wl || !desiredHash) return false;
          return isHostWorkloadConverged({
            enabled: wl.enabled,
            desiredConfigHash: desiredHash,
            appliedConfigHash: wl.appliedConfigHash,
            runtimeState: wl.runtimeState,
            reconcileState: wl.reconcileState,
          });
        });

      return {
        id: t.id,
        name: t.name,
        remark: t.remark,
        enabled: t.enabled,
        mode: t.mode,
        entryServerId: t.entryServerId,
        entryServerName: entryServer?.name ?? t.entryServerId,
        entryServerAddress: entryServer?.address ?? "",
        listenAddress: t.listenAddress,
        listenPort: t.listenPort,
        network: t.network,
        handlerType: t.handlerType,
        listenerType: t.listenerType,
        entryAuthUsername: t.entryAuthUsername,
        hasEntryAuthSecret: Boolean(t.entryAuthSecretCiphertext),
        targetNodeId: t.targetNodeId,
        targetNodeName: targetNode?.name ?? null,
        targetNodeProtocol: targetNode?.protocol ?? null,
        targetNodeServerId: targetNode?.serverId ?? null,
        targetNodeServerName: targetNodeServer?.name ?? null,
        targetAddress: t.targetAddress,
        targetPort: t.targetPort,
        exposeInSubscription: t.exposeInSubscription,
        subscriptionName: t.subscriptionName,
        revision: t.revision,
        hops: tunnelHops,
        affectedServerIds,
        converged,
        createdAt: t.createdAt.toISOString(),
        updatedAt: t.updatedAt.toISOString(),
      };
    });
  },
);

export const saveGostTunnel = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("networking.gost_tunnel_save", {
      targetType: "gost_tunnel",
      targetId: fromResult("tunnelId"),
    }),
  ])
  .validator(saveGostTunnelSchema)
  .handler(
    async ({
      data,
    }): Promise<
      | { ok: true; tunnelId: string; affectedServerIds: string[] }
      | { ok: false; reason: string; message: string }
    > => {
      await ensureAdmin();

      const tunnelId = data.id ?? randomUUID();

      // Verify target node (if any) and entry/hop servers and certificates.
      let targetNodeRow: {
        id: string;
        serverId: string;
        listenPort: number;
        protocol: string;
      } | null = null;
      if (data.targetNodeId !== null) {
        const [foundNode] = await db
          .select({
            id: node.id,
            serverId: node.serverId,
            listenPort: node.listenPort,
            protocol: node.protocol,
          })
          .from(node)
          .where(eq(node.id, data.targetNodeId))
          .limit(1);
        if (!foundNode) {
          return {
            ok: false,
            reason: "target_not_found",
            message: "The selected target sing-box node does not exist",
          };
        }
        targetNodeRow = foundNode;
      }

      const referencedServerIds = [
        ...new Set([
          data.entryServerId,
          ...data.hops.flatMap((h) =>
            h.endpoints
              .map((ep) => ep.serverId)
              .filter((id): id is string => id !== null),
          ),
        ]),
      ];
      const existingServers = await db
        .select({ id: server.id })
        .from(server)
        .where(inArray(server.id, referencedServerIds));
      if (existingServers.length !== referencedServerIds.length) {
        return {
          ok: false,
          reason: "server_not_found",
          message: "One or more selected hosts no longer exist",
        };
      }

      const referencedCertIds = [
        ...new Set(
          data.hops.flatMap((h) =>
            h.endpoints
              .map((ep) => ep.certificateId)
              .filter((id): id is string => id !== null),
          ),
        ),
      ];
      if (referencedCertIds.length > 0) {
        const existingCerts = await db
          .select({ id: managedCertificate.id })
          .from(managedCertificate)
          .where(inArray(managedCertificate.id, referencedCertIds));
        if (existingCerts.length !== referencedCertIds.length) {
          return {
            ok: false,
            reason: "certificate_not_found",
            message: "One or more selected certificates no longer exist",
          };
        }
      }

      const targetAddress =
        data.mode === "port_relay" && data.targetNodeId === null
          ? data.targetAddress
          : null;
      const targetPort =
        data.mode === "port_relay" && data.targetNodeId === null
          ? data.targetPort
          : null;
      const targetNodeId =
        data.mode === "port_relay" ? data.targetNodeId : null;

      try {
        const affectedServerIds = await db.transaction(async (tx) => {
          let existingTunnel: typeof gostTunnel.$inferSelect | undefined;
          let existingHopIds = new Set<string>();
          let existingEndpointIds = new Set<string>();
          let previousEndpointSecrets = new Map<string, string | null>();
          let previousOwnerIds: string[] = [];
          let previousServerIds: string[] = [];

          if (data.id) {
            [existingTunnel] = await tx
              .select()
              .from(gostTunnel)
              .where(eq(gostTunnel.id, data.id))
              .limit(1);
            if (!existingTunnel) {
              throw new GostSaveAbortError(
                "not_found",
                "GOST tunnel not found",
              );
            }
            const oldHops = await tx
              .select({ id: gostTunnelHop.id })
              .from(gostTunnelHop)
              .where(eq(gostTunnelHop.tunnelId, data.id));
            const oldEndpoints =
              oldHops.length > 0
                ? await tx
                    .select({
                      id: gostHopEndpoint.id,
                      serverId: gostHopEndpoint.serverId,
                      authSecretCiphertext:
                        gostHopEndpoint.authSecretCiphertext,
                    })
                    .from(gostHopEndpoint)
                    .where(
                      inArray(
                        gostHopEndpoint.hopId,
                        oldHops.map((h) => h.id),
                      ),
                    )
                : [];
            existingHopIds = new Set(oldHops.map((h) => h.id));
            existingEndpointIds = new Set(oldEndpoints.map((ep) => ep.id));
            previousEndpointSecrets = new Map(
              oldEndpoints.map((ep) => [ep.id, ep.authSecretCiphertext]),
            );
            previousOwnerIds = [data.id, ...oldEndpoints.map((ep) => ep.id)];
            previousServerIds = [
              existingTunnel.entryServerId,
              ...oldEndpoints
                .map((ep) => ep.serverId)
                .filter((id): id is string => id !== null),
            ];
          }

          // Only reuse client-supplied hop/endpoint IDs when they already
          // belong to this existing tunnel; otherwise mint fresh UUIDs so a
          // caller cannot collide with or steal rows from another tunnel.
          const usedHopIds = new Set<string>();
          const usedEndpointIds = new Set<string>();
          const normalizedHops = data.hops.map((hop, idx) => {
            const hopId =
              existingTunnel &&
              hop.id &&
              existingHopIds.has(hop.id) &&
              !usedHopIds.has(hop.id)
                ? hop.id
                : randomUUID();
            usedHopIds.add(hopId);
            return {
              id: hopId,
              hopIndex: idx + 1,
              name: hop.name,
              selectorStrategy: hop.selectorStrategy,
              maxFails: hop.maxFails,
              failTimeoutSeconds: hop.failTimeoutSeconds,
              endpoints: hop.endpoints.map((ep) => {
                const epId =
                  existingTunnel &&
                  ep.id &&
                  existingEndpointIds.has(ep.id) &&
                  !usedEndpointIds.has(ep.id)
                    ? ep.id
                    : randomUUID();
                usedEndpointIds.add(epId);
                return {
                  ...ep,
                  id: epId,
                };
              }),
            };
          });

          const validation = validateGostTunnelGraph({
            mode: data.mode,
            entryServerId: data.entryServerId,
            listenPort: data.listenPort,
            network: data.network,
            exposeInSubscription: data.exposeInSubscription,
            targetNode: targetNodeRow,
            hops: normalizedHops.map((h) => ({
              hopIndex: h.hopIndex,
              endpoints: h.endpoints.map((ep) => ({
                id: ep.id,
                serverId: ep.serverId,
                listenPort: ep.listenPort,
                connectorType: ep.connectorType,
              })),
            })),
          });
          if (!validation.ok) {
            throw new GostSaveAbortError(
              validation.reason,
              gostValidationErrorMessage(validation.reason),
            );
          }

          const newClaims = deriveGostTunnelPortClaims({
            tunnelId,
            entryServerId: data.entryServerId,
            listenPort: data.listenPort,
            hops: normalizedHops.map((h) => ({
              endpoints: h.endpoints.map((ep) => ({
                id: ep.id,
                serverId: ep.serverId,
                listenPort: ep.listenPort,
              })),
            })),
          });

          // Encrypt entry & endpoint secrets, preserving existing ciphertexts
          // when omitted on update unless explicitly cleared.
          let entryAuthSecretCiphertext: string | null;
          try {
            if (data.clearEntryAuthSecret) {
              entryAuthSecretCiphertext = null;
            } else if (data.entryAuthSecret) {
              entryAuthSecretCiphertext = encryptGostCredential(
                "entry",
                tunnelId,
                data.entryAuthSecret,
              );
            } else {
              entryAuthSecretCiphertext =
                existingTunnel?.entryAuthSecretCiphertext ?? null;
            }
          } catch {
            throw new GostSaveAbortError(
              "credential_key_unavailable",
              "GOST credentials cannot be encrypted until CERTIFICATE_MASTER_KEY is configured",
            );
          }

          const preparedEndpointsByHop = new Map<
            string,
            Array<typeof gostHopEndpoint.$inferInsert>
          >();
          for (const hop of normalizedHops) {
            const epRows: Array<typeof gostHopEndpoint.$inferInsert> = [];
            for (const ep of hop.endpoints) {
              let ciphertext: string | null;
              try {
                if (ep.clearAuthSecret) {
                  ciphertext = null;
                } else if (ep.authSecret) {
                  ciphertext = encryptGostCredential(
                    "hop_endpoint",
                    ep.id,
                    ep.authSecret,
                  );
                } else {
                  ciphertext = previousEndpointSecrets.get(ep.id) ?? null;
                }
              } catch {
                throw new GostSaveAbortError(
                  "credential_key_unavailable",
                  "GOST credentials cannot be encrypted until CERTIFICATE_MASTER_KEY is configured",
                );
              }
              epRows.push({
                id: ep.id,
                hopId: hop.id,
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
                transportOptionsJson: ep.transportOptions,
                authUsername: ep.authUsername,
                authSecretCiphertext: ciphertext,
              });
            }
            preparedEndpointsByHop.set(hop.id, epRows);
          }

          // Release previous claims owned by this tunnel before validating & inserting new ones.
          if (previousOwnerIds.length > 0) {
            await tx
              .delete(listenerClaim)
              .where(
                and(
                  eq(listenerClaim.ownerKind, "gost_service"),
                  inArray(listenerClaim.ownerId, previousOwnerIds),
                ),
              );
          }

          // Check every required port claim across the host-wide registry and
          // unrolled peer_inbound rows (which may not have been rolled out to
          // listener_claim yet).
          for (const claim of newClaims) {
            const [conflict] = await tx
              .select({
                ownerKind: listenerClaim.ownerKind,
                ownerId: listenerClaim.ownerId,
              })
              .from(listenerClaim)
              .where(
                and(
                  eq(listenerClaim.serverId, claim.serverId),
                  eq(listenerClaim.port, claim.port),
                ),
              )
              .limit(1);
            if (conflict) {
              throw new GostSaveAbortError(
                "port_conflict",
                `Port ${claim.port} on host ${claim.serverId} is already reserved by ${conflict.ownerKind}`,
              );
            }
            const [peerConflict] = await tx
              .select({ id: peerInbound.id, name: peerInbound.name })
              .from(peerInbound)
              .where(
                and(
                  eq(peerInbound.serverId, claim.serverId),
                  eq(peerInbound.listenPort, claim.port),
                ),
              )
              .limit(1);
            if (peerConflict) {
              throw new GostSaveAbortError(
                "port_conflict",
                `Port ${claim.port} on host ${claim.serverId} is already reserved by peer inbound "${peerConflict.name}"`,
              );
            }
          }

          if (existingTunnel) {
            await tx
              .update(gostTunnel)
              .set({
                name: data.name,
                remark: data.remark,
                enabled: data.enabled,
                mode: data.mode,
                entryServerId: data.entryServerId,
                listenAddress: data.listenAddress,
                listenPort: data.listenPort,
                network: data.network,
                handlerType: data.handlerType,
                listenerType: data.listenerType,
                entryAuthUsername: data.entryAuthUsername,
                entryAuthSecretCiphertext,
                targetNodeId,
                targetAddress,
                targetPort,
                exposeInSubscription: data.exposeInSubscription,
                subscriptionName: data.subscriptionName,
                revision: existingTunnel.revision + 1,
              })
              .where(eq(gostTunnel.id, tunnelId));

            // Replace hops (cascades old endpoints).
            await tx
              .delete(gostTunnelHop)
              .where(eq(gostTunnelHop.tunnelId, tunnelId));
          } else {
            await tx.insert(gostTunnel).values({
              id: tunnelId,
              name: data.name,
              remark: data.remark,
              enabled: data.enabled,
              mode: data.mode,
              entryServerId: data.entryServerId,
              listenAddress: data.listenAddress,
              listenPort: data.listenPort,
              network: data.network,
              handlerType: data.handlerType,
              listenerType: data.listenerType,
              entryAuthUsername: data.entryAuthUsername,
              entryAuthSecretCiphertext,
              targetNodeId,
              targetAddress,
              targetPort,
              exposeInSubscription: data.exposeInSubscription,
              subscriptionName: data.subscriptionName,
              revision: 1,
            });
          }

          if (normalizedHops.length > 0) {
            await tx.insert(gostTunnelHop).values(
              normalizedHops.map((h) => ({
                id: h.id,
                tunnelId,
                hopIndex: h.hopIndex,
                name: h.name,
                selectorStrategy: h.selectorStrategy,
                maxFails: h.maxFails,
                failTimeoutSeconds: h.failTimeoutSeconds,
              })),
            );
            const allEpRows = normalizedHops.flatMap(
              (h) => preparedEndpointsByHop.get(h.id) ?? [],
            );
            if (allEpRows.length > 0) {
              await tx.insert(gostHopEndpoint).values(allEpRows);
            }
          }

          if (newClaims.length > 0) {
            await tx.insert(listenerClaim).values(
              newClaims.map((c) => ({
                serverId: c.serverId,
                port: c.port,
                ownerKind: c.ownerKind,
                ownerId: c.ownerId,
              })),
            );
          }

          const newAffected = resolveGostTunnelReceiverFirstServers({
            entryServerId: data.entryServerId,
            hops: normalizedHops.map((h) => ({
              endpoints: h.endpoints.map((ep) => ({
                id: ep.id,
                serverId: ep.serverId,
                listenPort: ep.listenPort,
              })),
            })),
          });
          const allTouched = [
            ...new Set([...newAffected, ...previousServerIds]),
          ];
          for (const sid of allTouched) {
            await refreshHostGostDesiredState(sid, tx);
          }

          return allTouched;
        });

        return { ok: true, tunnelId, affectedServerIds };
      } catch (error) {
        if (error instanceof GostSaveAbortError) {
          return {
            ok: false,
            reason: error.reason,
            message: error.message,
          };
        }
        if (isUniqueViolation(error)) {
          return {
            ok: false,
            reason: "port_conflict",
            message:
              "One or more requested listener ports are already claimed on the target host",
          };
        }
        throw error;
      }
    },
  );

export const deleteGostTunnel = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("networking.gost_tunnel_delete", {
      targetType: "gost_tunnel",
      targetId: fromInput("id"),
    }),
  ])
  .validator(deleteGostTunnelSchema)
  .handler(
    async ({
      data,
    }): Promise<
      | { ok: true; affectedServerIds: string[] }
      | { ok: false; reason: string; message: string }
    > => {
      await ensureAdmin();

      const result = await db.transaction(async (tx) => {
        const [tunnel] = await tx
          .select()
          .from(gostTunnel)
          .where(eq(gostTunnel.id, data.id))
          .limit(1);
        if (!tunnel) {
          return null;
        }
        const hops = await tx
          .select()
          .from(gostTunnelHop)
          .where(eq(gostTunnelHop.tunnelId, data.id))
          .orderBy(asc(gostTunnelHop.hopIndex));
        const endpoints =
          hops.length > 0
            ? await tx
                .select()
                .from(gostHopEndpoint)
                .where(
                  inArray(
                    gostHopEndpoint.hopId,
                    hops.map((h) => h.id),
                  ),
                )
            : [];

        const endpointsByHop = new Map<string, typeof endpoints>();
        for (const ep of endpoints) {
          const list = endpointsByHop.get(ep.hopId) ?? [];
          list.push(ep);
          endpointsByHop.set(ep.hopId, list);
        }

        const affectedServerIds = resolveGostTunnelReceiverFirstServers({
          entryServerId: tunnel.entryServerId,
          hops: hops.map((h) => ({
            endpoints: (endpointsByHop.get(h.id) ?? []).map((ep) => ({
              id: ep.id,
              serverId: ep.serverId,
              listenPort: ep.listenPort,
            })),
          })),
        });

        const ownerIds = [tunnel.id, ...endpoints.map((ep) => ep.id)];
        await tx
          .delete(listenerClaim)
          .where(
            and(
              eq(listenerClaim.ownerKind, "gost_service"),
              inArray(listenerClaim.ownerId, ownerIds),
            ),
          );

        await tx.delete(gostTunnel).where(eq(gostTunnel.id, data.id));

        for (const sid of affectedServerIds) {
          await refreshHostGostDesiredState(sid, tx);
        }

        return affectedServerIds;
      });

      if (!result) {
        return {
          ok: false,
          reason: "not_found",
          message: "GOST tunnel not found",
        };
      }
      return { ok: true, affectedServerIds: result };
    },
  );

export const deployGostTunnel = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("networking.gost_tunnel_deploy", {
      targetType: "gost_tunnel",
      targetId: fromInput("tunnelId"),
    }),
  ])
  .validator(deployGostTunnelSchema)
  .handler(
    async ({
      data,
    }): Promise<
      | {
          ok: true;
          method: "ssh" | "ansible";
          hostCount: number;
          jobId?: string;
        }
      | { ok: false; reason: string; message: string }
    > => {
      const session = await ensureAdmin();
      await ensureSshStepUp();

      const [tunnel] = await db
        .select()
        .from(gostTunnel)
        .where(eq(gostTunnel.id, data.tunnelId))
        .limit(1);
      if (!tunnel) {
        return {
          ok: false,
          reason: "not_found",
          message: "GOST tunnel not found",
        };
      }

      const hops = await db
        .select()
        .from(gostTunnelHop)
        .where(eq(gostTunnelHop.tunnelId, tunnel.id))
        .orderBy(asc(gostTunnelHop.hopIndex));
      const endpoints =
        hops.length > 0
          ? await db
              .select()
              .from(gostHopEndpoint)
              .where(
                inArray(
                  gostHopEndpoint.hopId,
                  hops.map((h) => h.id),
                ),
              )
          : [];

      const endpointsByHop = new Map<string, typeof endpoints>();
      for (const ep of endpoints) {
        const list = endpointsByHop.get(ep.hopId) ?? [];
        list.push(ep);
        endpointsByHop.set(ep.hopId, list);
      }

      // Receiver-first order: Exit -> Mid-Hops -> Entry.
      const orderedServerIds = resolveGostTunnelReceiverFirstServers({
        entryServerId: tunnel.entryServerId,
        hops: hops.map((h) => ({
          endpoints: (endpointsByHop.get(h.id) ?? []).map((ep) => ({
            id: ep.id,
            serverId: ep.serverId,
            listenPort: ep.listenPort,
          })),
        })),
      });

      if (data.method === "ansible") {
        const queued = await queueGostAnsibleDeployment({
          serverIds: orderedServerIds,
          checkMode: data.checkMode,
          triggeredByUserId: session.user.id,
          database: db,
        });
        if (!queued.ok) {
          return queued;
        }
        return {
          ok: true,
          method: "ansible",
          hostCount: queued.hostCount,
          jobId: queued.jobId,
        };
      }

      for (const serverId of orderedServerIds) {
        const res = await reconcileHostGostOverSsh(serverId, {
          checkMode: data.checkMode,
          database: db,
        });
        if (!res.ok) {
          return {
            ok: false,
            reason: res.reason,
            message: `Deployment stopped at host ${serverId}: ${res.message}`,
          };
        }
      }

      return {
        ok: true,
        method: "ssh",
        hostCount: orderedServerIds.length,
      };
    },
  );
