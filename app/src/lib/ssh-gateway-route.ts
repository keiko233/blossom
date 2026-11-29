import {
  gatewaySessionTicketClaimsSchema,
  remoteSignRequestSchema,
  SSH_GATEWAY_TICKET_HEADER,
  type SshCaSignResponse,
  sshCaSignRequestSchema,
  sshGatewayRecheckRequestSchema,
} from "@blossom/contracts/ssh";
import { eq } from "drizzle-orm";

import { type Database, db } from "@/db";
import { server } from "@/db/proxy-schema";
import { serverSshProfile } from "@/db/ssh-schema";
import {
  assertServerStaticKey,
  signSshCaCertificate,
  signSshUserAuthPayload,
} from "@/lib/ssh-ca";
import {
  authenticateSshGateway,
  loadSshGatewayAdminSession,
  type AuthenticatedSshGateway,
} from "@/lib/ssh-gateway-auth";
import { type SshTicketSigner, verifySshTicket } from "@/lib/ssh-tickets";

/**
 * Gateway -> control-plane HTTP surface. Every request authenticates the
 * gateway bearer token, then the signed single-use browser ticket, then the
 * live better-auth session named inside that ticket. Errors carry normalized
 * reasons only; no ticket, key or session material is echoed.
 */

export type SshGatewayRouteDependencies = {
  database?: Database;
  ticketSigner?: SshTicketSigner;
  now?: Date;
};

interface AuthorizedGatewayContext {
  gateway: AuthenticatedSshGateway;
  claims: ReturnType<typeof gatewaySessionTicketClaimsSchema.parse>;
  serverId: string;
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

async function parseJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new GatewayRouteError(400, "invalid_request");
  }
}

async function loadServerProfile(
  serverId: string,
  database: Database,
): Promise<{
  serverEnabled: boolean;
  sshEnabled: boolean;
  authStrategy: "ca" | "static_key";
  sshKeyId: string | null;
}> {
  const [row] = await database
    .select({
      serverEnabled: server.enabled,
      sshEnabled: serverSshProfile.sshEnabled,
      authStrategy: serverSshProfile.authStrategy,
      sshKeyId: serverSshProfile.sshKeyId,
    })
    .from(server)
    .innerJoin(serverSshProfile, eq(serverSshProfile.serverId, server.id))
    .where(eq(server.id, serverId))
    .limit(1);
  if (!row) {
    throw new GatewayRouteError(403, "authorization_revoked");
  }
  if (!row.serverEnabled || !row.sshEnabled) {
    throw new GatewayRouteError(403, "authorization_revoked");
  }
  return row;
}

/**
 * Reads and verifies the ticket header, binds it to the gateway, server and
 * body `ticketJti`, then revalidates the live admin session.
 */
async function authorizeGatewayRequest(
  request: Request,
  gateway: AuthenticatedSshGateway,
  requestBody: { ticketJti: string; serverId: string },
  dependencies: SshGatewayRouteDependencies,
  options: { allowExpiredTicket?: boolean } = {},
): Promise<AuthorizedGatewayContext> {
  const database = dependencies.database ?? db;
  const token = request.headers.get(SSH_GATEWAY_TICKET_HEADER);
  if (!token) {
    throw new GatewayRouteError(401, "missing_ticket");
  }
  let claims: AuthorizedGatewayContext["claims"];
  try {
    claims = verifySshTicket(token, gatewaySessionTicketClaimsSchema, {
      now: dependencies.now,
      signer: dependencies.ticketSigner,
      audience: gateway.id,
      serverId: requestBody.serverId,
      allowExpired: options.allowExpiredTicket,
    });
  } catch {
    throw new GatewayRouteError(401, "invalid_ticket");
  }
  if (claims.jti !== requestBody.ticketJti) {
    throw new GatewayRouteError(401, "invalid_ticket");
  }
  const adminSession = await loadSshGatewayAdminSession(
    claims.authSessionId,
    claims.adminUserId,
    database,
  );
  if (!adminSession) {
    throw new GatewayRouteError(403, "authorization_revoked");
  }
  await loadServerProfile(claims.serverId, database);
  return { gateway, claims, serverId: claims.serverId };
}

async function withGatewayAuth(
  request: Request,
  dependencies: SshGatewayRouteDependencies,
  handler: (
    gateway: AuthenticatedSshGateway,
    database: Database,
  ) => Promise<Response>,
): Promise<Response> {
  const database = dependencies.database ?? db;
  const gateway = await authenticateSshGateway(request, database);
  if (!gateway) {
    return json({ error: "unauthorized" }, 401);
  }
  try {
    return await handler(gateway, database);
  } catch (error) {
    if (error instanceof GatewayRouteError) {
      return json({ error: error.reason }, error.status);
    }
    console.warn("SSH gateway request failed", error);
    return json({ error: "internal" }, 500);
  }
}

export async function handleSshGatewaySignCert(
  request: Request,
  dependencies: SshGatewayRouteDependencies = {},
): Promise<Response> {
  return withGatewayAuth(request, dependencies, async (gateway, database) => {
    const body = sshCaSignRequestSchema.safeParse(await parseJson(request));
    if (!body.success) {
      return json({ error: "invalid_request" }, 400);
    }
    const context = await authorizeGatewayRequest(
      request,
      gateway,
      body.data,
      dependencies,
    );
    const profile = await loadServerProfile(context.serverId, database);
    if (profile.authStrategy !== "ca") {
      return json({ error: "unsupported" }, 409);
    }
    const signed = await signSshCaCertificate(
      {
        serverId: context.serverId,
        adminUserId: context.claims.adminUserId,
        authSessionId: context.claims.authSessionId,
        publicKey: body.data.publicKey,
        sourceAddress: gateway.egressIp,
        permitPty: context.claims.channel === "pty",
        now: dependencies.now,
      },
      database,
    );
    return json(signed satisfies SshCaSignResponse);
  });
}

export async function handleSshGatewayRemoteSign(
  request: Request,
  dependencies: SshGatewayRouteDependencies = {},
): Promise<Response> {
  return withGatewayAuth(request, dependencies, async (gateway, database) => {
    const body = remoteSignRequestSchema.safeParse(await parseJson(request));
    if (!body.success) {
      return json({ error: "invalid_request" }, 400);
    }
    const context = await authorizeGatewayRequest(
      request,
      gateway,
      body.data,
      dependencies,
    );
    const profile = await loadServerProfile(context.serverId, database);
    if (
      profile.authStrategy !== "static_key" ||
      profile.sshKeyId !== body.data.sshKeyId
    ) {
      return json({ error: "unsupported" }, 409);
    }
    await assertServerStaticKey(context.serverId, body.data.sshKeyId, database);
    const signed = await signSshUserAuthPayload({
      sshKeyId: body.data.sshKeyId,
      sessionIdentifier: Buffer.from(body.data.sessionIdentifier, "base64"),
      signedData: Buffer.from(body.data.signedData, "base64"),
      database,
    });
    return json(signed);
  });
}

export async function handleSshGatewayRecheck(
  request: Request,
  dependencies: SshGatewayRouteDependencies = {},
): Promise<Response> {
  return withGatewayAuth(request, dependencies, async (gateway, _database) => {
    const body = sshGatewayRecheckRequestSchema.safeParse(
      await parseJson(request),
    );
    if (!body.success) {
      return json({ error: "invalid_request" }, 400);
    }
    try {
      await authorizeGatewayRequest(request, gateway, body.data, dependencies, {
        allowExpiredTicket: true,
      });
      return json({ ok: true });
    } catch (error) {
      if (error instanceof GatewayRouteError) {
        return json(
          {
            ok: false,
            ...(error.reason === "authorization_revoked"
              ? { reason: "authorization_revoked" as const }
              : {}),
          },
          error.status,
        );
      }
      throw error;
    }
  });
}

/**
 * `loadServerProfile` is also used by tests to prove the disabled-server and
 * disabled-profile branches without opening a socket.
 */
export { loadServerProfile as loadSshGatewayServerProfile };
