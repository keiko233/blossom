/**
 * Anti-SSRF rules for SSH targets (server-side engines and `jump_agent`).
 *
 * Callers resolve a hostname once, check every returned address here, then
 * dial the returned IP literal so a second resolution cannot rebind it.
 *
 * - Hard-blocked ranges (unspecified, loopback, link-local/metadata, NAT64,
 *   multicast, reserved, and IPv6 forms that embed an IPv4 address) are
 *   refused even when an allowlist covers them.
 * - Private ranges (RFC 1918, CGNAT/Tailscale, ULA, ...) are refused unless an
 *   `SSH_ALLOW_TARGET_CIDRS` entry covers the address.
 * - Public unicast addresses are allowed unless an explicit deny entry (for
 *   example the control-plane database host) covers them.
 * - Only canonical dotted-quad IPv4 is an IP literal. Numeric forms some
 *   resolvers accept as IPv4 (`2130706433`, `0x7f.1`, `0177.0.0.1`, `127.1`)
 *   are rejected rather than treated as hostnames.
 */

export type IpVersion = 4 | 6;

export interface ParsedIp {
  version: IpVersion;
  value: bigint;
}

export interface Cidr {
  version: IpVersion;
  network: bigint;
  prefix: number;
}

export type SshTargetRejection =
  | "invalid_host"
  | "obfuscated_ip"
  | "invalid_ip"
  | "blocked_range"
  | "not_allowlisted"
  | "denied";

export type SshTargetHost =
  | { ok: true; kind: "ip"; ip: string }
  | { ok: true; kind: "hostname"; hostname: string }
  | { ok: false; reason: SshTargetRejection };

export type SshTargetAddressVerdict =
  | { ok: true; ip: string }
  | { ok: false; reason: SshTargetRejection };

export interface SshTargetPolicy {
  /** Parsed `SSH_ALLOW_TARGET_CIDRS`; only private ranges need an entry. */
  allowCidrs: readonly Cidr[];
  /** Always refused, such as the control-plane database and Redis hosts. */
  denyCidrs?: readonly Cidr[];
}

const IPV4_BITS = 32;
const IPV6_BITS = 128;

// --- Parsing ---

const IPV4_OCTET_RE = /^(?:0|[1-9][0-9]{0,2})$/;

function parseIpv4(input: string): bigint | null {
  const parts = input.split(".");
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!IPV4_OCTET_RE.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value << 8n) | BigInt(octet);
  }
  return value;
}

const IPV6_GROUP_RE = /^[0-9a-f]{1,4}$/i;

function parseIpv6Groups(input: string): number[] | null {
  if (input === "") return [];
  const groups: number[] = [];
  const parts = input.split(":");
  for (const [index, part] of parts.entries()) {
    if (index === parts.length - 1 && part.includes(".")) {
      const v4 = parseIpv4(part);
      if (v4 === null) return null;
      groups.push(Number(v4 >> 16n), Number(v4 & 0xffffn));
    } else {
      if (!IPV6_GROUP_RE.test(part)) return null;
      groups.push(Number.parseInt(part, 16));
    }
  }
  return groups;
}

function parseIpv6(input: string): bigint | null {
  // Zone ids and brackets are not part of a dialable literal here.
  if (!input.includes(":") || /[%[\]]/.test(input)) return null;
  const halves = input.split("::");
  if (halves.length > 2) return null;

  const head = parseIpv6Groups(halves[0] ?? "");
  const tail = halves.length === 2 ? parseIpv6Groups(halves[1] ?? "") : [];
  if (head === null || tail === null) return null;
  // An embedded IPv4 tail is allowed only at the very end.
  if (halves.length === 2 && (halves[0] ?? "").includes(".")) return null;

  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    groups = [...head, ...Array<number>(missing).fill(0), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  return groups.reduce((value, group) => (value << 16n) | BigInt(group), 0n);
}

/** Strict IP literal parser: canonical dotted-quad IPv4 or RFC 4291 IPv6. */
export function parseIpLiteral(input: string): ParsedIp | null {
  const v4 = parseIpv4(input);
  if (v4 !== null) return { version: 4, value: v4 };
  const v6 = parseIpv6(input);
  if (v6 !== null) return { version: 6, value: v6 };
  return null;
}

const NUMERIC_IPV4_PART_RE = /^(?:0x[0-9a-f]*|[0-9]+)$/i;

/**
 * True for numeric host strings that `inet_aton`-style resolvers would read
 * as an IPv4 address but that are not canonical dotted quads: a single
 * integer, hex or octal parts, or fewer than four parts.
 */
export function isObfuscatedIpv4(input: string): boolean {
  if (parseIpv4(input) !== null) return false;
  const parts = input.split(".");
  if (parts.length > 4) return false;
  return parts.every((part) => NUMERIC_IPV4_PART_RE.test(part));
}

// --- Formatting ---

function formatIpv4(value: bigint): string {
  return [24n, 16n, 8n, 0n]
    .map((shift) => ((value >> shift) & 0xffn).toString())
    .join(".");
}

/** RFC 5952 text form: lowercase, longest zero run (>= 2 groups) compressed. */
function formatIpv6(value: bigint): string {
  const groups = Array.from({ length: 8 }, (_, index) =>
    Number((value >> BigInt((7 - index) * 16)) & 0xffffn),
  );
  let bestStart = -1;
  let bestLength = 0;
  for (let start = 0; start < 8;) {
    if (groups[start] !== 0) {
      start += 1;
      continue;
    }
    let end = start;
    while (end < 8 && groups[end] === 0) end += 1;
    if (end - start > bestLength) {
      bestStart = start;
      bestLength = end - start;
    }
    start = end;
  }
  const hex = groups.map((group) => group.toString(16));
  if (bestLength < 2) return hex.join(":");
  const head = hex.slice(0, bestStart).join(":");
  const tail = hex.slice(bestStart + bestLength).join(":");
  return `${head}::${tail}`;
}

export function formatIp(ip: ParsedIp): string {
  return ip.version === 4 ? formatIpv4(ip.value) : formatIpv6(ip.value);
}

// --- CIDR ---

function bitsOf(version: IpVersion): number {
  return version === 4 ? IPV4_BITS : IPV6_BITS;
}

function maskOf(version: IpVersion, prefix: number): bigint {
  const bits = bitsOf(version);
  const all = (1n << BigInt(bits)) - 1n;
  return prefix === 0 ? 0n : (all << BigInt(bits - prefix)) & all;
}

/** Parses `address/prefix`; host bits must be zero. */
export function parseCidr(input: string): Cidr | null {
  const [address, prefixText, extra] = input.split("/");
  if (address === undefined || prefixText === undefined || extra !== undefined)
    return null;
  if (!/^(?:0|[1-9][0-9]{0,2})$/.test(prefixText)) return null;
  const ip = parseIpLiteral(address);
  if (!ip) return null;
  const prefix = Number(prefixText);
  if (prefix > bitsOf(ip.version)) return null;
  if ((ip.value & ~maskOf(ip.version, prefix)) !== 0n) return null;
  return { version: ip.version, network: ip.value, prefix };
}

export function formatCidr(cidr: Cidr): string {
  return `${formatIp({ version: cidr.version, value: cidr.network })}/${cidr.prefix}`;
}

export function cidrContains(cidr: Cidr, ip: ParsedIp): boolean {
  return (
    cidr.version === ip.version &&
    (ip.value & maskOf(cidr.version, cidr.prefix)) === cidr.network
  );
}

function cidrsOverlap(a: Cidr, b: Cidr): boolean {
  if (a.version !== b.version) return false;
  const prefix = Math.min(a.prefix, b.prefix);
  const mask = maskOf(a.version, prefix);
  return (a.network & mask) === (b.network & mask);
}

function cidr(input: string): Cidr {
  const parsed = parseCidr(input);
  if (!parsed) throw new Error(`Invalid built-in CIDR ${input}`);
  return parsed;
}

/** Refused even when an allowlist entry covers the address. */
export const SSH_HARD_BLOCKED_CIDRS: readonly Cidr[] = [
  "0.0.0.0/8",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "224.0.0.0/4",
  "240.0.0.0/4",
  // Unspecified, loopback and deprecated IPv4-compatible addresses.
  "::/96",
  "64:ff9b::/96",
  "64:ff9b:1::/48",
  "2001::/32",
  "2002::/16",
  "fe80::/10",
  "fec0::/10",
  "ff00::/8",
].map(cidr);

/** Refused unless an `SSH_ALLOW_TARGET_CIDRS` entry covers the address. */
export const SSH_PRIVATE_CIDRS: readonly Cidr[] = [
  "10.0.0.0/8",
  "100.64.0.0/10",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "fc00::/7",
  "2001:db8::/32",
].map(cidr);

const IPV4_MAPPED = cidr("::ffff:0:0/96");

/**
 * Parses an `SSH_ALLOW_TARGET_CIDRS` value (comma or whitespace separated).
 * Throws on any invalid entry or one that overlaps a hard-blocked range, so a
 * broad entry such as `0.0.0.0/0` cannot be mistaken for a working allowlist.
 */
export function parseSshAllowTargetCidrs(value: string): Cidr[] {
  const entries = value.split(/[\s,]+/).filter((entry) => entry !== "");
  return entries.map((entry) => {
    const parsed = parseCidr(entry);
    if (!parsed) {
      throw new Error(`Invalid CIDR "${entry}" (host bits must be zero)`);
    }
    if (SSH_HARD_BLOCKED_CIDRS.some((blocked) => cidrsOverlap(blocked, parsed)))
      throw new Error(
        `CIDR "${entry}" overlaps a range that is always blocked`,
      );
    return parsed;
  });
}

// --- Verdicts ---

/** Unwraps IPv4-mapped IPv6 (`::ffff:a.b.c.d`) so IPv4 rules apply to it. */
function effectiveIp(ip: ParsedIp): ParsedIp {
  if (ip.version === 6 && cidrContains(IPV4_MAPPED, ip)) {
    return { version: 4, value: ip.value & 0xffffffffn };
  }
  return ip;
}

/** Checks one resolved address and returns the literal to dial. */
export function checkSshTargetAddress(
  address: string,
  policy: SshTargetPolicy,
): SshTargetAddressVerdict {
  const parsed = parseIpLiteral(address);
  if (!parsed) return { ok: false, reason: "invalid_ip" };
  const ip = effectiveIp(parsed);

  if (SSH_HARD_BLOCKED_CIDRS.some((range) => cidrContains(range, ip)))
    return { ok: false, reason: "blocked_range" };
  if (policy.denyCidrs?.some((range) => cidrContains(range, ip)))
    return { ok: false, reason: "denied" };
  const isPrivate = SSH_PRIVATE_CIDRS.some((range) => cidrContains(range, ip));
  if (isPrivate && !policy.allowCidrs.some((range) => cidrContains(range, ip)))
    return { ok: false, reason: "not_allowlisted" };
  return { ok: true, ip: formatIp(ip) };
}

/**
 * Checks every address one DNS resolution returned. Any refused address
 * refuses the whole answer; otherwise the first address is the one to dial.
 */
export function checkResolvedSshTargetAddresses(
  addresses: readonly string[],
  policy: SshTargetPolicy,
): SshTargetAddressVerdict {
  const verdicts = addresses.map((address) =>
    checkSshTargetAddress(address, policy),
  );
  const refused = verdicts.find((verdict) => !verdict.ok);
  return refused ?? verdicts[0] ?? { ok: false, reason: "invalid_ip" };
}

const HOSTNAME_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/**
 * Classifies an operator-entered SSH host before resolution. IP literals are
 * returned in canonical form for `checkSshTargetAddress`; hostnames must be
 * LDH names and are resolved once by the caller.
 */
export function classifySshTargetHost(input: string): SshTargetHost {
  const host = input.trim().replace(/\.$/, "");
  const ip = parseIpLiteral(host);
  if (ip) return { ok: true, kind: "ip", ip: formatIp(ip) };
  if (isObfuscatedIpv4(host)) return { ok: false, reason: "obfuscated_ip" };
  if (host.length === 0 || host.length > 253)
    return { ok: false, reason: "invalid_host" };
  const labels = host.split(".");
  if (!labels.every((label) => HOSTNAME_LABEL_RE.test(label)))
    return { ok: false, reason: "invalid_host" };
  // An all-numeric top label is never a DNS name (RFC 3696 section 2).
  if (/^[0-9]+$/.test(labels.at(-1) ?? ""))
    return { ok: false, reason: "invalid_host" };
  const lower = host.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost"))
    return { ok: false, reason: "blocked_range" };
  return { ok: true, kind: "hostname", hostname: lower };
}
