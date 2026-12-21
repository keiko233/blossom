import {
  evaluateRegistration,
  registrationReasonFromErrorCode,
  type RegistrationDenyReason,
  type RegistrationPolicy,
} from "@blossom/domain/registration-policy";
import { APIError } from "better-auth/api";

export type InitialAdminSignUpResult =
  | { ok: true; role: string }
  | {
      ok: false;
      reason: RegistrationDenyReason | "already_initialized";
    };

export interface InitialAdminSignUpDeps {
  isClaimed: () => Promise<boolean>;
  getRegistration: () => Promise<RegistrationPolicy>;
  signUpEmail: (input: {
    name: string;
    email: string;
    password: string;
  }) => Promise<{ user: { role?: string | null } }>;
}

/**
 * First-run administrator sign-up orchestration. Runs the bootstrap claim and
 * registration-policy checks before delegating account creation to better-auth
 * so a fresh deployment can initialize without an email provider configured.
 */
export async function runInitialAdminSignUp(
  deps: InitialAdminSignUpDeps,
  input: { name: string; email: string; password: string },
): Promise<InitialAdminSignUpResult> {
  if (await deps.isClaimed()) {
    return { ok: false, reason: "already_initialized" };
  }

  const registration = await deps.getRegistration();
  const decision = evaluateRegistration(registration, {
    email: input.email,
    method: "email-password",
  });
  if (!decision.allowed) {
    return { ok: false, reason: decision.reason };
  }

  try {
    const result = await deps.signUpEmail(input);
    return { ok: true, role: result.user.role ?? "user" };
  } catch (error) {
    if (error instanceof APIError) {
      const code = (error.body as { code?: unknown } | undefined)?.code;
      const reason =
        typeof code === "string" ? registrationReasonFromErrorCode(code) : null;
      if (reason) return { ok: false, reason };
    }
    throw error;
  }
}
