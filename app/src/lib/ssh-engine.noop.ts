import type {
  SshEngine,
  SshOpenSessionOptions,
  SshSession,
} from "@blossom/contracts/ssh";

import { SshEngineError } from "@/lib/ssh-engine-errors";

/**
 * Cloudflare/Vercel fallback when no gateway is configured. It reports
 * `serverSshSupported = false` honestly instead of pretending a server-side
 * socket exists. `browser_direct` (local bridge) remains available.
 */
export class NoopSshEngine implements SshEngine {
  async openSession(_options: SshOpenSessionOptions): Promise<SshSession> {
    throw new SshEngineError(
      "unsupported",
      "Server-side SSH is not available on this deployment target",
    );
  }
}
