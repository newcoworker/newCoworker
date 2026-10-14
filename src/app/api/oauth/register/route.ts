/**
 * POST /api/oauth/register. Dynamic client registration (RFC 7591).
 *
 * Public clients (Cursor, ChatGPT) register with token_endpoint_auth_method
 * none. Confidential clients receive a secret once. Every registration is
 * allowed the refresh_token grant.
 */

import { NextResponse } from "next/server";
import { registerInputFromJson, registerMcpOAuthClient, supabaseMcpOAuthRepo } from "@/lib/mcp/oauth-flow";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const input = registerInputFromJson(await request.text());
  if (!input) {
    return NextResponse.json(
      { error: "invalid_client_metadata", error_description: "Body must be a JSON object" },
      { status: 400, headers: { "cache-control": "no-store", "access-control-allow-origin": "*" } }
    );
  }
  const result = await registerMcpOAuthClient(input, supabaseMcpOAuthRepo(), Date.now());
  return NextResponse.json(result.body, {
    status: result.status,
    headers: { ...result.headers, "access-control-allow-origin": "*" }
  });
}
