import { describe, expect, it } from "vitest";

import {
  normalizeOnboardingSearchPatch,
  resolveServerOnboardingState,
  serverOnboardingSearchSchema,
} from "./server-onboarding-search";

describe("serverOnboardingSearchSchema", () => {
  it("accepts an empty search", () => {
    expect(serverOnboardingSearchSchema.parse({})).toEqual({});
  });

  it("drops invalid values instead of throwing", () => {
    const parsed = serverOnboardingSearchSchema.parse({
      mode: "invalid",
      step: 9,
      keyMode: "rsa",
      authTab: "unknown",
      draft: "bad/id with spaces",
      grant: "bad?id",
      server: "../etc/passwd",
    });
    expect(parsed).toEqual({});
  });

  it("keeps valid onboarding search params and coerces numeric release tags", () => {
    const parsed = serverOnboardingSearchSchema.parse({
      mode: "ssh",
      release: 1.2,
      grant: "grant_123",
      step: 2,
      keyMode: "existing",
      keyId: "key-abc",
      draft: "draft-123",
      authTab: "script",
      server: "srv-123",
    });
    expect(parsed).toEqual({
      mode: "ssh",
      release: "1.2",
      grant: "grant_123",
      step: 2,
      keyMode: "existing",
      keyId: "key-abc",
      draft: "draft-123",
      authTab: "script",
      server: "srv-123",
    });
  });
});

describe("resolveServerOnboardingState", () => {
  it("uses sensible defaults for an empty search", () => {
    expect(resolveServerOnboardingState({})).toEqual({
      mode: "agent",
      release: "latest",
      grantId: null,
      step: 1,
      keyMode: "generate",
      keyId: "",
      draftId: null,
      authTab: "pubkey",
      serverId: null,
    });
  });

  it("falls back to step 1 when required step resources are missing", () => {
    expect(resolveServerOnboardingState({ mode: "ssh", step: 2 }).step).toBe(1);
    expect(resolveServerOnboardingState({ mode: "ssh", step: 3 }).step).toBe(1);
  });

  it("restores step 2 when draft exists and step 3 when server exists", () => {
    expect(
      resolveServerOnboardingState({
        mode: "ssh",
        step: 2,
        draft: "draft-1",
      }).step,
    ).toBe(2);
    expect(
      resolveServerOnboardingState({
        mode: "ssh",
        step: 3,
        server: "srv-1",
      }).step,
    ).toBe(3);
  });
});

describe("normalizeOnboardingSearchPatch", () => {
  it("strips default and empty values from URL patches", () => {
    expect(
      normalizeOnboardingSearchPatch({
        mode: "agent",
        release: "latest",
        step: 1,
        keyMode: "generate",
        keyId: "",
        grant: "",
        draft: "",
        authTab: "pubkey",
        server: "",
      }),
    ).toEqual({
      mode: undefined,
      release: undefined,
      step: undefined,
      keyMode: undefined,
      keyId: undefined,
      grant: undefined,
      draft: undefined,
      authTab: undefined,
      server: undefined,
    });
  });

  it("preserves non-default values", () => {
    expect(
      normalizeOnboardingSearchPatch({
        mode: "ssh",
        step: 2,
        draft: "draft-1",
        authTab: "script",
      }),
    ).toEqual({
      mode: "ssh",
      step: 2,
      draft: "draft-1",
      authTab: "script",
    });
  });
});
