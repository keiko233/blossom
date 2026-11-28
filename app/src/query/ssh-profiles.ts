import type {
  GatewayTicketTarget,
  ServerSshProfileDTO,
} from "@blossom/contracts/ssh";
import { createServerFn } from "@tanstack/react-start";
import { and, eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { server } from "@/db/proxy-schema";
import { serverSshProfile, sshGateway, sshKey } from "@/db/ssh-schema";
import { fromInput } from "@/lib/admin-audit";
import type { AuditJson } from "@/lib/admin-audit";
import { adminAudit } from "@/lib/admin-audit-middleware";
import { ensureAdmin } from "@/lib/ensure-admin";
import { wouldCreateSshJumpCycle } from "@/lib/ssh-jump-cycle";
import {
  mintSshSessionTicketSchema,
  sshProfileIdSchema,
  toggleSshProfileSchema,
  updateSshProfileSchema,
} from "@/lib/ssh-schemas";
import { ensureSshStepUp } from "@/lib/ssh-step-up";
import { resolveSshTargetIp } from "@/lib/ssh-target";
import {
  mintGatewaySessionTicket,
  mintLocalBridgeTargetTicket,
} from "@/lib/ssh-tickets";
import { toServerSshProfileDTO } from "@/query/ssh-dto";

export const SSH_PROFILES_QUERY_KEY = ["admin", "ssh-profiles"] as const;

export type { ServerSshProfileDTO } from "@blossom/contracts/ssh";

async function loadProfileOrThrow(serverId: string) {
  const [row] = await db
    .select()
    .from(serverSshProfile)
    .where(eq(serverSshProfile.serverId, serverId))
    .limit(1);
  if (!row) throw new Error("SSH profile not found");
  return row;
}

export const getSshProfile = createServerFn({ method: "GET" })
  .validator(sshProfileIdSchema)
  .handler(async ({ data }): Promise<ServerSshProfileDTO> => {
    await ensureAdmin();
    return toServerSshProfileDTO(await loadProfileOrThrow(data.serverId));
  });

/**
 * The security audit snapshot is intentionally a separate admin-only query,
 * never part of `ServerDTO` or MCP output.
 */
export const getSshSecurityAuditSnapshot = createServerFn({ method: "GET" })
  .validator(sshProfileIdSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const [row] = await db
      .select({
        serverId: serverSshProfile.serverId,
        snapshot: serverSshProfile.securityAuditSnapshot,
        lastConnectedAt: serverSshProfile.lastConnectedAt,
      })
      .from(serverSshProfile)
      .where(eq(serverSshProfile.serverId, data.serverId))
      .limit(1);
    if (!row) throw new Error("SSH profile not found");
    return { ...row, snapshot: row.snapshot as AuditJson | null };
  });

/**
 * Jump routing accepts at most one hop and must stay acyclic. The cycle check
 * runs inside the same UPDATE through a recursive CTE so two concurrent
 * writers cannot each observe an acyclic graph and together create a cycle;
 * `neon-http` has no interactive transactions.
 */
export const updateSshProfile = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.profile_update", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(updateSshProfileSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    if (data.jumpServerId) {
      const edges = await db
        .select({
          serverId: serverSshProfile.serverId,
          jumpServerId: serverSshProfile.jumpServerId,
        })
        .from(serverSshProfile);
      if (wouldCreateSshJumpCycle(edges, data.serverId, data.jumpServerId)) {
        throw new Error("Jump server would create a cycle");
      }
    }

    const updates: Partial<typeof serverSshProfile.$inferInsert> = {};
    if (data.host !== undefined) updates.host = data.host;
    if (data.port !== undefined) updates.port = data.port;
    if (data.username !== undefined) updates.username = data.username;
    if (data.authStrategy !== undefined) {
      updates.authStrategy = data.authStrategy;
      if (data.authStrategy === "ca" && data.sshKeyId === undefined) {
        updates.sshKeyId = null;
      }
    }
    if (data.sshKeyId !== undefined) updates.sshKeyId = data.sshKeyId;
    if (data.privilegeProfile !== undefined) {
      updates.privilegeProfile = data.privilegeProfile;
    }
    if (data.connectionMode !== undefined) {
      updates.connectionMode = data.connectionMode;
      if (data.connectionMode === "direct" && data.jumpServerId === undefined) {
        updates.jumpServerId = null;
      }
    }
    if (data.jumpServerId !== undefined)
      updates.jumpServerId = data.jumpServerId;
    if (data.pinnedHostKeys !== undefined) {
      updates.pinnedHostKeys = data.pinnedHostKeys;
    }
    if (Object.keys(updates).length === 0) {
      return toServerSshProfileDTO(await loadProfileOrThrow(data.serverId));
    }

    const cycleGuard = data.jumpServerId
      ? sql`NOT EXISTS (
          WITH RECURSIVE chain AS (
            SELECT server_id, jump_server_id
            FROM server_ssh_profile
            WHERE server_id = ${data.jumpServerId}::text
            UNION
            SELECT profile.server_id, profile.jump_server_id
            FROM server_ssh_profile AS profile
            JOIN chain ON profile.server_id = chain.jump_server_id
          )
          SELECT 1 FROM chain WHERE server_id = ${data.serverId}::text
        )`
      : sql`TRUE`;
    const [row] = await db
      .update(serverSshProfile)
      .set(updates)
      .where(and(eq(serverSshProfile.serverId, data.serverId), cycleGuard))
      .returning();
    if (!row) {
      const exists = await loadProfileOrThrow(data.serverId).catch(() => null);
      if (exists) throw new Error("Jump server would create a cycle");
      throw new Error("SSH profile not found");
    }
    return toServerSshProfileDTO(row);
  });

export const toggleSshEnabled = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.profile_toggle", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(toggleSshProfileSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const [row] = await db
      .update(serverSshProfile)
      .set({ sshEnabled: data.sshEnabled })
      .where(eq(serverSshProfile.serverId, data.serverId))
      .returning();
    if (!row) throw new Error("SSH profile not found");
    return toServerSshProfileDTO(row);
  });

/**
 * Mints a single-use ticket for either a registered gateway (browser sends it
 * in the WS first control frame) or the local bridge (target IP enforced).
 * Step-up is mandatory; the ticket itself is returned, never logged.
 */
export const mintSshSessionTicket = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.ticket_mint", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(mintSshSessionTicketSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const session = await ensureSshStepUp();
    const [row] = await db
      .select({
        serverEnabled: server.enabled,
        profile: serverSshProfile,
      })
      .from(server)
      .innerJoin(serverSshProfile, eq(serverSshProfile.serverId, server.id))
      .where(eq(server.id, data.serverId))
      .limit(1);
    if (!row) throw new Error("SSH profile not found");
    if (!row.serverEnabled || !row.profile.sshEnabled) {
      throw new Error("SSH is disabled for this server");
    }

    if (data.kind === "gateway") {
      const [gateway] = await db
        .select()
        .from(sshGateway)
        .where(
          and(eq(sshGateway.id, data.gatewayId), eq(sshGateway.enabled, true)),
        )
        .limit(1);
      if (!gateway) throw new Error("SSH gateway not found or disabled");
      // The gateway pins full host keys; fingerprint-only pins cannot be used.
      const pinnedHostKeys = row.profile.pinnedHostKeys.flatMap((key) =>
        key.publicKey ? [`${key.algorithm} ${key.publicKey}`] : [],
      );
      if (pinnedHostKeys.length === 0) {
        throw new Error("The gateway requires pinned host public keys");
      }
      let auth: GatewayTicketTarget["auth"] = { strategy: "ca" };
      if (row.profile.authStrategy === "static_key") {
        const [key] = row.profile.sshKeyId
          ? await db
              .select({ publicKey: sshKey.publicKey })
              .from(sshKey)
              .where(eq(sshKey.id, row.profile.sshKeyId))
              .limit(1)
          : [];
        if (!key) throw new Error("SSH key not found");
        auth = { strategy: "static_key", publicKey: key.publicKey };
      }
      const { ticket, claims } = mintGatewaySessionTicket({
        gatewayId: gateway.id,
        serverId: row.profile.serverId,
        channelKind: data.channel,
        adminUserId: session.user.id,
        authSessionId: session.session.id,
        target: {
          host: row.profile.host,
          port: row.profile.port,
          username: row.profile.username,
          pinnedHostKeys,
          auth,
        },
      });
      return {
        kind: "gateway" as const,
        ticket,
        claims,
        expiresAt: new Date(claims.exp * 1000),
      };
    }

    const targetIp = await resolveSshTargetIp(row.profile.host);
    const { ticket, claims } = mintLocalBridgeTargetTicket({
      serverId: row.profile.serverId,
      targetIp,
      targetPort: row.profile.port,
    });
    return {
      kind: "local_bridge" as const,
      ticket,
      claims,
      expiresAt: new Date(claims.exp * 1000),
    };
  });

function isForeignKeyViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (
      typeof current === "object" &&
      "code" in current &&
      (current as { code?: unknown }).code === "23503"
    ) {
      return true;
    }
    current =
      typeof current === "object" && "cause" in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return false;
}

/** Removes only the SSH profile; the server and its agent stay enrolled. */
export const offboardSshProfile = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.offboard", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(sshProfileIdSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    try {
      const [row] = await db
        .delete(serverSshProfile)
        .where(eq(serverSshProfile.serverId, data.serverId))
        .returning();
      if (!row) throw new Error("SSH profile not found");
      return { serverId: row.serverId };
    } catch (error) {
      if (isForeignKeyViolation(error)) {
        throw new Error(
          "This server is used as a jump host by another SSH profile",
        );
      }
      throw error;
    }
  });
