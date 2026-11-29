import {
  serverSshProfileDtoSchema,
  type ServerSshProfileDTO,
  type SshKeyDTO,
  sshKeyDtoSchema,
} from "@blossom/contracts/ssh";

import type { SshGateway } from "@/db/ssh-schema";
import type { SshKey, ServerSshProfile } from "@/db/ssh-schema";

export type { ServerSshProfileDTO, SshKeyDTO } from "@blossom/contracts/ssh";

/** Strict DTO mappers: ciphertext, key envelopes and audit snapshots never leave. */

export type SshGatewayDTO = Omit<SshGateway, "tokenHash" | "tokenPrefix"> & {
  tokenPrefix: string;
};

export function toSshGatewayDTO(row: SshGateway): SshGatewayDTO {
  const { tokenHash: _tokenHash, ...rest } = row;
  return rest;
}

export function toSshKeyDTO(row: SshKey): SshKeyDTO {
  return sshKeyDtoSchema.parse({
    id: row.id,
    name: row.name,
    scope: row.scope,
    algorithm: row.algorithm,
    publicKey: row.publicKey,
    fingerprintSha256: row.fingerprintSha256,
    keyVersion: row.keyVersion,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    rotatedAt: row.rotatedAt,
  });
}

export function toServerSshProfileDTO(
  row: ServerSshProfile,
): ServerSshProfileDTO {
  return serverSshProfileDtoSchema.parse({
    serverId: row.serverId,
    sshEnabled: row.sshEnabled,
    host: row.host,
    port: row.port,
    username: row.username,
    authStrategy: row.authStrategy,
    sshKeyId: row.sshKeyId,
    privilegeProfile: row.privilegeProfile,
    connectionMode: row.connectionMode,
    jumpServerId: row.jumpServerId,
    pinnedHostKeys: row.pinnedHostKeys,
    status: row.status,
    detectedOs: row.detectedOs,
    detectedArch: row.detectedArch,
    detectedFirewall: row.detectedFirewall,
    lastConnectedAt: row.lastConnectedAt,
    lastErrorCode: row.lastErrorCode,
    lastErrorMessage: row.lastErrorMessage,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}
