import { createServerFn, createServerOnlyFn } from "@tanstack/react-start";

import {
  createSshOnboardingDraftSchema,
  sshOnboardingIdSchema,
  verifySshOnboardingSchema,
} from "@/lib/ssh-schemas";

type SshOnboardingQuery = typeof import("@/query/ssh-onboarding");

type SshOnboardingFnKey =
  | "createSshOnboardingDraft"
  | "generateSshOnboardingScript"
  | "getSshOnboardingDraft"
  | "verifyAndCommitSshOnboarding";

type SshOnboardingResult<K extends SshOnboardingFnKey> = Awaited<
  ReturnType<SshOnboardingQuery[K]>
>;

type SshOnboardingHandler = (opts: { data: unknown }) => Promise<unknown>;

interface SshOnboardingProvider {
  createSshOnboardingDraft_createServerFn_handler: SshOnboardingHandler;
  generateSshOnboardingScript_createServerFn_handler: SshOnboardingHandler;
  getSshOnboardingDraft_createServerFn_handler: SshOnboardingHandler;
  verifyAndCommitSshOnboarding_createServerFn_handler: SshOnboardingHandler;
}

const loadSshOnboardingProvider = createServerOnlyFn(async () => {
  // @ts-expect-error TanStack generates the server-fn provider split at build time.
  const provider = await import("@/query/ssh-onboarding?tss-serverfn-split");
  return provider as unknown as SshOnboardingProvider;
});

/**
 * The generated provider handlers return TanStack's `{ result }` / `{ error }`
 * envelope rather than the bare server-function result. Unwrap it here; the
 * wrapper's own server-function runtime adds a fresh envelope around this.
 */
async function invokeSshOnboardingHandler<T>(
  handler: SshOnboardingHandler,
  data: unknown,
): Promise<T> {
  const outcome = await handler({ data });
  if (typeof outcome === "object" && outcome !== null) {
    if ("error" in outcome) throw outcome.error;
    if ("result" in outcome) return (outcome as { result: T }).result;
  }
  return outcome as T;
}

/**
 * Client-safe RPC bridge for onboarding. `ssh-onboarding.ts` also exports a
 * plain server helper, so importing it directly from a client component pulls
 * `@/db` into the browser graph.
 */
export const createSshOnboardingDraft = createServerFn({ method: "POST" })
  .validator(createSshOnboardingDraftSchema)
  .handler(async ({ data }) =>
    invokeSshOnboardingHandler<SshOnboardingResult<"createSshOnboardingDraft">>(
      (await loadSshOnboardingProvider())
        .createSshOnboardingDraft_createServerFn_handler,
      data,
    ),
  );

export const getSshOnboardingDraft = createServerFn({ method: "GET" })
  .validator(sshOnboardingIdSchema)
  .handler(async ({ data }) =>
    invokeSshOnboardingHandler<SshOnboardingResult<"getSshOnboardingDraft">>(
      (await loadSshOnboardingProvider())
        .getSshOnboardingDraft_createServerFn_handler,
      data,
    ),
  );

export const generateSshOnboardingScript = createServerFn({ method: "POST" })
  .validator(sshOnboardingIdSchema)
  .handler(async ({ data }) =>
    invokeSshOnboardingHandler<
      SshOnboardingResult<"generateSshOnboardingScript">
    >(
      (await loadSshOnboardingProvider())
        .generateSshOnboardingScript_createServerFn_handler,
      data,
    ),
  );

export const verifyAndCommitSshOnboarding = createServerFn({ method: "POST" })
  .validator(verifySshOnboardingSchema)
  .handler(async ({ data }) =>
    invokeSshOnboardingHandler<
      SshOnboardingResult<"verifyAndCommitSshOnboarding">
    >(
      (await loadSshOnboardingProvider())
        .verifyAndCommitSshOnboarding_createServerFn_handler,
      data,
    ),
  );
