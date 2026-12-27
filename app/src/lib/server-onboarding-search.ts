import { z } from "zod";

export const ONBOARDING_MODES = ["agent", "ssh"] as const;
export type OnboardingMode = (typeof ONBOARDING_MODES)[number];

export const SSH_ONBOARDING_STEPS = [1, 2, 3] as const;
export type SshOnboardingStep = (typeof SSH_ONBOARDING_STEPS)[number];

export const SSH_ONBOARDING_KEY_MODES = [
  "generate",
  "existing",
  "import",
] as const;
export type SshOnboardingKeyMode = (typeof SSH_ONBOARDING_KEY_MODES)[number];

export const SSH_ONBOARDING_AUTH_TABS = ["pubkey", "script"] as const;
export type SshOnboardingAuthTab = (typeof SSH_ONBOARDING_AUTH_TABS)[number];

const safeId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/)
  .optional()
  .catch(undefined);

// Numeric-looking release tags (e.g. "1.0") are parsed as numbers by the router.
const releaseParam = z
  .union([z.string(), z.number()])
  .transform((value) => String(value).trim())
  .refine((value) => value.length >= 1 && value.length <= 64)
  .optional()
  .catch(undefined);

const stepParam = z
  .union([z.literal(1), z.literal(2), z.literal(3)])
  .optional()
  .catch(undefined);

/**
 * URL search params of `/admin/servers/new`. Defaults are omitted from the URL
 * (`undefined`) and every field falls back to `undefined` on invalid input so
 * hand-edited links never break onboarding. Secrets (one-time grants, setup
 * tokens, private keys, passphrases) never belong in the URL.
 */
export const serverOnboardingSearchSchema = z.object({
  mode: z.enum(ONBOARDING_MODES).optional().catch(undefined),
  release: releaseParam,
  grant: safeId,
  step: stepParam,
  keyMode: z.enum(SSH_ONBOARDING_KEY_MODES).optional().catch(undefined),
  keyId: safeId,
  draft: safeId,
  authTab: z.enum(SSH_ONBOARDING_AUTH_TABS).optional().catch(undefined),
  server: safeId,
});

export type ServerOnboardingSearch = z.infer<
  typeof serverOnboardingSearchSchema
>;

export interface ResolvedServerOnboardingState {
  mode: OnboardingMode;
  release: string;
  grantId: string | null;
  step: SshOnboardingStep;
  keyMode: SshOnboardingKeyMode;
  keyId: string;
  draftId: string | null;
  authTab: SshOnboardingAuthTab;
  serverId: string | null;
}

/**
 * Resolves defaults and guards multi-step dependencies: step 2 requires a
 * draft id and step 3 requires a committed server id; otherwise step falls
 * back to 1.
 */
export function resolveServerOnboardingState(
  search: ServerOnboardingSearch,
): ResolvedServerOnboardingState {
  const mode = search.mode ?? "agent";
  const draftId = search.draft ?? null;
  const serverId = search.server ?? null;
  const requestedStep = search.step ?? 1;

  let step: SshOnboardingStep = 1;
  if (requestedStep === 2 && draftId) {
    step = 2;
  } else if (requestedStep === 3 && serverId) {
    step = 3;
  }

  return {
    mode,
    release: search.release ?? "latest",
    grantId: search.grant ?? null,
    step,
    keyMode: search.keyMode ?? "generate",
    keyId: search.keyId ?? "",
    draftId,
    authTab: search.authTab ?? "pubkey",
    serverId,
  };
}

/**
 * Returns the minimal search-param patch that keeps defaults omitted from the
 * URL (`undefined`).
 */
export function normalizeOnboardingSearchPatch(
  patch: Partial<ServerOnboardingSearch>,
): Partial<ServerOnboardingSearch> {
  const next: Partial<ServerOnboardingSearch> = { ...patch };
  if (next.mode === "agent") next.mode = undefined;
  if (next.release === "latest" || next.release === "")
    next.release = undefined;
  if (next.step === 1) next.step = undefined;
  if (next.keyMode === "generate") next.keyMode = undefined;
  if (next.keyId === "") next.keyId = undefined;
  if (next.grant === "") next.grant = undefined;
  if (next.draft === "") next.draft = undefined;
  if (next.authTab === "pubkey") next.authTab = undefined;
  if (next.server === "") next.server = undefined;
  return next;
}
