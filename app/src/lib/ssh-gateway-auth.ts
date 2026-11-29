import { and, eq, gt } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";

import { type Database, db } from "@/db";
import { session, user } from "@/db/auth-schema";
import { sshGateway } from "@/db/ssh-schema";
import { parseBearerToken } from "@/lib/agent-token";

/**
 * The Gateway is a third principal with its own hashed bearer token. This
 * module is deliberately separate from agent authentication: a server agent
 * token can never satisfy a gateway route, and a gateway token is never
 * accepted by `/api/agent/*`.
 */

const GATEWAY_TOKEN_PREFIX = "sgg_";

export interface GeneratedSshGatewayToken {
  token: string;
  hash: string;
  prefix: string;
}

export function generateSshGatewayToken(): GeneratedSshGatewayToken {
  const token = `${GATEWAY_TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
  return {
    token,
    hash: hashSshGatewayToken(token),
    prefix: token.slice(0, GATEWAY_TOKEN_PREFIX.length + 8),
  };
}

export function hashSshGatewayToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export type AuthenticatedSshGateway = typeof sshGateway.$inferSelect;

/**
 * Resolves a request's bearer token to one enabled gateway row. `tokenHash` is
 * unique, so the query can never cross gateway boundaries. `lastSeenAt` is
 * best-effort health metadata and never gates the request.
 */
export async function authenticateSshGateway(
  request: Request,
  database?: Database,
): Promise<AuthenticatedSshGateway | null> {
  const token = parseBearerToken(request.headers.get("authorization"));
  if (!token) return null;
  const [row] = await (database ?? db)
    .select()
    .from(sshGateway)
    .where(
      and(
        eq(sshGateway.tokenHash, hashSshGatewayToken(token)),
        eq(sshGateway.enabled, true),
      ),
    )
    .limit(1);
  if (!row) return null;
  await (database ?? db)
    .update(sshGateway)
    .set({ lastSeenAt: new Date() })
    .where(eq(sshGateway.id, row.id))
    .catch(() => undefined);
  return row;
}

/**
 * Loads the better-auth session named by a ticket. A gateway cannot present
 * the admin's cookie, so authority is re-derived from this row on every
 * signing/authority call. Impersonated sessions, banned users and non-admins
 * are refused. Callers compare `userId` with the user the ticket was bound to.
 */
export async function loadSshGatewayAdminSession(
  authSessionId: string,
  database?: Database,
  now: Date = new Date(),
): Promise<{
  sessionId: string;
  userId: string;
  role: string | null;
} | null> {
  const [row] = await (database ?? db)
    .select({
      sessionId: session.id,
      userId: user.id,
      role: user.role,
      impersonatedBy: session.impersonatedBy,
      banned: user.banned,
    })
    .from(session)
    .innerJoin(user, eq(session.userId, user.id))
    .where(and(eq(session.id, authSessionId), gt(session.expiresAt, now)))
    .limit(1);
  if (
    !row ||
    row.role !== "admin" ||
    row.impersonatedBy !== null ||
    row.banned === true
  ) {
    return null;
  }
  return { sessionId: row.sessionId, userId: row.userId, role: row.role };
}
