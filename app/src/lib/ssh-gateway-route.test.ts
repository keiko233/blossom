import {
  sshGatewayAuthorityResponseSchema,
  sshGatewaySignResponseSchema,
} from "@blossom/contracts/ssh";
import { describe, expect, it, vi } from "vitest";

import {
  type GatewayRouteDependencies,
  type GatewayServerProfile,
  handleGatewayAuthority,
  handleGatewayCertificate,
  handleGatewaySign,
  parseSshUserAuthSignedData,
} from "./ssh-gateway-route";
import { generateSshEd25519KeyPair, sshEd25519Signature } from "./ssh-keygen";
import { deriveSshTicketSigner, mintGatewayTicketId } from "./ssh-tickets";

const signer = deriveSshTicketSigner(Buffer.alloc(32, 0x11));
const now = new Date("2026-11-29T12:00:00Z");
const nowSeconds = Math.floor(now.getTime() / 1000);
const staticKey = generateSshEd25519KeyPair();

const binding = {
  gatewayId: "gw_test",
  serverId: "srv_1",
  authSessionId: "ses_1",
  adminUserId: "usr_1",
};

function sshString(value: Buffer | string): Buffer {
  const bytes = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function userAuthPayload(
  options: { username?: string; blob?: Buffer; trailing?: boolean } = {},
): Buffer {
  return Buffer.concat([
    sshString(Buffer.alloc(32, 0xab)),
    Buffer.from([50]),
    sshString(options.username ?? "blossom-ops"),
    sshString("ssh-connection"),
    sshString("publickey"),
    Buffer.from([1]),
    sshString("ssh-ed25519"),
    sshString(options.blob ?? staticKey.publicKeyBlob),
    ...(options.trailing ? [Buffer.from([0])] : []),
  ]);
}

function profile(
  overrides: Partial<GatewayServerProfile> = {},
): GatewayServerProfile {
  return {
    serverEnabled: true,
    sshEnabled: true,
    username: "blossom-ops",
    authStrategy: "ca",
    sshKeyId: null,
    staticPublicKey: null,
    ...overrides,
  };
}

function dependencies(
  overrides: Partial<GatewayRouteDependencies> = {},
): GatewayRouteDependencies {
  return {
    authenticateGateway: async (request) =>
      request.headers.get("authorization") === "Bearer sgg_test"
        ? { id: "gw_test", egressIp: "198.51.100.4" }
        : null,
    loadAdminSession: async (authSessionId) =>
      authSessionId === "ses_1" ? { userId: "usr_1" } : null,
    loadServerProfile: async () => profile(),
    signCertificate: vi.fn(async (input) => ({
      certificate: "ssh-ed25519-cert-v01@openssh.com AAAA",
      keyId: `admin:${input.adminUserId}:${input.authSessionId}`,
      principals: [`blossom:${input.serverId}`],
      validAfter: nowSeconds,
      validBefore: nowSeconds + 300,
      caFingerprintSha256: `SHA256:${"A".repeat(43)}`,
    })),
    signUserAuth: vi.fn(async ({ signedData }) => ({
      signature: sshEd25519Signature(
        signedData,
        staticKey.privateKeyPem,
      ).toString("base64"),
    })),
    ticketSigner: () => signer,
    now: () => now,
    ...overrides,
  };
}

function post(path: string, body: unknown, token = "sgg_test"): Request {
  return new Request(`https://blossom.example.com/api/gateway/v1/${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function session(
  channel: "pty" | "sftp" | "exec" = "pty",
  exp = nowSeconds + 60,
) {
  return {
    gatewayId: "gw_test",
    jti: mintGatewayTicketId(binding, channel, exp, signer.jtiKey),
    serverId: "srv_1",
    authSessionId: "ses_1",
  };
}

describe("POST /api/gateway/v1/authority", () => {
  it("authorizes the exact body control_plane.rs serializes", async () => {
    const response = await handleGatewayAuthority(
      post("authority", {
        ...session("pty"),
        adminUserId: "usr_1",
        channelKind: "pty",
      }),
      dependencies(),
    );
    expect(response.status).toBe(200);
    const body = sshGatewayAuthorityResponseSchema.parse(await response.json());
    expect(body).toEqual({ authorized: true });
  });

  it("keeps authorizing after the ticket expired while the session lives", async () => {
    const response = await handleGatewayAuthority(
      post("authority", {
        ...session("pty", nowSeconds - 3600),
        adminUserId: "usr_1",
        channelKind: "pty",
      }),
      dependencies(),
    );
    expect(await response.json()).toEqual({ authorized: true });
  });

  it("reports revocation when the session, server or user no longer matches", async () => {
    const body = {
      ...session("pty"),
      adminUserId: "usr_1",
      channelKind: "pty",
    };
    for (const deps of [
      dependencies({ loadAdminSession: async () => null }),
      dependencies({
        loadServerProfile: async () => profile({ sshEnabled: false }),
      }),
      dependencies({
        loadServerProfile: async () => profile({ serverEnabled: false }),
      }),
      dependencies({ loadAdminSession: async () => ({ userId: "usr_other" }) }),
    ]) {
      const response = await handleGatewayAuthority(
        post("authority", body),
        deps,
      );
      expect(await response.json()).toEqual({
        authorized: false,
        reason: "authorization_revoked",
      });
    }
  });

  it("refuses a forged jti, a wrong channel and another gateway's ticket", async () => {
    const forged = await handleGatewayAuthority(
      post("authority", {
        ...session("pty"),
        jti: "jti_000001",
        adminUserId: "usr_1",
        channelKind: "pty",
      }),
      dependencies(),
    );
    expect(forged.status).toBe(401);
    const escalated = await handleGatewayAuthority(
      post("authority", {
        ...session("sftp"),
        adminUserId: "usr_1",
        channelKind: "pty",
      }),
      dependencies(),
    );
    expect(escalated.status).toBe(401);
    const otherGateway = await handleGatewayAuthority(
      post("authority", {
        ...session("pty"),
        gatewayId: "gw_other",
        adminUserId: "usr_1",
        channelKind: "pty",
      }),
      dependencies(),
    );
    expect(otherGateway.status).toBe(403);
  });

  it("rejects missing gateway credentials and malformed bodies", async () => {
    const unauthorized = await handleGatewayAuthority(
      post("authority", {}, "agent-token"),
      dependencies(),
    );
    expect(unauthorized.status).toBe(401);
    const malformed = await handleGatewayAuthority(
      post("authority", { ...session(), channelKind: "shell" }),
      dependencies(),
    );
    expect(malformed.status).toBe(400);
  });
});

describe("POST /api/gateway/v1/certificate", () => {
  it("issues a certificate bound to the ticket's admin, server and egress", async () => {
    const deps = dependencies();
    const response = await handleGatewayCertificate(
      post("certificate", {
        ...session("pty"),
        publicKey: staticKey.publicKey,
      }),
      deps,
    );
    expect(response.status).toBe(200);
    expect((await response.json()).certificate).toMatch(
      /^ssh-ed25519-cert-v01@openssh\.com /,
    );
    expect(deps.signCertificate).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId: "srv_1",
        adminUserId: "usr_1",
        sourceAddress: "198.51.100.4",
        permitPty: true,
      }),
    );
  });

  it("omits permit-pty for sftp tickets", async () => {
    const deps = dependencies();
    await handleGatewayCertificate(
      post("certificate", {
        ...session("sftp"),
        publicKey: staticKey.publicKey,
      }),
      deps,
    );
    expect(deps.signCertificate).toHaveBeenCalledWith(
      expect.objectContaining({ permitPty: false }),
    );
  });

  it("refuses after the signing window and for static-key servers", async () => {
    const late = await handleGatewayCertificate(
      post("certificate", {
        ...session("pty", nowSeconds - 61),
        publicKey: staticKey.publicKey,
      }),
      dependencies(),
    );
    expect(late.status).toBe(401);
    const staticServer = await handleGatewayCertificate(
      post("certificate", {
        ...session("pty"),
        publicKey: staticKey.publicKey,
      }),
      dependencies({
        loadServerProfile: async () =>
          profile({ authStrategy: "static_key", sshKeyId: "key_1" }),
      }),
    );
    expect(staticServer.status).toBe(409);
  });
});

describe("POST /api/gateway/v1/sign", () => {
  const staticProfile = () =>
    profile({
      authStrategy: "static_key",
      sshKeyId: "key_1",
      staticPublicKey: staticKey.publicKey,
    });

  it("returns only the OpenSSH signature blob for a bound userauth payload", async () => {
    const deps = dependencies({
      loadServerProfile: async () => staticProfile(),
    });
    const response = await handleGatewaySign(
      post("sign", {
        ...session("pty"),
        publicKey: staticKey.publicKey,
        hashAlg: null,
        payload: userAuthPayload().toString("base64"),
      }),
      deps,
    );
    expect(response.status).toBe(200);
    const body = sshGatewaySignResponseSchema.parse(await response.json());
    const blob = Buffer.from(body.signature, "base64");
    // string("ssh-ed25519") || string(64-byte signature), as append_signature expects.
    expect(blob.readUInt32BE(0)).toBe(11);
    expect(blob.subarray(4, 15).toString()).toBe("ssh-ed25519");
    expect(blob.readUInt32BE(15)).toBe(64);
    expect(blob).toHaveLength(4 + 11 + 4 + 64);
    expect(deps.signUserAuth).toHaveBeenCalledWith(
      expect.objectContaining({ sshKeyId: "key_1" }),
    );
  });

  it("refuses arbitrary blobs, other users, other keys and RSA hashes", async () => {
    const other = generateSshEd25519KeyPair();
    const cases: [unknown, number][] = [
      [{ payload: Buffer.from("arbitrary").toString("base64") }, 400],
      [
        { payload: userAuthPayload({ username: "root" }).toString("base64") },
        400,
      ],
      [
        { payload: userAuthPayload({ trailing: true }).toString("base64") },
        400,
      ],
      [
        {
          payload: userAuthPayload({ blob: other.publicKeyBlob }).toString(
            "base64",
          ),
        },
        400,
      ],
      [{ publicKey: other.publicKey }, 403],
      [{ hashAlg: "sha256" }, 409],
    ];
    for (const [override, status] of cases) {
      const deps = dependencies({
        loadServerProfile: async () => staticProfile(),
      });
      const response = await handleGatewaySign(
        post("sign", {
          ...session("pty"),
          publicKey: staticKey.publicKey,
          hashAlg: null,
          payload: userAuthPayload().toString("base64"),
          ...(override as object),
        }),
        deps,
      );
      expect(response.status, JSON.stringify(override)).toBe(status);
      expect(deps.signUserAuth).not.toHaveBeenCalled();
    }
  });

  it("refuses CA-configured servers", async () => {
    const response = await handleGatewaySign(
      post("sign", {
        ...session("pty"),
        publicKey: staticKey.publicKey,
        hashAlg: null,
        payload: userAuthPayload().toString("base64"),
      }),
      dependencies(),
    );
    expect(response.status).toBe(409);
  });
});

describe("parseSshUserAuthSignedData", () => {
  it("parses a publickey request and rejects truncation", () => {
    const parsed = parseSshUserAuthSignedData(userAuthPayload());
    expect(parsed).toMatchObject({
      username: "blossom-ops",
      algorithm: "ssh-ed25519",
    });
    expect(parsed?.sessionIdentifier).toHaveLength(32);
    const full = userAuthPayload();
    expect(
      parseSshUserAuthSignedData(full.subarray(0, full.length - 1)),
    ).toBeNull();
  });
});
