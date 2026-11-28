import {
  gatewaySessionTicketClaimsSchema,
  localBridgeTargetTicketClaimsSchema,
} from "@blossom/contracts/ssh";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  deriveSshTicketSigner,
  mintGatewaySessionTicket,
  mintLocalBridgeTargetTicket,
  sshTicketSigningPublicKey,
  verifySshTicket,
} from "./ssh-tickets";

// Test-only key: 32 bytes of 0x11.
const signer = deriveSshTicketSigner(Buffer.alloc(32, 0x11));
const now = new Date("2026-11-29T12:00:00Z");

const gatewayInput = {
  gatewayId: "gateway-1",
  serverId: "server-1",
  channel: "pty" as const,
  adminUserId: "admin-1",
  authSessionId: "session-1",
};

describe("ssh ticket signing key", () => {
  it("is deterministic from the master key and exports a pinnable key", () => {
    const other = deriveSshTicketSigner(Buffer.alloc(32, 0x11));
    const exported = sshTicketSigningPublicKey(signer);
    expect(exported.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+=*$/);
    expect(exported.fingerprintSha256).toMatch(/^SHA256:/);
    expect(sshTicketSigningPublicKey(other)).toEqual(exported);
    expect(() => deriveSshTicketSigner(Buffer.alloc(31))).toThrow(/32-byte/);
  });
});

describe("gateway session tickets", () => {
  it("round trips claims with the gateway audience and short lifetime", () => {
    const { ticket, claims } = mintGatewaySessionTicket(gatewayInput, {
      now,
      ttlSeconds: 30,
      jti: "ticket-1",
      signer,
    });
    expect(ticket.split(".")).toHaveLength(3);
    expect(claims).toMatchObject({
      iss: "blossom",
      aud: "gateway-1",
      jti: "ticket-1",
      serverId: "server-1",
      channel: "pty",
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
    const { ticket, claims } = mintGatewaySessionTicket(gatewayInput, {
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
    expect(
      verifySshTicket(ticket, gatewaySessionTicketClaimsSchema, {
        now: new Date(now.getTime() + 11_000),
        signer,
        allowExpired: true,
      }),
    ).toEqual(claims);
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
      mintGatewaySessionTicket(gatewayInput, {
        now,
        ttlSeconds: 61,
        signer,
      }),
    ).toThrow(/TTL/);
    expect(() =>
      mintGatewaySessionTicket(gatewayInput, {
        now,
        ttlSeconds: 0,
        signer,
      }),
    ).toThrow(/TTL/);
  });

  it("rejects tickets signed with another key", () => {
    const { ticket } = mintGatewaySessionTicket(gatewayInput, {
      now,
      signer,
    });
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
    expect(claims.aud).toBe("local-bridge");
    expect(
      verifySshTicket(ticket, localBridgeTargetTicketClaimsSchema, {
        now,
        signer,
        audience: "local-bridge",
        serverId: "server-1",
      }),
    ).toMatchObject({
      targetIp: "203.0.113.10",
      targetPort: 2222,
    });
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
