import { createServerFn } from "@tanstack/react-start";
import { count, desc, eq, sql, type SQL } from "drizzle-orm";

import { db } from "@/db";
import { serverSshProfile, sshCaKey, sshKey } from "@/db/ssh-schema";
import { fromInput, fromResult } from "@/lib/admin-audit";
import { adminAudit } from "@/lib/admin-audit-middleware";
import { ensureAdmin } from "@/lib/ensure-admin";
import { encryptSshSecret, sshCredentialMasterKey } from "@/lib/ssh-crypto";
import { importSshEd25519PrivateKey } from "@/lib/ssh-key-import";
import { generateSshEd25519KeyPair } from "@/lib/ssh-keygen";
import {
  generateSshCaKeySchema,
  generateSshKeySchema,
  importSshKeySchema,
  sshIdSchema,
} from "@/lib/ssh-schemas";
import { toSshKeyDTO, type SshKeyDTO } from "@/query/ssh-dto";

export const SSH_KEYS_QUERY_KEY = ["admin", "ssh-keys"] as const;
export const SSH_CA_KEYS_QUERY_KEY = ["admin", "ssh-ca-keys"] as const;

export type { SshKeyDTO } from "@/query/ssh-dto";

export interface SshKeyWithUsageDTO extends SshKeyDTO {
  usedByCount: number;
}

export interface SshCaKeyDTO {
  id: string;
  name: string;
  algorithm: "ssh-ed25519";
  publicKey: string;
  fingerprintSha256: string;
  keyVersion: number;
  status: "active" | "previous" | "revoked";
  createdAt: Date;
  rotatedAt: Date | null;
  revokedAt: Date | null;
}

function toSshCaKeyDTO(row: typeof sshCaKey.$inferSelect): SshCaKeyDTO {
  return {
    id: row.id,
    name: row.name,
    algorithm: row.algorithm,
    publicKey: row.publicKey,
    fingerprintSha256: row.fingerprintSha256,
    keyVersion: row.keyVersion,
    status: row.status,
    createdAt: row.createdAt,
    rotatedAt: row.rotatedAt,
    revokedAt: row.revokedAt,
  };
}

export const listSshKeys = createServerFn({ method: "GET" }).handler(
  async (): Promise<SshKeyWithUsageDTO[]> => {
    await ensureAdmin();
    const [rows, usages] = await Promise.all([
      db.select().from(sshKey).orderBy(desc(sshKey.createdAt)),
      db
        .select({
          sshKeyId: serverSshProfile.sshKeyId,
          count: count(),
        })
        .from(serverSshProfile)
        .groupBy(serverSshProfile.sshKeyId),
    ]);
    const usageMap = new Map<string, number>();
    for (const usage of usages) {
      if (usage.sshKeyId) {
        usageMap.set(usage.sshKeyId, usage.count);
      }
    }
    return rows.map((row) => ({
      ...toSshKeyDTO(row),
      usedByCount: usageMap.get(row.id) ?? 0,
    }));
  },
);

export const listSshCaKeys = createServerFn({ method: "GET" }).handler(
  async (): Promise<SshCaKeyDTO[]> => {
    await ensureAdmin();
    const rows = await db
      .select()
      .from(sshCaKey)
      .orderBy(desc(sshCaKey.createdAt));
    return rows.map(toSshCaKeyDTO);
  },
);

export const generateSshKey = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.key_generate", {
      targetType: "ssh_key",
      targetId: fromResult("id"),
    }),
  ])
  .validator(generateSshKeySchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const id = crypto.randomUUID();
    const keyPair = generateSshEd25519KeyPair();
    const sealed = encryptSshSecret(
      keyPair.privateKeyPem,
      { kind: "ssh_key", id, version: 1 },
      sshCredentialMasterKey(),
    );
    const [row] = await db
      .insert(sshKey)
      .values({
        id,
        name: data.name,
        scope: data.scope,
        algorithm: keyPair.algorithm,
        publicKey: keyPair.publicKey,
        fingerprintSha256: keyPair.fingerprintSha256,
        privateKeyCiphertext: sealed.ciphertext,
        keyId: sealed.keyId,
        keyVersion: 1,
      })
      .returning();
    return toSshKeyDTO(row!);
  });

export const importSshKey = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.key_import", {
      targetType: "ssh_key",
      targetId: fromResult("id"),
    }),
  ])
  .validator(importSshKeySchema)
  .handler(async ({ data }): Promise<SshKeyDTO> => {
    await ensureAdmin();
    const keyPair = await importSshEd25519PrivateKey({
      privateKeyPem: data.privateKeyPem,
      passphrase: data.passphrase,
    });
    const [duplicate] = await db
      .select({ id: sshKey.id, name: sshKey.name })
      .from(sshKey)
      .where(eq(sshKey.fingerprintSha256, keyPair.fingerprintSha256))
      .limit(1);
    if (duplicate) {
      throw new Error(
        `An SSH key with this fingerprint already exists (${duplicate.name})`,
      );
    }
    const id = crypto.randomUUID();
    const sealed = encryptSshSecret(
      keyPair.privateKeyPem,
      { kind: "ssh_key", id, version: 1 },
      sshCredentialMasterKey(),
    );
    const [row] = await db
      .insert(sshKey)
      .values({
        id,
        name: data.name,
        scope: data.scope,
        algorithm: keyPair.algorithm,
        publicKey: keyPair.publicKey,
        fingerprintSha256: keyPair.fingerprintSha256,
        privateKeyCiphertext: sealed.ciphertext,
        keyId: sealed.keyId,
        keyVersion: 1,
      })
      .returning();
    return toSshKeyDTO(row!);
  });

export const deleteSshKey = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.key_delete", {
      targetType: "ssh_key",
      targetId: fromInput("id"),
    }),
  ])
  .validator(sshIdSchema)
  .handler(async ({ data }): Promise<{ id: string }> => {
    await ensureAdmin();
    const [usage] = await db
      .select({ count: count() })
      .from(serverSshProfile)
      .where(eq(serverSshProfile.sshKeyId, data));
    if ((usage?.count ?? 0) > 0) {
      throw new Error(
        "This SSH key is still attached to one or more servers and cannot be deleted",
      );
    }
    const [deleted] = await db
      .delete(sshKey)
      .where(eq(sshKey.id, data))
      .returning({ id: sshKey.id });
    if (!deleted) throw new Error("Not found");
    return { id: deleted.id };
  });

export const rotateSshKey = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.key_rotate", {
      targetType: "ssh_key",
      targetId: fromInput("id"),
    }),
  ])
  .validator(sshIdSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const [existing] = await db
      .select()
      .from(sshKey)
      .where(eq(sshKey.id, data))
      .limit(1);
    if (!existing) throw new Error("Not found");
    const keyPair = generateSshEd25519KeyPair();
    const nextVersion = existing.keyVersion + 1;
    const sealed = encryptSshSecret(
      keyPair.privateKeyPem,
      { kind: "ssh_key", id: existing.id, version: nextVersion },
      sshCredentialMasterKey(),
    );
    const [row] = await db
      .update(sshKey)
      .set({
        algorithm: keyPair.algorithm,
        publicKey: keyPair.publicKey,
        fingerprintSha256: keyPair.fingerprintSha256,
        privateKeyCiphertext: sealed.ciphertext,
        keyId: sealed.keyId,
        keyVersion: nextVersion,
        rotatedAt: new Date(),
      })
      .where(eq(sshKey.id, existing.id))
      .returning();
    return toSshKeyDTO(row!);
  });

export const generateSshCaKey = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.ca_generate", {
      targetType: "ssh_ca_key",
      targetId: fromResult("id"),
    }),
  ])
  .validator(generateSshCaKeySchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const [active] = await db
      .select({ id: sshCaKey.id })
      .from(sshCaKey)
      .where(eq(sshCaKey.status, "active"))
      .limit(1);
    if (active) {
      throw new Error("An active SSH CA key already exists; rotate it instead");
    }
    const id = crypto.randomUUID();
    const keyPair = generateSshEd25519KeyPair();
    const sealed = encryptSshSecret(
      keyPair.privateKeyPem,
      { kind: "ssh_ca_key", id, version: 1 },
      sshCredentialMasterKey(),
    );
    const [row] = await db
      .insert(sshCaKey)
      .values({
        id,
        name: data.name,
        algorithm: keyPair.algorithm,
        publicKey: keyPair.publicKey,
        fingerprintSha256: keyPair.fingerprintSha256,
        privateKeyCiphertext: sealed.ciphertext,
        keyId: sealed.keyId,
        keyVersion: 1,
        status: "active",
      })
      .returning();
    return toSshCaKeyDTO(row!);
  });

/**
 * Rotates the CA in one statement: the current active key becomes `previous`
 * (still trusted by hosts), an older previous key becomes `revoked`, and the
 * new key is inserted as `active`. `neon-http` has no interactive
 * transactions, so this must be a single data-modifying CTE.
 */
export const rotateSshCaKey = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.ca_rotate", {
      targetType: "ssh_ca_key",
      targetId: fromResult("id"),
    }),
  ])
  .validator(generateSshCaKeySchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const id = crypto.randomUUID();
    const keyPair = generateSshEd25519KeyPair();
    const sealed = encryptSshSecret(
      keyPair.privateKeyPem,
      { kind: "ssh_ca_key", id, version: 1 },
      sshCredentialMasterKey(),
    );
    const executor = db as unknown as {
      execute: (query: SQL) => Promise<{
        rows: Record<string, unknown>[];
      }>;
    };
    await executor.execute(sql`
      WITH demoted_previous AS (
        UPDATE ${sshCaKey}
        SET status = 'revoked', revoked_at = now()
        WHERE status = 'previous'
        RETURNING id
      ),
      demoted_active AS (
        UPDATE ${sshCaKey}
        SET status = 'previous', rotated_at = now()
        WHERE status = 'active'
        RETURNING id
      ),
      inserted AS (
        INSERT INTO ${sshCaKey} (
          id, name, algorithm, public_key, fingerprint_sha256,
          private_key_ciphertext, key_id, key_version, status
        )
        VALUES (
          ${id}::text,
          ${data.name}::text,
          'ssh-ed25519',
          ${keyPair.publicKey}::text,
          ${keyPair.fingerprintSha256}::text,
          ${sealed.ciphertext}::text,
          ${sealed.keyId}::text,
          1,
          'active'
        )
        RETURNING id
      )
      SELECT id FROM inserted
    `);
    const [row] = await db
      .select()
      .from(sshCaKey)
      .where(eq(sshCaKey.id, id))
      .limit(1);
    if (!row) throw new Error("SSH CA rotation failed");
    return toSshCaKeyDTO(row);
  });
