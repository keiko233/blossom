import { describe, expect, it } from "vitest";

import { initialAdminSignUpSchema } from "./auth-schema";

describe("initialAdminSignUpSchema", () => {
  it("accepts valid input and trims the display name", () => {
    const parsed = initialAdminSignUpSchema.parse({
      name: "  Admin User  ",
      email: "admin@example.test",
      password: "strong-password-123",
    });

    expect(parsed).toEqual({
      name: "Admin User",
      email: "admin@example.test",
      password: "strong-password-123",
    });
  });

  it("rejects blank names, invalid emails, and out-of-range passwords", () => {
    expect(
      initialAdminSignUpSchema.safeParse({
        name: "   ",
        email: "admin@example.test",
        password: "strong-password-123",
      }).success,
    ).toBe(false);

    expect(
      initialAdminSignUpSchema.safeParse({
        name: "Admin",
        email: "not-an-email",
        password: "strong-password-123",
      }).success,
    ).toBe(false);

    expect(
      initialAdminSignUpSchema.safeParse({
        name: "Admin",
        email: "admin@example.test",
        password: "short",
      }).success,
    ).toBe(false);

    expect(
      initialAdminSignUpSchema.safeParse({
        name: "Admin",
        email: "admin@example.test",
        password: "x".repeat(129),
      }).success,
    ).toBe(false);
  });
});
