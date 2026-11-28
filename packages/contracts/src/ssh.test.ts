import { describe, expect, it } from "vitest";

import {
  gatewaySessionTicketClaimsSchema,
  isSshJumpConnectionMode,
  localBridgeTargetTicketClaimsSchema,
  type PinnedHostKey,
  pinnedHostKeySchema,
  remoteSignRequestSchema,
  serverSshProfileDtoSchema,
  type ServerSshProfileDTO,
  SSH_TICKET_MAX_TTL_SECONDS,
  SSH_USER_CERT_MAX_TTL_SECONDS,
  sshCaSignRequestSchema,
  sshCaSignResponseSchema,
  sshCertificateKeyId,
  sshFingerprintSha256Schema,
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
  const gatewayTicket = {
    iss: "blossom",
    aud: "gw-1",
    jti: "ticket-1",
    iat: 1_800_000_000,
    exp: 1_800_000_030,
    serverId: "srv-1",
    channel: "pty",
    adminUserId: "user-1",
    authSessionId: "session-1",
  };

  it("accepts a short-lived gateway ticket", () => {
    expect(
      gatewaySessionTicketClaimsSchema.safeParse(gatewayTicket).success,
    ).toBe(true);
  });

  it("rejects long-lived, expired-at-issue and unknown-channel tickets", () => {
    expect(
      gatewaySessionTicketClaimsSchema.safeParse({
        ...gatewayTicket,
        exp: gatewayTicket.iat + SSH_TICKET_MAX_TTL_SECONDS + 1,
      }).success,
    ).toBe(false);
    expect(
      gatewaySessionTicketClaimsSchema.safeParse({
        ...gatewayTicket,
        exp: gatewayTicket.iat,
      }).success,
    ).toBe(false);
    expect(
      gatewaySessionTicketClaimsSchema.safeParse({
        ...gatewayTicket,
        channel: "shell",
      }).success,
    ).toBe(false);
    expect(
      gatewaySessionTicketClaimsSchema.safeParse({
        ...gatewayTicket,
        host: "10.0.0.1",
      }).success,
    ).toBe(false);
  });

  it("binds local-bridge tickets to an IP literal and port", () => {
    const ticket = {
      iss: "blossom",
      aud: "local-bridge",
      jti: "ticket-2",
      iat: 1_800_000_000,
      exp: 1_800_000_060,
      serverId: "srv-1",
      targetIp: "10.0.0.5",
      targetPort: 22,
    };
    expect(localBridgeTargetTicketClaimsSchema.safeParse(ticket).success).toBe(
      true,
    );
    expect(
      localBridgeTargetTicketClaimsSchema.safeParse({
        ...ticket,
        targetIp: "internal.example",
      }).success,
    ).toBe(false);
    expect(
      localBridgeTargetTicketClaimsSchema.safeParse({
        ...ticket,
        targetPort: 0,
      }).success,
    ).toBe(false);
  });
});

describe("signing contracts", () => {
  it("accepts remote signing payloads without key material", () => {
    const request = {
      ticketJti: "ticket-1",
      serverId: "srv-1",
      sshKeyId: "key-1",
      algorithm: "ssh-ed25519",
      sessionIdentifier: "c2Vzc2lvbg==",
      signedData: "ZGF0YQ==",
    };
    expect(remoteSignRequestSchema.safeParse(request).success).toBe(true);
    expect(
      remoteSignRequestSchema.safeParse({ ...request, sshPrivateKey: "x" })
        .success,
    ).toBe(false);
    expect(
      remoteSignRequestSchema.safeParse({
        ...request,
        signedData: "not base64",
      }).success,
    ).toBe(false);
  });

  it("does not let the caller choose certificate principals", () => {
    const request = {
      ticketJti: "ticket-1",
      serverId: "srv-1",
      publicKey: PUBLIC_KEY,
    };
    expect(sshCaSignRequestSchema.safeParse(request).success).toBe(true);
    expect(
      sshCaSignRequestSchema.safeParse({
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
    expect(sshCaSignResponseSchema.safeParse(response).success).toBe(true);
    expect(
      sshCaSignResponseSchema.safeParse({
        ...response,
        validBefore: response.validAfter + SSH_USER_CERT_MAX_TTL_SECONDS + 1,
      }).success,
    ).toBe(false);
    expect(
      sshCaSignResponseSchema.safeParse({
        ...response,
        principals: ["blossom:srv-1", "root"],
      }).success,
    ).toBe(false);
  });
});
