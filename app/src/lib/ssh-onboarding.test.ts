import { describe, expect, it } from "vitest";

import { pinnedHostKeyFromLine } from "./ssh-host-key";
import { generateSshEd25519KeyPair } from "./ssh-keygen";
import {
  generateSshOnboardingToken,
  hashSshOnboardingToken,
} from "./ssh-onboarding-token";

const pinnedAt = new Date("2026-11-29T12:00:00Z");

describe("host-key upload parsing", () => {
  it("derives the algorithm and SHA-256 fingerprint from the key blob", () => {
    const keyPair = generateSshEd25519KeyPair();
    const pinned = pinnedHostKeyFromLine(keyPair.publicKey, pinnedAt);
    expect(pinned.algorithm).toBe("ssh-ed25519");
    expect(pinned.publicKey).toBe(keyPair.publicKeyBlob.toString("base64"));
    expect(pinned.fingerprintSha256).toBe(keyPair.fingerprintSha256);
    expect(pinned.source).toBe("bootstrap_upload");
    expect(pinned.pinnedAt).toBe(pinnedAt.toISOString());

    const withComment = pinnedHostKeyFromLine(
      `${keyPair.publicKey} root@(none)`,
      pinnedAt,
    );
    expect(withComment.algorithm).toBe("ssh-ed25519");
    expect(withComment.fingerprintSha256).toBe(keyPair.fingerprintSha256);

    const withMultiWordComment = pinnedHostKeyFromLine(
      `${keyPair.publicKey} host key comment`,
      pinnedAt,
    );
    expect(withMultiWordComment.fingerprintSha256).toBe(
      keyPair.fingerprintSha256,
    );
  });

  it("rejects algorithm/blob mismatches and malformed lines", () => {
    const keyPair = generateSshEd25519KeyPair();
    const [, encoded] = keyPair.publicKey.split(" ");
    expect(() => pinnedHostKeyFromLine(`ssh-rsa ${encoded}`, pinnedAt)).toThrow(
      /does not match/,
    );
    expect(() =>
      pinnedHostKeyFromLine("ssh-ed25519 not-base64!", pinnedAt),
    ).toThrow(/Invalid/);
    expect(() => pinnedHostKeyFromLine("", pinnedAt)).toThrow(/Invalid/);
  });
});

describe("onboarding setup tokens", () => {
  it("hashes tokens deterministically without embedding the plaintext", () => {
    const first = generateSshOnboardingToken();
    const second = generateSshOnboardingToken();
    expect(first.token).toMatch(/^onb_[A-Za-z0-9_-]{32}$/);
    expect(first.hash).toBe(hashSshOnboardingToken(first.token));
    expect(first.hash).not.toContain(first.token);
    expect(first.token).not.toBe(second.token);
  });
});
