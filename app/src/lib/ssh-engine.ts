import type {
  PinnedHostKey,
  SshChannel,
  SshEngine,
  SshExecOptions,
  SshExecResult,
  SshOpenSessionOptions,
  SshPtyChannel,
  SshSession,
} from "@blossom/contracts/ssh";

import { getServerEnv } from "@/lib/env";
import {
  createNodeSshEngine,
  nodeSshEngineSupported,
} from "@/lib/ssh-engine-factory";
import { GatewaySshEngine } from "@/lib/ssh-engine.gateway";
import { NoopSshEngine } from "@/lib/ssh-engine.noop";

/**
 * Runtime-agnostic SSH engine selection.
 *
 * Selection order (spec §2.3): explicit `SSH_GATEWAY_URL` -> gateway engine on
 * every target; otherwise the Node-only in-process engine; otherwise honest
 * `serverSshSupported = false`. This module must never branch on the
 * informational `detectRuntime()` helper: the build target is resolved by the
 * `@/lib/ssh-engine-factory` Vite alias, exactly like
 * `@/lib/database-connection`.
 */

export type {
  SshChannel,
  SshEngine,
  SshExecOptions,
  SshExecResult,
  SshOpenSessionOptions,
  SshPtyChannel,
  SshSession,
};
export { SshEngineError } from "@/lib/ssh-engine-errors";

export type SshEngineKind = "gateway" | "node" | "none";

export interface SshRuntimeCapabilities {
  serverSshSupported: boolean;
  engineKind: SshEngineKind;
  browserDirectSupported: boolean;
}

export function getSshRuntimeCapabilities(
  env: { SSH_GATEWAY_URL?: string } = getServerEnv(),
): SshRuntimeCapabilities {
  if (env.SSH_GATEWAY_URL) {
    return {
      serverSshSupported: true,
      engineKind: "gateway",
      browserDirectSupported: true,
    };
  }
  return {
    serverSshSupported: nodeSshEngineSupported,
    engineKind: nodeSshEngineSupported ? "node" : "none",
    browserDirectSupported: true,
  };
}

let cachedEngine: SshEngine | undefined;

export function getSshEngine(): SshEngine {
  if (cachedEngine) return cachedEngine;
  const env = getServerEnv();
  if (env.SSH_GATEWAY_URL) {
    cachedEngine = new GatewaySshEngine({
      baseUrl: env.SSH_GATEWAY_URL,
      token: env.SSH_GATEWAY_TOKEN,
    });
    return cachedEngine;
  }
  const nodeEngine = createNodeSshEngine();
  cachedEngine = nodeEngine ?? new NoopSshEngine();
  return cachedEngine;
}

/** Exposed for tests and capability panels without opening a connection. */
export function pinnedHostKeyAlgorithms(
  pinnedHostKeys: readonly PinnedHostKey[],
): string[] {
  return [...new Set(pinnedHostKeys.map((key) => key.algorithm))];
}
