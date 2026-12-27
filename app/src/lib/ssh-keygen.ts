import { SSH_USER_CERT_MAX_TTL_SECONDS } from "@blossom/contracts/ssh";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";

/**
 * Minimal OpenSSH wire encoder for Ed25519 keys, signatures and user
 * certificates. Only the five primitives Blossom needs are implemented:
 * Ed25519 key generation, `ssh-ed25519` public-key lines, SHA-256
 * fingerprints, `userauth` signatures and OpenSSH v1 user certificates.
 *
 * Private keys stay in PKCS#8 PEM here; `ssh-crypto.ts` seals that string
 * before it is ever persisted.
 */

const ED25519_PUBLIC_KEY_BYTES = 32;
const SSH_ED25519_KEY_TYPE = "ssh-ed25519";
const SSH_ED25519_CERT_TYPE = "ssh-ed25519-cert-v01@openssh.com";
const SSH_CERT_TYPE_USER = 1;
const SSH_CERT_SERIAL_DEFAULT = 0n;

export interface GeneratedSshEd25519KeyPair {
  algorithm: "ssh-ed25519";
  /** One-line OpenSSH public key, without a comment. */
  publicKey: string;
  /** `SHA256:<unpadded base64>` of the public-key blob. */
  fingerprintSha256: string;
  /** PKCS#8 PEM; seal with `encryptSshSecret` before persisting. */
  privateKeyPem: string;
  /** Raw `ssh-ed25519` public-key blob. */
  publicKeyBlob: Buffer;
}

function sshUint32(value: number): Buffer {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error("SSH uint32 out of range");
  }
  const buffer = Buffer.allocUnsafe(4);
  buffer.writeUInt32BE(value, 0);
  return buffer;
}

function sshUint64(value: bigint): Buffer {
  if (value < 0n || value > 0xffffffffffffffffn) {
    throw new Error("SSH uint64 out of range");
  }
  const buffer = Buffer.allocUnsafe(8);
  buffer.writeBigUInt64BE(value, 0);
  return buffer;
}

function sshString(value: Buffer | string): Buffer {
  const body = typeof value === "string" ? Buffer.from(value, "utf8") : value;
  return Buffer.concat([sshUint32(body.length), body]);
}

/**
 * Encodes an OpenSSH `name=value` option map in deterministic key order. The
 * certificate body wraps the result in one string; like the principal list,
 * the option map itself has no count prefix.
 */
function sshOptionMap(options: Readonly<Record<string, string>> = {}): Buffer {
  const entries = Object.entries(options).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return Buffer.concat(
    entries.flatMap(([name, value]) => [sshString(name), sshString(value)]),
  );
}

/**
 * Critical-option data (notably `source-address`) is itself an SSH string,
 * unlike extension data which is raw (empty means enabled).
 */
function sshCriticalOptionMap(
  options: Readonly<Record<string, string>> = {},
): Buffer {
  const entries = Object.entries(options).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return Buffer.concat(
    entries.flatMap(([name, value]) => [
      sshString(name),
      sshString(sshString(value)),
    ]),
  );
}

function base64UrlToBuffer(value: string): Buffer {
  return Buffer.from(value, "base64url");
}

/** Extracts the raw 32-byte Ed25519 public key from a `KeyObject`. */
function ed25519PublicKeyRaw(key: KeyObject): Buffer {
  const jwk = key.export({ format: "jwk" }) as {
    kty?: string;
    crv?: string;
    x?: string;
  };
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.x) {
    throw new Error("Expected an Ed25519 public key");
  }
  return base64UrlToBuffer(jwk.x);
}

export function sshEd25519PublicKeyBlob(rawPublicKey: Buffer): Buffer {
  if (rawPublicKey.length !== ED25519_PUBLIC_KEY_BYTES) {
    throw new Error("Ed25519 public keys must be 32 bytes");
  }
  return Buffer.concat([
    sshString(SSH_ED25519_KEY_TYPE),
    sshString(rawPublicKey),
  ]);
}

/** Parses a one-line Ed25519 OpenSSH public key into its wire blob. */
export function parseSshEd25519PublicKey(publicKey: string): Buffer {
  const line = publicKey.trim();
  const [algorithm, encoded, ...rest] = line.split(/\s+/);
  if (algorithm !== SSH_ED25519_KEY_TYPE || !encoded || rest.length > 1) {
    throw new Error("Expected a single-line ssh-ed25519 public key");
  }
  let blob: Buffer;
  try {
    blob = Buffer.from(encoded, "base64");
  } catch {
    throw new Error("Invalid SSH public key encoding");
  }
  // Parse the outer strings rather than trusting the caller's base64.
  const typeLength = blob.readUInt32BE(0);
  if (
    blob.subarray(4, 4 + typeLength).toString("utf8") !== SSH_ED25519_KEY_TYPE
  ) {
    throw new Error("Expected an ssh-ed25519 public key");
  }
  let offset = 4 + typeLength;
  const keyLength = blob.readUInt32BE(offset);
  offset += 4;
  if (
    keyLength !== ED25519_PUBLIC_KEY_BYTES ||
    blob.length !== offset + keyLength
  ) {
    throw new Error("Invalid ssh-ed25519 public key");
  }
  return blob;
}

export function sshFingerprintSha256(publicKeyBlob: Buffer): string {
  const digest = createHash("sha256").update(publicKeyBlob).digest("base64");
  return `SHA256:${digest.replace(/=+$/, "")}`;
}

/**
 * Generates the only key type Blossom stores or signs. `generateKeyPairSync`
 * is available in Node and in Node-compatible server runtimes; Workers use
 * WebCrypto only for the browser-direct ephemeral key, never this module.
 */
export function generateSshEd25519KeyPair(): GeneratedSshEd25519KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rawPublicKey = ed25519PublicKeyRaw(publicKey);
  const blob = sshEd25519PublicKeyBlob(rawPublicKey);
  return {
    algorithm: SSH_ED25519_KEY_TYPE,
    publicKey: `${SSH_ED25519_KEY_TYPE} ${blob.toString("base64")}`,
    fingerprintSha256: sshFingerprintSha256(blob),
    privateKeyPem: privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString(),
    publicKeyBlob: blob,
  };
}

/** Rebuilds the OpenSSH public-key line from a PKCS#8 private key. */
export function sshPublicKeyFromPrivateKey(privateKeyPem: string): string {
  const privateKey = createPrivateKey(privateKeyPem);
  const rawPublicKey = ed25519PublicKeyRaw(createPublicKey(privateKey));
  return `${SSH_ED25519_KEY_TYPE} ${sshEd25519PublicKeyBlob(rawPublicKey).toString("base64")}`;
}

/**
 * Converts a PKCS#8 Ed25519 PEM private key into unencrypted OpenSSH private
 * key format (`openssh-key-v1`). `ssh2` cannot parse PKCS#8 PEM for Ed25519
 * directly; calling this at connect time keeps encrypted DB rows unchanged.
 */
export function ed25519PrivateKeyToOpenSsh(privateKeyPem: string): string {
  const trimmed = privateKeyPem.trim();
  if (trimmed.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----")) {
    return trimmed;
  }
  const privateKey = createPrivateKey(trimmed);
  const jwk = privateKey.export({ format: "jwk" }) as {
    kty?: string;
    crv?: string;
    d?: string;
    x?: string;
  };
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.d || !jwk.x) {
    throw new Error("Expected an Ed25519 private key");
  }
  const seed = base64UrlToBuffer(jwk.d);
  const rawPublicKey = base64UrlToBuffer(jwk.x);
  const publicKeyBlob = sshEd25519PublicKeyBlob(rawPublicKey);
  const checkInt = randomBytes(4);
  const body = Buffer.concat([
    checkInt,
    checkInt,
    sshString(SSH_ED25519_KEY_TYPE),
    sshString(rawPublicKey),
    // OpenSSH encodes an Ed25519 private key as seed (32 B) || public key (32 B).
    sshString(Buffer.concat([seed, rawPublicKey])),
    sshString(""),
  ]);
  const padLen = (8 - (body.length % 8)) % 8;
  const padding = Buffer.allocUnsafe(padLen);
  for (let i = 0; i < padLen; i++) padding[i] = i + 1;

  const wire = Buffer.concat([
    Buffer.from("openssh-key-v1\0", "utf8"),
    sshString("none"),
    sshString("none"),
    sshString(Buffer.alloc(0)),
    sshUint32(1),
    sshString(publicKeyBlob),
    sshString(Buffer.concat([body, padding])),
  ]);
  const lines = wire.toString("base64").match(/.{1,70}/g) ?? [];
  return [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    ...lines,
    "-----END OPENSSH PRIVATE KEY-----",
    "",
  ].join("\n");
}

/**
 * Signs arbitrary data with Ed25519 and returns the OpenSSH signature blob
 * (`string algorithm || string signature`), base64-encoded by callers when
 * needed. Used both for certificates and SSH `userauth` payloads.
 */
export function sshEd25519Signature(
  data: Buffer,
  privateKeyPem: string,
): Buffer {
  const signature = sign(null, data, createPrivateKey(privateKeyPem));
  return Buffer.concat([sshString(SSH_ED25519_KEY_TYPE), sshString(signature)]);
}

export interface SshUserCertificateOptions {
  caPrivateKeyPem: string;
  /** The CA's own OpenSSH public-key line. */
  caPublicKey: string;
  /** The user's OpenSSH public-key line. */
  publicKey: string;
  principals: readonly string[];
  keyId: string;
  validAfter: number;
  validBefore: number;
  serial?: bigint;
  /** OpenSSH critical options, e.g. `no-port-forwarding`. */
  criticalOptions?: Readonly<Record<string, string>>;
  /** OpenSSH extensions, e.g. `permit-pty`. */
  extensions?: Readonly<Record<string, string>>;
  nonce?: Buffer;
}

export interface SignedSshUserCertificate {
  /** Single-line `ssh-ed25519-cert-v01@openssh.com <base64>` certificate. */
  certificate: string;
  validAfter: number;
  validBefore: number;
  keyId: string;
  principals: string[];
  caFingerprintSha256: string;
}

/**
 * Builds and signs an OpenSSH v1 user certificate. TTL is capped at 300
 * seconds here so no caller can mint a long-lived credential by mistake.
 */
export function signSshUserCertificate(
  options: SshUserCertificateOptions,
): SignedSshUserCertificate {
  const ttl = options.validBefore - options.validAfter;
  if (
    !Number.isInteger(ttl) ||
    ttl <= 0 ||
    ttl > SSH_USER_CERT_MAX_TTL_SECONDS
  ) {
    throw new Error(
      `SSH user certificate TTL must be within (0, ${SSH_USER_CERT_MAX_TTL_SECONDS}] seconds`,
    );
  }
  if (options.principals.length === 0 || options.principals.length > 1) {
    throw new Error("SSH user certificates must have exactly one principal");
  }
  if (options.keyId.length === 0 || options.keyId.length > 256) {
    throw new Error("SSH certificate key id must be 1-256 characters");
  }

  const userBlob = parseSshEd25519PublicKey(options.publicKey);
  const caBlob = parseSshEd25519PublicKey(options.caPublicKey);
  // An Ed25519 certificate carries the raw 32-byte key directly, unlike the
  // full key blob used for the CA signature key later in the body.
  const userRawKey = userBlob.subarray(
    userBlob.length - ED25519_PUBLIC_KEY_BYTES,
  );
  const nonce = options.nonce ?? randomBytes(32);
  if (nonce.length !== 32) {
    throw new Error("SSH certificate nonce must be 32 bytes");
  }

  const unsigned = Buffer.concat([
    sshString(SSH_ED25519_CERT_TYPE),
    sshString(nonce),
    sshString(userRawKey),
    sshUint64(options.serial ?? SSH_CERT_SERIAL_DEFAULT),
    sshUint32(SSH_CERT_TYPE_USER),
    sshString(options.keyId),
    // OpenSSH encodes `valid principals` as one string containing the
    // concatenated principal strings (no count prefix).
    sshString(
      Buffer.concat(
        options.principals.map((principal) => sshString(principal)),
      ),
    ),
    sshUint64(BigInt(options.validAfter)),
    sshUint64(BigInt(options.validBefore)),
    sshString(sshCriticalOptionMap(options.criticalOptions)),
    sshString(sshOptionMap(options.extensions)),
    sshString(""),
    sshString(caBlob),
  ]);
  const signature = sshEd25519Signature(unsigned, options.caPrivateKeyPem);
  const certificateBlob = Buffer.concat([unsigned, sshString(signature)]);

  return {
    certificate: `${SSH_ED25519_CERT_TYPE} ${certificateBlob.toString("base64")}`,
    validAfter: options.validAfter,
    validBefore: options.validBefore,
    keyId: options.keyId,
    principals: [...options.principals],
    caFingerprintSha256: sshFingerprintSha256(caBlob),
  };
}

/**
 * Verifies the first string of the SSH `userauth` signed data is the session
 * identifier the gateway reported. This binds a remote signature to one SSH
 * transport and prevents replaying a signature under another session id.
 */
export function assertSshUserAuthPayload(
  sessionIdentifier: Buffer,
  signedData: Buffer,
): void {
  if (sessionIdentifier.length === 0 || sessionIdentifier.length > 64) {
    throw new Error("Invalid SSH session identifier");
  }
  if (signedData.length < 4 + sessionIdentifier.length) {
    throw new Error("SSH userauth payload is too short");
  }
  const declaredLength = signedData.readUInt32BE(0);
  if (declaredLength !== sessionIdentifier.length) {
    throw new Error("SSH userauth payload is not bound to the session");
  }
  const declared = signedData.subarray(4, 4 + declaredLength);
  if (!declared.equals(sessionIdentifier)) {
    throw new Error("SSH userauth payload is not bound to the session");
  }
}
