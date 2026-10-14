/**
 * RFC 8414 authorization-server metadata for the MCP OAuth server.
 *
 * Clients that read `authorization_servers` off the protected-resource
 * document fetch this next. `grant_types_supported` includes refresh_token
 * so a client will ask for a refresh grant and stay signed in.
 */

import { metadataCorsOptionsRequestHandler } from "mcp-handler";
import { mcpAuthorizationServerIssuer } from "@/lib/mcp/oauth";
import { authorizationServerMetadata } from "@/lib/mcp/oauth-flow";

export const dynamic = "force-dynamic";

export function GET(req: Request): Response {
  return Response.json(authorizationServerMetadata(mcpAuthorizationServerIssuer(req)), {
    headers: { "access-control-allow-origin": "*", "cache-control": "no-store" }
  });
}

export const OPTIONS = metadataCorsOptionsRequestHandler();
