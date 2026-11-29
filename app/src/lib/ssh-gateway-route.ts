import {
  type SshChannelKind,
  type SshGatewayAuthorityResponse,
  sshGatewayAuthorityRequestSchema,
  sshGatewayCertificateRequestSchema,
  type SshGatewaySignResponse,
  sshGatewaySignRequestSchema,
} from "@blossom/contracts/ssh";
import { eq } from "drizzle-orm";

import { type Database, db } from "@/db";
import { server } from "@/db/proxy-schema";
import { serverSshProfile, sshKey } from "@/db/ssh-schema";
import {
  type SignedSshCaCertificate,
  signSshCaCertificate,
  signSshUserAuthPayload,
} from "@/lib/ssh-ca";
import {
  authenticateSshGateway,
  loadSshGatewayAdminSession,
} from "@/lib/ssh-gateway-auth";
import { parseSshEd25519PublicKey } from "@/lib/ssh-keygen";
import {
  getSshTicketSigner,
  type SshTicketSigner,
  verifyGatewayTicketId,
} from "@/lib/ssh-tickets";

/**
 * Gateway -> control-plane HTTP surface, matching
 * `crates/blossom-ssh-gateway/src/control_plane.rs` exactly:
 *
 * - `POST /api/gateway/v1/authority`   -> `{ authorized }`
 * - `POST /api/gateway/v1/certificate` -> `{ certificate, ... }`
 * - `POST /api/gateway/v1/sign`        -> `{ signature }`
 *
 * Every call authenticates the gateway bearer token (its own principal, never
 * an agent token), then proves the body's `jti` is a ticket id this control
 * plane minted for exactly this gateway, server, admin session and admin
 * user (see `verifyGatewayTicketId`), then revalidates the live better-auth
 * session and the server's SSH switches. The gateway maps 401/403/409 to a
 * refusal and anything else to "unavailable"; errors carry normalized
 * reasons only, never ticket, key or session material.
 */

/**
 * How long after a ticket's `exp` the gateway may still request a
 * certificate or signature. The gateway verifies the ticket first and only
 * then dials SSH, so authentication happens shortly after `exp` at worst.
 */
export const GATEWAY_SIGNING_GRACE_SECONDS = 60;

export interface GatewayPrincipal {
  id: string;
  egressIp: string | null;
}

export interface GatewayServerProfile {
  serverEnabled: boolean;
  sshEnabled: boolean;
  username: string;
  authStrategy: "ca" | "static_key";
  sshKeyId: string | null;
  /** The static key's OpenSSH public key, when `authStrategy` is static. */
  staticPublicKey: string | null;
}

export interface GatewayRouteDependencies {
  authenticateGateway(request: Request): Promise<GatewayPrincipal | null>;
  loadAdminSession(
    authSessionId: string,
    now: Date,
  ): Promise<{ userId: string } | null>;
  loadServerProfile(serverId: string): Promise<GatewayServerProfile | null>;
  signCertificate(input: {
    serverId: string;
    adminUserId: string;
    authSessionId: string;
    publicKey: string;
    sourceAddress: string | null;
    permitPty: boolean;
    now: Date;
  }): Promise<SignedSshCaCertificate>;
  signUserAuth(input: {
    sshKeyId: string;
    sessionIdentifier: Buffer;
    signedData: Buffer;
  }): Promise<{ signature: string }>;
  ticketSigner(): SshTicketSigner;
  now(): Date;
}

async function loadGatewayServerProfile(
  serverId: string,
  database: Database,
): Promise<GatewayServerProfile | null> {
  const [row] = await database
    .select({
      serverEnabled: server.enabled,
      sshEnabled: serverSshProfile.sshEnabled,
      username: serverSshProfile.username,
      authStrategy: serverSshProfile.authStrategy,
      sshKeyId: serverSshProfile.sshKeyId,
      staticPublicKey: sshKey.publicKey,
    })
    .from(server)
    .innerJoin(serverSshProfile, eq(serverSshProfile.serverId, server.id))
    .leftJoin(sshKey, eq(sshKey.id, serverSshProfile.sshKeyId))
    .where(eq(server.id, serverId))
    .limit(1);
  return row ?? null;
}

export function createGatewayRouteDependencies(
  database: Database = db,
): GatewayRouteDependencies {
  return {
    authenticateGateway: (request) => authenticateSshGateway(request, database),
    loadAdminSession: (authSessionId, now) =>
      loadSshGatewayAdminSession(authSessionId, database, now),
    loadServerProfile: (serverId) =>
      loadGatewayServerProfile(serverId, database),
    signCertificate: (input) => signSshCaCertificate(input, database),
    signUserAuth: (input) => signSshUserAuthPayload({ ...input, database }),
    ticketSigner: getSshTicketSigner,
    now: () => new Date(),
  };
}

class GatewayRouteError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
  ) {
    super(reason);
  }
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

async function parseBody<T>(
  request: Request,
  schema: {
    safeParse(value: unknown): { success: true; data: T } | { success: false };
  },
): Promise<T> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new GatewayRouteError(400, "invalid_request");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new GatewayRouteError(400, "invalid_request");
  return parsed.data;
}

interface AuthorizedSession {
  gateway: GatewayPrincipal;
  adminUserId: string;
  channelKind: SshChannelKind;
  profile: GatewayServerProfile;
}

/**
 * Binds a session reference to a minted ticket and live authority. `signing`
 * calls also require the ticket to be within its signing window; the
 * 30-second authority recheck outlives the ticket on purpose.
 */
async function authorizeSession(
  gateway: GatewayPrincipal,
  ref: {
    gatewayId: string;
    jti: string;
    serverId: string;
    authSessionId: string;
    adminUserId?: string;
    channelKind?: SshChannelKind;
  },
  dependencies: GatewayRouteDependencies,
  mode: "authority" | "signing",
): Promise<AuthorizedSession> {
  if (ref.gatewayId !== gateway.id) {
    throw new GatewayRouteError(403, "gateway_mismatch");
  }
  const now = dependencies.now();
  const admin = await dependencies.loadAdminSession(ref.authSessionId, now);
  if (!admin) throw new GatewayRouteError(403, "authorization_revoked");
  if (ref.adminUserId !== undefined && ref.adminUserId !== admin.userId) {
    throw new GatewayRouteError(403, "authorization_revoked");
  }
  const ticket = verifyGatewayTicketId(
    ref.jti,
    {
      gatewayId: gateway.id,
      serverId: ref.serverId,
      authSessionId: ref.authSessionId,
      adminUserId: admin.userId,
    },
    dependencies.ticketSigner().jtiKey,
  );
  if (!ticket) throw new GatewayRouteError(401, "invalid_ticket");
  if (ref.channelKind !== undefined && ref.channelKind !== ticket.channelKind) {
    throw new GatewayRouteError(401, "invalid_ticket");
  }
  const nowSeconds = Math.floor(now.getTime() / 1000);
  if (
    mode === "signing" &&
    nowSeconds > ticket.exp + GATEWAY_SIGNING_GRACE_SECONDS
  ) {
    throw new GatewayRouteError(401, "ticket_expired");
  }
  const profile = await dependencies.loadServerProfile(ref.serverId);
  if (!profile || !profile.serverEnabled || !profile.sshEnabled) {
    throw new GatewayRouteError(403, "authorization_revoked");
  }
  return {
    gateway,
    adminUserId: admin.userId,
    channelKind: ticket.channelKind,
    profile,
  };
}

async function withGateway(
  request: Request,
  dependencies: GatewayRouteDependencies,
  handler: (gateway: GatewayPrincipal) => Promise<Response>,
): Promise<Response> {
  try {
    const gateway = await dependencies.authenticateGateway(request);
    if (!gateway) return json({ error: "unauthorized" }, 401);
    return await handler(gateway);
  } catch (error) {
    if (error instanceof GatewayRouteError) {
      return json({ error: error.reason }, error.status);
    }
    console.warn(
      "SSH gateway request failed",
      error instanceof Error ? error.name : "unknown",
    );
    return json({ error: "internal" }, 500);
  }
}

export async function handleGatewayAuthority(
  request: Request,
  dependencies: GatewayRouteDependencies = createGatewayRouteDependencies(),
): Promise<Response> {
  return withGateway(request, dependencies, async (gateway) => {
    const body = await parseBody(request, sshGatewayAuthorityRequestSchema);
    try {
      await authorizeSession(gateway, body, dependencies, "authority");
    } catch (error) {
      if (
        error instanceof GatewayRouteError &&
        error.reason === "authorization_revoked"
      ) {
        return json({
          authorized: false,
          reason: "authorization_revoked",
        } satisfies SshGatewayAuthorityResponse);
      }
      throw error;
    }
    return json({ authorized: true } satisfies SshGatewayAuthorityResponse);
  });
}

export async function handleGatewayCertificate(
  request: Request,
  dependencies: GatewayRouteDependencies = createGatewayRouteDependencies(),
): Promise<Response> {
  return withGateway(request, dependencies, async (gateway) => {
    const body = await parseBody(request, sshGatewayCertificateRequestSchema);
    const session = await authorizeSession(
      gateway,
      body,
      dependencies,
      "signing",
    );
    if (session.profile.authStrategy !== "ca") {
      throw new GatewayRouteError(409, "unsupported");
    }
    if (!body.publicKey.startsWith("ssh-ed25519 ")) {
      throw new GatewayRouteError(400, "invalid_request");
    }
    const signed = await dependencies.signCertificate({
      serverId: body.serverId,
      adminUserId: session.adminUserId,
      authSessionId: body.authSessionId,
      publicKey: body.publicKey,
      sourceAddress: gateway.egressIp,
      permitPty: session.channelKind === "pty",
      now: dependencies.now(),
    });
    return json(signed);
  });
}

export async function handleGatewaySign(
  request: Request,
  dependencies: GatewayRouteDependencies = createGatewayRouteDependencies(),
): Promise<Response> {
  return withGateway(request, dependencies, async (gateway) => {
    const body = await parseBody(request, sshGatewaySignRequestSchema);
    const session = await authorizeSession(
      gateway,
      body,
      dependencies,
      "signing",
    );
    const { profile } = session;
    if (
      profile.authStrategy !== "static_key" ||
      !profile.sshKeyId ||
      !profile.staticPublicKey
    ) {
      throw new GatewayRouteError(409, "unsupported");
    }
    // Blossom static keys are Ed25519; RSA hash selection never applies.
    if (body.hashAlg !== null) {
      throw new GatewayRouteError(409, "unsupported");
    }
    const keyBlob = parseSshEd25519PublicKey(profile.staticPublicKey);
    if (!publicKeyBlobOf(body.publicKey)?.equals(keyBlob)) {
      throw new GatewayRouteError(403, "key_mismatch");
    }
    const payload = Buffer.from(body.payload, "base64");
    const parsed = parseSshUserAuthSignedData(payload);
    if (
      !parsed ||
      parsed.username !== profile.username ||
      parsed.algorithm !== "ssh-ed25519" ||
      !parsed.publicKeyBlob.equals(keyBlob)
    ) {
      throw new GatewayRouteError(400, "invalid_payload");
    }
    const signed = await dependencies.signUserAuth({
      sshKeyId: profile.sshKeyId,
      sessionIdentifier: parsed.sessionIdentifier,
      signedData: payload,
    });
    return json({
      signature: signed.signature,
    } satisfies SshGatewaySignResponse);
  });
}

function publicKeyBlobOf(line: string): Buffer | null {
  const encoded = line.trim().split(/\s+/)[1];
  return encoded ? Buffer.from(encoded, "base64") : null;
}

export interface SshUserAuthSignedData {
  sessionIdentifier: Buffer;
  username: string;
  algorithm: string;
  publicKeyBlob: Buffer;
}

const SSH_MSG_USERAUTH_REQUEST = 50;

/**
 * Parses RFC 4252 §7 signed data for a `publickey` request:
 * `string session_id, byte 50, string user, string "ssh-connection",
 * string "publickey", boolean TRUE, string algorithm, string key blob`.
 * Anything else, including trailing bytes, is refused so the control plane
 * never signs an arbitrary blob with a host's static key.
 */
export function parseSshUserAuthSignedData(
  data: Buffer,
): SshUserAuthSignedData | null {
  let offset = 0;
  const readString = (): Buffer | null => {
    if (offset + 4 > data.length) return null;
    const length = data.readUInt32BE(offset);
    offset += 4;
    if (length > data.length - offset) return null;
    const value = data.subarray(offset, offset + length);
    offset += length;
    return value;
  };
  const sessionIdentifier = readString();
  if (
    !sessionIdentifier ||
    sessionIdentifier.length === 0 ||
    sessionIdentifier.length > 64
  ) {
    return null;
  }
  if (data[offset] !== SSH_MSG_USERAUTH_REQUEST) return null;
  offset += 1;
  const username = readString();
  const service = readString();
  const method = readString();
  if (!username || !service || !method) return null;
  if (service.toString("latin1") !== "ssh-connection") return null;
  if (method.toString("latin1") !== "publickey") return null;
  if (data[offset] !== 1) return null;
  offset += 1;
  const algorithm = readString();
  const publicKeyBlob = readString();
  if (!algorithm || !publicKeyBlob || offset !== data.length) return null;
  return {
    sessionIdentifier: Buffer.from(sessionIdentifier),
    username: username.toString("utf8"),
    algorithm: algorithm.toString("latin1"),
    publicKeyBlob: Buffer.from(publicKeyBlob),
  };
}
