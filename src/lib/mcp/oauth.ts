/**
 * OAuth discovery for the MCP connector.
 *
 * The authorization server is this app (see oauth-flow.ts), not Supabase
 * Auth. Supabase sessions rotate refresh tokens and revoke the session when
 * a second client presents the previous one, which dropped Cursor to
 * authentication_required every day or so. Existing Supabase access tokens
 * still verify, so a connector that is mid-session keeps working until its
 * next sign-in, which lands on this issuer.
 */

import { generateProtectedResourceMetadata, getPublicOrigin } from "mcp-handler";

/**
 * Issuer URL for the MCP OAuth server: the host the client actually reached.
 * RFC 8414 metadata is served at `/.well-known/oauth-authorization-server`
 * on this origin.
 */
export function mcpAuthorizationServerIssuer(req: Request): string {
  return getPublicOrigin(req).replace(/\/+$/, "");
}

/**
 * Supabase Auth's issuer. Kept so a connector that signed in before the
 * app became its own authorization server can still be described, and so
 * probes can find the old token endpoint. New metadata does not advertise it.
 */
export function supabaseAuthIssuer(): string {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim()?.replace(/\/+$/, "");
  if (!base) throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL");
  return `${base}/auth/v1`;
}

/** Where the MCP server is mounted. */
export const MCP_PATH = "/api/mcp";

/**
 * RFC 9728's path-inserted metadata location for a resource at `MCP_PATH`.
 *
 * The 401 challenge points here rather than at the bare
 * `/.well-known/oauth-protected-resource`, because this is the form that
 * unambiguously describes a resource living at a path, and newer clients
 * probe it directly.
 */
export const MCP_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${MCP_PATH}`;

/**
 * The canonical identifier for our MCP server, the value that goes in
 * `resource` and that a client echoes back as RFC 8707's `resource`
 * parameter.
 *
 * Derived from the REQUEST rather than from `NEXT_PUBLIC_APP_URL` on purpose.
 * The identifier has to match the host the client actually reached, and this
 * app answers on more than one: `newcoworker.com` and `www.newcoworker.com`,
 * plus a different host on every Vercel preview deployment. A hardcoded
 * origin would advertise an identifier that disagrees with the URL the owner
 * pasted into Claude or ChatGPT, which is exactly the mismatch audience
 * validation exists to catch. `getPublicOrigin` reads the forwarded headers,
 * so it sees the public host rather than the internal one.
 */
export function mcpResourceUrl(req: Request, path: string = MCP_PATH): string {
  return `${getPublicOrigin(req)}${path}`;
}

/**
 * The RFC 9728 document both metadata routes serve.
 *
 * `resource` is passed explicitly. Left to `protectedResourceHandler`'s
 * default it is derived by stripping `/.well-known/<segment>` off the request
 * path, which made the two routes disagree: the bare route advertised the
 * whole site as the protected resource while its path-inserted twin
 * advertised `/api/mcp`. Harmless while nothing validated it, and precisely
 * what RFC 8707 starts validating.
 */
export function buildMcpProtectedResourceMetadata(
  req: Request,
  /**
   * Which endpoint this document describes. Defaults to the Claude connector,
   * whose two metadata routes predate the second client. A client echoes this
   * value back as RFC 8707's `resource`, so a document naming the wrong
   * endpoint is exactly what audience validation exists to reject.
   */
  path: string = MCP_PATH
): Record<string, unknown> {
  return generateProtectedResourceMetadata({
    authServerUrls: [mcpAuthorizationServerIssuer(req)],
    resourceUrl: mcpResourceUrl(req, path),
    additionalMetadata: {
      // We read the bearer from the Authorization header only; the other two
      // RFC 6750 methods (query parameter and form body) are not accepted.
      bearer_methods_supported: ["header"],
      // Only what is load-bearing. Authorization here is role-based, not
      // scope-based, but `email` is not decorative: every permission check
      // resolves the caller's business role from the email claim, so a token
      // without it cannot be authorized at all.
      scopes_supported: ["openid", "email", "offline_access"]
    }
  });
}
