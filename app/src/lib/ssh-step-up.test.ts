import { describe, expect, it } from "vitest";

import {
  evaluateSshStepUp,
  SSH_STEP_UP_WINDOW_SECONDS,
  type SshStepUpSession,
} from "./ssh-step-up";

const now = new Date("2026-11-29T12:00:00Z");

function session(
  overrides: Partial<SshStepUpSession["session"]> = {},
  user: Partial<SshStepUpSession["user"]> = {},
): SshStepUpSession {
  return {
    user: { id: "admin-1", role: "admin", banned: false, ...user },
    session: {
      id: "session-1",
      createdAt: new Date(now.getTime() - 60_000),
      updatedAt: new Date(now.getTime() - 60_000),
      expiresAt: new Date(now.getTime() + 3_600_000),
      impersonatedBy: null,
      ...overrides,
    },
  };
}

describe("evaluateSshStepUp", () => {
  it("accepts a fresh admin session", () => {
    expect(evaluateSshStepUp(session(), { now })).toEqual({ ok: true });
  });

  it("strictly refuses impersonated sessions even when fresh", () => {
    expect(
      evaluateSshStepUp(session({ impersonatedBy: "admin-2" }), { now }),
    ).toEqual({ ok: false, reason: "impersonated" });
  });

  it("refuses non-admins, banned users and expired sessions", () => {
    expect(evaluateSshStepUp(session({}, { role: "user" }), { now })).toEqual({
      ok: false,
      reason: "forbidden",
    });
    expect(evaluateSshStepUp(session({}, { banned: true }), { now })).toEqual({
      ok: false,
      reason: "forbidden",
    });
    expect(
      evaluateSshStepUp(session({ expiresAt: new Date(now.getTime() - 1) }), {
        now,
      }),
    ).toEqual({ ok: false, reason: "expired" });
  });

  it("allows stale sessions by default and enforces windowSeconds when explicitly requested", () => {
    const stale = new Date(
      now.getTime() - (SSH_STEP_UP_WINDOW_SECONDS + 1) * 1000,
    );
    expect(
      evaluateSshStepUp(session({ createdAt: stale, updatedAt: stale }), {
        now,
      }),
    ).toEqual({ ok: true });
    expect(
      evaluateSshStepUp(session({ createdAt: stale, updatedAt: stale }), {
        now,
        windowSeconds: SSH_STEP_UP_WINDOW_SECONDS,
      }),
    ).toEqual({ ok: false, reason: "step_up_required" });
    expect(
      evaluateSshStepUp(
        session({
          createdAt: stale,
          updatedAt: new Date(now.getTime() - 1000),
        }),
        { now, windowSeconds: SSH_STEP_UP_WINDOW_SECONDS },
      ),
    ).toEqual({ ok: true });
    expect(evaluateSshStepUp(session(), { now, windowSeconds: 30 })).toEqual({
      ok: false,
      reason: "step_up_required",
    });
  });
});
