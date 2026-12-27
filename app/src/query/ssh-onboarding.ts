import type { PinnedHostKey } from "@blossom/contracts/ssh";
import { createServerFn } from "@tanstack/react-start";
import { eq, sql, type SQL } from "drizzle-orm";
import { and, gt, lt } from "drizzle-orm";

import { db } from "@/db";
import { server } from "@/db/proxy-schema";
import {
  serverSshProfile,
  sshKey,
  sshOnboardingSession,
} from "@/db/ssh-schema";
import { fromInput, fromResult } from "@/lib/admin-audit";
import { adminAudit } from "@/lib/admin-audit-middleware";
import { ensureAdmin } from "@/lib/ensure-admin";
import { getServerEnv } from "@/lib/env";
import {
  buildSshBootstrapCommand,
  renderSshBootstrapScript,
} from "@/lib/ssh-bootstrap-script";
import { getSshCaPublicKeyExport } from "@/lib/ssh-ca";
import { encryptSshSecret, sshCredentialMasterKey } from "@/lib/ssh-crypto";
import { getSshEngine, getSshRuntimeCapabilities } from "@/lib/ssh-engine";
import { generateSshEd25519KeyPair } from "@/lib/ssh-keygen";
import {
  generateSshOnboardingToken,
  hashSshOnboardingToken,
} from "@/lib/ssh-onboarding-token";
import {
  createSshOnboardingDraftSchema,
  sshOnboardingIdSchema,
  verifySshOnboardingSchema,
} from "@/lib/ssh-schemas";
import { assertSshStepUp } from "@/lib/ssh-step-up";
import { resolveSshTargetIp } from "@/lib/ssh-target";
import { toServerSshProfileDTO } from "@/query/ssh-dto";

export const SSH_ONBOARDING_QUERY_KEY = ["admin", "ssh-onboarding"] as const;

const ONBOARDING_TTL_MS = 60 * 60 * 1000;

export interface SshOnboardingDraftDTO {
  id: string;
  name: string;
  address: string;
  host: string;
  port: number;
  username: string;
  connectionMode: (typeof sshOnboardingSession.$inferSelect)["connectionMode"];
  jumpServerId: string | null;
  privilegeProfile: (typeof sshOnboardingSession.$inferSelect)["privilegeProfile"];
  authStrategy: (typeof sshOnboardingSession.$inferSelect)["authStrategy"];
  tempKeyId: string | null;
  pinnedHostKeys: PinnedHostKey[];
  expiresAt: Date;
  createdAt: Date;
}

function toOnboardingDraftDTO(
  row: typeof sshOnboardingSession.$inferSelect,
): SshOnboardingDraftDTO {
  return {
    id: row.id,
    name: row.name,
    address: row.address,
    host: row.host,
    port: row.port,
    username: row.username,
    connectionMode: row.connectionMode,
    jumpServerId: row.jumpServerId,
    privilegeProfile: row.privilegeProfile,
    authStrategy: row.authStrategy,
    tempKeyId: row.tempKeyId,
    pinnedHostKeys: row.pinnedHostKeys,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

async function loadDraftOrThrow(id: string) {
  const [row] = await db
    .select()
    .from(sshOnboardingSession)
    .where(eq(sshOnboardingSession.id, id))
    .limit(1);
  if (!row) throw new Error("Onboarding draft not found");
  if (row.expiresAt.getTime() <= Date.now()) {
    throw new Error("Onboarding draft expired");
  }
  return row;
}

async function bootstrapContext(row: typeof sshOnboardingSession.$inferSelect) {
  const ca = await getSshCaPublicKeyExport();
  const caPublicKeys = [ca.active?.publicKey, ca.previous?.publicKey].filter(
    (key): key is string => Boolean(key),
  );
  let staticPublicKey: string | null = null;
  if (row.tempKeyId) {
    const [keyRow] = await db
      .select({ publicKey: sshKey.publicKey })
      .from(sshKey)
      .where(eq(sshKey.id, row.tempKeyId))
      .limit(1);
    staticPublicKey = keyRow?.publicKey ?? null;
  }
  return { caPublicKeys, staticPublicKey };
}

export const createSshOnboardingDraft = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.onboarding_create", {
      targetType: "ssh_onboarding",
      targetId: fromResult("draft", "id"),
    }),
  ])
  .validator(createSshOnboardingDraftSchema)
  .handler(async ({ data }) => {
    const session = await ensureAdmin();
    const id = crypto.randomUUID();
    let tempKeyId: string | null = null;
    if (data.sshKeyId) {
      const [existingKey] = await db
        .select({ id: sshKey.id })
        .from(sshKey)
        .where(eq(sshKey.id, data.sshKeyId))
        .limit(1);
      if (!existingKey) {
        throw new Error("Selected SSH key not found");
      }
      tempKeyId = existingKey.id;
    } else if (data.authStrategy === "static_key") {
      const keyPair = generateSshEd25519KeyPair();
      const sealed = encryptSshSecret(
        keyPair.privateKeyPem,
        { kind: "ssh_key", id, version: 1 },
        sshCredentialMasterKey(),
      );
      tempKeyId = id;
      await db.insert(sshKey).values({
        id,
        name: `Onboarding key ${data.name.slice(0, 64)} (${id.slice(0, 8)})`,
        scope: "per_server",
        algorithm: keyPair.algorithm,
        publicKey: keyPair.publicKey,
        fingerprintSha256: keyPair.fingerprintSha256,
        privateKeyCiphertext: sealed.ciphertext,
        keyId: sealed.keyId,
        keyVersion: 1,
      });
    }

    const setup = generateSshOnboardingToken();
    const expiresAt = new Date(Date.now() + ONBOARDING_TTL_MS);
    const [row] = await db
      .insert(sshOnboardingSession)
      .values({
        id,
        createdByUserId: session.user.id,
        name: data.name,
        address: data.address?.trim() || data.host,
        host: data.host,
        port: data.port,
        username: data.username,
        connectionMode: "direct",
        jumpServerId: null,
        privilegeProfile: "full_sudo",
        authStrategy: data.authStrategy,
        tempKeyId,
        setupTokenHash: setup.hash,
        pinnedHostKeys: data.pinnedHostKeys ?? [],
        expiresAt,
      })
      .returning();
    const controlPlaneUrl = getServerEnv().BETTER_AUTH_URL;
    const context = await bootstrapContext(row!);
    const bootstrapScript = renderSshBootstrapScript({
      draftId: row!.id,
      setupToken: setup.token,
      controlPlaneUrl,
      username: row!.username,
      privilegeProfile: row!.privilegeProfile,
      ...context,
    });
    const { installUrl, command: bootstrapCommand } = buildSshBootstrapCommand({
      controlPlaneUrl,
      setupToken: setup.token,
    });
    return {
      draft: toOnboardingDraftDTO(row!),
      publicKey: context.staticPublicKey,
      setupToken: setup.token,
      installUrl,
      bootstrapCommand,
      bootstrapScript,
    };
  });

export const getSshOnboardingDraft = createServerFn({ method: "GET" })
  .validator(sshOnboardingIdSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const row = await loadDraftOrThrow(data.id);
    let publicKey: string | null = null;
    if (row.tempKeyId) {
      const [keyRow] = await db
        .select({ publicKey: sshKey.publicKey })
        .from(sshKey)
        .where(eq(sshKey.id, row.tempKeyId))
        .limit(1);
      publicKey = keyRow?.publicKey ?? null;
    }
    return {
      ...toOnboardingDraftDTO(row),
      publicKey,
    };
  });

export const generateSshOnboardingScript = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.onboarding_script", {
      targetType: "ssh_onboarding",
      targetId: fromInput("id"),
    }),
  ])
  .validator(sshOnboardingIdSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const row = await loadDraftOrThrow(data.id);
    const setup = generateSshOnboardingToken();
    await db
      .update(sshOnboardingSession)
      .set({ setupTokenHash: setup.hash })
      .where(eq(sshOnboardingSession.id, row.id));
    const controlPlaneUrl = getServerEnv().BETTER_AUTH_URL;
    const context = await bootstrapContext(row);
    const { installUrl, command: bootstrapCommand } = buildSshBootstrapCommand({
      controlPlaneUrl,
      setupToken: setup.token,
    });
    return {
      setupToken: setup.token,
      installUrl,
      bootstrapCommand,
      bootstrapScript: renderSshBootstrapScript({
        draftId: row.id,
        setupToken: setup.token,
        controlPlaneUrl,
        username: row.username,
        privilegeProfile: row.privilegeProfile,
        ...context,
      }),
    };
  });

async function verifySshOnboardingConnection(
  row: typeof sshOnboardingSession.$inferSelect,
  pinnedHostKeys: readonly PinnedHostKey[],
): Promise<PinnedHostKey[]> {
  const capabilities = getSshRuntimeCapabilities();
  if (!capabilities.serverSshSupported) {
    throw new Error(
      "Server-side SSH verification is unavailable on this deployment",
    );
  }
  const host = await resolveSshTargetIp(row.host);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  const captured: PinnedHostKey[] = [];
  const allowTofu = pinnedHostKeys.length === 0;
  try {
    const session = await getSshEngine().openSession({
      serverId: row.id,
      host,
      port: row.port,
      username: row.username,
      authStrategy: row.authStrategy,
      sshKeyId: row.tempKeyId ?? undefined,
      pinnedHostKeys,
      allowTofu,
      onHostKeyPinned: (key) => {
        captured.push(key);
      },
      connectTimeoutMs: 8_000,
      signal: controller.signal,
    });
    await session.close();
  } finally {
    clearTimeout(timer);
  }
  const resolved = allowTofu ? captured : [...pinnedHostKeys];
  if (resolved.length === 0) {
    throw new Error("Unable to capture SSH host key during verification");
  }
  return resolved;
}

/**
 * Verifies connectivity, then atomically inserts `server` + `server_ssh_profile`
 * and deletes the draft in one CTE. The draft id becomes the server id so the
 * CA principal installed by the bootstrap script remains valid.
 */
export const verifyAndCommitSshOnboarding = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.onboarding_commit", {
      targetType: "ssh_onboarding",
      targetId: fromInput("id"),
    }),
  ])
  .validator(verifySshOnboardingSchema)
  .handler(async ({ data }) => {
    const session = await ensureAdmin();
    const row = await loadDraftOrThrow(data.id);
    if (row.privilegeProfile === "full_sudo") {
      assertSshStepUp(session);
    }
    const requestedPins = data.pinnedHostKeys ?? row.pinnedHostKeys;
    const pinnedHostKeys = await verifySshOnboardingConnection(
      row,
      requestedPins,
    );

    const executor = db as unknown as {
      execute: (query: SQL) => Promise<{
        rows: Record<string, unknown>[];
      }>;
    };
    await executor.execute(sql`
      WITH inserted_server AS (
        INSERT INTO ${server} (id, name, address, enabled)
        VALUES (${row.id}::text, ${row.name}::text, ${row.address}::text, true)
        RETURNING id
      ),
      inserted_profile AS (
        INSERT INTO ${serverSshProfile} (
          server_id, ssh_enabled, host, port, username, auth_strategy,
          ssh_key_id, privilege_profile, connection_mode, jump_server_id,
          pinned_host_keys, status
        )
        SELECT
          id, true, ${row.host}::text, ${row.port}::integer,
          ${row.username}::text, ${row.authStrategy}::text,
          ${row.tempKeyId}::text, ${row.privilegeProfile}::text,
          ${row.connectionMode}::text, ${row.jumpServerId}::text,
          ${JSON.stringify(pinnedHostKeys)}::jsonb, 'ready'
        FROM inserted_server
        RETURNING server_id
      ),
      deleted_draft AS (
        DELETE FROM ${sshOnboardingSession}
        WHERE id = ${row.id}::text
        RETURNING id
      )
      SELECT server_id FROM inserted_profile
    `);

    const [profile] = await db
      .select()
      .from(serverSshProfile)
      .where(eq(serverSshProfile.serverId, row.id))
      .limit(1);
    if (!profile) throw new Error("SSH onboarding commit failed");
    return {
      serverId: profile.serverId,
      profile: toServerSshProfileDTO(profile),
    };
  });

export const pruneExpiredSshOnboardingDrafts = createServerFn({
  method: "POST",
})
  .middleware([
    adminAudit("ssh.onboarding_prune", {
      targetType: "ssh_onboarding",
    }),
  ])
  .handler(async () => {
    await ensureAdmin();
    const rows = await db
      .delete(sshOnboardingSession)
      .where(lt(sshOnboardingSession.expiresAt, new Date()))
      .returning();
    return { deleted: rows.length, ids: rows.map((row) => row.id) };
  });

/** Used by the host-key upload route; single-use token lookup. */
export async function findSshOnboardingDraftByToken(token: string) {
  const [row] = await db
    .select()
    .from(sshOnboardingSession)
    .where(
      and(
        eq(sshOnboardingSession.setupTokenHash, hashSshOnboardingToken(token)),
        gt(sshOnboardingSession.expiresAt, new Date()),
      ),
    )
    .limit(1);
  return row ?? null;
}
