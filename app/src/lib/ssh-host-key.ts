import {
  type PinnedHostKey,
  SSH_HOST_KEY_ALGORITHMS,
  type SshHostKeyAlgorithm,
} from "@blossom/contracts/ssh";

import { sshFingerprintSha256 } from "@/lib/ssh-keygen";

/**
 * Parses one OpenSSH host public-key line into the pinned-host-key shape.
 * `publicKey` stores the base64 key blob (not the algorithm prefix); the
 * fingerprint is always computed here, never trusted from the uploader.
 */
export function pinnedHostKeyFromLine(
  line: string,
  pinnedAt: Date = new Date(),
): PinnedHostKey {
  const parts = line.trim().split(/\s+/);
  const algorithm = parts[0];
  const encoded = parts[1];
  if (
    parts.length > 2 ||
    !algorithm ||
    !encoded ||
    !(SSH_HOST_KEY_ALGORITHMS as readonly string[]).includes(algorithm) ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
  ) {
    throw new Error("Invalid host public key");
  }
  const blob = Buffer.from(encoded, "base64");
  if (blob.length < 4) throw new Error("Invalid host public key");
  const typeLength = blob.readUInt32BE(0);
  if (typeLength <= 0 || typeLength > blob.length - 4) {
    throw new Error("Invalid host public key");
  }
  const embeddedType = blob.subarray(4, 4 + typeLength).toString("utf8");
  if (embeddedType !== algorithm) {
    throw new Error("Host public key algorithm does not match its blob");
  }
  return {
    algorithm: algorithm as SshHostKeyAlgorithm,
    publicKey: blob.toString("base64"),
    fingerprintSha256: sshFingerprintSha256(blob),
    source: "bootstrap_upload",
    pinnedAt: pinnedAt.toISOString(),
  };
}
