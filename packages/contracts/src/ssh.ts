import { z } from "zod";

/**
 * Browser-safe contracts for SSH and terminal integration
 * (`docs/spec/2026-11-29-ssh-terminal-integration/`).
 *
 * Three principals meet here: the admin console (server functions), the
 * `Gateway` (`server-agent gateway`, its own credential table and single-use
 * tickets) and the admin workstation `local-bridge`. Nothing in this module may
 * carry private key material: DTOs are strict objects that reject ciphertext
 * and audit snapshot fields, and signing contracts move public keys,
 * signatures and certificates only.
 */

// --- Enumerations ---

export const SSH_CONNECTION_MODES = [
  "browser_direct",
  "direct",
  "jump_agent",
  "jump_ssh",
] as const;
export type SshConnectionMode = (typeof SSH_CONNECTION_MODES)[number];

/** Modes that dial the target through another registered server. */
export const SSH_JUMP_CONNECTION_MODES = [
  "jump_agent",
  "jump_ssh",
] as const satisfies readonly SshConnectionMode[];

export function isSshJumpConnectionMode(mode: SshConnectionMode): boolean {
  return (SSH_JUMP_CONNECTION_MODES as readonly string[]).includes(mode);
}

export const SSH_PRIVILEGE_PROFILES = ["read_only", "full_sudo"] as const;
export type SshPrivilegeProfile = (typeof SSH_PRIVILEGE_PROFILES)[number];

export const SSH_AUTH_STRATEGIES = ["ca", "static_key"] as const;
export type SshAuthStrategy = (typeof SSH_AUTH_STRATEGIES)[number];

export const SSH_KEY_SCOPES = ["per_server", "shared"] as const;
export type SshKeyScope = (typeof SSH_KEY_SCOPES)[number];

/** Blossom generates and signs with Ed25519 only. */
export const SSH_KEY_ALGORITHMS = ["ssh-ed25519"] as const;
export type SshKeyAlgorithm = (typeof SSH_KEY_ALGORITHMS)[number];

/** Host key algorithms that may be pinned (every algorithm a host offers). */
export const SSH_HOST_KEY_ALGORITHMS = [
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "ssh-rsa",
] as const;
export type SshHostKeyAlgorithm = (typeof SSH_HOST_KEY_ALGORITHMS)[number];

export const SSH_CA_KEY_STATUSES = ["active", "previous", "revoked"] as const;
export type SshCaKeyStatus = (typeof SSH_CA_KEY_STATUSES)[number];

export const SSH_PROFILE_STATUSES = [
  "ready",
  "error",
  "host_key_mismatch",
] as const;
export type SshProfileStatus = (typeof SSH_PROFILE_STATUSES)[number];

export const SSH_JOB_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "rolled_back",
] as const;
export type SshJobStatus = (typeof SSH_JOB_STATUSES)[number];

/** Channel a gateway session ticket authorizes. */
export const SSH_CHANNEL_KINDS = ["pty", "sftp", "exec"] as const;
export type SshChannelKind = (typeof SSH_CHANNEL_KINDS)[number];

/**
 * Normalized connection failures. Raw remote banners and library messages are
 * never echoed to the browser or stored; only these codes are.
 */
export const SSH_ERROR_CODES = [
  "target_blocked",
  "dns_failed",
  "connect_refused",
  "connect_timeout",
  "banner_invalid",
  "host_key_mismatch",
  "auth_failed",
  "authorization_revoked",
  "unsupported",
  "internal",
] as const;
export type SshErrorCode = (typeof SSH_ERROR_CODES)[number];

// --- Limits and identity helpers ---

export const SSH_DEFAULT_PORT = 22;
export const SSH_DEFAULT_USERNAME = "root";
/** Upper bound for control-plane-issued user certificates. */
export const SSH_USER_CERT_MAX_TTL_SECONDS = 300;
/** Upper bound for gateway session and local-bridge target tickets. */
export const SSH_TICKET_MAX_TTL_SECONDS = 60;

/**
 * Control-plane endpoints `crates/blossom-ssh-gateway` calls, relative to its
 * configured `/api` base (`gateway/v1/<name>`). The gateway authenticates with
 * its own bearer token and names the session ticket by `jti`; the ticket
 * itself never travels on these calls or in a browser URL.
 */
export const SSH_GATEWAY_API_PATHS = {
  authority: "/api/gateway/v1/authority",
  certificate: "/api/gateway/v1/certificate",
  sign: "/api/gateway/v1/sign",
} as const;

/** Audience the `local-bridge` requires (`crates/blossom-local-bridge`). */
export const SSH_LOCAL_BRIDGE_TICKET_AUDIENCE = "blossom-local-bridge";

/** Certificate principal mapped to `blossom-ops` by the bootstrap script. */
export function sshPrincipalForServer(serverId: string): string {
  return `blossom:${serverId}`;
}

/** Certificate KeyID, logged by the target sshd for per-admin accountability. */
export function sshCertificateKeyId(userId: string, sessionId: string): string {
  return `admin:${userId}:${sessionId}`;
}

// --- Shared field schemas ---

const idSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/, "identifiers must be URL-safe");
const portSchema = z.number().int().min(1).max(65535);
const unixSecondsSchema = z.number().int().nonnegative();
/** Standard base64 with padding, bounded so a payload cannot balloon. */
const base64Schema = (maxLength: number) =>
  z
    .string()
    .min(1)
    .max(maxLength)
    .regex(
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
      "must be standard base64",
    );

/** OpenSSH `SHA256:<unpadded base64 of 32 bytes>` fingerprint. */
export const sshFingerprintSha256Schema = z
  .string()
  .regex(
    /^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/,
    "fingerprint must be an OpenSSH SHA256 fingerprint",
  );

/** One-line OpenSSH public key (`<algorithm> <base64> [comment]`). */
export const sshPublicKeySchema = z
  .string()
  .max(16_384)
  .regex(
    /^(?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) [A-Za-z0-9+/]+={0,2}(?: [^\r\n]*)?$/,
    "public key must be a single OpenSSH public key line",
  );

const sshHostSchema = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[^\s/@]+$/, "host must not contain whitespace, '/' or '@'");
const sshUsernameSchema = z
  .string()
  .min(1)
  .max(32)
  .regex(
    /^[a-z_][a-z0-9_-]*\$?$/,
    "username must be a portable POSIX user name",
  );

// --- Host keys ---

export const PINNED_HOST_KEY_SOURCES = [
  "bootstrap_upload",
  "agent_report",
  "manual_fingerprint",
  "tofu",
] as const;
export type PinnedHostKeySource = (typeof PINNED_HOST_KEY_SOURCES)[number];

/**
 * An out-of-band pinned host key. `publicKey` is absent only for a manually
 * pasted fingerprint; engines still restrict negotiation to pinned algorithms
 * and compare the fingerprint of the key the host presents.
 */
export const pinnedHostKeySchema = z
  .object({
    algorithm: z.enum(SSH_HOST_KEY_ALGORITHMS),
    publicKey: base64Schema(4096).optional(),
    fingerprintSha256: sshFingerprintSha256Schema,
    source: z.enum(PINNED_HOST_KEY_SOURCES),
    pinnedAt: z.iso.datetime(),
  })
  .strict();
export type PinnedHostKey = z.infer<typeof pinnedHostKeySchema>;

export const pinnedHostKeysSchema = z.array(pinnedHostKeySchema).max(16);

// --- Admin DTOs (never carry ciphertext, kid or audit snapshots) ---

export const sshKeyDtoSchema = z
  .object({
    id: idSchema,
    name: z.string().min(1).max(128),
    scope: z.enum(SSH_KEY_SCOPES),
    algorithm: z.enum(SSH_KEY_ALGORITHMS),
    publicKey: sshPublicKeySchema,
    fingerprintSha256: sshFingerprintSha256Schema,
    keyVersion: z.number().int().min(1),
    createdAt: z.date(),
    updatedAt: z.date(),
    rotatedAt: z.date().nullable(),
  })
  .strict();
export type SshKeyDTO = z.infer<typeof sshKeyDtoSchema>;

/**
 * Admin view of a server's SSH profile. `securityAuditSnapshot` is served by
 * its own query, and key ciphertext never leaves the database layer.
 */
export const serverSshProfileDtoSchema = z
  .object({
    serverId: idSchema,
    sshEnabled: z.boolean(),
    host: sshHostSchema,
    port: portSchema,
    username: sshUsernameSchema,
    authStrategy: z.enum(SSH_AUTH_STRATEGIES),
    sshKeyId: idSchema.nullable(),
    privilegeProfile: z.enum(SSH_PRIVILEGE_PROFILES),
    connectionMode: z.enum(SSH_CONNECTION_MODES),
    jumpServerId: idSchema.nullable(),
    pinnedHostKeys: pinnedHostKeysSchema,
    status: z.enum(SSH_PROFILE_STATUSES),
    detectedOs: z.string().max(128).nullable(),
    detectedArch: z.string().max(32).nullable(),
    detectedFirewall: z.string().max(32).nullable(),
    lastConnectedAt: z.date().nullable(),
    lastErrorCode: z.enum(SSH_ERROR_CODES).nullable(),
    lastErrorMessage: z.string().max(512).nullable(),
    createdAt: z.date(),
    updatedAt: z.date(),
  })
  .strict()
  .superRefine((value, context) => {
    if (isSshJumpConnectionMode(value.connectionMode) && !value.jumpServerId) {
      context.addIssue({
        code: "custom",
        message: "jump connection modes require a jump server",
        path: ["jumpServerId"],
      });
    }
    if (value.jumpServerId === value.serverId) {
      context.addIssue({
        code: "custom",
        message: "a server cannot be its own jump host",
        path: ["jumpServerId"],
      });
    }
    if (value.authStrategy === "static_key" && !value.sshKeyId) {
      context.addIssue({
        code: "custom",
        message: "static key authentication requires an SSH key",
        path: ["sshKeyId"],
      });
    }
  });
export type ServerSshProfileDTO = z.infer<typeof serverSshProfileDtoSchema>;

// --- Signed tickets ---

function refineTicketLifetime(
  value: { iat: number; exp: number },
  context: z.RefinementCtx,
): void {
  const ttl = value.exp - value.iat;
  if (!(ttl > 0 && ttl <= SSH_TICKET_MAX_TTL_SECONDS)) {
    context.addIssue({
      code: "custom",
      message: `ticket lifetime must be within (0, ${SSH_TICKET_MAX_TTL_SECONDS}] seconds`,
      path: ["exp"],
    });
  }
}

/** The gateway and local bridge accept `jti` values of 8 to 128 bytes. */
const ticketJtiSchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/, "ticket ids must be URL-safe");

/** One-line OpenSSH host key without a comment, as the gateway pins it. */
const pinnedHostKeyLineSchema = z
  .string()
  .max(8192)
  .regex(
    /^(?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) [A-Za-z0-9+/]+={0,2}$/,
    "pinned host keys must be `<algorithm> <base64>` lines",
  );

/**
 * How the gateway authenticates to the target, matching the internally
 * tagged `TargetAuth` enum of `crates/blossom-ssh-gateway` (`strategy`).
 */
export const gatewayTicketTargetAuthSchema = z.discriminatedUnion("strategy", [
  z.object({ strategy: z.literal("ca") }).strict(),
  z
    .object({
      strategy: z.literal("static_key"),
      publicKey: sshPublicKeySchema,
    })
    .strict(),
]);

/** The SSH endpoint a gateway ticket authorizes (`SessionTarget`). */
export const gatewayTicketTargetSchema = z
  .object({
    host: sshHostSchema,
    port: portSchema,
    username: sshUsernameSchema,
    pinnedHostKeys: z.array(pinnedHostKeyLineSchema).min(1).max(16),
    auth: gatewayTicketTargetAuthSchema,
  })
  .strict();
export type GatewayTicketTarget = z.infer<typeof gatewayTicketTargetSchema>;

/**
 * Claims of a single-use browser-to-gateway ticket: a compact EdDSA JWS signed
 * by the control plane and verified by `crates/blossom-ssh-gateway`
 * (`SessionTicket`). The browser sends it in the first WebSocket control
 * frame, never in a URL; the gateway remembers `jti` until `exp`. An `exec`
 * ticket names the one command it authorizes; other channels carry none.
 */
export const gatewaySessionTicketClaimsSchema = z
  .object({
    iss: z.literal("blossom"),
    aud: idSchema,
    jti: ticketJtiSchema,
    iat: unixSecondsSchema,
    exp: unixSecondsSchema,
    serverId: idSchema,
    channelKind: z.enum(SSH_CHANNEL_KINDS),
    adminUserId: idSchema,
    authSessionId: idSchema,
    target: gatewayTicketTargetSchema,
    command: z.string().min(1).max(8192).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    refineTicketLifetime(value, context);
    if ((value.channelKind === "exec") !== (value.command !== undefined)) {
      context.addIssue({
        code: "custom",
        message: "exec tickets must name a command; other channels must not",
        path: ["command"],
      });
    }
  });
export type GatewaySessionTicketClaims = z.infer<
  typeof gatewaySessionTicketClaimsSchema
>;

/**
 * Claims the `local-bridge` requires before it dials a target. It verifies
 * them against the control-plane public key pinned at launch.
 */
export const localBridgeTargetTicketClaimsSchema = z
  .object({
    iss: z.literal("blossom"),
    aud: z.literal(SSH_LOCAL_BRIDGE_TICKET_AUDIENCE),
    jti: ticketJtiSchema,
    iat: unixSecondsSchema,
    exp: unixSecondsSchema,
    serverId: idSchema,
    targetIp: z.union([z.ipv4(), z.ipv6()]),
    targetPort: portSchema,
  })
  .strict()
  .superRefine(refineTicketLifetime);
export type LocalBridgeTargetTicketClaims = z.infer<
  typeof localBridgeTargetTicketClaimsSchema
>;

// --- Gateway -> control plane (`/api/gateway/v1/*`) ---

/**
 * Every gateway call names its session (`SessionRef` in
 * `crates/blossom-ssh-gateway/src/control_plane.rs`). The control plane signs
 * or answers only when `jti` is a ticket id it minted for exactly this
 * gateway, server and live admin session.
 */
const gatewaySessionRefShape = {
  gatewayId: idSchema,
  jti: ticketJtiSchema,
  serverId: idSchema,
  authSessionId: idSchema,
};

/** `POST gateway/v1/authority`: the 30-second session revalidation. */
export const sshGatewayAuthorityRequestSchema = z
  .object({
    ...gatewaySessionRefShape,
    adminUserId: idSchema,
    channelKind: z.enum(SSH_CHANNEL_KINDS),
  })
  .strict();
export type SshGatewayAuthorityRequest = z.infer<
  typeof sshGatewayAuthorityRequestSchema
>;

export const sshGatewayAuthorityResponseSchema = z
  .object({
    authorized: z.boolean(),
    reason: z.literal("authorization_revoked").optional(),
  })
  .strict();
export type SshGatewayAuthorityResponse = z.infer<
  typeof sshGatewayAuthorityResponseSchema
>;

/**
 * `POST gateway/v1/certificate`: a short-lived user certificate for the
 * gateway's ephemeral public key. Principals, KeyID, extensions and
 * `source-address` are decided by the control plane, never by the caller.
 */
export const sshGatewayCertificateRequestSchema = z
  .object({
    ...gatewaySessionRefShape,
    publicKey: sshPublicKeySchema,
  })
  .strict();
export type SshGatewayCertificateRequest = z.infer<
  typeof sshGatewayCertificateRequestSchema
>;

export const sshGatewayCertificateResponseSchema = z
  .object({
    certificate: z
      .string()
      .max(16_384)
      .regex(
        /^ssh-ed25519-cert-v01@openssh\.com [A-Za-z0-9+/]+={0,2}$/,
        "certificate must be an OpenSSH Ed25519 user certificate",
      ),
    keyId: z.string().min(1).max(256),
    principals: z.array(z.string().min(1).max(256)).min(1).max(1),
    validAfter: unixSecondsSchema,
    validBefore: unixSecondsSchema,
    caFingerprintSha256: sshFingerprintSha256Schema,
  })
  .strict()
  .superRefine((value, context) => {
    const ttl = value.validBefore - value.validAfter;
    if (!(ttl > 0 && ttl <= SSH_USER_CERT_MAX_TTL_SECONDS)) {
      context.addIssue({
        code: "custom",
        message: `certificate validity must be within (0, ${SSH_USER_CERT_MAX_TTL_SECONDS}] seconds`,
        path: ["validBefore"],
      });
    }
  });
export type SshGatewayCertificateResponse = z.infer<
  typeof sshGatewayCertificateResponseSchema
>;

/**
 * `POST gateway/v1/sign`: remote signing for static-key hosts. `payload` is
 * the exact RFC 4252 §7 data (it begins with the SSH session id); the response
 * carries only the OpenSSH signature blob. Blossom keys are Ed25519, so
 * `hashAlg` is always null.
 */
export const sshGatewaySignRequestSchema = z
  .object({
    ...gatewaySessionRefShape,
    publicKey: sshPublicKeySchema,
    hashAlg: z.enum(["sha256", "sha512"]).nullable(),
    payload: base64Schema(8192),
  })
  .strict();
export type SshGatewaySignRequest = z.infer<typeof sshGatewaySignRequestSchema>;

export const sshGatewaySignResponseSchema = z
  .object({
    signature: base64Schema(512),
  })
  .strict();
export type SshGatewaySignResponse = z.infer<
  typeof sshGatewaySignResponseSchema
>;

// --- Engine primitives ---

/**
 * The runtime-agnostic SSH engine (`GatewaySshEngine`, `NodeSshEngine`).
 * Engines expose five primitives only: `openSession`, then `exec`, `openPty`,
 * `openSftp` and `directTcpip` on the session. Audits, firewall adapters and
 * installers are written on top of these in control-plane TypeScript.
 */
export interface SshEngine {
  /** Connects, verifies the host key against the pins and authenticates. */
  openSession(options: SshOpenSessionOptions): Promise<SshSession>;
}

export interface SshOpenSessionOptions {
  serverId: string;
  /** IP literal already checked by the anti-SSRF validator. */
  host: string;
  port: number;
  username: string;
  authStrategy: SshAuthStrategy;
  /** Required for `static_key`; signing still happens on the control plane. */
  sshKeyId?: string;
  /** Negotiation is restricted to these algorithms; a mismatch fails closed. */
  pinnedHostKeys: readonly PinnedHostKey[];
  /**
   * When true and `pinnedHostKeys` is empty, the engine accepts and reports the
   * server's presented host key (Trust On First Use). Never bypasses a pin once
   * any host key is stored.
   */
  allowTofu?: boolean;
  /** Called with the verified/captured host key blob during handshake. */
  onHostKeyPinned?: (key: PinnedHostKey) => void;
  connectTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface SshSession {
  exec(command: string, options?: SshExecOptions): Promise<SshExecResult>;
  /**
   * Optional streaming exec for long-running readers (the `/proc` sampler,
   * `journalctl -f`). Callers fall back to repeated `exec` when absent.
   */
  execStream?(command: string): Promise<SshExecStream>;
  openPty(cols: number, rows: number): Promise<SshPtyChannel>;
  /** The raw `sftp` subsystem channel, running as the login user. */
  openSftp(): Promise<SshChannel>;
  directTcpip(targetHost: string, targetPort: number): Promise<SshChannel>;
  close(): Promise<void>;
}

export interface SshExecOptions {
  /** Streamed to the remote command; secrets go here, never in argv. */
  stdin?: Uint8Array | string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SshExecResult {
  exitCode: number | null;
  exitSignal: string | null;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

export interface SshChannel {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
}

export interface SshExecStream extends SshChannel {
  exited: Promise<{ exitCode: number | null; exitSignal: string | null }>;
}

export interface SshPtyChannel extends SshChannel {
  resize(cols: number, rows: number): Promise<void>;
  exited: Promise<{ exitCode: number | null; exitSignal: string | null }>;
}
