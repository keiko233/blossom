import {
  SSH_USER_CERT_MAX_TTL_SECONDS,
  sshCertificateKeyId,
  sshPrincipalForServer,
} from "@blossom/contracts/ssh";
import { and, desc, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";

import { type Database, db } from "@/db";
import {
  type NewSshCaKey,
  type SshCaKey,
  serverSshProfile,
  sshCaKey,
  sshKey,
} from "@/db/ssh-schema";
import {
  decryptSshSecret,
  encryptSshSecret,
  sshCredentialMasterKey,
} from "@/lib/ssh-crypto";
import {
  assertSshUserAuthPayload,
  generateSshEd25519KeyPair,
  signSshUserCertificate,
  sshEd25519Signature,
} from "@/lib/ssh-keygen";

/**
 * Control-plane SSH certificate authority and remote-signing service.
 *
 * The CA private key and every static key are decrypted from their AES-GCM
 * envelope only inside this module, used for one signature, and never
 * returned. `ssh_ca_key` keeps at most one `active` key and one `previous`
 * key so hosts can trust both sides of a rotation.
 */

export interface SshCaPublicKey {
  id: string;
  status: "active" | "previous";
  publicKey: string;
  fingerprintSha256: string;
  rotatedAt: Date | null;
}

export interface SshCaPublicKeyExport {
  active: SshCaPublicKey | null;
  previous: SshCaPublicKey | null;
}

export interface GeneratedSshCaKey {
  row: NewSshCaKey;
  publicKey: string;
  fingerprintSha256: string;
}

/**
 * Generates a fresh CA row. The id must be created first because the envelope
 * AAD binds `ssh_ca_key:<id>:<version>`.
 */
export function generateSshCaKeyMaterial(options?: {
  id?: string;
  name?: string;
}): GeneratedSshCaKey {
  const id = options?.id ?? randomUUID();
  const keyPair = generateSshEd25519KeyPair();
  const sealed = encryptSshSecret(
    keyPair.privateKeyPem,
    { kind: "ssh_ca_key", id, version: 1 },
    sshCredentialMasterKey(),
  );
  return {
    row: {
      id,
      name: options?.name ?? "Blossom SSH CA",
      algorithm: keyPair.algorithm,
      publicKey: keyPair.publicKey,
      fingerprintSha256: keyPair.fingerprintSha256,
      privateKeyCiphertext: sealed.ciphertext,
      keyId: sealed.keyId,
      keyVersion: 1,
      status: "active",
    },
    publicKey: keyPair.publicKey,
    fingerprintSha256: keyPair.fingerprintSha256,
  };
}

export async function loadActiveSshCaKey(
  database?: Database,
): Promise<SshCaKey> {
  const [row] = await (database ?? db)
    .select()
    .from(sshCaKey)
    .where(eq(sshCaKey.status, "active"))
    .limit(1);
  if (!row) {
    throw new Error("No active SSH CA key configured");
  }
  return row;
}

/** Active + previous public keys for `TrustedUserCAKeys` exports. */
export async function getSshCaPublicKeyExport(
  database?: Database,
): Promise<SshCaPublicKeyExport> {
  const rows = await (database ?? db)
    .select({
      id: sshCaKey.id,
      status: sshCaKey.status,
      publicKey: sshCaKey.publicKey,
      fingerprintSha256: sshCaKey.fingerprintSha256,
      rotatedAt: sshCaKey.rotatedAt,
    })
    .from(sshCaKey)
    .where(inArray(sshCaKey.status, ["active", "previous"]))
    .orderBy(desc(sshCaKey.createdAt));
  const active = rows.find((row) => row.status === "active") ?? null;
  const previous = rows.find((row) => row.status === "previous") ?? null;
  return {
    active: active ? { ...active, status: "active" } : null,
    previous: previous ? { ...previous, status: "previous" } : null,
  };
}

export interface SignSshCaCertificateOptions {
  serverId: string;
  adminUserId: string;
  authSessionId: string;
  publicKey: string;
  /** Pinned gateway egress address; absent in Node/direct mode. */
  sourceAddress?: string | null;
  /** Interactive terminals need `permit-pty`; exec/SFTP do not. */
  permitPty?: boolean;
  now?: Date;
}

export interface SignedSshCaCertificate {
  certificate: string;
  keyId: string;
  principals: string[];
  validAfter: number;
  validBefore: number;
  caFingerprintSha256: string;
}

/**
 * `source-address` is the only critical option Blossom needs. OpenSSH user
 * certificates deny agent/port forwarding by default: those permissions only
 * exist when the matching `permit-*` extension is present, and Blossom never
 * emits them (only `permit-pty` for interactive terminals).
 */
export function sshCaCriticalOptions(
  sourceAddress?: string | null,
): Record<string, string> {
  const options: Record<string, string> = {};
  if (sourceAddress) {
    const familyHasColon = sourceAddress.includes(":");
    options["source-address"] = sourceAddress.includes("/")
      ? sourceAddress
      : `${sourceAddress}/${familyHasColon ? 128 : 32}`;
  }
  return options;
}

/** Signs a short-lived user cert with the active CA key. */
export async function signSshCaCertificate(
  options: SignSshCaCertificateOptions,
  database?: Database,
): Promise<SignedSshCaCertificate> {
  const caRow = await loadActiveSshCaKey(database);
  const caPrivateKeyPem = decryptSshSecret(
    caRow.privateKeyCiphertext,
    { kind: "ssh_ca_key", id: caRow.id, version: caRow.keyVersion },
    sshCredentialMasterKey(),
  );

  const now = options.now ?? new Date();
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const signed = signSshUserCertificate({
    caPrivateKeyPem,
    caPublicKey: caRow.publicKey,
    publicKey: options.publicKey,
    principals: [sshPrincipalForServer(options.serverId)],
    keyId: sshCertificateKeyId(options.adminUserId, options.authSessionId),
    validAfter: nowSeconds,
    validBefore: nowSeconds + SSH_USER_CERT_MAX_TTL_SECONDS,
    criticalOptions: sshCaCriticalOptions(options.sourceAddress),
    extensions: options.permitPty ? { "permit-pty": "" } : {},
  });

  return {
    certificate: signed.certificate,
    keyId: signed.keyId,
    principals: signed.principals,
    validAfter: signed.validAfter,
    validBefore: signed.validBefore,
    caFingerprintSha256: signed.caFingerprintSha256,
  };
}

export interface RemoteSshSignature {
  algorithm: "ssh-ed25519";
  /** Base64 of the OpenSSH signature blob. */
  signature: string;
}

/**
 * Signs an SSH `userauth` payload with a stored static key. The caller has
 * already verified the ticket; this function only enforces the transport
 * binding and performs the signature in memory.
 */
export async function signSshUserAuthPayload(options: {
  sshKeyId: string;
  sessionIdentifier: Buffer;
  signedData: Buffer;
  database?: Database;
}): Promise<RemoteSshSignature> {
  const [row] = await (options.database ?? db)
    .select()
    .from(sshKey)
    .where(eq(sshKey.id, options.sshKeyId))
    .limit(1);
  if (!row) {
    throw new Error("SSH key not found");
  }
  assertSshUserAuthPayload(options.sessionIdentifier, options.signedData);
  const privateKeyPem = decryptSshSecret(
    row.privateKeyCiphertext,
    { kind: "ssh_key", id: row.id, version: row.keyVersion },
    sshCredentialMasterKey(),
  );
  const signature = sshEd25519Signature(options.signedData, privateKeyPem);
  return { algorithm: "ssh-ed25519", signature: signature.toString("base64") };
}

/**
 * Finds the static key a server is configured to use. Remote signing must
 * never trust `sshKeyId` from the gateway without this check.
 */
export async function assertServerStaticKey(
  serverId: string,
  sshKeyId: string,
  database?: Database,
): Promise<void> {
  const [row] = await (database ?? db)
    .select({ id: sshKey.id })
    .from(sshKey)
    .innerJoin(serverSshProfile, eq(serverSshProfile.sshKeyId, sshKey.id))
    .where(
      and(
        eq(serverSshProfile.serverId, serverId),
        eq(sshKey.id, sshKeyId),
        eq(serverSshProfile.authStrategy, "static_key"),
      ),
    )
    .limit(1);
  if (!row) {
    throw new Error("SSH key does not belong to this server");
  }
}
