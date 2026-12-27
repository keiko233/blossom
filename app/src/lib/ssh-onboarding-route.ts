import type { PinnedHostKey } from "@blossom/contracts/ssh";
import { and, eq, gt } from "drizzle-orm";
import { z } from "zod";

import { db, type Database } from "@/db";
import { sshKey, sshOnboardingSession } from "@/db/ssh-schema";
import { parseBearerToken } from "@/lib/agent-token";
import {
  renderSshBootstrapScript,
  SSH_ONBOARDING_TOKEN_PATTERN,
} from "@/lib/ssh-bootstrap-script";
import { getSshCaPublicKeyExport } from "@/lib/ssh-ca";
import { pinnedHostKeyFromLine } from "@/lib/ssh-host-key";
import { hashSshOnboardingToken } from "@/lib/ssh-onboarding-token";

/**
 * `GET /api/ssh/onboarding/install/<token>.sh`
 * `POST /api/ssh/onboarding/host-keys`
 *
 * The bootstrap script authenticates with the one-time `onb_` setup token,
 * not an admin cookie. Fetching the script validates the token without
 * consuming it; uploading host keys clears the token hash in the same
 * conditional UPDATE, so a replay cannot alter pins after the first upload.
 */

const NO_STORE_HEADERS = {
  "cache-control": "private, no-store",
  pragma: "no-cache",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

const uploadSchema = z
  .object({
    hostKeys: z.array(z.string().min(1).max(16_384)).min(1).max(16),
  })
  .strict();

function textResponse(
  status: number,
  body: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: { ...NO_STORE_HEADERS, ...headers },
  });
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: NO_STORE_HEADERS,
  });
}

export interface SshOnboardingInstallDeps {
  db: Database;
  /** Public control-plane origin, without a trailing slash. */
  publicOrigin: string;
  now?: () => Date;
  loadCaPublicKeys?: () => Promise<string[]>;
}

/** Strips the optional `.sh` extension from the route segment. */
export function sshBootstrapInstallToken(raw: string): string {
  return raw.endsWith(".sh") ? raw.slice(0, -3) : raw;
}

export async function handleSshOnboardingInstallScript(
  request: Request,
  rawToken: string,
  deps: SshOnboardingInstallDeps,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return textResponse(405, "Method not allowed", { allow: "GET, HEAD" });
  }

  const token = sshBootstrapInstallToken(rawToken);
  if (!SSH_ONBOARDING_TOKEN_PATTERN.test(token)) {
    return textResponse(404, "Not found");
  }

  const now = deps.now?.() ?? new Date();
  const [row] = await deps.db
    .select({
      id: sshOnboardingSession.id,
      username: sshOnboardingSession.username,
      privilegeProfile: sshOnboardingSession.privilegeProfile,
      tempKeyId: sshOnboardingSession.tempKeyId,
      expiresAt: sshOnboardingSession.expiresAt,
    })
    .from(sshOnboardingSession)
    .where(
      and(
        eq(sshOnboardingSession.setupTokenHash, hashSshOnboardingToken(token)),
        gt(sshOnboardingSession.expiresAt, now),
      ),
    )
    .limit(1);

  if (!row || row.expiresAt <= now) {
    return textResponse(
      404,
      "This install link is no longer valid. Ask an administrator for a new one.",
    );
  }

  const caPublicKeys = deps.loadCaPublicKeys
    ? await deps.loadCaPublicKeys()
    : await getSshCaPublicKeyExport().then((ca) =>
        [ca.active?.publicKey, ca.previous?.publicKey].filter(
          (key): key is string => Boolean(key),
        ),
      );

  let staticPublicKey: string | null = null;
  if (row.tempKeyId) {
    const [keyRow] = await deps.db
      .select({ publicKey: sshKey.publicKey })
      .from(sshKey)
      .where(eq(sshKey.id, row.tempKeyId))
      .limit(1);
    staticPublicKey = keyRow?.publicKey ?? null;
  }

  const script = renderSshBootstrapScript({
    draftId: row.id,
    setupToken: token,
    controlPlaneUrl: deps.publicOrigin.replace(/\/$/, ""),
    username: row.username,
    privilegeProfile: row.privilegeProfile,
    caPublicKeys,
    staticPublicKey,
  });

  return textResponse(200, script, {
    "content-type": "text/x-shellscript; charset=utf-8",
  });
}

export async function handleSshOnboardingHostKeyUpload(
  request: Request,
): Promise<Response> {
  const token = parseBearerToken(request.headers.get("authorization"));
  if (!token) {
    return json({ error: "unauthorized" }, 401);
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
  const parsed = uploadSchema.safeParse(body);
  if (!parsed.success) {
    return json({ error: "invalid_request" }, 400);
  }
  const now = new Date();
  let pinned: PinnedHostKey[];
  try {
    pinned = parsed.data.hostKeys.map((line) =>
      pinnedHostKeyFromLine(line, now),
    );
  } catch {
    return json({ error: "invalid_host_key" }, 400);
  }

  const tokenHash = hashSshOnboardingToken(token);
  const [updated] = await db
    .update(sshOnboardingSession)
    .set({ pinnedHostKeys: pinned, setupTokenHash: null })
    .where(
      and(
        eq(sshOnboardingSession.setupTokenHash, tokenHash),
        gt(sshOnboardingSession.expiresAt, now),
      ),
    )
    .returning();
  if (!updated) {
    return json({ error: "invalid_token" }, 401);
  }
  return json({ ok: true, draftId: updated.id });
}
