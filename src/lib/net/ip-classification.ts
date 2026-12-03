/**
 * Single source of truth for IPv4 / IPv6 private-range classification.
 *
 * These helpers now delegate to the shared classifier in
 * `supabase/functions/_shared/net/outbound_url.ts`, which every other
 * private-address check in the repo also delegates to, so the ranges
 * can never drift apart again. The semantics are unchanged for the
 * callers below, except the shared classifier also blocks the ranges
 * the old helpers missed (CGNAT 100.64/10, 192.0.0/24, 192.0.2/24,
 * 198.18/15, 198.51.100/24, 203.0.113/24, multicast IPv6 ff00::/8,
 * documentation 2001:db8::/32, and the NAT64 / 6to4 forms whose
 * embedded IPv4 is blocked).
 *
 * Two callers consume these helpers:
 *
 *   1. `lib/website-ingest`, runs the helper on DNS-resolved addresses
 *      while crawling owner-supplied URLs. Calls always come in as
 *      well-formed dotted-quad / colon-separated literals (Node's
 *      `dns.lookup` only returns valid addresses), but the helper
 *      defensively treats any "weird" input (non-numeric octets,
 *      length≠4, etc.) as private, the cost of a false positive is
 *      a refused crawl, the cost of a false negative is SSRF.
 *
 *   2. `lib/db/custom-integrations`, runs the helper on
 *      `URL.hostname` for the owner-registered integration's base URL.
 *      Callers there are responsible for first checking that the
 *      hostname IS in IPv4 / IPv6 shape before consulting this module
 *      (see `isPrivateOrLoopbackHost`). That keeps "api.acme.com"
 *      from being misclassified as private.
 */

import { isBlockedAddress } from "../../../supabase/functions/_shared/net/outbound_url";

/**
 * True iff `ip` is an IPv4 dotted-quad in a private, loopback,
 * link-local, multicast, or reserved range. Inputs that don't parse
 * as four numeric octets in 0–255 are conservatively classified as
 * private, see module docstring for why.
 */
export function isPrivateIpv4(ip: string): boolean {
  return isBlockedAddress(ip);
}

/**
 * True iff `ip` is an IPv6 literal in a loopback / unspecified /
 * link-local / unique-local range, or an IPv4-mapped form (`::ffff:`)
 * pointing at a private IPv4. The shared classifier lowercases
 * internally, so callers no longer need to lowercase first.
 */
export function isPrivateIpv6(host: string): boolean {
  return isBlockedAddress(host);
}
