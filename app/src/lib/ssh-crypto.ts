import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

import { getServerEnv } from "./env";

/**
 * AES-256-GCM envelope for persisted SSH private keys (`ssh_ca_key`,
 * `ssh_key`), keyed by `SSH_CREDENTIAL_MASTER_KEY`.
 *
 * Envelope: `sshv1:<kid>:<iv>:<tag>:<ciphertext>` (base64url parts). `kid`
 * names the master key that sealed it and is also stored in the row's
 * `key_id`, so a future master-key rotation can tell which rows to re-wrap.
 * The AAD is `<kind>:<id>:<version>`: a ciphertext copied to another row, to
 * another table or replayed after a key rotation does not decrypt. It is bound
 * to the key row, never to a server, because shared keys serve many servers.
 */

const PREFIX = "sshv1";
const KEY_RE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

export const SSH_SECRET_KINDS = ["ssh_ca_key", "ssh_key"] as const;
export type SshSecretKind = (typeof SSH_SECRET_KINDS)[number];

export interface SshSecretContext {
  kind: SshSecretKind;
  /** Row id of the key the secret belongs to. */
  id: string;
  /** The row's `key_version`; bumped on every rotation. */
  version: number;
}

export interface SshMasterKey {
  kid: string;
  key: Buffer;
}

export interface SealedSshSecret {
  ciphertext: string;
  /** Store in the row's `key_id`. */
  keyId: string;
}

/** Decodes a 32-byte unpadded base64url key and derives its key id. */
export function parseSshMasterKey(value: string): SshMasterKey {
  if (!KEY_RE.test(value)) {
    throw new Error(
      "SSH_CREDENTIAL_MASTER_KEY must be 32 bytes encoded as unpadded base64url",
    );
  }
  const key = Buffer.from(value, "base64url");
  const kid = createHash("sha256")
    .update("blossom-ssh-master-key:")
    .update(key)
    .digest()
    .subarray(0, 8)
    .toString("base64url");
  return { kid, key };
}

export function sshCredentialMasterKey(): SshMasterKey {
  const value = getServerEnv().SSH_CREDENTIAL_MASTER_KEY;
  if (!value) {
    throw new Error(
      "Stored SSH keys require SSH_CREDENTIAL_MASTER_KEY (32 random bytes, base64url encoded)",
    );
  }
  return parseSshMasterKey(value);
}

export function sshSecretAad(context: SshSecretContext): string {
  if (!(SSH_SECRET_KINDS as readonly string[]).includes(context.kind)) {
    throw new Error("Unknown SSH secret kind");
  }
  if (context.id.length === 0 || context.id.includes(":")) {
    throw new Error("SSH secret id must be non-empty and contain no ':'");
  }
  if (!Number.isInteger(context.version) || context.version < 1) {
    throw new Error("SSH secret version must be a positive integer");
  }
  return `${context.kind}:${context.id}:${context.version}`;
}

export function encryptSshSecret(
  plaintext: string,
  context: SshSecretContext,
  masterKey: SshMasterKey = sshCredentialMasterKey(),
): SealedSshSecret {
  const aad = sshSecretAad(context);

  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", masterKey.key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);

  const ciphertext = [
    PREFIX,
    masterKey.kid,
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    encrypted.toString("base64url"),
  ].join(":");
  return { ciphertext, keyId: masterKey.kid };
}

export function decryptSshSecret(
  envelope: string,
  context: SshSecretContext,
  masterKey: SshMasterKey = sshCredentialMasterKey(),
): string {
  const aad = sshSecretAad(context);

  const [prefix, kid, iv, tag, ciphertext, extra] = envelope.split(":");
  if (
    prefix !== PREFIX ||
    !kid ||
    !iv ||
    !tag ||
    ciphertext === undefined ||
    extra !== undefined
  ) {
    throw new Error("Invalid encrypted SSH secret");
  }
  if (kid !== masterKey.kid) {
    throw new Error("SSH secret was sealed with a different master key");
  }

  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      masterKey.key,
      Buffer.from(iv, "base64url"),
    );
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new Error("Unable to decrypt SSH secret");
  }
}
