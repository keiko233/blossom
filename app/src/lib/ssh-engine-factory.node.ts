import type { SshEngine } from "@blossom/contracts/ssh";

import { NodeSshEngine } from "@/lib/ssh-engine.node";

/** Build-target alias used only by `DEPLOY_TARGET=node`. */
export const nodeSshEngineSupported = true;

export function createNodeSshEngine(): SshEngine {
  return new NodeSshEngine();
}
