import { createPrivateKey, createPublicKey } from "node:crypto";

import {
  sshEd25519PublicKeyBlob,
  sshFingerprintSha256,
  type GeneratedSshEd25519KeyPair,
} from "@/lib/ssh-keygen";

/**
 * Parses a pasted OpenSSH (`-----BEGIN OPENSSH PRIVATE KEY-----`) or PKCS#8
 * PEM (`-----BEGIN PRIVATE KEY-----`) Ed25519 private key and normalizes it to
 * unencrypted PKCS#8 PEM so `ssh-crypto` seals one uniform format.
 *
 * Never log the input or returned `privateKeyPem`.
 */
export async function importSshEd25519PrivateKey(input: {
  privateKeyPem: string;
  passphrase?: string;
}): Promise<GeneratedSshEd25519KeyPair> {
  const trimmed = input.privateKeyPem.trim();
  if (!trimmed) {
    throw new Error("Private key is required");
  }

  let normalizedPem: string;
  if (trimmed.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----")) {
    const { utils } = await import("ssh2");
    const parsed = utils.parseKey(trimmed, input.passphrase || undefined);
    if (parsed instanceof Error) {
      throw new Error(
        /passphrase/i.test(parsed.message)
          ? "Invalid passphrase or encrypted private key"
          : "Unsupported or invalid OpenSSH private key",
      );
    }
    const keyObj = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!keyObj || keyObj.type !== "ssh-ed25519") {
      throw new Error("Only Ed25519 SSH private keys are supported");
    }
    normalizedPem = keyObj.getPrivatePEM();
  } else {
    try {
      const keyObj = createPrivateKey({
        key: trimmed,
        format: "pem",
        ...(input.passphrase ? { passphrase: input.passphrase } : {}),
      });
      if (keyObj.asymmetricKeyType !== "ed25519") {
        throw new Error("Only Ed25519 SSH private keys are supported");
      }
      normalizedPem = keyObj
        .export({ type: "pkcs8", format: "pem" })
        .toString();
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "Only Ed25519 SSH private keys are supported"
      ) {
        throw error;
      }
      throw new Error("Invalid Ed25519 private key PEM or passphrase");
    }
  }

  const privateKey = createPrivateKey(normalizedPem);
  const publicKeyObj = createPublicKey(privateKey);
  const jwk = publicKeyObj.export({ format: "jwk" }) as {
    kty?: string;
    crv?: string;
    x?: string;
  };
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.x) {
    throw new Error("Expected an Ed25519 private key");
  }
  const rawPublicKey = Buffer.from(jwk.x, "base64url");
  const blob = sshEd25519PublicKeyBlob(rawPublicKey);
  return {
    algorithm: "ssh-ed25519",
    publicKey: `ssh-ed25519 ${blob.toString("base64")}`,
    fingerprintSha256: sshFingerprintSha256(blob),
    privateKeyPem: normalizedPem,
    publicKeyBlob: blob,
  };
}
