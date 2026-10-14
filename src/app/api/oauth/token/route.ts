/**
 * POST /api/oauth/token. Authorization code and refresh_token grants.
 *
 * Called by the OAuth client (Cursor, Claude, ChatGPT), not by the browser
 * session. CSRF does not apply. See isPublicMcpOAuthPath.
 */

import { NextResponse } from "next/server";
import { mcpAuthorizationServerIssuer } from "@/lib/mcp/oauth";
import {
  clientCredentialsFromRequest,
  handleMcpTokenRequest,
  readOAuthFormBody,
  supabaseMcpOAuthRepo
} from "@/lib/mcp/oauth-flow";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const raw = await request.text();
  const form = readOAuthFormBody(request.headers.get("content-type"), raw);
  const credentials = clientCredentialsFromRequest(request.headers.get("authorization"), form);
  const result = await handleMcpTokenRequest(
    form,
    credentials,
    mcpAuthorizationServerIssuer(request),
    supabaseMcpOAuthRepo(),
    Date.now()
  );
  return NextResponse.json(result.body, {
    status: result.status,
    headers: { ...result.headers, "access-control-allow-origin": "*" }
  });
}
