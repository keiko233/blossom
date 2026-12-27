import {
  createPrivateKey,
  createPublicKey,
  verify,
  randomBytes,
} from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  assertSshUserAuthPayload,
  ed25519PrivateKeyToOpenSsh,
  generateSshEd25519KeyPair,
  parseSshEd25519PublicKey,
  signSshUserCertificate,
  sshEd25519Signature,
  sshFingerprintSha256,
  sshPublicKeyFromPrivateKey,
} from "./ssh-keygen";

interface Reader {
  offset: number;
}

function readUint32(buffer: Buffer, reader: Reader): number {
  const value = buffer.readUInt32BE(reader.offset);
  reader.offset += 4;
  return value;
}

function readUint64(buffer: Buffer, reader: Reader): bigint {
  const value = buffer.readBigUInt64BE(reader.offset);
  reader.offset += 8;
  return value;
}

function readString(buffer: Buffer, reader: Reader): Buffer {
  const length = readUint32(buffer, reader);
  const value = buffer.subarray(reader.offset, reader.offset + length);
  reader.offset += length;
  return value;
}

function readText(buffer: Buffer, reader: Reader): string {
  return readString(buffer, reader).toString("utf8");
}

function readOptionMap(
  buffer: Buffer,
  reader: Reader,
  nestedValues = false,
): Record<string, string> {
  const encoded = readString(buffer, reader);
  const inner: Reader = { offset: 0 };
  const options: Record<string, string> = {};
  while (inner.offset < encoded.length) {
    const name = readText(encoded, inner);
    const value = readString(encoded, inner);
    options[name] = nestedValues
      ? readText(value, { offset: 0 })
      : value.toString("utf8");
  }
  return options;
}

interface ParsedCertificate {
  keyType: string;
  nonce: Buffer;
  userBlob: Buffer;
  serial: bigint;
  certType: number;
  keyId: string;
  principals: string[];
  validAfter: bigint;
  validBefore: bigint;
  criticalOptions: Record<string, string>;
  extensions: Record<string, string>;
  caBlob: Buffer;
  signedLength: number;
  signature: Buffer;
}

function parseCertificate(certificate: string): ParsedCertificate {
  const [algorithm, encoded] = certificate.split(" ");
  expect(algorithm).toBe("ssh-ed25519-cert-v01@openssh.com");
  const blob = Buffer.from(encoded!, "base64");
  const reader: Reader = { offset: 0 };
  const keyType = readText(blob, reader);
  const nonce = readString(blob, reader);
  const userBlob = readString(blob, reader);
  const serial = readUint64(blob, reader);
  const certType = readUint32(blob, reader);
  const keyId = readText(blob, reader);
  const principalsBlock = readString(blob, reader);
  const principalsReader: Reader = { offset: 0 };
  const principals: string[] = [];
  while (principalsReader.offset < principalsBlock.length) {
    principals.push(readText(principalsBlock, principalsReader));
  }
  expect(principalsReader.offset).toBe(principalsBlock.length);
  const validAfter = readUint64(blob, reader);
  const validBefore = readUint64(blob, reader);
  const criticalOptions = readOptionMap(blob, reader, true);
  const extensions = readOptionMap(blob, reader);
  expect(readString(blob, reader).length).toBe(0);
  const caBlob = readString(blob, reader);
  const signedLength = reader.offset;
  const signature = readString(blob, reader);
  expect(reader.offset).toBe(blob.length);
  return {
    keyType,
    nonce,
    userBlob,
    serial,
    certType,
    keyId,
    principals,
    validAfter,
    validBefore,
    criticalOptions,
    extensions,
    caBlob,
    signedLength,
    signature,
  };
}

describe("ed25519 OpenSSH keys", () => {
  it("generates a usable keypair, public line and fingerprint", () => {
    const keyPair = generateSshEd25519KeyPair();
    expect(keyPair.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+=*$/);
    expect(keyPair.fingerprintSha256).toMatch(
      /^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/,
    );
    expect(sshPublicKeyFromPrivateKey(keyPair.privateKeyPem)).toBe(
      keyPair.publicKey,
    );
    const blob = parseSshEd25519PublicKey(keyPair.publicKey);
    expect(sshFingerprintSha256(blob)).toBe(keyPair.fingerprintSha256);

    const data = Buffer.from("hello blossom");
    const signature = sshEd25519Signature(data, keyPair.privateKeyPem);
    const publicKey = createPublicKey(createPrivateKey(keyPair.privateKeyPem));
    const signatureReader: Reader = { offset: 0 };
    expect(readText(signature, signatureReader)).toBe("ssh-ed25519");
    expect(
      verify(null, data, publicKey, readString(signature, signatureReader)),
    ).toBe(true);
  });

  it("converts PKCS#8 Ed25519 PEM into OpenSSH private key format accepted by ssh2", async () => {
    const keyPair = generateSshEd25519KeyPair();
    const openssh = ed25519PrivateKeyToOpenSsh(keyPair.privateKeyPem);
    expect(openssh).toContain("-----BEGIN OPENSSH PRIVATE KEY-----");
    expect(ed25519PrivateKeyToOpenSsh(openssh)).toBe(openssh.trim());
    const { utils } = await import("ssh2");
    const parsed = utils.parseKey(openssh);
    expect(parsed instanceof Error).toBe(false);
    if (parsed instanceof Error) return;
    const key = Array.isArray(parsed) ? parsed[0]! : parsed;
    expect(key.type).toBe("ssh-ed25519");
    expect(`ssh-ed25519 ${key.getPublicSSH().toString("base64")}`).toBe(
      keyPair.publicKey,
    );
  });

  it("rejects non-Ed25519 and malformed public keys", () => {
    expect(() => parseSshEd25519PublicKey("ssh-rsa AAAA")).toThrow();
    expect(() => parseSshEd25519PublicKey("ssh-ed25519 not-base64")).toThrow();
    expect(() => parseSshEd25519PublicKey("ssh-ed25519 AAAA")).toThrow();
  });
});

describe("signSshUserCertificate", () => {
  it("builds a correctly ordered OpenSSH user certificate", () => {
    const ca = generateSshEd25519KeyPair();
    const user = generateSshEd25519KeyPair();
    const nonce = randomBytes(32);
    const signed = signSshUserCertificate({
      caPrivateKeyPem: ca.privateKeyPem,
      caPublicKey: ca.publicKey,
      publicKey: user.publicKey,
      principals: ["blossom:server-1"],
      keyId: "admin:user-1:session-1",
      validAfter: 1_700_000_000,
      validBefore: 1_700_000_300,
      criticalOptions: {
        "source-address": "192.0.2.10/32",
      },
      extensions: { "permit-pty": "" },
      nonce,
    });

    const parsed = parseCertificate(signed.certificate);
    expect(parsed.keyType).toBe("ssh-ed25519-cert-v01@openssh.com");
    expect(parsed.nonce).toEqual(nonce);
    expect(parsed.userBlob).toEqual(
      user.publicKeyBlob.subarray(user.publicKeyBlob.length - 32),
    );
    expect(parsed.serial).toBe(0n);
    expect(parsed.certType).toBe(1);
    expect(parsed.keyId).toBe("admin:user-1:session-1");
    expect(parsed.principals).toEqual(["blossom:server-1"]);
    expect(parsed.validAfter).toBe(1_700_000_000n);
    expect(parsed.validBefore).toBe(1_700_000_300n);
    expect(parsed.criticalOptions).toEqual({
      "source-address": "192.0.2.10/32",
    });
    expect(parsed.extensions).toEqual({ "permit-pty": "" });
    expect(parsed.caBlob).toEqual(ca.publicKeyBlob);
    expect(signed.caFingerprintSha256).toBe(ca.fingerprintSha256);

    const certificateBlob = Buffer.from(
      signed.certificate.split(" ")[1]!,
      "base64",
    );
    const signatureReader: Reader = { offset: 0 };
    expect(readText(parsed.signature, signatureReader)).toBe("ssh-ed25519");
    const signature = readString(parsed.signature, signatureReader);
    expect(
      verify(
        null,
        certificateBlob.subarray(0, parsed.signedLength),
        createPublicKey(createPrivateKey(ca.privateKeyPem)),
        signature,
      ),
    ).toBe(true);
  });

  it("caps certificate TTL at 300 seconds and requires one principal", () => {
    const ca = generateSshEd25519KeyPair();
    const user = generateSshEd25519KeyPair();
    const base = {
      caPrivateKeyPem: ca.privateKeyPem,
      caPublicKey: ca.publicKey,
      publicKey: user.publicKey,
      principals: ["blossom:server-1"],
      keyId: "admin:u:s",
      validAfter: 100,
      validBefore: 400,
    };
    expect(() => signSshUserCertificate(base)).not.toThrow();
    expect(() => signSshUserCertificate({ ...base, validBefore: 401 })).toThrow(
      /TTL/,
    );
    expect(() => signSshUserCertificate({ ...base, principals: [] })).toThrow(
      /principal/,
    );
    expect(() =>
      signSshUserCertificate({
        ...base,
        principals: ["a", "b"],
      }),
    ).toThrow(/principal/);
  });
});

describe("assertSshUserAuthPayload", () => {
  it("accepts only a payload starting with the same SSH session id", () => {
    const sessionId = randomBytes(32);
    const payload = Buffer.concat([
      Buffer.from([0, 0, 0, sessionId.length]),
      sessionId,
      Buffer.from([50]),
    ]);
    expect(() => assertSshUserAuthPayload(sessionId, payload)).not.toThrow();
    expect(() => assertSshUserAuthPayload(randomBytes(32), payload)).toThrow(
      /bound/,
    );
    expect(() => assertSshUserAuthPayload(sessionId, Buffer.from([0]))).toThrow(
      /too short/,
    );
  });
});
