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

import { NodeSshEngine } from "@/lib/ssh-engine.node";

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

export type SshEngineKind = "node";

export interface SshRuntimeCapabilities {
  serverSshSupported: boolean;
  engineKind: SshEngineKind;
  browserDirectSupported: boolean;
}

export function getSshRuntimeCapabilities(): SshRuntimeCapabilities {
  return {
    serverSshSupported: true,
    engineKind: "node",
    browserDirectSupported: true,
  };
}

let cachedEngine: SshEngine | undefined;

export function getSshEngine(): SshEngine {
  cachedEngine ??= new NodeSshEngine();
  return cachedEngine;
}

/** Exposed for tests and capability panels without opening a connection. */
export function pinnedHostKeyAlgorithms(
  pinnedHostKeys: readonly PinnedHostKey[],
): string[] {
  return [...new Set(pinnedHostKeys.map((key) => key.algorithm))];
}
