/**
 * Shared outbound URL validation: one private-address classifier for
 * every surface that fetches an owner-supplied URL.
 *
 * Pure (no node imports) so `src` and the Deno edge functions share it.
 * The five older helpers (src/lib/net/ip-classification,
 * src/lib/setmore/urls isBlockedIp,
 * supabase/functions/_shared/ai_flows/browse isUnsafeBrowseHost,
 * src/lib/db/custom-integrations isPrivateOrLoopbackHost,
 * src/lib/website-ingest assertSafeHostname) all delegate here, so the
 * ranges below are the single source of truth and can never drift apart
 * again.
 *
 * Rules:
 * - `isBlockedAddress` returns true for every private, loopback,
 *   link-local, multicast, reserved, or documentation address, for
 *   IPv4-mapped / IPv4-compatible / NAT64 / 6to4 forms whose embedded
 *   IPv4 is blocked, and for anything unparseable. Unparseable means
 *   blocked: the cost of a false positive is a refused fetch, the cost
 *   of a false negative is SSRF.
 * - `isBlockedHostname` returns true for localhost, *.localhost,
 *   *.local, *.internal, metadata, and metadata.google.internal.
 * - `parsePublicUrl` returns a URL object only for a public https URL
 *   (http with `allowHttp`), with no userinfo, no blocked hostname,
 *   and no bare IP host. Anything else is null.
 */

export type ParsePublicUrlOptions = {
  allowHttp?: boolean;
};

type Ipv4Octets = [number, number, number, number];

function parseIpv4(input: string): Ipv4Octets | null {
  const parts = input.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    // No leading zeros: "01.2.3.4" is not a dotted quad, it is an
    // obfuscation attempt (and URL parsers would read it as octal).
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets as Ipv4Octets;
}

function parseIpv6(input: string): number[] | null {
  // At most one "::" compression. Each side is colon-separated groups
  // of 1-4 hex digits, except the last group may be an embedded IPv4
  // dotted quad (which counts as two groups).
  const halves = input.split("::");
  if (halves.length > 2) return null;
  const hasCompression = halves.length === 2;

  const parseSide = (side: string, isLast: boolean): number[] | null => {
    if (side === "") return [];
    const parts = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part === "") return null;
      const isLastPart = isLast && i === parts.length - 1;
      if (isLastPart && part.includes(".")) {
        const v4 = parseIpv4(part);
        if (!v4) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      groups.push(Number.parseInt(part, 16));
    }
    return groups;
  };

  const left = parseSide(halves[0], !hasCompression);
  if (!left) return null;
  const right = hasCompression ? parseSide(halves[1], true) : [];
  if (!right) return null;
  const total = left.length + right.length;
  if (hasCompression) {
    if (total > 7) return null;
    return [...left, ...new Array<number>(8 - total).fill(0), ...right];
  }
  if (total !== 8) return null;
  return left;
}

function parseIp(input: string): { v4: Ipv4Octets } | { v6: number[] } | null {
  const v4 = parseIpv4(input);
  if (v4) return { v4 };
  const v6 = parseIpv6(input);
  if (v6) return { v6 };
  return null;
}

function isBlockedIpv4(o: Ipv4Octets): boolean {
  const [a, b, c] = o;
  if (a === 0) return true; // 0.0.0.0/8 (current network)
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/3 multicast + reserved
  return false;
}

/** Embedded IPv4 for mapped / compatible / NAT64 / 6to4 forms, else null. */
function embeddedIpv4(groups: number[]): Ipv4Octets | null {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const low = (hi: number, lo: number): Ipv4Octets => [
    hi >> 8,
    hi & 0xff,
    lo >> 8,
    lo & 0xff
  ];
  // IPv4-mapped ::ffff:0:0/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return low(g6, g7);
  }
  // IPv4-compatible ::/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return low(g6, g7);
  }
  // NAT64 64:ff9b::/96
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return low(g6, g7);
  }
  // 6to4 2002::/16, the IPv4 lives in the next 32 bits
  if (g0 === 0x2002) {
    return low(g1, g2);
  }
  return null;
}

function isBlockedIpv6(groups: number[]): boolean {
  const [g0, g1] = groups;
  if (groups.every((g) => g === 0)) return true; // ::
  if (g0 === 0 && groups[7] === 1 && groups.slice(1, 7).every((g) => g === 0)) {
    return true; // ::1
  }
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // 2001:db8::/32 documentation
  const embedded = embeddedIpv4(groups);
  if (embedded) return isBlockedIpv4(embedded);
  return false;
}

/**
 * True when `ip` must never be connected to: a private, loopback,
 * link-local, multicast, reserved, or documentation address, in IPv4
 * or IPv6 form (including mapped / compatible / NAT64 / 6to4 forms
 * whose embedded IPv4 is blocked), or anything unparseable.
 * Brackets, surrounding whitespace, and uppercase hex are tolerated.
 */
export function isBlockedAddress(ip: unknown): boolean {
  if (typeof ip !== "string") return true;
  let value = ip.trim();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  if (value.length === 0) return true;
  const lower = value.toLowerCase();
  const parsed = parseIp(lower);
  if (!parsed) return true;
  return "v4" in parsed ? isBlockedIpv4(parsed.v4) : isBlockedIpv6(parsed.v6);
}

/**
 * True when `host` is a loopback / local / metadata hostname that must
 * never be fetched: localhost, *.localhost, *.local, *.internal,
 * metadata, metadata.google.internal. Case-insensitive; a trailing dot
 * is tolerated.
 */
export function isBlockedHostname(host: unknown): boolean {
  if (typeof host !== "string") return true;
  const h = host.trim().toLowerCase().replace(/\.$/, "");
  if (h.length === 0) return true;
  if (h === "localhost" || h === "metadata" || h === "metadata.google.internal") {
    return true;
  }
  if (h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) {
    return true;
  }
  return false;
}

/**
 * Parse `raw` into a URL only when it is a public https URL (http with
 * `allowHttp`), with no userinfo, no blocked hostname, and no bare IP
 * host. The WHATWG URL parser canonicalizes obfuscated IPv4 forms
 * (0x7f.0.0.1, 0177.0.0.1, 2130706433 all become 127.0.0.1), so the
 * bare-IP check runs on the canonical hostname and catches those too.
 * Returns null for anything else, including non-strings.
 */
export function parsePublicUrl(
  raw: unknown,
  opts: ParsePublicUrlOptions = {}
): URL | null {
  if (typeof raw !== "string") return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && !(opts.allowHttp && url.protocol === "http:")) {
    return null;
  }
  if (url.username || url.password) return null;
  if (isBlockedHostname(url.hostname)) return null;
  // WHATWG URL keeps brackets on IPv6 hostnames ("[::1]"); strip them
  // before the bare-IP check.
  const bareHost =
    url.hostname.startsWith("[") && url.hostname.endsWith("]")
      ? url.hostname.slice(1, -1)
      : url.hostname;
  if (parseIp(bareHost) !== null) return null;
  return url;
}
