/**
 * GET /c/<code>, tracked campaign-email redirect.
 *
 * Public by design: the code is the capability, the same idea as /s/<code>.
 * The destination is the URL stored when the campaign was sent, never a
 * URL from the request. A failed click write still redirects.
 */
import { NextResponse } from "next/server";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { resolveCampaignClickRedirect } from "@/lib/campaigns/links";

export const dynamic = "force-dynamic";

async function redirect(request: Request, code: string, method: "GET" | "HEAD"): Promise<Response> {
  const db = await createSupabaseServiceClient();
  const result = await resolveCampaignClickRedirect(db, {
    code,
    method,
    userAgent: request.headers.get("user-agent"),
    appUrl: process.env.NEXT_PUBLIC_APP_URL ?? ""
  });
  return NextResponse.redirect(result.location, result.status);
}

export async function HEAD(
  request: Request,
  context: { params: Promise<{ code: string }> }
): Promise<Response> {
  const { code } = await context.params;
  return redirect(request, code, "HEAD");
}

export async function GET(
  request: Request,
  context: { params: Promise<{ code: string }> }
): Promise<Response> {
  const { code } = await context.params;
  return redirect(request, code, "GET");
}
