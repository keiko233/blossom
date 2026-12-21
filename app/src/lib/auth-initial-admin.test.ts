import { APIError } from "better-auth/api";
import { describe, expect, it, vi } from "vitest";

import { runInitialAdminSignUp } from "./auth-initial-admin";

const openPolicy = { mode: "open" as const, allowedEmailDomains: [] };
const input = {
  name: "Admin",
  email: "admin@example.test",
  password: "password-123",
};

describe("runInitialAdminSignUp", () => {
  it("refuses immediately once the bootstrap claim is taken", async () => {
    const signUpEmail = vi.fn();
    const getRegistration = vi.fn();

    const result = await runInitialAdminSignUp(
      {
        isClaimed: async () => true,
        getRegistration,
        signUpEmail,
      },
      input,
    );

    expect(result).toEqual({ ok: false, reason: "already_initialized" });
    expect(getRegistration).not.toHaveBeenCalled();
    expect(signUpEmail).not.toHaveBeenCalled();
  });

  it("enforces registration mode and allowed domains before creating a user", async () => {
    const signUpEmail = vi.fn();

    expect(
      await runInitialAdminSignUp(
        {
          isClaimed: async () => false,
          getRegistration: async () => ({
            mode: "closed",
            allowedEmailDomains: [],
          }),
          signUpEmail,
        },
        input,
      ),
    ).toEqual({ ok: false, reason: "closed" });

    expect(
      await runInitialAdminSignUp(
        {
          isClaimed: async () => false,
          getRegistration: async () => ({
            mode: "open",
            allowedEmailDomains: ["corp.test"],
          }),
          signUpEmail,
        },
        input,
      ),
    ).toEqual({ ok: false, reason: "domain_not_allowed" });

    expect(signUpEmail).not.toHaveBeenCalled();
  });

  it("returns the role produced by signUpEmail", async () => {
    const result = await runInitialAdminSignUp(
      {
        isClaimed: async () => false,
        getRegistration: async () => openPolicy,
        signUpEmail: async () => ({ user: { role: "admin" } }),
      },
      input,
    );
    expect(result).toEqual({ ok: true, role: "admin" });
  });

  it("maps registration APIError codes to typed reasons and rethrows others", async () => {
    const denied = await runInitialAdminSignUp(
      {
        isClaimed: async () => false,
        getRegistration: async () => openPolicy,
        signUpEmail: async () => {
          throw new APIError("FORBIDDEN", {
            code: "registration_closed",
            message: "Registration is closed",
          });
        },
      },
      input,
    );
    expect(denied).toEqual({ ok: false, reason: "closed" });

    await expect(
      runInitialAdminSignUp(
        {
          isClaimed: async () => false,
          getRegistration: async () => openPolicy,
          signUpEmail: async () => {
            throw new APIError("UNPROCESSABLE_ENTITY", {
              code: "USER_ALREADY_EXISTS",
              message: "User already exists",
            });
          },
        },
        input,
      ),
    ).rejects.toThrow("User already exists");
  });
});
