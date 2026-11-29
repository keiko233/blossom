import { createHash, randomBytes } from "node:crypto";

/**
 * One-time out-of-band host-key upload token printed by the bootstrap script.
 * Only its SHA-256 hash is stored in `ssh_onboarding_session.setup_token_hash`;
 * redeeming it clears the hash so the same token cannot upload twice.
 */

const ONBOARDING_TOKEN_PREFIX = "onb_";

export interface GeneratedSshOnboardingToken {
  token: string;
  hash: string;
}

export function hashSshOnboardingToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function generateSshOnboardingToken(): GeneratedSshOnboardingToken {
  const token = `${ONBOARDING_TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
  return { token, hash: hashSshOnboardingToken(token) };
}
