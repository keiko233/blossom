import {
  gatewaySessionTicketClaimsSchema,
  localBridgeTargetTicketClaimsSchema,
} from "@blossom/contracts/ssh";
import { createPublicKey, randomUUID, verify } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  deriveSshTicketSigner,
  mintGatewaySessionTicket,
  mintGatewayTicketId,
  mintLocalBridgeTargetTicket,
  sshTicketSigningPublicKey,
  verifyGatewayTicketId,
  verifySshTicket,
} from "./ssh-tickets";

// Test-only key: 32 bytes of 0x11.
const signer = deriveSshTicketSigner(Buffer.alloc(32, 0x11));
const now = new Date("2026-11-29T12:00:00Z");
const nowSeconds = Math.floor(now.getTime() / 1000);

const target = {
  host: "203.0.113.7",
  port: 22,
  username: "blossom-ops",
  pinnedHostKeys: [
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOc2/k3Zcoe35yAuzWq5Tn151YAQABrtVXrA5EXlKBfn",
  ],
  auth: { strategy: "ca" as const },
};

const gatewayInput = {
  gatewayId: "gateway-1",
  serverId: "server-1",
  channelKind: "pty" as const,
  adminUserId: "admin-1",
  authSessionId: "session-1",
  target,
};

/**
 * A line-for-line mirror of `verify_jws` + `TicketVerifier::verify` +
 * `validate_claims` in `crates/blossom-ssh-gateway/src/ticket.rs`, using only
 * the raw 32-byte key an operator passes as `--ticket-public-key`. If the
 * control plane's format drifts from what the gateway accepts, this fails.
 */
function verifyLikeGateway(
  token: string,
  rawPublicKey: string,
  audience: string,
  now: number,
): Record<string, unknown> {
  if (token.length > 16 * 1024) throw new Error("Malformed");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Malformed");
  const [headerPart, payloadPart, signaturePart] = parts as [
    string,
    string,
    string,
  ];
  const header = JSON.parse(
    Buffer.from(headerPart, "base64url").toString("utf8"),
  ) as { alg?: unknown; crit?: unknown };
  if (header.alg !== "EdDSA" || header.crit !== undefined) {
    throw new Error("UnsupportedAlgorithm");
  }
  // The gateway decodes with URL_SAFE_NO_PAD: padding or `+`/`/` would fail.
  for (const part of parts) {
    if (!/^[A-Za-z0-9_-]*$/.test(part)) throw new Error("Malformed");
  }
  const key = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: rawPublicKey },
    format: "jwk",
  });
  const valid = verify(
    null,
    Buffer.from(token.slice(0, token.length - signaturePart.length - 1)),
    key,
    Buffer.from(signaturePart, "base64url"),
  );
  if (!valid) throw new Error("BadSignature");
  const ticket = JSON.parse(
    Buffer.from(payloadPart, "base64url").toString("utf8"),
  ) as Record<string, unknown> & {
    aud: string;
    exp: number;
    jti: string;
    serverId: string;
    channelKind: string;
    adminUserId: string;
    authSessionId: string;
    command?: string;
    target: {
      host: string;
      port: number;
      username: string;
      pinnedHostKeys: string[];
      auth: { strategy: string; publicKey?: string };
    };
  };
  if (ticket.aud !== audience) throw new Error("WrongAudience");
  if (!Number.isInteger(ticket.exp) || ticket.exp <= now) {
    throw new Error("Expired");
  }
  if (ticket.exp - now > 300) throw new Error("LifetimeTooLong");
  const bounded = (value: unknown, max: number) =>
    typeof value === "string" && value.length > 0 && value.length <= max;
  const channelOk = ["pty", "exec", "sftp"].includes(ticket.channelKind);
  const strategyOk =
    ticket.target.auth.strategy === "ca" ||
    (ticket.target.auth.strategy === "static_key" &&
      typeof ticket.target.auth.publicKey === "string");
  const valid2 =
    ticket.jti.length >= 8 &&
    ticket.jti.length <= 128 &&
    bounded(ticket.serverId, 128) &&
    bounded(ticket.adminUserId, 128) &&
    bounded(ticket.authSessionId, 256) &&
    bounded(ticket.target.host, 253) &&
    bounded(ticket.target.username, 64) &&
    Number.isInteger(ticket.target.port) &&
    ticket.target.port > 0 &&
    ticket.target.port <= 65535 &&
    ticket.target.pinnedHostKeys.length > 0 &&
    channelOk &&
    strategyOk &&
    (ticket.channelKind === "exec"
      ? bounded(ticket.command, 8 * 1024)
      : ticket.command === undefined);
  if (!valid2) throw new Error("InvalidClaims");
  return ticket;
}

describe("ssh ticket signing key", () => {
  it("is deterministic from the master key and exports a pinnable key", () => {
    const other = deriveSshTicketSigner(Buffer.alloc(32, 0x11));
    const exported = sshTicketSigningPublicKey(signer);
    expect(exported.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+=*$/);
    expect(exported.fingerprintSha256).toMatch(/^SHA256:/);
    // `--ticket-public-key` takes the raw 32-byte key in base64url.
    expect(Buffer.from(exported.rawPublicKey, "base64url")).toHaveLength(32);
    expect(exported.rawPublicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(sshTicketSigningPublicKey(other)).toEqual(exported);
    expect(() => deriveSshTicketSigner(Buffer.alloc(31))).toThrow(/32-byte/);
  });
});

describe("gateway wire compatibility", () => {
  const raw = sshTicketSigningPublicKey(signer).rawPublicKey;

  it("signs tickets the Rust gateway verifier accepts", () => {
    const { ticket, claims } = mintGatewaySessionTicket(gatewayInput, {
      now,
      signer,
    });
    const header = JSON.parse(
      Buffer.from(ticket.split(".")[0]!, "base64url").toString("utf8"),
    );
    expect(header).toEqual({ alg: "EdDSA", typ: "JWT" });
    const decoded = verifyLikeGateway(ticket, raw, "gateway-1", nowSeconds);
    expect(decoded).toEqual(claims);
    expect(decoded).toMatchObject({
      channelKind: "pty",
      target: { auth: { strategy: "ca" }, port: 22 },
    });
    expect(decoded).not.toHaveProperty("channel");
  });

  it("serializes static-key and exec tickets in the gateway's tagged shape", () => {
    const { ticket } = mintGatewaySessionTicket(
      {
        ...gatewayInput,
        channelKind: "exec",
        command: "uptime",
        target: {
          ...target,
          auth: {
            strategy: "static_key",
            publicKey:
              "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOc2/k3Zcoe35yAuzWq5Tn151YAQABrtVXrA5EXlKBfn",
          },
        },
      },
      { now, signer },
    );
    const decoded = verifyLikeGateway(ticket, raw, "gateway-1", nowSeconds);
    expect(decoded).toMatchObject({
      channelKind: "exec",
      command: "uptime",
      target: { auth: { strategy: "static_key" } },
    });
  });

  it("is rejected by the gateway verifier when forged or misaddressed", () => {
    const { ticket } = mintGatewaySessionTicket(gatewayInput, {
      now,
      signer,
    });
    const otherRaw = sshTicketSigningPublicKey(
      deriveSshTicketSigner(Buffer.alloc(32, 0x22)),
    ).rawPublicKey;
    expect(() =>
      verifyLikeGateway(ticket, otherRaw, "gateway-1", nowSeconds),
    ).toThrow("BadSignature");
    expect(() =>
      verifyLikeGateway(ticket, raw, "gateway-2", nowSeconds),
    ).toThrow("WrongAudience");
    expect(() =>
      verifyLikeGateway(ticket, raw, "gateway-1", nowSeconds + 61),
    ).toThrow("Expired");
  });

  it("signs local-bridge tickets for the bridge's audience", () => {
    const { ticket } = mintLocalBridgeTargetTicket(
      { serverId: "server-1", targetIp: "192.168.1.20", targetPort: 22 },
      { now, signer },
    );
    const [headerPart, payloadPart] = ticket.split(".");
    expect(
      JSON.parse(Buffer.from(headerPart!, "base64url").toString("utf8")).alg,
    ).toBe("EdDSA");
    expect(
      JSON.parse(Buffer.from(payloadPart!, "base64url").toString("utf8")),
    ).toMatchObject({
      aud: "blossom-local-bridge",
      targetIp: "192.168.1.20",
      targetPort: 22,
    });
  });
});

describe("self-authenticating gateway ticket ids", () => {
  const binding = {
    gatewayId: "gateway-1",
    serverId: "server-1",
    authSessionId: "session-1",
    adminUserId: "admin-1",
  };

  it("fits the gateway's jti bound and round-trips channel and expiry", () => {
    const jti = mintGatewayTicketId(
      binding,
      "sftp",
      nowSeconds + 60,
      signer.jtiKey,
    );
    expect(jti.length).toBeGreaterThanOrEqual(8);
    expect(jti.length).toBeLessThanOrEqual(128);
    expect(jti).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(verifyGatewayTicketId(jti, binding, signer.jtiKey)).toEqual({
      channelKind: "sftp",
      exp: nowSeconds + 60,
    });
  });

  it("rejects ids replayed under another gateway, server, session or user", () => {
    const jti = mintGatewayTicketId(
      binding,
      "pty",
      nowSeconds + 60,
      signer.jtiKey,
    );
    for (const changed of [
      { ...binding, gatewayId: "gateway-2" },
      { ...binding, serverId: "server-2" },
      { ...binding, authSessionId: "session-2" },
      { ...binding, adminUserId: "admin-2" },
    ]) {
      expect(verifyGatewayTicketId(jti, changed, signer.jtiKey)).toBeNull();
    }
    expect(
      verifyGatewayTicketId(
        jti,
        binding,
        deriveSshTicketSigner(Buffer.alloc(32, 0x22)).jtiKey,
      ),
    ).toBeNull();
  });

  it("rejects edited channels, expiries and malformed ids", () => {
    const jti = mintGatewayTicketId(
      binding,
      "sftp",
      nowSeconds + 60,
      signer.jtiKey,
    );
    const parts = jti.split(".");
    const escalated = [parts[0], "pty", ...parts.slice(2)].join(".");
    const extended = [
      parts[0],
      parts[1],
      String(nowSeconds + 9999),
      ...parts.slice(3),
    ].join(".");
    for (const bad of [
      escalated,
      extended,
      "g1.pty",
      randomUUID(),
      `${jti}x`,
    ]) {
      expect(verifyGatewayTicketId(bad, binding, signer.jtiKey)).toBeNull();
    }
  });

  it("mints production gateway tickets with a bound id", () => {
    const { claims } = mintGatewaySessionTicket(gatewayInput, { now, signer });
    expect(
      verifyGatewayTicketId(
        claims.jti,
        {
          gatewayId: claims.aud,
          serverId: claims.serverId,
          authSessionId: claims.authSessionId,
          adminUserId: claims.adminUserId,
        },
        signer.jtiKey,
      ),
    ).toEqual({ channelKind: "pty", exp: claims.exp });
  });
});

describe("gateway session tickets", () => {
  it("round trips claims with the gateway audience and short lifetime", () => {
    const { ticket, claims } = mintGatewaySessionTicket(gatewayInput, {
      now,
      ttlSeconds: 30,
      jti: "ticket-0001",
      signer,
    });
    expect(ticket.split(".")).toHaveLength(3);
    expect(claims).toMatchObject({
      iss: "blossom",
      aud: "gateway-1",
      jti: "ticket-0001",
      serverId: "server-1",
      channelKind: "pty",
      adminUserId: "admin-1",
      authSessionId: "session-1",
    });
    expect(
      verifySshTicket(ticket, gatewaySessionTicketClaimsSchema, {
        now,
        signer,
        audience: "gateway-1",
        serverId: "server-1",
      }),
    ).toEqual(claims);
  });

  it("rejects tampering, expiry, wrong audience and wrong server", () => {
    const { ticket } = mintGatewaySessionTicket(gatewayInput, {
      now,
      ttlSeconds: 10,
      signer,
    });
    const [header, payload, signature] = ticket.split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({
        ...gatewaySessionTicketClaimsSchema.parse(
          JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")),
        ),
        serverId: "server-2",
      }),
    ).toString("base64url");
    expect(() =>
      verifySshTicket(
        `${header}.${forgedPayload}.${signature}`,
        gatewaySessionTicketClaimsSchema,
        { now, signer },
      ),
    ).toThrow(/signature/);
    expect(() =>
      verifySshTicket(ticket, gatewaySessionTicketClaimsSchema, {
        now: new Date(now.getTime() + 11_000),
        signer,
      }),
    ).toThrow(/expired/);
    expect(() =>
      verifySshTicket(ticket, gatewaySessionTicketClaimsSchema, {
        now,
        signer,
        audience: "gateway-2",
      }),
    ).toThrow(/audience/);
    expect(() =>
      verifySshTicket(ticket, gatewaySessionTicketClaimsSchema, {
        now,
        signer,
        serverId: "server-2",
      }),
    ).toThrow(/server/);
  });

  it("rejects TTL above the contract maximum", () => {
    expect(() =>
      mintGatewaySessionTicket(gatewayInput, { now, ttlSeconds: 61, signer }),
    ).toThrow(/TTL/);
    expect(() =>
      mintGatewaySessionTicket(gatewayInput, { now, ttlSeconds: 0, signer }),
    ).toThrow(/TTL/);
  });

  it("rejects the legacy non-EdDSA header", () => {
    const { ticket } = mintGatewaySessionTicket(gatewayInput, { now, signer });
    const [, payload, signature] = ticket.split(".");
    const legacy = Buffer.from(
      JSON.stringify({ alg: "Ed25519", typ: "blossom-ssh-ticket" }),
    ).toString("base64url");
    expect(() =>
      verifySshTicket(
        `${legacy}.${payload}.${signature}`,
        gatewaySessionTicketClaimsSchema,
        { now, signer },
      ),
    ).toThrow(/header/);
  });

  it("rejects tickets signed with another key", () => {
    const { ticket } = mintGatewaySessionTicket(gatewayInput, { now, signer });
    expect(() =>
      verifySshTicket(ticket, gatewaySessionTicketClaimsSchema, {
        now,
        signer: deriveSshTicketSigner(Buffer.alloc(32, 0x22)),
      }),
    ).toThrow(/signature/);
  });
});

describe("local bridge target tickets", () => {
  it("binds a target IP, port and server", () => {
    const { ticket, claims } = mintLocalBridgeTargetTicket(
      { serverId: "server-1", targetIp: "203.0.113.10", targetPort: 2222 },
      { now, signer },
    );
    expect(claims.aud).toBe("blossom-local-bridge");
    expect(
      verifySshTicket(ticket, localBridgeTargetTicketClaimsSchema, {
        now,
        signer,
        audience: "blossom-local-bridge",
        serverId: "server-1",
      }),
    ).toMatchObject({ targetIp: "203.0.113.10", targetPort: 2222 });
  });

  it("rejects malformed tokens and invalid target ports", () => {
    expect(() =>
      mintLocalBridgeTargetTicket(
        { serverId: "server-1", targetIp: "not-an-ip", targetPort: 22 },
        { now, signer },
      ),
    ).toThrow();
    expect(() =>
      verifySshTicket("not-a-ticket", localBridgeTargetTicketClaimsSchema, {
        now,
        signer,
      }),
    ).toThrow(/Invalid SSH ticket/);
    expect(() =>
      verifySshTicket(
        `a.${randomUUID()}.b`,
        localBridgeTargetTicketClaimsSchema,
        {
          now,
          signer,
        },
      ),
    ).toThrow(/Invalid SSH ticket/);
  });
});
