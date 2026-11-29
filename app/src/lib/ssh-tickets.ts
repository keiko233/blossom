import {
  type GatewaySessionTicketClaims,
  gatewaySessionTicketClaimsSchema,
  type LocalBridgeTargetTicketClaims,
  localBridgeTargetTicketClaimsSchema,
  SSH_TICKET_MAX_TTL_SECONDS,
  type SshChannelKind,
} from "@blossom/contracts/ssh";
import {
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign,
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
 * Compact Ed25519 tickets (`base64url(header).base64url(claims).signature`).
 *
 * Gateway tickets are sent by the browser in the first WebSocket control
 * frame, never in a URL. The gateway remembers each `jti` until `exp`, which
 * makes it single-use. Local-bridge tickets are verified against the control
 * plane public key pinned at launch.
 *
 * The signing key is derived deterministically from
 * `SSH_CREDENTIAL_MASTER_KEY`; no extra secret exists to leak or rotate
 * separately. Operators pin `sshTicketSigningPublicKey()` at the gateway and
 * local bridge.
 */

const TICKET_HEADER = { alg: "Ed25519", typ: "blossom-ssh-ticket" } as const;
const TICKET_AUDIENCE_LOCAL_BRIDGE = "local-bridge";
const MAX_CLOCK_SKEW_SECONDS = 5;

// PKCS#8 prefix for an Ed25519 private key carrying a 32-byte seed.
const ED25519_PKCS8_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);

export interface SshTicketSigner {
  privateKey: KeyObject;
  publicKey: KeyObject;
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
  return { privateKey, publicKey: createPublicKey(privateKey) };
}

export function getSshTicketSigner(): SshTicketSigner {
  return deriveSshTicketSigner(sshCredentialMasterKey().key);
}

export function sshTicketSigningPublicKey(
  signer: SshTicketSigner = getSshTicketSigner(),
): { publicKey: string; fingerprintSha256: string } {
  const jwk = signer.publicKey.export({ format: "jwk" }) as {
    kty?: string;
    crv?: string;
    x?: string;
  };
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.x) {
    throw new Error("SSH ticket signer is not Ed25519");
  }
  const blob = sshEd25519PublicKeyBlob(Buffer.from(jwk.x, "base64url"));
  return {
    publicKey: `ssh-ed25519 ${blob.toString("base64")}`,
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

export interface GatewayTicketInput {
  gatewayId: string;
  serverId: string;
  channel: SshChannelKind;
  adminUserId: string;
  authSessionId: string;
}

export function mintGatewaySessionTicket(
  input: GatewayTicketInput,
  options: MintTicketOptions = {},
): { ticket: string; claims: GatewaySessionTicketClaims } {
  const claims = gatewaySessionTicketClaimsSchema.parse({
    iss: "blossom",
    aud: input.gatewayId,
    jti: options.jti ?? randomUUID(),
    ...ticketTimes(options),
    serverId: input.serverId,
    channel: input.channel,
    adminUserId: input.adminUserId,
    authSessionId: input.authSessionId,
  });
  return {
    ticket: signTicket(claims, options.signer ?? getSshTicketSigner()),
    claims,
  };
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
    aud: TICKET_AUDIENCE_LOCAL_BRIDGE,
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
  /**
   * Authority rechecks prove the gateway still holds a ticket that was valid
   * when the session started. Signing calls never set this; only the 30s
   * recheck does, because tickets intentionally expire after 60s.
   */
  allowExpired?: boolean;
}

/**
 * Verifies signature, shape, time window and optional audience/server bindings.
 * Single-use `jti` tracking is the verifier's responsibility (in memory at the
 * gateway/local bridge), because the control plane intentionally keeps no
 * mutable ticket state that a serverless instance could diverge on.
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
    (header as { typ?: unknown }).typ !== TICKET_HEADER.typ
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
  if (!options.allowExpired && claims.exp <= nowSeconds) {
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
