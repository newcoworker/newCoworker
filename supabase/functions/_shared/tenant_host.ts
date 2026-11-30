/**
 * Tenant-host labels for the Deno edge workers: the request-forgery barrier
 * for every per-tenant host template (`render-<id>`, `<id>.newcoworker.com`,
 * `data-<id>`).
 *
 * A business id that is not a UUID never reaches a hostname. The builders
 * that template a business id into a host call `tenantHostLabel` first and
 * take their null / not-configured path when it throws, so a request-body
 * value that slips past a route's zod check still cannot land in a host.
 *
 * Mirrors src/lib/tenant-host.ts byte-for-byte in logic because the edge
 * runtime cannot import `@/lib/*`; the two copies are pinned to the same
 * answers by tests/tenant-host-label.test.ts. Change one, change both.
 */

/**
 * Zod v4's `uuid()` acceptance, copied from the installed zod (4.6.7,
 * node_modules/zod/v4/core/regexes.cjs): RFC 9562 versions 1-8 with an
 * 8/9/a/b variant, plus the nil and max UUIDs as alternates. Deliberately
 * NOT the loose 8-4-4-4-12 hex pattern some older helpers use: version 0
 * and 9 and variant 0 are rejected, exactly as zod rejects them.
 */
const UUID_RE =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;

/**
 * Validate a business id for use in a hostname. Returns
 * `encodeURIComponent(id)`; CodeQL treats encodeURIComponent as a
 * request-forgery barrier. Throws on anything that is not a UUID, so the
 * tainted value never reaches the template at all.
 *
 * encodeURIComponent is the identity on UUID characters, so a valid id
 * comes back unchanged and every URL built from it is byte-identical to
 * the pre-fix URL.
 */
export function tenantHostLabel(id: string): string {
  if (!UUID_RE.test(id)) {
    throw new Error("expected a UUID business id");
  }
  return encodeURIComponent(id);
}

/** Characters a Rowboat project id must never carry into a URL path. */
const FORBIDDEN_PROJECT_CHARS = /[/\?#@\s]/;

/**
 * Validate a Rowboat project id for use in a URL path. Returns
 * `encodeURIComponent(id)` and throws on an empty id or one containing
 * `/`, `?`, `#`, `@`, or whitespace, so a project id can never break out
 * of its path segment.
 */
export function rowboatProjectLabel(id: string): string {
  if (id.length === 0 || FORBIDDEN_PROJECT_CHARS.test(id)) {
    throw new Error("invalid Rowboat project id");
  }
  return encodeURIComponent(id);
}
