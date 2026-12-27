/**
 * Authorization guard for SSH actions (opening a shell, onboarding, host ops).
 * Always requires a non-banned admin session that is not impersonated and not
 * expired. Recency step-up (`windowSeconds`) is opt-in per caller so regular
 * SSH operations do not lock admins out after a short idle window.
 */

export const SSH_STEP_UP_WINDOW_SECONDS = 300;

export interface SshStepUpSession {
  user: {
    id: string;
    role?: string | null;
    banned?: boolean | null;
  };
  session: {
    id: string;
    createdAt: Date;
    updatedAt: Date;
    expiresAt: Date;
    impersonatedBy?: string | null;
  };
}

export type SshStepUpDenyReason =
  | "unauthorized"
  | "forbidden"
  | "impersonated"
  | "expired"
  | "step_up_required";

export type SshStepUpDecision =
  | { ok: true }
  | { ok: false; reason: SshStepUpDenyReason };

/**
 * Pure decision so the window and impersonation rules are testable without a
 * request. `updatedAt` moves on a better-auth session refresh; `createdAt`
 * covers the first window immediately after login.
 */
export function evaluateSshStepUp(
  session: SshStepUpSession,
  options: { now?: Date; windowSeconds?: number } = {},
): SshStepUpDecision {
  if (session.user.role !== "admin" || session.user.banned === true) {
    return { ok: false, reason: "forbidden" };
  }
  if (
    session.session.impersonatedBy !== null &&
    session.session.impersonatedBy !== undefined
  ) {
    return { ok: false, reason: "impersonated" };
  }
  const now = options.now ?? new Date();
  if (session.session.expiresAt.getTime() <= now.getTime()) {
    return { ok: false, reason: "expired" };
  }
  if (options.windowSeconds !== undefined && options.windowSeconds > 0) {
    const windowMs = options.windowSeconds * 1000;
    const lastAuthentication = Math.max(
      session.session.updatedAt.getTime(),
      session.session.createdAt.getTime(),
    );
    if (now.getTime() - lastAuthentication > windowMs) {
      return { ok: false, reason: "step_up_required" };
    }
  }
  return { ok: true };
}

export class SshStepUpError extends Error {
  constructor(readonly reason: SshStepUpDenyReason) {
    super(
      reason === "step_up_required"
        ? "Step-up authentication required"
        : reason === "impersonated"
          ? "Impersonated sessions cannot access SSH"
          : "SSH access denied",
    );
    this.name = "SshStepUpError";
  }
}

export function assertSshStepUp(
  session: SshStepUpSession,
  options: { now?: Date; windowSeconds?: number } = {},
): void {
  const decision = evaluateSshStepUp(session, options);
  if (!decision.ok) {
    throw new SshStepUpError(decision.reason);
  }
}

/** Loads the admin session and enforces recency in one call. */
export async function ensureSshStepUp(
  options: { now?: Date; windowSeconds?: number } = {},
) {
  // Dynamic import keeps the pure decision module testable without booting
  // better-auth and the server environment.
  const { ensureAdmin } = await import("@/lib/ensure-admin");
  const session = await ensureAdmin();
  assertSshStepUp(session, options);
  return session;
}
