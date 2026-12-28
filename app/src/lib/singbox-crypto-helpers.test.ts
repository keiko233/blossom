import { createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  BLOSSOM_VLESS_FLOW_SETTING_KEY,
  deriveRealityPublicKey,
  extractVlessUserFlow,
  generateRealityKeyPair,
  generateRealityShortId,
  generateShadowsocksKey,
  stripBlossomNodeMetaSettings,
} from "./singbox-crypto-helpers";

const PKCS8_X25519_PREFIX = Buffer.from(
  "302e020100300506032b656e04220420",
  "hex",
);

function nodeCryptoRealityPublicKey(privateKeyB64url: string): string {
  const raw = Buffer.from(privateKeyB64url, "base64url");
  const priv = createPrivateKey({
    key: Buffer.concat([PKCS8_X25519_PREFIX, raw]),
    format: "der",
    type: "pkcs8",
  });
  const spki = createPublicKey(priv).export({ type: "spki", format: "der" });
  return Buffer.from(spki.subarray(-32)).toString("base64url");
}

describe("singbox-crypto-helpers", () => {
  it("matches RFC 7748 §6.1 X25519 base-point test vector", () => {
    const rfcPrivHex =
      "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a";
    const expectedPubHex =
      "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a";
    const privB64Url = Buffer.from(rfcPrivHex, "hex").toString("base64url");
    const pubB64Url = deriveRealityPublicKey(privB64Url);
    expect(pubB64Url).not.toBeNull();
    expect(Buffer.from(pubB64Url!, "base64url").toString("hex")).toBe(
      expectedPubHex,
    );
  });

  it("matches node:crypto X25519 bit-for-bit across 32 random keys", () => {
    for (let i = 0; i < 32; i++) {
      const rawPriv = randomBytes(32).toString("base64url");
      expect(deriveRealityPublicKey(rawPriv)).toBe(
        nodeCryptoRealityPublicKey(rawPriv),
      );

      const pair = generateRealityKeyPair();
      expect(pair.publicKey).toBe(nodeCryptoRealityPublicKey(pair.privateKey));
      expect(deriveRealityPublicKey(pair.privateKey)).toBe(pair.publicKey);
    }
  });

  it("rejects malformed or wrong-length Reality private keys", () => {
    expect(deriveRealityPublicKey("")).toBeNull();
    expect(deriveRealityPublicKey("abc")).toBeNull();
    expect(deriveRealityPublicKey("not valid base64!!")).toBeNull();
  });

  it("generates valid Reality short_id and Shadowsocks-2022 PSKs", () => {
    const sid = generateRealityShortId(8);
    expect(sid).toMatch(/^[0-9a-f]{16}$/);

    const ss128 = generateShadowsocksKey("2022-blake3-aes-128-gcm");
    expect(Buffer.from(ss128, "base64").length).toBe(16);

    const ss256 = generateShadowsocksKey("2022-blake3-aes-256-gcm");
    expect(Buffer.from(ss256, "base64").length).toBe(32);
  });

  it("extracts and strips Blossom VLESS user flow metadata safely", () => {
    const settings = {
      tls: { enabled: true },
      [BLOSSOM_VLESS_FLOW_SETTING_KEY]: "xtls-rprx-vision",
    };
    expect(extractVlessUserFlow("vless", settings)).toBe("xtls-rprx-vision");
    expect(extractVlessUserFlow("trojan", settings)).toBeUndefined();

    const stripped = stripBlossomNodeMetaSettings(settings);
    expect(stripped).toEqual({ tls: { enabled: true } });
    expect(BLOSSOM_VLESS_FLOW_SETTING_KEY in stripped).toBe(false);
  });
});
