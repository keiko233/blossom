import { describe, expect, it } from "vitest";

import {
  gatewaySessionTicketClaimsSchema,
  isSshJumpConnectionMode,
  localBridgeTargetTicketClaimsSchema,
  type PinnedHostKey,
  pinnedHostKeySchema,
  serverSshProfileDtoSchema,
  type ServerSshProfileDTO,
  SSH_GATEWAY_API_PATHS,
  SSH_TICKET_MAX_TTL_SECONDS,
  SSH_USER_CERT_MAX_TTL_SECONDS,
  sshCertificateKeyId,
  sshFingerprintSha256Schema,
  sshGatewayAuthorityRequestSchema,
  sshGatewayAuthorityResponseSchema,
  sshGatewayCertificateRequestSchema,
  sshGatewayCertificateResponseSchema,
  sshGatewaySignRequestSchema,
  sshKeyDtoSchema,
  type SshKeyDTO,
  sshPrincipalForServer,
  sshPublicKeySchema,
} from "./ssh";

const FINGERPRINT = `SHA256:${"A".repeat(43)}`;
const PUBLIC_KEY = `ssh-ed25519 ${"A".repeat(68)} blossom@test`;
const NOW = new Date("2026-11-29T00:00:00.000Z");

const hostKey: PinnedHostKey = {
  algorithm: "ssh-ed25519",
  publicKey: "AAAAC3NzaC1lZDI1NTE5AAAAIA==",
  fingerprintSha256: FINGERPRINT,
  source: "bootstrap_upload",
  pinnedAt: NOW.toISOString(),
};

const key: SshKeyDTO = {
  id: "key-1",
  name: "Shared ops key",
  scope: "shared",
  algorithm: "ssh-ed25519",
  publicKey: PUBLIC_KEY,
  fingerprintSha256: FINGERPRINT,
  keyVersion: 1,
  createdAt: NOW,
  updatedAt: NOW,
  rotatedAt: null,
};

const profile: ServerSshProfileDTO = {
  serverId: "srv-1",
  sshEnabled: true,
  host: "203.0.113.10",
  port: 22,
  username: "blossom-ops",
  authStrategy: "ca",
  sshKeyId: null,
  privilegeProfile: "read_only",
  connectionMode: "direct",
  jumpServerId: null,
  pinnedHostKeys: [hostKey],
  status: "ready",
  detectedOs: "ubuntu 24.04",
  detectedArch: "amd64",
  detectedFirewall: "ufw",
  lastConnectedAt: NOW,
  lastErrorCode: null,
  lastErrorMessage: null,
  createdAt: NOW,
  updatedAt: NOW,
};

describe("identity helpers", () => {
  it("formats the certificate principal and KeyID", () => {
    expect(sshPrincipalForServer("srv-1")).toBe("blossom:srv-1");
    expect(sshCertificateKeyId("user-1", "sess-1")).toBe("admin:user-1:sess-1");
  });

  it("recognizes jump modes", () => {
    expect(isSshJumpConnectionMode("jump_agent")).toBe(true);
    expect(isSshJumpConnectionMode("jump_ssh")).toBe(true);
    expect(isSshJumpConnectionMode("direct")).toBe(false);
    expect(isSshJumpConnectionMode("browser_direct")).toBe(false);
  });
});

describe("key material formats", () => {
  it("accepts OpenSSH SHA256 fingerprints only", () => {
    expect(sshFingerprintSha256Schema.safeParse(FINGERPRINT).success).toBe(
      true,
    );
    expect(
      sshFingerprintSha256Schema.safeParse(`SHA256:${"A".repeat(42)}B`).success,
    ).toBe(false);
    expect(
      sshFingerprintSha256Schema.safeParse(`sha256:${"a".repeat(64)}`).success,
    ).toBe(false);
  });

  it("accepts one public key line and refuses private key material", () => {
    expect(sshPublicKeySchema.safeParse(PUBLIC_KEY).success).toBe(true);
    expect(
      sshPublicKeySchema.safeParse(`${PUBLIC_KEY}\nssh-ed25519 AAAA`).success,
    ).toBe(false);
    expect(
      sshPublicKeySchema.safeParse(
        "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----",
      ).success,
    ).toBe(false);
  });

  it("validates pinned host keys, allowing a fingerprint-only pin", () => {
    expect(pinnedHostKeySchema.safeParse(hostKey).success).toBe(true);
    const { publicKey: _publicKey, ...fingerprintOnly } = hostKey;
    expect(
      pinnedHostKeySchema.safeParse({
        ...fingerprintOnly,
        source: "manual_fingerprint",
      }).success,
    ).toBe(true);
    expect(
      pinnedHostKeySchema.safeParse({ ...hostKey, algorithm: "ssh-dss" })
        .success,
    ).toBe(false);
  });
});

describe("admin DTOs", () => {
  it("accepts the public key DTO and rejects ciphertext or kid fields", () => {
    expect(sshKeyDtoSchema.safeParse(key).success).toBe(true);
    expect(
      sshKeyDtoSchema.safeParse({ ...key, privateKeyCiphertext: "v1:x" })
        .success,
    ).toBe(false);
    expect(sshKeyDtoSchema.safeParse({ ...key, keyId: "kid" }).success).toBe(
      false,
    );
  });

  it("accepts the profile DTO and rejects the audit snapshot", () => {
    expect(serverSshProfileDtoSchema.safeParse(profile).success).toBe(true);
    expect(
      serverSshProfileDtoSchema.safeParse({
        ...profile,
        securityAuditSnapshot: {},
      }).success,
    ).toBe(false);
    expect(
      serverSshProfileDtoSchema.safeParse({
        ...profile,
        privateKeyCiphertext: "v1:x",
      }).success,
    ).toBe(false);
  });

  it("enforces jump host and static key references", () => {
    expect(
      serverSshProfileDtoSchema.safeParse({
        ...profile,
        connectionMode: "jump_ssh",
      }).success,
    ).toBe(false);
    expect(
      serverSshProfileDtoSchema.safeParse({
        ...profile,
        connectionMode: "jump_agent",
        jumpServerId: "srv-2",
      }).success,
    ).toBe(true);
    expect(
      serverSshProfileDtoSchema.safeParse({
        ...profile,
        connectionMode: "jump_ssh",
        jumpServerId: "srv-1",
      }).success,
    ).toBe(false);
    expect(
      serverSshProfileDtoSchema.safeParse({
        ...profile,
        authStrategy: "static_key",
      }).success,
    ).toBe(false);
  });
});

describe("tickets", () => {
  // The JSON shape `crates/blossom-ssh-gateway/src/ticket.rs` deserializes.
  const gatewayTicket = {
    iss: "blossom",
    aud: "gw-1",
    jti: "ticket-0001",
    iat: 1_800_000_000,
    exp: 1_800_000_030,
    serverId: "srv-1",
    channelKind: "pty",
    adminUserId: "user-1",
    authSessionId: "session-1",
    target: {
      host: "203.0.113.7",
      port: 22,
      username: "blossom-ops",
      pinnedHostKeys: [
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOc2/k3Zcoe35yAuzWq5Tn151YAQABrtVXrA5EXlKBfn",
      ],
      auth: { strategy: "ca" },
    },
  };

  it("accepts a short-lived gateway ticket in the gateway's wire shape", () => {
    expect(
      gatewaySessionTicketClaimsSchema.safeParse(gatewayTicket).success,
    ).toBe(true);
    expect(
      gatewaySessionTicketClaimsSchema.safeParse({
        ...gatewayTicket,
        target: {
          ...gatewayTicket.target,
          auth: { strategy: "static_key", publicKey: PUBLIC_KEY },
        },
      }).success,
    ).toBe(true);
  });

  it("rejects long-lived, expired-at-issue and unknown-channel tickets", () => {
    for (const invalid of [
      {
        ...gatewayTicket,
        exp: gatewayTicket.iat + SSH_TICKET_MAX_TTL_SECONDS + 1,
      },
      { ...gatewayTicket, exp: gatewayTicket.iat },
      { ...gatewayTicket, channelKind: "shell" },
      { ...gatewayTicket, channel: "pty" },
      { ...gatewayTicket, jti: "short" },
      {
        ...gatewayTicket,
        target: { ...gatewayTicket.target, pinnedHostKeys: [] },
      },
      {
        ...gatewayTicket,
        target: { ...gatewayTicket.target, auth: { strategy: "password" } },
      },
    ]) {
      expect(gatewaySessionTicketClaimsSchema.safeParse(invalid).success).toBe(
        false,
      );
    }
  });

  it("binds exec tickets to exactly one command", () => {
    const exec = { ...gatewayTicket, channelKind: "exec" };
    expect(gatewaySessionTicketClaimsSchema.safeParse(exec).success).toBe(
      false,
    );
    expect(
      gatewaySessionTicketClaimsSchema.safeParse({ ...exec, command: "uptime" })
        .success,
    ).toBe(true);
    expect(
      gatewaySessionTicketClaimsSchema.safeParse({
        ...gatewayTicket,
        command: "uptime",
      }).success,
    ).toBe(false);
  });

  it("binds local-bridge tickets to an IP literal and port", () => {
    const ticket = {
      iss: "blossom",
      aud: "blossom-local-bridge",
      jti: "ticket-0002",
      iat: 1_800_000_000,
      exp: 1_800_000_060,
      serverId: "srv-1",
      targetIp: "10.0.0.5",
      targetPort: 22,
    };
    expect(localBridgeTargetTicketClaimsSchema.safeParse(ticket).success).toBe(
      true,
    );
    for (const invalid of [
      { ...ticket, aud: "local-bridge" },
      { ...ticket, targetIp: "internal.example" },
      { ...ticket, targetPort: 0 },
    ]) {
      expect(
        localBridgeTargetTicketClaimsSchema.safeParse(invalid).success,
      ).toBe(false);
    }
  });
});

describe("gateway v1 contracts", () => {
  const session = {
    gatewayId: "gw_test",
    jti: "jti_000001",
    serverId: "srv_1",
    authSessionId: "ses_1",
  };

  it("names the exact endpoints the gateway joins onto its /api base", () => {
    expect(SSH_GATEWAY_API_PATHS).toEqual({
      authority: "/api/gateway/v1/authority",
      certificate: "/api/gateway/v1/certificate",
      sign: "/api/gateway/v1/sign",
    });
  });

  it("accepts the authority body the gateway serializes", () => {
    // Mirrors `request_bodies_use_the_camel_case_wire_names` in control_plane.rs.
    expect(
      sshGatewayAuthorityRequestSchema.safeParse({
        ...session,
        adminUserId: "usr_1",
        channelKind: "pty",
      }).success,
    ).toBe(true);
    expect(
      sshGatewayAuthorityResponseSchema.safeParse({ authorized: true }).success,
    ).toBe(true);
  });

  it("accepts sign requests without key material and with a null hashAlg", () => {
    const request = {
      ...session,
      publicKey: PUBLIC_KEY,
      hashAlg: null,
      payload: "ZGF0YQ==",
    };
    expect(sshGatewaySignRequestSchema.safeParse(request).success).toBe(true);
    expect(
      sshGatewaySignRequestSchema.safeParse({ ...request, sshPrivateKey: "x" })
        .success,
    ).toBe(false);
    expect(
      sshGatewaySignRequestSchema.safeParse({
        ...request,
        payload: "not base64",
      }).success,
    ).toBe(false);
  });

  it("does not let the caller choose certificate principals", () => {
    const request = { ...session, publicKey: PUBLIC_KEY };
    expect(sshGatewayCertificateRequestSchema.safeParse(request).success).toBe(
      true,
    );
    expect(
      sshGatewayCertificateRequestSchema.safeParse({
        ...request,
        principals: ["root"],
      }).success,
    ).toBe(false);
  });

  it("bounds certificate validity", () => {
    const response = {
      certificate: `ssh-ed25519-cert-v01@openssh.com ${"A".repeat(100)}`,
      keyId: "admin:user-1:sess-1",
      principals: ["blossom:srv-1"],
      validAfter: 1_800_000_000,
      validBefore: 1_800_000_000 + SSH_USER_CERT_MAX_TTL_SECONDS,
      caFingerprintSha256: FINGERPRINT,
    };
    expect(
      sshGatewayCertificateResponseSchema.safeParse(response).success,
    ).toBe(true);
    expect(
      sshGatewayCertificateResponseSchema.safeParse({
        ...response,
        validBefore: response.validAfter + SSH_USER_CERT_MAX_TTL_SECONDS + 1,
      }).success,
    ).toBe(false);
    expect(
      sshGatewayCertificateResponseSchema.safeParse({
        ...response,
        principals: ["blossom:srv-1", "root"],
      }).success,
    ).toBe(false);
  });
});
