/**
 * Browser- and Server-safe cryptographic & protocol helpers for sing-box.
 *
 * Uses zero `node:*` imports so React forms (`schema-field.tsx`) and server
 * compilers (`singbox-client-config.ts`, `peer-protocol-adapter.ts`,
 * `singbox-users.ts`) share one verified implementation.
 */

const CURVE25519_P = (1n << 255n) - 19n;
const CURVE25519_A24 = 121665n;

export const VLESS_USER_FLOW_VALUES = ["xtls-rprx-vision"] as const;
export type VlessUserFlow = (typeof VLESS_USER_FLOW_VALUES)[number];

/** Node-level settings field stored on VLESS nodes and stripped from sing-box inbound JSON. */
export const BLOSSOM_VLESS_FLOW_SETTING_KEY = "blossom_user_flow" as const;

function modP(value: bigint): bigint {
  const r = value % CURVE25519_P;
  return r < 0n ? r + CURVE25519_P : r;
}

function modPowP(base: bigint, exp: bigint): bigint {
  let result = 1n;
  let b = modP(base);
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      result = modP(result * b);
    }
    b = modP(b * b);
    e >>= 1n;
  }
  return result;
}

function cswap(swap: bigint, a: bigint, b: bigint): readonly [bigint, bigint] {
  const mask = swap === 1n ? a ^ b : 0n;
  return [a ^ mask, b ^ mask];
}

/** Encodes bytes into standard Base64 without `node:buffer`. */
export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

/** Encodes bytes into unpadded Base64URL (sing-box Reality key format). */
export function encodeBase64UrlUnpadded(bytes: Uint8Array): string {
  return encodeBase64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/** Decodes padded or unpadded Base64URL into bytes, or null if malformed. */
export function decodeBase64Url(input: string): Uint8Array | null {
  const trimmed = input.trim();
  if (!trimmed || !/^[A-Za-z0-9_-]+={0,2}$/.test(trimmed)) {
    return null;
  }
  const b64 = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (b64.length % 4)) % 4;
  if (padLen === 3) return null;
  try {
    const binary = atob(b64 + "=".repeat(padLen));
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Pure RFC 7748 X25519 base-point scalar multiplication (`X25519(k, 9)`).
 * Accepts a 32-byte private key and returns the 32-byte public key.
 */
export function x25519PublicKeyFromPrivateBytes(
  privateKey: Uint8Array,
): Uint8Array {
  if (privateKey.length !== 32) {
    throw new Error("X25519 private key must be 32 bytes");
  }
  const clamped = new Uint8Array(privateKey);
  clamped[0] = clamped[0]! & 248;
  clamped[31] = (clamped[31]! & 127) | 64;

  let k = 0n;
  for (let i = 0; i < 32; i++) {
    k |= BigInt(clamped[i]!) << BigInt(8 * i);
  }

  const x1 = 9n;
  let x2 = 1n;
  let z2 = 0n;
  let x3 = x1;
  let z3 = 1n;
  let swap = 0n;

  for (let t = 254; t >= 0; t--) {
    const kt = (k >> BigInt(t)) & 1n;
    swap ^= kt;
    [x2, x3] = cswap(swap, x2, x3);
    [z2, z3] = cswap(swap, z2, z3);
    swap = kt;

    const a = modP(x2 + z2);
    const aa = modP(a * a);
    const b = modP(x2 - z2);
    const bb = modP(b * b);
    const e = modP(aa - bb);
    const c = modP(x3 + z3);
    const d = modP(x3 - z3);
    const da = modP(d * a);
    const cb = modP(c * b);
    const sum = modP(da + cb);
    const diff = modP(da - cb);
    x3 = modP(sum * sum);
    z3 = modP(x1 * modP(diff * diff));
    x2 = modP(aa * bb);
    z2 = modP(e * modP(aa + modP(CURVE25519_A24 * e)));
  }

  [x2, x3] = cswap(swap, x2, x3);
  [z2, z3] = cswap(swap, z2, z3);

  const u = modP(x2 * modPowP(z2, CURVE25519_P - 2n));
  const out = new Uint8Array(32);
  let rem = u;
  for (let i = 0; i < 32; i++) {
    out[i] = Number(rem & 0xffn);
    rem >>= 8n;
  }
  return out;
}

/**
 * Synchronously derives the unpadded Base64URL Reality public key from a
 * sing-box Reality `private_key`, or returns `null` if invalid.
 */
export function deriveRealityPublicKey(
  privateKeyB64Url: string,
): string | null {
  const raw = decodeBase64Url(privateKeyB64Url);
  if (!raw || raw.length !== 32) {
    return null;
  }
  return encodeBase64UrlUnpadded(x25519PublicKeyFromPrivateBytes(raw));
}

/**
 * Generates a fresh clamped X25519 Reality keypair in sing-box's unpadded
 * Base64URL format using WebCrypto CSPRNG (`crypto.getRandomValues`).
 */
export function generateRealityKeyPair(): {
  privateKey: string;
  publicKey: string;
} {
  const priv = new Uint8Array(32);
  globalThis.crypto.getRandomValues(priv);
  priv[0] = priv[0]! & 248;
  priv[31] = (priv[31]! & 127) | 64;
  const pub = x25519PublicKeyFromPrivateBytes(priv);
  return {
    privateKey: encodeBase64UrlUnpadded(priv),
    publicKey: encodeBase64UrlUnpadded(pub),
  };
}

/** Generates a random hex Reality `short_id` (default 8 bytes = 16 hex chars). */
export function generateRealityShortId(byteLength = 8): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Generates a base64 server PSK matching the exact key length required by
 * Shadowsocks-2022 methods (16 bytes for `2022-blake3-aes-128-gcm`, 32 bytes
 * for 256-bit AEAD-2022 and classic methods).
 */
export function generateShadowsocksKey(method?: string | null): string {
  const byteLength = method === "2022-blake3-aes-128-gcm" ? 16 : 32;
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return encodeBase64(bytes);
}

/**
 * Extracts a validated VLESS per-user `flow` (`xtls-rprx-vision`) from a
 * node's stored settings object, returning `undefined` for non-VLESS or unset.
 */
export function extractVlessUserFlow(
  protocol: string,
  settings: Record<string, unknown> | null | undefined,
): VlessUserFlow | undefined {
  if (protocol !== "vless" || !settings) return undefined;
  const raw = settings[BLOSSOM_VLESS_FLOW_SETTING_KEY] ?? settings.flow;
  if (typeof raw === "string" && raw === "xtls-rprx-vision") {
    return raw;
  }
  return undefined;
}

/**
 * Strips Blossom-only metadata fields from a node's `settings` object before
 * passing the fragment to `@black-duty/sing-box-schema` inbound validation.
 */
export function stripBlossomNodeMetaSettings<T extends Record<string, unknown>>(
  settings: T,
): Omit<T, typeof BLOSSOM_VLESS_FLOW_SETTING_KEY> {
  if (!(BLOSSOM_VLESS_FLOW_SETTING_KEY in settings)) {
    return settings;
  }
  const copy = { ...settings };
  delete copy[BLOSSOM_VLESS_FLOW_SETTING_KEY];
  return copy;
}
