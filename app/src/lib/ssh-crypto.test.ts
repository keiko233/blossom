import { describe, expect, it } from "vitest";

import {
  decryptSshSecret,
  encryptSshSecret,
  parseSshMasterKey,
  type SshSecretContext,
  sshSecretAad,
} from "./ssh-crypto";

// Test-only keys: 32 bytes of 0x07 and 0x08.
const KEY = parseSshMasterKey(Buffer.alloc(32, 7).toString("base64url"));
const OTHER_KEY = parseSshMasterKey(Buffer.alloc(32, 8).toString("base64url"));
const PLAINTEXT = "fake private key material for tests";

const context: SshSecretContext = { kind: "ssh_key", id: "key-1", version: 1 };

describe("parseSshMasterKey", () => {
  it("derives a stable, non-secret key id per master key", () => {
    const again = parseSshMasterKey(Buffer.alloc(32, 7).toString("base64url"));
    expect(again.kid).toBe(KEY.kid);
    expect(KEY.kid).not.toBe(OTHER_KEY.kid);
    expect(KEY.kid).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(KEY.key.length).toBe(32);
  });

  it("rejects keys that are not exactly 32 canonical base64url bytes", () => {
    expect(() =>
      parseSshMasterKey(Buffer.alloc(16, 1).toString("base64url")),
    ).toThrow(/32 bytes/);
    expect(() =>
      parseSshMasterKey(Buffer.alloc(32, 1).toString("base64")),
    ).toThrow(/32 bytes/);
    expect(() => parseSshMasterKey(`${"A".repeat(42)}B`)).toThrow(/32 bytes/);
  });
});

describe("sshSecretAad", () => {
  it("binds kind, row id and version", () => {
    expect(sshSecretAad(context)).toBe("ssh_key:key-1:1");
    expect(sshSecretAad({ kind: "ssh_ca_key", id: "ca-1", version: 3 })).toBe(
      "ssh_ca_key:ca-1:3",
    );
  });

  it("rejects ambiguous ids and invalid versions", () => {
    expect(() => sshSecretAad({ ...context, id: "" })).toThrow();
    expect(() => sshSecretAad({ ...context, id: "a:b" })).toThrow();
    expect(() => sshSecretAad({ ...context, version: 0 })).toThrow();
    expect(() => sshSecretAad({ ...context, version: 1.5 })).toThrow();
  });
});

describe("SSH secret envelopes", () => {
  it("round trips and reports the sealing key id", () => {
    const sealed = encryptSshSecret(PLAINTEXT, context, KEY);
    expect(sealed.keyId).toBe(KEY.kid);
    expect(sealed.ciphertext.startsWith(`sshv1:${KEY.kid}:`)).toBe(true);
    expect(sealed.ciphertext).not.toContain(PLAINTEXT);
    expect(decryptSshSecret(sealed.ciphertext, context, KEY)).toBe(PLAINTEXT);
  });

  it("uses a fresh IV for every seal", () => {
    const first = encryptSshSecret(PLAINTEXT, context, KEY);
    const second = encryptSshSecret(PLAINTEXT, context, KEY);
    expect(first.ciphertext).not.toBe(second.ciphertext);
  });

  it("refuses another row, table or key version", () => {
    const { ciphertext } = encryptSshSecret(PLAINTEXT, context, KEY);
    for (const other of [
      { ...context, id: "key-2" },
      { ...context, kind: "ssh_ca_key" as const },
      { ...context, version: 2 },
    ]) {
      expect(() => decryptSshSecret(ciphertext, other, KEY)).toThrow(
        "Unable to decrypt SSH secret",
      );
    }
  });

  it("refuses a different master key before decrypting", () => {
    const { ciphertext } = encryptSshSecret(PLAINTEXT, context, KEY);
    expect(() => decryptSshSecret(ciphertext, context, OTHER_KEY)).toThrow(
      "different master key",
    );
    // A forged header naming the other kid still fails authentication.
    const forged = ciphertext.replace(KEY.kid, OTHER_KEY.kid);
    expect(() => decryptSshSecret(forged, context, OTHER_KEY)).toThrow(
      "Unable to decrypt SSH secret",
    );
  });

  it("refuses tampered and malformed envelopes", () => {
    const { ciphertext } = encryptSshSecret(PLAINTEXT, context, KEY);
    const parts = ciphertext.split(":");
    const body = parts[4] ?? "";
    const flipped = `${body[0] === "A" ? "B" : "A"}${body.slice(1)}`;
    expect(() =>
      decryptSshSecret([...parts.slice(0, 4), flipped].join(":"), context, KEY),
    ).toThrow("Unable to decrypt SSH secret");
    expect(() => decryptSshSecret(`${ciphertext}:x`, context, KEY)).toThrow(
      "Invalid encrypted SSH secret",
    );
    expect(() =>
      decryptSshSecret(ciphertext.replace("sshv1", "v1"), context, KEY),
    ).toThrow("Invalid encrypted SSH secret");
  });
});
