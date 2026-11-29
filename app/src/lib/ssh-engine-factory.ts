import type { SshEngine } from "@blossom/contracts/ssh";

/**
 * Default (safe) engine factory. Vite aliases this module to
 * `ssh-engine-factory.node.ts` only for `DEPLOY_TARGET=node`, so serverless
 * bundles never see `ssh2` or any Node socket code. `tsc` and Vitest use this
 * noop implementation.
 */
export const nodeSshEngineSupported = false;

export function createNodeSshEngine(): SshEngine | null {
  return null;
}
