import type {
  PinnedHostKey,
  SshAuthStrategy,
  SshConnectionMode,
  SshPrivilegeProfile,
  SshSession,
} from "@blossom/contracts/ssh";
import { eq } from "drizzle-orm";

import { type Database, db } from "@/db";
import { server } from "@/db/proxy-schema";
import { serverSshProfile } from "@/db/ssh-schema";
import {
  getSshEngine,
  getSshRuntimeCapabilities,
  SshEngineError,
} from "@/lib/ssh-engine";
import { resolveSshTargetIp } from "@/lib/ssh-target";

/**
 * Opens a server-side SSH session for host operations through the selected
 * engine. Only `direct` profiles are dialed from here: `browser_direct` never
 * leaves the admin's browser, and jump routing needs an engine that can run
 * SSH over a relayed stream, which is reported as `unsupported` for now.
 */

export interface ServerSshTarget {
  serverId: string;
  serverEnabled: boolean;
  sshEnabled: boolean;
  host: string;
  port: number;
  username: string;
  authStrategy: SshAuthStrategy;
  sshKeyId: string | null;
  privilegeProfile: SshPrivilegeProfile;
  connectionMode: SshConnectionMode;
  pinnedHostKeys: PinnedHostKey[];
}

export async function loadServerSshTarget(
  serverId: string,
  database: Database = db,
): Promise<ServerSshTarget | null> {
  const [row] = await database
    .select({
      serverId: server.id,
      serverEnabled: server.enabled,
      sshEnabled: serverSshProfile.sshEnabled,
      host: serverSshProfile.host,
      port: serverSshProfile.port,
      username: serverSshProfile.username,
      authStrategy: serverSshProfile.authStrategy,
      sshKeyId: serverSshProfile.sshKeyId,
      privilegeProfile: serverSshProfile.privilegeProfile,
      connectionMode: serverSshProfile.connectionMode,
      pinnedHostKeys: serverSshProfile.pinnedHostKeys,
    })
    .from(server)
    .innerJoin(serverSshProfile, eq(serverSshProfile.serverId, server.id))
    .where(eq(server.id, serverId))
    .limit(1);
  return row ?? null;
}

export class ServerSshUnavailableError extends Error {
  constructor(
    readonly code: "not_found" | "disabled" | "unsupported" | "target_blocked",
    message: string,
  ) {
    super(message);
    this.name = "ServerSshUnavailableError";
  }
}

export async function openServerSshSession(
  target: ServerSshTarget,
  options: { connectTimeoutMs?: number } = {},
): Promise<SshSession> {
  if (!target.serverEnabled || !target.sshEnabled) {
    throw new ServerSshUnavailableError(
      "disabled",
      "SSH is disabled for this server",
    );
  }
  if (!getSshRuntimeCapabilities().serverSshSupported) {
    throw new ServerSshUnavailableError(
      "unsupported",
      "Server-side SSH is not available on this deployment",
    );
  }
  if (target.connectionMode !== "direct") {
    throw new ServerSshUnavailableError(
      "unsupported",
      "Host operations currently require the direct connection mode",
    );
  }
  let host: string;
  try {
    host = await resolveSshTargetIp(target.host);
  } catch {
    throw new ServerSshUnavailableError(
      "target_blocked",
      "SSH target is not permitted",
    );
  }
  try {
    return await getSshEngine().openSession({
      serverId: target.serverId,
      host,
      port: target.port,
      username: target.username,
      authStrategy: target.authStrategy,
      sshKeyId: target.sshKeyId ?? undefined,
      pinnedHostKeys: target.pinnedHostKeys,
      connectTimeoutMs: options.connectTimeoutMs ?? 10_000,
    });
  } catch (error) {
    if (error instanceof SshEngineError) throw error;
    throw new SshEngineError("internal", "Unable to open the SSH session");
  }
}
