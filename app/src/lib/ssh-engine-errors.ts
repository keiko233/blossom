import type { SshErrorCode } from "@blossom/contracts/ssh";

/**
 * Normalized engine failure. Raw banners, library messages and host details
 * never cross this boundary; callers get a stable `SshErrorCode`.
 */
export class SshEngineError extends Error {
  constructor(
    readonly code: SshErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SshEngineError";
  }
}
