import { Configuration } from "@black-duty/sing-box-schema";
import { MANAGED_NETWORKING_V2_CAPABILITY } from "@blossom/contracts/agent-config-v3";
import {
  type CompiledConfigPreviewDTO,
  type HostPortAllocationEntry,
  type HostRuntimeSummaryDTO,
  type HostWorkloadDTO,
  syncHostGostWorkloadSchema,
  toggleHostWorkloadSchema,
} from "@blossom/contracts/gost";
import { gostDialerCapability } from "@blossom/domain/gost-tunnel";
import { getWorkloadEngineDescriptor } from "@blossom/domain/host-workloads";
import { createServerFn } from "@tanstack/react-start";
import { and, desc, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { db } from "@/db";
import { automationJob, automationJobHost } from "@/db/automation-schema";
import { gostHopEndpoint, gostTunnel } from "@/db/gost-schema";
import {
  listenerClaim,
  peerInbound,
  peerLink,
  portForward,
} from "@/db/managed-network-schema";
import { node, server } from "@/db/proxy-schema";
import { serverSshProfile } from "@/db/ssh-schema";
import { hostWorkload } from "@/db/workload-schema";
import { fromInput } from "@/lib/admin-audit";
import { adminAudit } from "@/lib/admin-audit-middleware";
import { notifyAgentConfigChanged } from "@/lib/agent-notifications";
import { ensureAdmin } from "@/lib/ensure-admin";
import { ensureSshStepUp } from "@/lib/ssh-step-up";
import { buildAgentDesiredState } from "@/orpc/proxy/agent-desired-state";
import {
  loadAndCompileHostGostConfig,
  redactCompiledGostConfig,
} from "@/orpc/proxy/gost-compiler";
import { recordConfigChange } from "@/query/config-change";

import {
  buildHostWorkloadDTOs,
  DEFAULT_GOST_RELEASE_VERSION,
  protocolFromNodeSettings,
  queueGostAnsibleDeployment,
  reconcileHostGostOverSsh,
  redactSingboxConfigForPreview,
} from "./host-workloads-service";

export const HOST_RUNTIME_SUMMARY_QUERY_KEY = [
  "admin",
  "servers",
  "runtime-summary",
] as const;

export const COMPILED_CONFIG_PREVIEW_QUERY_KEY = [
  "admin",
  "servers",
  "config-preview",
] as const;

export const getHostRuntimeSummary = createServerFn({ method: "GET" })
  .validator(z.object({ serverId: z.string().min(1) }))
  .handler(async ({ data }): Promise<HostRuntimeSummaryDTO> => {
    await ensureAdmin();
    const serverId = data.serverId;

    const [
      [srv],
      [sshProfile],
      storedWorkloads,
      claims,
      nodes,
      peers,
      outgoingLinks,
      incomingLinks,
      forwards,
      tunnels,
      hopEndpoints,
      recentJobs,
      compiledGost,
    ] = await Promise.all([
      db.select().from(server).where(eq(server.id, serverId)).limit(1),
      db
        .select()
        .from(serverSshProfile)
        .where(eq(serverSshProfile.serverId, serverId))
        .limit(1),
      db.select().from(hostWorkload).where(eq(hostWorkload.serverId, serverId)),
      db
        .select()
        .from(listenerClaim)
        .where(eq(listenerClaim.serverId, serverId)),
      db.select().from(node).where(eq(node.serverId, serverId)),
      db.select().from(peerInbound).where(eq(peerInbound.serverId, serverId)),
      db
        .select({ id: peerLink.id })
        .from(peerLink)
        .where(eq(peerLink.sourceServerId, serverId)),
      db
        .select({ id: peerLink.id })
        .from(peerLink)
        .innerJoin(
          peerInbound,
          eq(peerInbound.id, peerLink.destinationInboundId),
        )
        .where(eq(peerInbound.serverId, serverId)),
      db.select().from(portForward).where(eq(portForward.serverId, serverId)),
      db
        .select()
        .from(gostTunnel)
        .where(eq(gostTunnel.entryServerId, serverId)),
      db
        .select()
        .from(gostHopEndpoint)
        .where(eq(gostHopEndpoint.serverId, serverId)),
      db
        .select({
          id: automationJob.id,
          playbookSlug: automationJob.playbookSlug,
          status: automationJob.status,
          checkMode: automationJob.checkMode,
          createdAt: automationJob.createdAt,
          finishedAt: automationJob.finishedAt,
        })
        .from(automationJobHost)
        .innerJoin(automationJob, eq(automationJob.id, automationJobHost.jobId))
        .where(eq(automationJobHost.serverId, serverId))
        .orderBy(desc(automationJob.createdAt))
        .limit(5),
      loadAndCompileHostGostConfig(serverId, db),
    ]);

    if (!srv) {
      throw new Error("Server not found");
    }

    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const peerById = new Map(peers.map((p) => [p.id, p]));
    const forwardById = new Map(forwards.map((f) => [f.id, f]));
    const tunnelById = new Map(tunnels.map((t) => [t.id, t]));
    const hopEndpointById = new Map(hopEndpoints.map((ep) => [ep.id, ep]));

    const claimedPortsByEngine = new Map<string, number>();
    const bumpPortCount = (engine: string) => {
      claimedPortsByEngine.set(
        engine,
        (claimedPortsByEngine.get(engine) ?? 0) + 1,
      );
    };

    const portAllocations: HostPortAllocationEntry[] = [];
    for (const claim of claims) {
      if (claim.ownerKind === "subscriber_inbound") {
        bumpPortCount("sing-box");
        const n = nodeById.get(claim.ownerId);
        portAllocations.push({
          port: claim.port,
          protocol: n
            ? protocolFromNodeSettings(
                n.protocol,
                n.settings as Record<string, unknown>,
              )
            : "tcp",
          source: "subscriber_inbound",
          engine: "sing-box",
          ownerId: claim.ownerId,
          ownerName: n?.name ?? claim.ownerId,
          detail: n ? n.protocol : null,
        });
      } else if (claim.ownerKind === "peer_inbound") {
        bumpPortCount("sing-box");
        const p = peerById.get(claim.ownerId);
        portAllocations.push({
          port: claim.port,
          protocol: p?.network ?? "both",
          source: "peer_inbound",
          engine: "sing-box",
          ownerId: claim.ownerId,
          ownerName: p?.name ?? claim.ownerId,
          detail: p ? p.protocol : null,
        });
      } else if (claim.ownerKind === "port_forward") {
        bumpPortCount("sing-box");
        const f = forwardById.get(claim.ownerId);
        portAllocations.push({
          port: claim.port,
          protocol: f?.network ?? "both",
          source: "port_forward",
          engine: "sing-box",
          ownerId: claim.ownerId,
          ownerName: f?.name ?? claim.ownerId,
          detail: f ? f.runtimeTag : null,
        });
      } else if (claim.ownerKind === "gost_service") {
        bumpPortCount("gost-v3");
        const tunnel = tunnelById.get(claim.ownerId);
        const ep = hopEndpointById.get(claim.ownerId);
        if (tunnel) {
          portAllocations.push({
            port: claim.port,
            protocol: tunnel.network,
            source: "gost_service",
            engine: "gost-v3",
            ownerId: claim.ownerId,
            ownerName: tunnel.name,
            detail: tunnel.mode,
          });
        } else if (ep) {
          const cap = gostDialerCapability(ep.dialerType);
          portAllocations.push({
            port: claim.port,
            protocol: cap.udpNative ? "udp" : "tcp",
            source: "gost_service",
            engine: "gost-v3",
            ownerId: claim.ownerId,
            ownerName: ep.name,
            detail: `${ep.connectorType}/${ep.dialerType}`,
          });
        } else {
          portAllocations.push({
            port: claim.port,
            protocol: "both",
            source: "gost_service",
            engine: "gost-v3",
            ownerId: claim.ownerId,
            ownerName: claim.ownerId,
            detail: null,
          });
        }
      } else {
        portAllocations.push({
          port: claim.port,
          protocol: "tcp",
          source: "workload_service",
          engine: "system",
          ownerId: claim.ownerId,
          ownerName: claim.ownerId,
          detail: null,
        });
      }
    }

    if (sshProfile?.sshEnabled) {
      portAllocations.push({
        port: sshProfile.port,
        protocol: "tcp",
        source: "ssh",
        engine: "system",
        ownerId: serverId,
        ownerName: "SSH",
        detail: `${sshProfile.username}@${sshProfile.host}`,
      });
    }

    portAllocations.sort(
      (a, b) => a.port - b.port || a.source.localeCompare(b.source),
    );

    const workloads = buildHostWorkloadDTOs({
      server: srv,
      storedWorkloads,
      gostDesiredConfigHash: compiledGost.configHash,
      gostServiceCount: compiledGost.serviceCount,
      claimedPortsByEngine,
    });

    return {
      serverId,
      proxyEnabled: srv.proxyEnabled,
      sshEnabled: Boolean(sshProfile?.sshEnabled),
      workloads,
      portAllocations,
      networking: {
        subscriberInboundCount: nodes.length,
        peerInboundCount: peers.length,
        outgoingPeerLinkCount: outgoingLinks.length,
        incomingPeerLinkCount: incomingLinks.length,
        portForwardCount: forwards.length,
        gostTunnelCount: tunnels.length,
        gostRelayHopCount: hopEndpoints.length,
      },
      recentAutomationJobs: recentJobs.map((j) => ({
        id: j.id,
        playbookSlug: j.playbookSlug,
        status: j.status,
        checkMode: j.checkMode,
        createdAt: j.createdAt.toISOString(),
        finishedAt: j.finishedAt?.toISOString() ?? null,
      })),
    };
  });

export const previewHostWorkloadConfig = createServerFn({ method: "GET" })
  .validator(
    z.object({
      serverId: z.string().min(1),
      engine: z.enum(["sing-box", "gost-v3"]),
    }),
  )
  .handler(async ({ data }): Promise<CompiledConfigPreviewDTO> => {
    await ensureAdmin();

    const [srv] = await db
      .select()
      .from(server)
      .where(eq(server.id, data.serverId))
      .limit(1);
    if (!srv) {
      throw new Error("Server not found");
    }

    if (data.engine === "gost-v3") {
      const [compiled, [stored]] = await Promise.all([
        loadAndCompileHostGostConfig(data.serverId, db),
        db
          .select()
          .from(hostWorkload)
          .where(
            and(
              eq(hostWorkload.serverId, data.serverId),
              eq(hostWorkload.engine, "gost-v3"),
              eq(hostWorkload.instanceKey, "default"),
            ),
          )
          .limit(1),
      ]);
      const redacted = redactCompiledGostConfig(compiled.config);
      const redactedJson = JSON.stringify(redacted, null, 2);
      const appliedConfigHash = stored?.appliedConfigHash ?? null;
      const warnings: string[] = [];
      if (compiled.serviceCount === 0) {
        warnings.push("gost_empty");
      }

      return {
        serverId: data.serverId,
        engine: "gost-v3",
        configHash: compiled.configHash,
        appliedConfigHash,
        inSync: Boolean(
          appliedConfigHash && appliedConfigHash === compiled.configHash,
        ),
        serializedBytes: Buffer.byteLength(
          JSON.stringify(compiled.config),
          "utf8",
        ),
        schemaValid: true,
        warnings,
        redactedJson,
      };
    }

    const [desired, serverNodes] = await Promise.all([
      buildAgentDesiredState(srv, {
        database: db,
        advanceCertificates: false,
        managedDelivery: "v2",
        agentCapabilities: [MANAGED_NETWORKING_V2_CAPABILITY],
      }),
      db.select().from(node).where(eq(node.serverId, data.serverId)),
    ]);

    const warnings: string[] = [];
    if (!srv.enabled) {
      warnings.push("server_disabled");
    }
    if (!srv.proxyEnabled) {
      warnings.push("proxy_disabled");
    }
    const materializedSet = new Set(desired.materializedNodeIds);
    for (const n of serverNodes) {
      if (n.enabled && !materializedSet.has(n.id)) {
        warnings.push(
          `zero_subscribers:${n.name}:${n.protocol}:${n.listenPort}`,
        );
      }
    }

    const parsed = Configuration.safeParse(desired.config);
    if (!parsed.success) {
      warnings.push(`schema_invalid:${parsed.error.message}`);
    }

    const redacted = redactSingboxConfigForPreview(desired.config);
    const redactedJson = JSON.stringify(redacted, null, 2);

    return {
      serverId: data.serverId,
      engine: "sing-box",
      configHash: desired.desiredRevision,
      appliedConfigHash: srv.appliedRevision,
      inSync: Boolean(
        srv.appliedRevision && srv.appliedRevision === desired.desiredRevision,
      ),
      serializedBytes: Buffer.byteLength(
        JSON.stringify(desired.config),
        "utf8",
      ),
      schemaValid: parsed.success,
      warnings,
      redactedJson,
    };
  });

export const toggleHostWorkload = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("workload.toggle", {
      targetType: "host_workload",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(toggleHostWorkloadSchema)
  .handler(async ({ data }): Promise<HostWorkloadDTO> => {
    await ensureAdmin();
    const desc = getWorkloadEngineDescriptor(data.engine);
    if (desc.tier === "extension_slot" && data.enabled) {
      throw new Error(
        `Workload engine "${data.engine}" is a reserved extension slot and cannot be enabled yet`,
      );
    }
    if (
      data.reconciler &&
      !desc.supportedReconcilers.includes(data.reconciler)
    ) {
      throw new Error(
        `Reconciler "${data.reconciler}" is not supported by workload engine "${data.engine}"`,
      );
    }

    const [srv] = await db
      .select()
      .from(server)
      .where(eq(server.id, data.serverId))
      .limit(1);
    if (!srv) {
      throw new Error("Server not found");
    }

    let changedServerIds: string[] = [];
    const updatedServer = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(hostWorkload)
        .where(
          and(
            eq(hostWorkload.serverId, data.serverId),
            eq(hostWorkload.engine, data.engine),
            eq(hostWorkload.instanceKey, "default"),
          ),
        )
        .limit(1);

      if (existing) {
        await tx
          .update(hostWorkload)
          .set({
            enabled: data.enabled,
            ...(data.reconciler ? { reconciler: data.reconciler } : {}),
            reconcileState:
              data.engine === "gost-v3" ? "pending" : existing.reconcileState,
          })
          .where(eq(hostWorkload.id, existing.id));
      } else {
        await tx.insert(hostWorkload).values({
          id: randomUUID(),
          serverId: data.serverId,
          engine: data.engine,
          instanceKey: "default",
          reconciler: data.reconciler ?? desc.defaultReconciler,
          enabled: data.enabled,
          desiredVersion:
            data.engine === "gost-v3"
              ? DEFAULT_GOST_RELEASE_VERSION
              : srv.desiredSingBoxVersion,
          runtimeState:
            data.engine === "sing-box" ? srv.runtimeState : "unknown",
          reconcileState: data.enabled ? "pending" : "synced",
          systemdUnit: desc.defaultSystemdUnit,
          configPath: desc.defaultConfigPath,
        });
      }

      if (data.engine === "sing-box") {
        const [nextSrv] = await tx
          .update(server)
          .set({ proxyEnabled: data.enabled })
          .where(eq(server.id, data.serverId))
          .returning();
        if (srv.proxyEnabled !== data.enabled) {
          const prevEffectiveServable = srv.enabled && srv.proxyEnabled;
          const change = await recordConfigChange(tx, {
            kind: "server",
            subjectId: data.serverId,
            prevRow: { enabled: prevEffectiveServable },
            serverIds: [data.serverId],
          });
          changedServerIds = change.serverIds;
        }
        return nextSrv!;
      }
      return srv;
    });

    if (changedServerIds.length > 0) {
      await notifyAgentConfigChanged(
        changedServerIds,
        "server proxyEnabled changed",
      );
    }

    const [storedWorkloads, compiledGost, claims] = await Promise.all([
      db
        .select()
        .from(hostWorkload)
        .where(eq(hostWorkload.serverId, data.serverId)),
      loadAndCompileHostGostConfig(data.serverId, db),
      db
        .select()
        .from(listenerClaim)
        .where(eq(listenerClaim.serverId, data.serverId)),
    ]);

    const claimedPortsByEngine = new Map<string, number>();
    for (const c of claims) {
      const eng =
        c.ownerKind === "gost_service"
          ? "gost-v3"
          : c.ownerKind === "workload_service"
            ? "system"
            : "sing-box";
      claimedPortsByEngine.set(eng, (claimedPortsByEngine.get(eng) ?? 0) + 1);
    }

    const dtos = buildHostWorkloadDTOs({
      server: updatedServer,
      storedWorkloads,
      gostDesiredConfigHash: compiledGost.configHash,
      gostServiceCount: compiledGost.serviceCount,
      claimedPortsByEngine,
    });
    return dtos.find((w) => w.engine === data.engine)!;
  });

export const syncHostGostWorkload = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("workload.sync_gost", {
      targetType: "host_workload",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(syncHostGostWorkloadSchema)
  .handler(
    async ({
      data,
    }): Promise<
      | {
          ok: true;
          method: "ssh" | "ansible";
          jobId?: string;
          configHash: string;
        }
      | { ok: false; reason: string; message: string }
    > => {
      const session = await ensureAdmin();
      await ensureSshStepUp();
      const compiled = await loadAndCompileHostGostConfig(data.serverId, db);

      if (data.method === "ansible") {
        const queued = await queueGostAnsibleDeployment({
          serverIds: [data.serverId],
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
          jobId: queued.jobId,
          configHash: compiled.configHash,
        };
      }

      return reconcileHostGostOverSsh(data.serverId, {
        checkMode: data.checkMode,
        database: db,
      });
    },
  );
