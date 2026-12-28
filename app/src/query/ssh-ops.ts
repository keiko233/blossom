import type { SshSession } from "@blossom/contracts/ssh";
import {
  type SshJobDTO,
  sshJournalQuerySchema,
} from "@blossom/contracts/ssh-host-ops";
import { gostDialerCapability } from "@blossom/domain/gost-tunnel";
import { getWorkloadEngineDescriptor } from "@blossom/domain/host-workloads";
import { createServerFn } from "@tanstack/react-start";
import { and, desc, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { db } from "@/db";
import { agentIdentity } from "@/db/agent-identity-schema";
import { gostHopEndpoint, gostTunnel, gostTunnelHop } from "@/db/gost-schema";
import {
  listenerClaim,
  peerInbound,
  portForward,
} from "@/db/managed-network-schema";
import { managedCertificate, node, server } from "@/db/proxy-schema";
import {
  type ServerSshJob,
  serverSshJob,
  serverSshProfile,
} from "@/db/ssh-schema";
import { hostWorkload } from "@/db/workload-schema";
import { fromInput } from "@/lib/admin-audit";
import { adminAudit } from "@/lib/admin-audit-middleware";
import { assertBootstrapOrigin } from "@/lib/agent-bootstrap";
import { ensureAdmin } from "@/lib/ensure-admin";
import { getServerEnv } from "@/lib/env";
import { runSshAgentInstall } from "@/lib/ssh-agent-installer";
import {
  applyFirewallChanges,
  computeRequiredPorts,
  inspectFirewall,
  missingPorts,
  type RequiredPort,
  suggestedFirewallCommands,
} from "@/lib/ssh-firewall";
import { applySshHardening, runSshSecurityAudit } from "@/lib/ssh-hardening";
import {
  createSshJobStore,
  getSshJob,
  runSshJob,
  SshJobError,
  type SshJobKind,
} from "@/lib/ssh-job-runner";
import { querySshJournal } from "@/lib/ssh-logs";
import { createOperationLeaseStore } from "@/lib/ssh-operation-lock";
import { sanitizeAgentInstallProgress } from "@/lib/ssh-ops-view";
import {
  loadServerSshTarget,
  openServerSshSession,
  type ServerSshTarget,
} from "@/lib/ssh-server-session";
import { isSensitiveSftpPath, SftpClient } from "@/lib/ssh-sftp";
import { ensureSshStepUp } from "@/lib/ssh-step-up";
import {
  createEnrollmentGrant,
  revokeEnrollmentGrant,
} from "@/query/agent-identity-store";

/**
 * Audited admin server functions for SSH host operations (spec §5). Every
 * POST carries `adminAudit(...)`; inputs never contain secrets, and results
 * never include remote command output, file contents or enrollment grants.
 * Mutating operations require a fresh step-up, the `full_sudo` privilege
 * tier, and the server's operation lease, and run as tracked jobs under the
 * remote dead-man switch where the host could be locked out.
 */

export const SSH_OPS_QUERY_KEY = ["admin", "ssh-ops"] as const;

const serverIdSchema = z.string().min(1).max(128);
const serverInputSchema = z.object({ serverId: serverIdSchema }).strict();

async function loadTargetOrThrow(serverId: string): Promise<ServerSshTarget> {
  const target = await loadServerSshTarget(serverId);
  if (!target) throw new Error("SSH profile not found");
  return target;
}

function requireFullSudo(target: ServerSshTarget): void {
  if (target.privilegeProfile !== "full_sudo") {
    throw new Error("This operation requires the full_sudo privilege profile");
  }
}

async function withSession<T>(
  target: ServerSshTarget,
  run: (session: SshSession) => Promise<T>,
): Promise<T> {
  const session = await openServerSshSession(target);
  try {
    return await run(session);
  } finally {
    await session.close().catch(() => undefined);
  }
}

function verifySessionOpener(target: ServerSshTarget) {
  return async () => {
    const session = await openServerSshSession(target);
    return Object.assign(session, { close: () => session.close() });
  };
}

function jobDependencies() {
  return { jobs: createSshJobStore(db), leases: createOperationLeaseStore(db) };
}

function toSshJobDTO(row: ServerSshJob): SshJobDTO {
  return {
    id: row.id,
    serverId: row.serverId,
    kind: row.kind,
    status: row.status,
    stage: row.stage,
    progressPayload:
      row.kind === "agent_install"
        ? sanitizeAgentInstallProgress(row.progressPayload)
        : null,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
  };
}

async function runLockedJob<T>(
  target: ServerSshTarget,
  kind: SshJobKind,
  userId: string,
  work: (
    session: SshSession,
    context: {
      jobId: string;
      progress(stage: string, payload?: unknown): Promise<void>;
    },
  ) => Promise<T>,
) {
  return runSshJob(
    jobDependencies(),
    { serverId: target.serverId, kind, userId, lockOperationType: kind },
    (context) => withSession(target, (session) => work(session, context)),
  );
}

// --- Security audit ---

export const runSshSecurityAuditFn = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.security_audit", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(serverInputSchema)
  .handler(async ({ data }) => {
    const session = await ensureAdmin();
    const target = await loadTargetOrThrow(data.serverId);
    const outcome = await runSshJob(
      jobDependencies(),
      {
        serverId: target.serverId,
        kind: "security_audit",
        userId: session.user.id,
      },
      () => withSession(target, (ssh) => runSshSecurityAudit(ssh)),
    );
    if (outcome.status === "succeeded") {
      await db
        .update(serverSshProfile)
        .set({
          securityAuditSnapshot: {
            ...outcome.result,
            auditedAt: new Date().toISOString(),
          },
        })
        .where(eq(serverSshProfile.serverId, target.serverId));
      return {
        jobId: outcome.jobId,
        status: outcome.status,
        audit: outcome.result,
      };
    }
    return {
      jobId: outcome.jobId,
      status: outcome.status,
      errorCode: outcome.errorCode,
    };
  });

// --- Hardening ---

const applyHardeningSchema = z
  .object({
    serverId: serverIdSchema,
    disablePasswordAuthentication: z.boolean(),
    permitRootLogin: z.enum(["no", "prohibit-password"]),
    acknowledgePasswordLogins: z.boolean().default(false),
  })
  .strict();

export const applySshHardeningFn = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.hardening_apply", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(applyHardeningSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const session = await ensureSshStepUp();
    const target = await loadTargetOrThrow(data.serverId);
    requireFullSudo(target);
    if (target.username === "root" && data.permitRootLogin === "no") {
      throw new Error(
        "Refusing to set PermitRootLogin no on a root-login host; use prohibit-password to prevent lockout",
      );
    }
    const outcome = await runLockedJob(
      target,
      "hardening_apply",
      session.user.id,
      (ssh, context) =>
        applySshHardening({
          session: ssh,
          openVerifySession: verifySessionOpener(target),
          operationId: context.jobId,
          loginUser: target.username,
          policy: {
            disablePasswordAuthentication: data.disablePasswordAuthentication,
            permitRootLogin: data.permitRootLogin,
          },
          acknowledgePasswordLogins: data.acknowledgePasswordLogins,
          progress: context.progress,
        }),
    );
    return outcome.status === "succeeded"
      ? {
          jobId: outcome.jobId,
          status: outcome.status,
          applied: outcome.result.applied,
        }
      : {
          jobId: outcome.jobId,
          status: outcome.status,
          errorCode: outcome.errorCode,
        };
  });

// --- Firewall ---

async function requiredPortsFor(
  serverId: string,
  sshPorts: readonly number[],
): Promise<RequiredPort[]> {
  const [nodes, forwards, peers, acme, gostTunnels, gostHops, workloadClaims] =
    await Promise.all([
      db
        .select({
          id: node.id,
          protocol: node.protocol,
          listenPort: node.listenPort,
          enabled: node.enabled,
          settings: node.settings,
        })
        .from(node)
        .where(eq(node.serverId, serverId)),
      db
        .select({
          id: portForward.id,
          listenPort: portForward.listenPort,
          network: portForward.network,
          enabled: portForward.enabled,
        })
        .from(portForward)
        .where(eq(portForward.serverId, serverId)),
      db
        .select({
          id: peerInbound.id,
          listenPort: peerInbound.listenPort,
          network: peerInbound.network,
        })
        .from(peerInbound)
        .where(eq(peerInbound.serverId, serverId)),
      db
        .select({ id: managedCertificate.id })
        .from(managedCertificate)
        .where(
          and(
            eq(managedCertificate.issuerServerId, serverId),
            eq(managedCertificate.challengeType, "http-01"),
          ),
        )
        .limit(1),
      db
        .select({
          id: gostTunnel.id,
          listenPort: gostTunnel.listenPort,
          network: gostTunnel.network,
          enabled: gostTunnel.enabled,
        })
        .from(gostTunnel)
        .where(eq(gostTunnel.entryServerId, serverId)),
      db
        .select({
          id: gostHopEndpoint.id,
          listenPort: gostHopEndpoint.listenPort,
          dialerType: gostHopEndpoint.dialerType,
          tunnelEnabled: gostTunnel.enabled,
        })
        .from(gostHopEndpoint)
        .innerJoin(gostTunnelHop, eq(gostTunnelHop.id, gostHopEndpoint.hopId))
        .innerJoin(gostTunnel, eq(gostTunnel.id, gostTunnelHop.tunnelId))
        .where(eq(gostHopEndpoint.serverId, serverId)),
      db
        .select({
          port: listenerClaim.port,
          ownerKind: listenerClaim.ownerKind,
          ownerId: listenerClaim.ownerId,
        })
        .from(listenerClaim)
        .where(
          and(
            eq(listenerClaim.serverId, serverId),
            inArray(listenerClaim.ownerKind, [
              "gost_service",
              "workload_service",
            ]),
          ),
        ),
    ]);

  const base = computeRequiredPorts({
    sshPorts,
    nodes: nodes.map((entry) => ({
      ...entry,
      settings: entry.settings as Record<string, unknown>,
    })),
    portForwards: forwards,
    peerInbounds: peers,
    acmeHttp01: acme.length > 0,
  });

  const merged = new Map<string, RequiredPort>(
    base.map((entry) => [
      `${entry.protocol}/${entry.port}`,
      { ...entry, reasons: [...entry.reasons] },
    ]),
  );
  const add = (port: number, protocol: "tcp" | "udp", reason: string) => {
    const key = `${protocol}/${port}`;
    const entry = merged.get(key) ?? { port, protocol, reasons: [] };
    if (!entry.reasons.includes(reason)) entry.reasons.push(reason);
    merged.set(key, entry);
  };

  const accountedGostOwners = new Set<string>();
  for (const t of gostTunnels) {
    accountedGostOwners.add(t.id);
    if (!t.enabled) continue;
    if (t.network === "tcp" || t.network === "both") {
      add(t.listenPort, "tcp", `gost_tunnel:${t.id}`);
    }
    if (t.network === "udp" || t.network === "both") {
      add(t.listenPort, "udp", `gost_tunnel:${t.id}`);
    }
  }
  for (const h of gostHops) {
    accountedGostOwners.add(h.id);
    if (!h.tunnelEnabled || h.listenPort === null) continue;
    const cap = gostDialerCapability(h.dialerType);
    add(h.listenPort, cap.udpNative ? "udp" : "tcp", `gost_hop:${h.id}`);
  }
  for (const claim of workloadClaims) {
    if (
      claim.ownerKind === "gost_service" &&
      accountedGostOwners.has(claim.ownerId)
    ) {
      continue;
    }
    add(claim.port, "tcp", `${claim.ownerKind}:${claim.ownerId}`);
  }

  return [...merged.values()].sort(
    (a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol),
  );
}

export const inspectSshFirewallFn = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.firewall_inspect", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(serverInputSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const target = await loadTargetOrThrow(data.serverId);
    const inspection = await withSession(target, (ssh) => inspectFirewall(ssh));
    const required = await requiredPortsFor(
      target.serverId,
      inspection.sshPorts,
    );
    const missing = missingPorts(inspection, required);
    await db
      .update(serverSshProfile)
      .set({ detectedFirewall: inspection.backend })
      .where(eq(serverSshProfile.serverId, target.serverId));
    return {
      inspection,
      required,
      missing,
      suggestedCommands: inspection.writable
        ? []
        : suggestedFirewallCommands(inspection.backend, missing),
    };
  });

const portEntrySchema = z
  .object({
    port: z.number().int().min(1).max(65535),
    protocol: z.enum(["tcp", "udp"]),
  })
  .strict();

const applyFirewallSchema = z
  .object({
    serverId: serverIdSchema,
    allow: z.array(portEntrySchema).min(1).max(256),
  })
  .strict();

export const applySshFirewallFn = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.firewall_apply", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(applyFirewallSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const session = await ensureSshStepUp();
    const target = await loadTargetOrThrow(data.serverId);
    requireFullSudo(target);
    const outcome = await runLockedJob(
      target,
      "firewall_apply",
      session.user.id,
      (ssh, context) =>
        applyFirewallChanges({
          session: ssh,
          openVerifySession: verifySessionOpener(target),
          operationId: context.jobId,
          allow: data.allow.map((entry) => ({ ...entry, reasons: ["manual"] })),
          progress: context.progress,
        }),
    );
    return outcome.status === "succeeded"
      ? { jobId: outcome.jobId, status: outcome.status, result: outcome.result }
      : {
          jobId: outcome.jobId,
          status: outcome.status,
          errorCode: outcome.errorCode,
        };
  });

/**
 * Opens every port the server's nodes, port forwards, peer inbounds and ACME
 * http-01 need. Cloud security groups are outside the host and the publish
 * gate does not wait for this, so the UI must say so.
 */
export const syncSshFirewallNodePortsFn = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.firewall_sync_node_ports", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(serverInputSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const session = await ensureSshStepUp();
    const target = await loadTargetOrThrow(data.serverId);
    requireFullSudo(target);
    const inspection = await withSession(target, (ssh) => inspectFirewall(ssh));
    const required = await requiredPortsFor(
      target.serverId,
      inspection.sshPorts,
    );
    const missing = missingPorts(inspection, required);
    if (missing.length === 0) {
      return {
        status: "in_sync" as const,
        backend: inspection.backend,
        required,
      };
    }
    if (!inspection.writable) {
      return {
        status: "manual_required" as const,
        backend: inspection.backend,
        missing,
        suggestedCommands: suggestedFirewallCommands(
          inspection.backend,
          missing,
        ),
      };
    }
    // A regenerated Blossom nft table must keep the ports it already allows.
    const keep: RequiredPort[] =
      inspection.backend === "nftables"
        ? inspection.rules.flatMap((rule) =>
            rule.action === "allow" &&
            rule.port !== null &&
            rule.portEnd === null &&
            rule.protocol !== "any"
              ? [
                  {
                    port: rule.port,
                    protocol: rule.protocol,
                    reasons: ["existing"],
                  },
                ]
              : [],
          )
        : [];
    const outcome = await runLockedJob(
      target,
      "firewall_sync_node_ports",
      session.user.id,
      (ssh, context) =>
        applyFirewallChanges({
          session: ssh,
          openVerifySession: verifySessionOpener(target),
          operationId: context.jobId,
          allow: [...required, ...keep],
          progress: context.progress,
        }),
    );
    return outcome.status === "succeeded"
      ? {
          status: "applied" as const,
          jobId: outcome.jobId,
          result: outcome.result,
        }
      : {
          status: outcome.status,
          jobId: outcome.jobId,
          errorCode: outcome.errorCode,
        };
  });

// --- One-click agent install ---

const installAgentSchema = z
  .object({
    serverId: serverIdSchema,
    release: z.string().trim().min(1).max(64).nullable().default(null),
    runtimeMode: z.enum(["docker", "systemd"]).optional(),
    confirmReplace: z.boolean().default(false),
  })
  .strict();

export const installSshAgentFn = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.agent_install", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(installAgentSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const session = await ensureSshStepUp();
    const target = await loadTargetOrThrow(data.serverId);
    requireFullSudo(target);
    const runtimeMode =
      data.runtimeMode ?? (target.username === "root" ? "docker" : "systemd");
    if (runtimeMode === "docker" && target.username !== "root") {
      throw new Error(
        "Docker agent deployment is only available for root SSH hosts; use systemd mode",
      );
    }
    const publicOrigin = assertBootstrapOrigin(
      getServerEnv().BETTER_AUTH_URL.replace(/\/$/, ""),
    );
    const [active] = await db
      .select({ id: agentIdentity.id })
      .from(agentIdentity)
      .where(
        and(
          eq(agentIdentity.serverId, target.serverId),
          eq(agentIdentity.status, "active"),
        ),
      )
      .limit(1);
    const outcome = await runLockedJob(
      target,
      "agent_install",
      session.user.id,
      (ssh, context) =>
        runSshAgentInstall({
          session: ssh,
          publicOrigin,
          release: data.release ?? "latest",
          runtimeMode,
          hasActiveIdentity: Boolean(active),
          confirmReplace: data.confirmReplace,
          // Issued just in time, after preflight; the secret only ever travels
          // on the SSH exec channel's stdin.
          issueGrant: async (mode) => {
            const { grant, secret } = await createEnrollmentGrant(db, {
              serverId: target.serverId,
              mode,
              capabilities: [],
              release: data.release ?? "latest",
              createdById: session.user.id,
              now: new Date(),
            });
            return {
              grantId: grant.id,
              secret,
              mode: grant.mode,
              capabilities: grant.capabilities,
            };
          },
          revokeGrant: async (grantId) => {
            await revokeEnrollmentGrant(db, { grantId, now: new Date() });
          },
          progress: context.progress,
        }),
    );
    if (outcome.status === "succeeded") {
      const [srvRow] = await db
        .select({ osFacts: server.osFacts })
        .from(server)
        .where(eq(server.id, target.serverId))
        .limit(1);
      const nextOsFacts = {
        ...srvRow?.osFacts,
        distro: outcome.result.os.id ?? srvRow?.osFacts?.distro ?? null,
        distroVersion:
          outcome.result.os.versionId ?? srvRow?.osFacts?.distroVersion ?? null,
        arch: outcome.result.architecture,
        collectedAt: new Date().toISOString(),
      };
      const desc = getWorkloadEngineDescriptor("sing-box");
      await db.transaction(async (tx) => {
        await tx
          .update(server)
          .set({
            proxyEnabled: true,
            osFacts: nextOsFacts,
          })
          .where(eq(server.id, target.serverId));

        await tx
          .update(serverSshProfile)
          .set({
            detectedOs:
              outcome.result.os.prettyName ?? outcome.result.os.id ?? undefined,
            detectedArch: outcome.result.architecture,
          })
          .where(eq(serverSshProfile.serverId, target.serverId));

        const [existingWl] = await tx
          .select({ id: hostWorkload.id })
          .from(hostWorkload)
          .where(
            and(
              eq(hostWorkload.serverId, target.serverId),
              eq(hostWorkload.engine, "sing-box"),
              eq(hostWorkload.instanceKey, "default"),
            ),
          )
          .limit(1);
        if (existingWl) {
          await tx
            .update(hostWorkload)
            .set({ enabled: true, reconciler: "server-agent" })
            .where(eq(hostWorkload.id, existingWl.id));
        } else {
          await tx.insert(hostWorkload).values({
            id: randomUUID(),
            serverId: target.serverId,
            engine: "sing-box",
            instanceKey: "default",
            reconciler: "server-agent",
            enabled: true,
            runtimeState: "starting",
            reconcileState: "pending",
            systemdUnit: desc.defaultSystemdUnit,
            configPath: desc.defaultConfigPath,
          });
        }
      });

      return {
        jobId: outcome.jobId,
        status: outcome.status,
        result: outcome.result,
      };
    }
    return {
      jobId: outcome.jobId,
      status: outcome.status,
      errorCode: outcome.errorCode,
    };
  });

// --- Jobs ---

export const getSshJobFn = createServerFn({ method: "GET" })
  .validator(z.object({ jobId: z.string().min(1).max(128) }).strict())
  .handler(async ({ data }): Promise<SshJobDTO> => {
    await ensureAdmin();
    const job = await getSshJob(db, data.jobId);
    if (!job) throw new Error("Job not found");
    return toSshJobDTO(job);
  });

export const listServerSshJobsFn = createServerFn({ method: "GET" })
  .validator(serverInputSchema)
  .handler(async ({ data }): Promise<SshJobDTO[]> => {
    await ensureAdmin();
    const rows = await db
      .select()
      .from(serverSshJob)
      .where(eq(serverSshJob.serverId, data.serverId))
      .orderBy(desc(serverSshJob.createdAt))
      .limit(50);
    return rows.map(toSshJobDTO);
  });

// --- Logs ---

export const querySshJournalFn = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.logs_query", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(
    z
      .object({ serverId: serverIdSchema, query: sshJournalQuerySchema })
      .strict(),
  )
  .handler(async ({ data }) => {
    await ensureAdmin();
    const target = await loadTargetOrThrow(data.serverId);
    return {
      records: await withSession(target, (ssh) =>
        querySshJournal(ssh, data.query),
      ),
    };
  });

// --- SFTP metadata ---

async function withSftp<T>(
  target: ServerSshTarget,
  run: (client: SftpClient) => Promise<T>,
): Promise<T> {
  return withSession(target, async (ssh) => {
    const client = await SftpClient.open(await ssh.openSftp());
    try {
      return await run(client);
    } finally {
      await client.close();
    }
  });
}

export const listSshSftpDirectoryFn = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.sftp_list", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(
    z
      .object({
        serverId: serverIdSchema,
        path: z.string().min(1).max(4096).default("~"),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const session = await ensureAdmin();
    if (session.session.impersonatedBy) throw new Error("Forbidden");
    const target = await loadTargetOrThrow(data.serverId);
    return withSftp(target, async (client) => {
      const path = client.resolve(data.path);
      return {
        path,
        home: client.homeDirectory,
        entries: await client.list(path),
      };
    });
  });

const sftpMutationSchema = z.discriminatedUnion("op", [
  z
    .object({
      serverId: serverIdSchema,
      op: z.literal("mkdir"),
      path: z.string().min(1).max(4096),
    })
    .strict(),
  z
    .object({
      serverId: serverIdSchema,
      op: z.literal("rename"),
      from: z.string().min(1).max(4096),
      to: z.string().min(1).max(4096),
      confirmSensitive: z.boolean().default(false),
    })
    .strict(),
  z
    .object({
      serverId: serverIdSchema,
      op: z.literal("delete"),
      path: z.string().min(1).max(4096),
      directory: z.boolean().default(false),
      confirmSensitive: z.boolean().default(false),
    })
    .strict(),
]);

/** mkdir / rename / delete as the login user; file bytes go through the SFTP routes. */
export const mutateSshSftpEntryFn = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.sftp_mutate", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(sftpMutationSchema)
  .handler(async ({ data }) => {
    const session = await ensureAdmin();
    if (session.session.impersonatedBy) throw new Error("Forbidden");
    await ensureSshStepUp();
    const target = await loadTargetOrThrow(data.serverId);
    return withSftp(target, async (client) => {
      if (data.op === "mkdir") {
        const path = client.resolve(data.path);
        await client.mkdir(path);
        return { op: data.op, path };
      }
      if (data.op === "rename") {
        const from = client.resolve(data.from);
        const to = client.resolve(data.to);
        if (
          (isSensitiveSftpPath(from) || isSensitiveSftpPath(to)) &&
          !data.confirmSensitive
        ) {
          throw new SshJobError(
            "sensitive_confirmation_required",
            "Confirm the sensitive path first",
          );
        }
        await client.rename(from, to);
        return { op: data.op, from, to };
      }
      const path = client.resolve(data.path);
      if (isSensitiveSftpPath(path) && !data.confirmSensitive) {
        throw new SshJobError(
          "sensitive_confirmation_required",
          "Confirm the sensitive path first",
        );
      }
      if (data.directory) await client.rmdir(path);
      else await client.remove(path);
      return { op: data.op, path };
    });
  });
