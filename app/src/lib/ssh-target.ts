import {
  checkSshTargetAddress,
  checkResolvedSshTargetAddresses,
  classifySshTargetHost,
  parseCidr,
  type Cidr,
} from "@blossom/domain/ssh-ssrf";

import { getServerEnv } from "@/lib/env";

/**
 * Resolves an SSH host once, checks every returned address against the
 * anti-SSRF policy, and returns the IP literal to dial or encode in a
 * local-bridge ticket. DNS uses DNS-over-HTTPS so the same code runs on
 * Workers, Vercel and Node; no second resolution can rebind the target.
 */

export class SshTargetError extends Error {
  constructor(
    readonly code: "target_blocked" | "dns_failed" | "invalid_host",
    message: string,
  ) {
    super(message);
    this.name = "SshTargetError";
  }
}

function allowCidrs(): Cidr[] {
  return getServerEnv().SSH_ALLOW_TARGET_CIDRS.flatMap((value) => {
    const parsed = parseCidr(value);
    return parsed ? [parsed] : [];
  });
}

async function resolveDoH(name: string, type: "A" | "AAAA"): Promise<string[]> {
  const url = new URL("https://cloudflare-dns.com/dns-query");
  url.searchParams.set("name", name);
  url.searchParams.set("type", type);
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { accept: "application/dns-json" },
    });
  } catch {
    throw new SshTargetError("dns_failed", "SSH target DNS lookup failed");
  }
  if (!response.ok) {
    throw new SshTargetError("dns_failed", "SSH target DNS lookup failed");
  }
  const body = (await response.json()) as {
    Answer?: Array<{ type?: number; data?: string }>;
  };
  return (body.Answer ?? []).flatMap((answer) =>
    answer.type === 1 || answer.type === 28
      ? answer.data
        ? [answer.data]
        : []
      : [],
  );
}

export async function resolveSshTargetIp(host: string): Promise<string> {
  const classified = classifySshTargetHost(host);
  if (!classified.ok) {
    throw new SshTargetError("target_blocked", "SSH target is not permitted");
  }
  const policy = { allowCidrs: allowCidrs() };
  if (classified.kind === "ip") {
    const verdict = checkSshTargetAddress(classified.ip, policy);
    if (!verdict.ok) {
      throw new SshTargetError("target_blocked", "SSH target is not permitted");
    }
    return verdict.ip;
  }
  const addresses = (
    await Promise.all([
      resolveDoH(classified.hostname, "A"),
      resolveDoH(classified.hostname, "AAAA"),
    ])
  ).flat();
  if (addresses.length === 0) {
    throw new SshTargetError("dns_failed", "SSH target DNS lookup failed");
  }
  const verdict = checkResolvedSshTargetAddresses(addresses, policy);
  if (!verdict.ok) {
    throw new SshTargetError("target_blocked", "SSH target is not permitted");
  }
  return verdict.ip;
}
