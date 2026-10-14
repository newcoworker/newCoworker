/**
 * POST /api/oauth/revoke. RFC 7009 token revocation.
 *
 * Always answers 200. Revoking a refresh token ends the grant, including
 * every older counter a concurrent client might still hold.
 */

import { NextResponse } from "next/server";
import {
  clientCredentialsFromRequest,
  handleMcpRevocationRequest,
  readOAuthFormBody,
  supabaseMcpOAuthRepo
} from "@/lib/mcp/oauth-flow";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const raw = await request.text();
  const form = readOAuthFormBody(request.headers.get("content-type"), raw);
  const credentials = clientCredentialsFromRequest(request.headers.get("authorization"), form);
  const result = await handleMcpRevocationRequest(form, credentials, supabaseMcpOAuthRepo(), Date.now());
  return NextResponse.json(result.body, {
    status: result.status,
    headers: { "cache-control": "no-store", "access-control-allow-origin": "*" }
  });
}
