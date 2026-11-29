import { describe, expect, it } from "vitest";

import {
  BROWSER_SSH_BRIDGE_PATH,
  browserSshBridgeUrl,
  browserSshBrowserFamily,
  discardEphemeralSshBootstrapPassword,
  encodeSshEd25519PublicKey,
  generateBrowserSshKeyPair,
  holdEphemeralSshBootstrapPassword,
  queryLoopbackPermission,
  takeEphemeralSshBootstrapPassword,
} from "./browser-ssh";

describe("browser SSH bridge helper", () => {
  it("only builds loopback bridge URLs", () => {
    expect(browserSshBridgeUrl()).toBe(
      `ws://127.0.0.1:47022${BROWSER_SSH_BRIDGE_PATH}`,
    );
    expect(browserSshBridgeUrl(47_023, "localhost")).toContain(
      "ws://localhost:47023",
    );
    expect(() => browserSshBridgeUrl(22, "example.com")).toThrow();
    expect(() => browserSshBridgeUrl(0)).toThrow();
  });

  it("generates a non-extractable Ed25519 key and OpenSSH public key", async () => {
    const keyPair = await generateBrowserSshKeyPair();

    expect(keyPair.privateKey.extractable).toBe(false);
    expect(keyPair.publicKeyRaw).toHaveLength(32);
    expect(keyPair.publicKeyLine).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+=*$/);
    expect(keyPair.fingerprintSha256).toMatch(
      /^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/,
    );
    expect(encodeSshEd25519PublicKey(keyPair.publicKeyRaw)).toHaveLength(51);
  });

  it("classifies browsers for targeted compatibility notices", () => {
    expect(
      browserSshBrowserFamily(
        "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/145.0 Safari/537.36",
      ),
    ).toBe("chromium");
    expect(
      browserSshBrowserFamily(
        "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15",
      ),
    ).toBe("safari");
    expect(browserSshBrowserFamily("Mozilla/5.0 Firefox/134.0")).toBe(
      "firefox",
    );
  });

  it("treats an unrecognized loopback permission as prompt", async () => {
    await expect(queryLoopbackPermission()).resolves.toBe("prompt");
  });

  it("hands an ephemeral bootstrap secret off exactly once", () => {
    holdEphemeralSshBootstrapPassword("server-1", "temporary");
    expect(takeEphemeralSshBootstrapPassword("server-1")).toBe("temporary");
    expect(takeEphemeralSshBootstrapPassword("server-1")).toBeUndefined();

    holdEphemeralSshBootstrapPassword("server-2", "temporary");
    discardEphemeralSshBootstrapPassword("server-2");
    expect(takeEphemeralSshBootstrapPassword("server-2")).toBeUndefined();
  });
});
