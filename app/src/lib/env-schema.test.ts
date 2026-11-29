import { describe, expect, it } from "vitest";

import {
  DatabaseDriver,
  serverEnvSchema,
  supportsInteractiveTransactions,
} from "./env-schema";

describe("bootstrap DNS environment", () => {
  const { SING_BOX_BOOTSTRAP_DNS_TYPE, SING_BOX_BOOTSTRAP_DNS_SERVER } =
    serverEnvSchema.shape;

  it("defaults to TLS on 8.8.8.8 when unset", () => {
    expect(SING_BOX_BOOTSTRAP_DNS_TYPE.parse(undefined)).toBe("tls");
    expect(SING_BOX_BOOTSTRAP_DNS_SERVER.parse(undefined)).toBe("8.8.8.8");
  });

  it("accepts IPv4 and IPv6 literal servers only", () => {
    expect(SING_BOX_BOOTSTRAP_DNS_SERVER.safeParse("223.5.5.5").success).toBe(
      true,
    );
    expect(
      SING_BOX_BOOTSTRAP_DNS_SERVER.safeParse("2400:3200::1").success,
    ).toBe(true);
    expect(
      SING_BOX_BOOTSTRAP_DNS_SERVER.safeParse("dns.example.com").success,
    ).toBe(false);
  });

  it("accepts only the supported bootstrap types", () => {
    for (const type of ["tls", "udp", "local"]) {
      expect(SING_BOX_BOOTSTRAP_DNS_TYPE.safeParse(type).success).toBe(true);
    }
    expect(SING_BOX_BOOTSTRAP_DNS_TYPE.safeParse("https").success).toBe(false);
  });
});

describe("supportsInteractiveTransactions", () => {
  it("does not call Drizzle transactions for neon-http", () => {
    expect(supportsInteractiveTransactions(DatabaseDriver.NeonHttp)).toBe(
      false,
    );
  });

  it("keeps row-lock transactions for node-postgres", () => {
    expect(supportsInteractiveTransactions(DatabaseDriver.NodePg)).toBe(true);
  });
});

describe("email environment", () => {
  const { EMAIL_PROVIDER, EMAIL_FROM, SMTP_PORT, SMTP_SECURE } =
    serverEnvSchema.shape;

  it("normalizes an empty EMAIL_PROVIDER to unset and accepts only known providers", () => {
    expect(EMAIL_PROVIDER.parse("")).toBeUndefined();
    expect(EMAIL_PROVIDER.parse(undefined)).toBeUndefined();
    for (const provider of ["resend", "smtp", "cloudflare"]) {
      expect(EMAIL_PROVIDER.parse(provider)).toBe(provider);
    }
    expect(EMAIL_PROVIDER.safeParse("mailgun").success).toBe(false);
  });

  it("keeps EMAIL_FROM optional", () => {
    expect(EMAIL_FROM.parse(undefined)).toBeUndefined();
  });

  it("coerces SMTP_PORT and enforces the 1..65535 range", () => {
    expect(SMTP_PORT.parse("")).toBeUndefined();
    expect(SMTP_PORT.parse("465")).toBe(465);
    expect(SMTP_PORT.parse(587)).toBe(587);
    expect(SMTP_PORT.safeParse("0").success).toBe(false);
    expect(SMTP_PORT.safeParse("65536").success).toBe(false);
    expect(SMTP_PORT.safeParse("465.5").success).toBe(false);
    expect(SMTP_PORT.safeParse("smtp").success).toBe(false);
  });

  it("parses SMTP_SECURE safely without treating 'false' as true", () => {
    expect(SMTP_SECURE.parse("")).toBeUndefined();
    expect(SMTP_SECURE.parse(undefined)).toBeUndefined();
    expect(SMTP_SECURE.parse("true")).toBe(true);
    expect(SMTP_SECURE.parse("false")).toBe(false);
    expect(SMTP_SECURE.parse(true)).toBe(true);
    expect(SMTP_SECURE.parse(false)).toBe(false);
    expect(SMTP_SECURE.safeParse("yes").success).toBe(false);
  });
});

describe("SSH environment", () => {
  const {
    SSH_CREDENTIAL_MASTER_KEY,
    SSH_GATEWAY_URL,
    SSH_GATEWAY_TOKEN,
    SSH_ALLOW_TARGET_CIDRS,
  } = serverEnvSchema.shape;
  // 32 bytes of 0x00 and 0xff in unpadded base64url; test values only.
  const zeroKey = "A".repeat(43);
  const onesKey = `${"_".repeat(42)}w`;

  it("accepts only a canonical 32-byte base64url master key", () => {
    expect(SSH_CREDENTIAL_MASTER_KEY.parse(undefined)).toBeUndefined();
    expect(SSH_CREDENTIAL_MASTER_KEY.parse("")).toBeUndefined();
    expect(SSH_CREDENTIAL_MASTER_KEY.parse(zeroKey)).toBe(zeroKey);
    expect(SSH_CREDENTIAL_MASTER_KEY.parse(onesKey)).toBe(onesKey);
    for (const invalid of [
      "A".repeat(42),
      "A".repeat(44),
      `${"A".repeat(43)}=`,
      `${"A".repeat(42)}B`,
      `${"A".repeat(42)}+`,
    ]) {
      expect(
        SSH_CREDENTIAL_MASTER_KEY.safeParse(invalid).success,
        invalid,
      ).toBe(false);
    }
  });

  it("requires https for the gateway except on localhost", () => {
    expect(SSH_GATEWAY_URL.parse("")).toBeUndefined();
    expect(SSH_GATEWAY_URL.parse("https://gateway.example.com")).toBe(
      "https://gateway.example.com",
    );
    expect(SSH_GATEWAY_URL.parse("http://localhost:8443")).toBe(
      "http://localhost:8443",
    );
    expect(
      SSH_GATEWAY_URL.safeParse("http://gateway.example.com").success,
    ).toBe(false);
    expect(SSH_GATEWAY_URL.safeParse("wss://gateway.example.com").success).toBe(
      false,
    );
  });

  it("parses the target allowlist into canonical CIDRs", () => {
    expect(SSH_ALLOW_TARGET_CIDRS.parse(undefined)).toEqual([]);
    expect(SSH_ALLOW_TARGET_CIDRS.parse("")).toEqual([]);
    expect(
      SSH_ALLOW_TARGET_CIDRS.parse("100.64.0.0/10, FD7A:115C:A1E0::/48"),
    ).toEqual(["100.64.0.0/10", "fd7a:115c:a1e0::/48"]);
    expect(SSH_ALLOW_TARGET_CIDRS.safeParse("10.0.0.1/8").success).toBe(false);
    expect(SSH_ALLOW_TARGET_CIDRS.safeParse("0.0.0.0/0").success).toBe(false);
    expect(SSH_ALLOW_TARGET_CIDRS.safeParse("127.0.0.0/8").success).toBe(false);
  });

  it("accepts an optional gateway bearer token but no short values", () => {
    expect(SSH_GATEWAY_TOKEN.parse(undefined)).toBeUndefined();
    expect(SSH_GATEWAY_TOKEN.parse("")).toBeUndefined();
    expect(SSH_GATEWAY_TOKEN.parse("sgg_test_token_123456")).toBe(
      "sgg_test_token_123456",
    );
    expect(SSH_GATEWAY_TOKEN.safeParse("short").success).toBe(false);
  });
});
