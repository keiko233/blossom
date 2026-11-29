import {
  type GatewaySessionTicketClaims,
  gatewaySessionTicketClaimsSchema,
  type GatewayTicketTarget,
  type LocalBridgeTargetTicketClaims,
  localBridgeTargetTicketClaimsSchema,
  SSH_CHANNEL_KINDS,
  SSH_LOCAL_BRIDGE_TICKET_AUDIENCE,
  SSH_TICKET_MAX_TTL_SECONDS,
  type SshChannelKind,
} from "@blossom/contracts/ssh";
import {
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  randomUUID,
  sign,
  timingSafeEqual,
  verify,
  type KeyObject,
} from "node:crypto";
import type { z } from "zod";

import { sshCredentialMasterKey } from "@/lib/ssh-crypto";
import {
  sshFingerprintSha256,
  sshEd25519PublicKeyBlob,
} from "@/lib/ssh-keygen";

/**
 * Compact EdDSA JWS tickets (`base64url(header).base64url(claims).signature`)
 * in exactly the format `crates/blossom-ssh-gateway` and
 * `crates/blossom-local-bridge` verify: header `alg: "EdDSA"` without `crit`,
 * an Ed25519 signature over `header.payload`, and camelCase claims.
 *
 * Gateway tickets are sent by the browser in the first WebSocket control
 * frame, never in a URL. The gateway remembers each `jti` until `exp`, which
 * makes it single-use. Local-bridge tickets are verified against the control
 * plane public key pinned at launch.
 *
 * A gateway's later control-plane calls (`/api/gateway/v1/*`) carry only the
 * ticket's `jti`, `serverId` and `authSessionId`. The `jti` is therefore
 * self-authenticating: it embeds the channel and expiry plus an HMAC over the
 * gateway, server, admin session and admin user, so the control plane can
 * prove it minted that ticket without keeping mutable ticket state.
 *
 * Both keys are derived deterministically from `SSH_CREDENTIAL_MASTER_KEY`; no
 * extra secret exists to leak or rotate separately. Operators pin
 * `sshTicketSigningPublicKey().rawPublicKey` as the gateway's
 * `--ticket-public-key` and the local bridge's pinned key.
 */

const TICKET_HEADER = { alg: "EdDSA", typ: "JWT" } as const;
const MAX_CLOCK_SKEW_SECONDS = 5;
const GATEWAY_JTI_VERSION = "g1";
const GATEWAY_JTI_KEY_LABEL = "blossom-ssh-gateway-jti-v1";

// PKCS#8 prefix for an Ed25519 private key carrying a 32-byte seed.
const ED25519_PKCS8_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);

export interface SshTicketSigner {
  privateKey: KeyObject;
  publicKey: KeyObject;
  /** HMAC key that makes gateway `jti` values self-authenticating. */
  jtiKey: Buffer;
}

function toBase64Url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

function fromBase64Url(value: string): Buffer {
  return Buffer.from(value, "base64url");
}

/** Derives a stable Ed25519 signer from the 32-byte SSH master key. */
export function deriveSshTicketSigner(masterKey: Buffer): SshTicketSigner {
  if (masterKey.length !== 32) {
    throw new Error("SSH ticket signing requires a 32-byte master key");
  }
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, masterKey]),
    format: "der",
    type: "pkcs8",
  });
  return {
    privateKey,
    publicKey: createPublicKey(privateKey),
    jtiKey: createHmac("sha256", masterKey)
      .update(GATEWAY_JTI_KEY_LABEL)
      .digest(),
  };
}

export function getSshTicketSigner(): SshTicketSigner {
  return deriveSshTicketSigner(sshCredentialMasterKey().key);
}

export function sshTicketSigningPublicKey(
  signer: SshTicketSigner = getSshTicketSigner(),
): { publicKey: string; rawPublicKey: string; fingerprintSha256: string } {
  const jwk = signer.publicKey.export({ format: "jwk" }) as {
    kty?: string;
    crv?: string;
    x?: string;
  };
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.x) {
    throw new Error("SSH ticket signer is not Ed25519");
  }
  const raw = Buffer.from(jwk.x, "base64url");
  const blob = sshEd25519PublicKeyBlob(raw);
  return {
    publicKey: `ssh-ed25519 ${blob.toString("base64")}`,
    // The 32-byte key in base64url, as `--ticket-public-key` expects it.
    rawPublicKey: raw.toString("base64url"),
    fingerprintSha256: sshFingerprintSha256(blob),
  };
}

function signTicket(
  claims: GatewaySessionTicketClaims | LocalBridgeTargetTicketClaims,
  signer: SshTicketSigner,
): string {
  const header = toBase64Url(JSON.stringify(TICKET_HEADER));
  const payload = toBase64Url(JSON.stringify(claims));
  const signature = sign(
    null,
    Buffer.from(`${header}.${payload}`),
    signer.privateKey,
  );
  return `${header}.${payload}.${toBase64Url(signature)}`;
}

export interface MintTicketOptions {
  now?: Date;
  ttlSeconds?: number;
  jti?: string;
  signer?: SshTicketSigner;
}

function ticketTimes(options: MintTicketOptions): { iat: number; exp: number } {
  const nowSeconds = Math.floor((options.now ?? new Date()).getTime() / 1000);
  const ttl = options.ttlSeconds ?? SSH_TICKET_MAX_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl <= 0 || ttl > SSH_TICKET_MAX_TTL_SECONDS) {
    throw new Error(
      `SSH ticket TTL must be within (0, ${SSH_TICKET_MAX_TTL_SECONDS}] seconds`,
    );
  }
  return { iat: nowSeconds, exp: nowSeconds + ttl };
}

// --- Self-authenticating gateway ticket ids ---

/** What a gateway `jti` is bound to. */
export interface GatewayTicketBinding {
  gatewayId: string;
  serverId: string;
  authSessionId: string;
  adminUserId: string;
}

/** What a verified gateway `jti` reveals. */
export interface VerifiedGatewayTicketId {
  channelKind: SshChannelKind;
  exp: number;
}

function gatewayJtiMac(
  key: Buffer,
  binding: GatewayTicketBinding,
  channelKind: SshChannelKind,
  exp: number,
  nonce: string,
): Buffer {
  return createHmac("sha256", key)
    .update(
      JSON.stringify([
        GATEWAY_JTI_VERSION,
        binding.gatewayId,
        binding.serverId,
        binding.authSessionId,
        binding.adminUserId,
        channelKind,
        exp,
        nonce,
      ]),
    )
    .digest();
}

/**
 * Mints `g1.<channel>.<exp>.<nonce>.<mac>` (85 URL-safe bytes, inside the
 * gateway's 8..=128 `jti` bound).
 */
export function mintGatewayTicketId(
  binding: GatewayTicketBinding,
  channelKind: SshChannelKind,
  exp: number,
  key: Buffer,
  nonce: string = randomBytes(16).toString("base64url"),
): string {
  const mac = gatewayJtiMac(key, binding, channelKind, exp, nonce);
  return [
    GATEWAY_JTI_VERSION,
    channelKind,
    String(exp),
    nonce,
    mac.toString("base64url"),
  ].join(".");
}

/**
 * Proves the control plane minted `jti` for exactly this binding. Returns the
 * embedded channel and expiry, or null for any forgery or mismatch.
 */
export function verifyGatewayTicketId(
  jti: string,
  binding: GatewayTicketBinding,
  key: Buffer,
): VerifiedGatewayTicketId | null {
  const parts = jti.split(".");
  if (parts.length !== 5) return null;
  const [version, channel, expText, nonce, macText] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];
  if (version !== GATEWAY_JTI_VERSION) return null;
  if (!(SSH_CHANNEL_KINDS as readonly string[]).includes(channel)) return null;
  if (!/^[0-9]{1,12}$/.test(expText) || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) {
    return null;
  }
  const channelKind = channel as SshChannelKind;
  const exp = Number(expText);
  const expected = gatewayJtiMac(key, binding, channelKind, exp, nonce);
  const actual = fromBase64Url(macText);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return null;
  }
  return { channelKind, exp };
}

// --- Gateway session tickets ---

export interface GatewayTicketInput {
  gatewayId: string;
  serverId: string;
  channelKind: SshChannelKind;
  adminUserId: string;
  authSessionId: string;
  target: GatewayTicketTarget;
  /** Required for `exec`, forbidden otherwise. */
  command?: string;
}

/**
 * Mints a gateway ticket. `options.jti` overrides the bound id only in tests;
 * production ids are always self-authenticating.
 */
export function mintGatewaySessionTicket(
  input: GatewayTicketInput,
  options: MintTicketOptions = {},
): { ticket: string; claims: GatewaySessionTicketClaims } {
  const signer = options.signer ?? getSshTicketSigner();
  const times = ticketTimes(options);
  const jti =
    options.jti ??
    mintGatewayTicketId(input, input.channelKind, times.exp, signer.jtiKey);
  const claims = gatewaySessionTicketClaimsSchema.parse({
    iss: "blossom",
    aud: input.gatewayId,
    jti,
    ...times,
    serverId: input.serverId,
    channelKind: input.channelKind,
    adminUserId: input.adminUserId,
    authSessionId: input.authSessionId,
    target: input.target,
    ...(input.command === undefined ? {} : { command: input.command }),
  });
  return { ticket: signTicket(claims, signer), claims };
}

export interface LocalBridgeTicketInput {
  serverId: string;
  targetIp: string;
  targetPort: number;
}

export function mintLocalBridgeTargetTicket(
  input: LocalBridgeTicketInput,
  options: MintTicketOptions = {},
): { ticket: string; claims: LocalBridgeTargetTicketClaims } {
  const claims = localBridgeTargetTicketClaimsSchema.parse({
    iss: "blossom",
    aud: SSH_LOCAL_BRIDGE_TICKET_AUDIENCE,
    jti: options.jti ?? randomUUID(),
    ...ticketTimes(options),
    serverId: input.serverId,
    targetIp: input.targetIp,
    targetPort: input.targetPort,
  });
  return {
    ticket: signTicket(claims, options.signer ?? getSshTicketSigner()),
    claims,
  };
}

export interface VerifyTicketOptions {
  now?: Date;
  signer?: SshTicketSigner;
  /** When set, the ticket audience must match exactly. */
  audience?: string;
  /** Server id the caller is acting on; mismatches are rejected. */
  serverId?: string;
}

/**
 * Verifies signature, shape, time window and optional audience/server
 * bindings, mirroring the Rust verifiers. Single-use `jti` tracking is the
 * verifier's responsibility (in memory at the gateway/local bridge), because
 * the control plane intentionally keeps no mutable ticket state that a
 * serverless instance could diverge on.
 */
export function verifySshTicket<T extends z.ZodType>(
  token: string,
  schema: T,
  options: VerifyTicketOptions = {},
): z.infer<T> {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("Invalid SSH ticket");
  }
  const [headerPart, payloadPart, signaturePart] = parts;
  let header: unknown;
  let payload: unknown;
  try {
    header = JSON.parse(fromBase64Url(headerPart!).toString("utf8"));
    payload = JSON.parse(fromBase64Url(payloadPart!).toString("utf8"));
  } catch {
    throw new Error("Invalid SSH ticket");
  }
  if (
    typeof header !== "object" ||
    header === null ||
    (header as { alg?: unknown }).alg !== TICKET_HEADER.alg ||
    "crit" in header
  ) {
    throw new Error("Invalid SSH ticket header");
  }

  const signatureValid = verify(
    null,
    Buffer.from(`${headerPart}.${payloadPart}`),
    (options.signer ?? getSshTicketSigner()).publicKey,
    fromBase64Url(signaturePart!),
  );
  if (!signatureValid) {
    throw new Error("Invalid SSH ticket signature");
  }

  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new Error("Invalid SSH ticket claims");
  }
  const claims = parsed.data as {
    iat: number;
    exp: number;
    aud: string;
    serverId?: string;
  };
  const nowSeconds = Math.floor((options.now ?? new Date()).getTime() / 1000);
  if (claims.exp <= nowSeconds) {
    throw new Error("SSH ticket expired");
  }
  if (claims.iat > nowSeconds + MAX_CLOCK_SKEW_SECONDS) {
    throw new Error("SSH ticket is not valid yet");
  }
  if (options.audience !== undefined && claims.aud !== options.audience) {
    throw new Error("SSH ticket audience mismatch");
  }
  if (options.serverId !== undefined && claims.serverId !== options.serverId) {
    throw new Error("SSH ticket server mismatch");
  }
  return parsed.data as z.infer<T>;
}
