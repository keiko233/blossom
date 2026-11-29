import type { PinnedHostKey } from "@blossom/contracts/ssh";
import { and, eq, gt } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db";
import { sshOnboardingSession } from "@/db/ssh-schema";
import { parseBearerToken } from "@/lib/agent-token";
import { pinnedHostKeyFromLine } from "@/lib/ssh-host-key";
import { hashSshOnboardingToken } from "@/lib/ssh-onboarding-token";

/**
 * `POST /api/ssh/onboarding/host-keys`
 *
 * The bootstrap script authenticates with the one-time `onb_` setup token,
 * not an admin cookie. Uploading clears the token hash in the same conditional
 * UPDATE, so a replay cannot alter pins after the first successful upload.
 */

const uploadSchema = z
  .object({
    hostKeys: z.array(z.string().min(1).max(16_384)).min(1).max(16),
  })
  .strict();

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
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
