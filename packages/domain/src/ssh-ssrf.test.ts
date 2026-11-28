import { describe, expect, it } from "vitest";

import {
  checkResolvedSshTargetAddresses,
  checkSshTargetAddress,
  classifySshTargetHost,
  formatCidr,
  formatIp,
  isObfuscatedIpv4,
  parseCidr,
  parseIpLiteral,
  parseSshAllowTargetCidrs,
  type SshTargetPolicy,
} from "./ssh-ssrf";

const open: SshTargetPolicy = { allowCidrs: [] };

function canonical(input: string): string | null {
  const ip = parseIpLiteral(input);
  return ip ? formatIp(ip) : null;
}

describe("parseIpLiteral", () => {
  it("accepts canonical IPv4 and IPv6 literals", () => {
    expect(canonical("203.0.113.7")).toBe("203.0.113.7");
    expect(canonical("0.0.0.0")).toBe("0.0.0.0");
    expect(canonical("2001:DB8:0:0:0:0:0:1")).toBe("2001:db8::1");
    expect(canonical("::")).toBe("::");
    expect(canonical("::1")).toBe("::1");
    expect(canonical("1::")).toBe("1::");
    expect(canonical("::ffff:127.0.0.1")).toBe("::ffff:7f00:1");
    expect(canonical("2001:db8:0:1:0:0:0:1")).toBe("2001:db8:0:1::1");
  });

  it("rejects non-canonical and malformed literals", () => {
    for (const input of [
      "",
      "127.1",
      "127.0.0.1.",
      "256.0.0.1",
      "010.0.0.1",
      "0x7f.0.0.1",
      "2130706433",
      " 1.2.3.4",
      "1:2:3:4:5:6:7:8:9",
      "1:::2",
      "1::2::3",
      ":1",
      "12345::",
      "fe80::1%eth0",
      "[::1]",
      "1.2.3.4::",
      "::1.2.3",
    ]) {
      expect(parseIpLiteral(input), input).toBeNull();
    }
  });
});

describe("isObfuscatedIpv4", () => {
  it("flags numeric forms that resolvers read as IPv4", () => {
    for (const input of [
      "2130706433",
      "0x7f000001",
      "0177.0.0.1",
      "0x7f.0.0.1",
      "127.1",
      "127.0.1",
      "017700000001",
    ]) {
      expect(isObfuscatedIpv4(input), input).toBe(true);
    }
  });

  it("does not flag canonical literals or hostnames", () => {
    expect(isObfuscatedIpv4("127.0.0.1")).toBe(false);
    expect(isObfuscatedIpv4("ssh.example.com")).toBe(false);
    expect(isObfuscatedIpv4("1.2.3.4.5")).toBe(false);
  });
});

describe("parseCidr", () => {
  it("parses networks and refuses host bits", () => {
    expect(formatCidr(parseCidr("10.0.0.0/8")!)).toBe("10.0.0.0/8");
    expect(formatCidr(parseCidr("fd7a:115c:a1e0::/48")!)).toBe(
      "fd7a:115c:a1e0::/48",
    );
    expect(parseCidr("10.0.0.1/8")).toBeNull();
    expect(parseCidr("10.0.0.0/33")).toBeNull();
    expect(parseCidr("10.0.0.0/08")).toBeNull();
    expect(parseCidr("10.0.0.0")).toBeNull();
    expect(parseCidr("10.0.0.0/8/1")).toBeNull();
  });
});

describe("parseSshAllowTargetCidrs", () => {
  it("parses comma and whitespace separated entries", () => {
    const parsed = parseSshAllowTargetCidrs(
      "100.64.0.0/10, 10.20.0.0/16\nfd7a:115c:a1e0::/48",
    );
    expect(parsed.map(formatCidr)).toEqual([
      "100.64.0.0/10",
      "10.20.0.0/16",
      "fd7a:115c:a1e0::/48",
    ]);
    expect(parseSshAllowTargetCidrs("")).toEqual([]);
  });

  it("rejects invalid entries and overlaps with hard-blocked ranges", () => {
    expect(() => parseSshAllowTargetCidrs("10.0.0.1/8")).toThrow(/Invalid/);
    expect(() => parseSshAllowTargetCidrs("0.0.0.0/0")).toThrow(/blocked/);
    expect(() => parseSshAllowTargetCidrs("127.0.0.0/16")).toThrow(/blocked/);
    expect(() => parseSshAllowTargetCidrs("169.254.169.254/32")).toThrow(
      /blocked/,
    );
    expect(() => parseSshAllowTargetCidrs("::/0")).toThrow(/blocked/);
    expect(() => parseSshAllowTargetCidrs("fe80::/64")).toThrow(/blocked/);
  });
});

describe("checkSshTargetAddress", () => {
  it("allows public unicast addresses without an allowlist", () => {
    expect(checkSshTargetAddress("8.8.8.8", open)).toEqual({
      ok: true,
      ip: "8.8.8.8",
    });
    expect(checkSshTargetAddress("2606:4700::1111", open)).toEqual({
      ok: true,
      ip: "2606:4700::1111",
    });
  });

  it("hard-blocks local, metadata, NAT64 and embedded-IPv4 ranges", () => {
    const everything: SshTargetPolicy = {
      allowCidrs: [parseCidr("100.64.0.0/10")!],
    };
    for (const address of [
      "0.0.0.0",
      "0.1.2.3",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::127.0.0.1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:169.254.169.254",
      "::ffff:0.0.0.0",
      "64:ff9b::7f00:1",
      "64:ff9b::808:808",
      "2002:7f00:1::",
      "fe80::1",
      "febf:ffff::1",
      "ff02::1",
    ]) {
      expect(checkSshTargetAddress(address, everything), address).toEqual({
        ok: false,
        reason: "blocked_range",
      });
    }
  });

  it("requires an allowlist entry for private ranges", () => {
    for (const address of [
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.10",
      "100.100.1.1",
      "fd7a:115c:a1e0::1",
      "fc00::1",
      "::ffff:10.1.2.3",
    ]) {
      expect(checkSshTargetAddress(address, open), address).toEqual({
        ok: false,
        reason: "not_allowlisted",
      });
    }

    const policy: SshTargetPolicy = {
      allowCidrs: parseSshAllowTargetCidrs(
        "100.64.0.0/10 10.1.0.0/16 fd7a:115c:a1e0::/48",
      ),
    };
    expect(checkSshTargetAddress("100.100.1.1", policy)).toEqual({
      ok: true,
      ip: "100.100.1.1",
    });
    expect(checkSshTargetAddress("::ffff:10.1.2.3", policy)).toEqual({
      ok: true,
      ip: "10.1.2.3",
    });
    expect(checkSshTargetAddress("fd7a:115c:a1e0::1", policy).ok).toBe(true);
    expect(checkSshTargetAddress("10.2.0.1", policy).ok).toBe(false);
  });

  it("refuses explicit deny entries before the allowlist", () => {
    const policy: SshTargetPolicy = {
      allowCidrs: parseSshAllowTargetCidrs("10.0.0.0/8"),
      denyCidrs: [parseCidr("10.0.0.5/32")!, parseCidr("203.0.113.9/32")!],
    };
    expect(checkSshTargetAddress("10.0.0.5", policy)).toEqual({
      ok: false,
      reason: "denied",
    });
    expect(checkSshTargetAddress("203.0.113.9", policy)).toEqual({
      ok: false,
      reason: "denied",
    });
  });

  it("refuses obfuscated and malformed addresses", () => {
    for (const address of ["2130706433", "0177.0.0.1", "127.1", "localhost"]) {
      expect(checkSshTargetAddress(address, open), address).toEqual({
        ok: false,
        reason: "invalid_ip",
      });
    }
  });
});

describe("checkResolvedSshTargetAddresses", () => {
  it("refuses the whole answer when any address is refused", () => {
    expect(
      checkResolvedSshTargetAddresses(["8.8.8.8", "127.0.0.1"], open),
    ).toEqual({ ok: false, reason: "blocked_range" });
    expect(checkResolvedSshTargetAddresses([], open)).toEqual({
      ok: false,
      reason: "invalid_ip",
    });
  });

  it("returns the first address as the literal to dial", () => {
    expect(
      checkResolvedSshTargetAddresses(["8.8.4.4", "2001:4860::8888"], open),
    ).toEqual({ ok: true, ip: "8.8.4.4" });
  });
});

describe("classifySshTargetHost", () => {
  it("returns canonical IP literals and lowercase hostnames", () => {
    expect(classifySshTargetHost("2001:DB8::1")).toEqual({
      ok: true,
      kind: "ip",
      ip: "2001:db8::1",
    });
    expect(classifySshTargetHost("SSH.Example.com.")).toEqual({
      ok: true,
      kind: "hostname",
      hostname: "ssh.example.com",
    });
  });

  it("rejects obfuscated IPv4, localhost and invalid names", () => {
    expect(classifySshTargetHost("2130706433")).toEqual({
      ok: false,
      reason: "obfuscated_ip",
    });
    expect(classifySshTargetHost("0x7f.1")).toEqual({
      ok: false,
      reason: "obfuscated_ip",
    });
    expect(classifySshTargetHost("localhost")).toEqual({
      ok: false,
      reason: "blocked_range",
    });
    expect(classifySshTargetHost("a.localhost")).toEqual({
      ok: false,
      reason: "blocked_range",
    });
    for (const input of [
      "",
      "1.2.3.4.5",
      "bad_host.example",
      "-lead.example",
      "user@host",
      "host:22",
    ]) {
      expect(classifySshTargetHost(input), input).toEqual({
        ok: false,
        reason: "invalid_host",
      });
    }
  });
});
