/**
 * GET /oauth/authorize. Start of the authorization code + PKCE flow.
 *
 * A signed-out browser is sent to /login and back. A client the user already
 * approved skips the consent screen. Everyone else lands on /oauth/consent.
 */

import { NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth";
import { safeInternalPath } from "@/lib/auth/safe-redirect";
import { readBrowserSessionAal } from "@/lib/mcp/browser-session";
import { beginMcpAuthorization, supabaseMcpOAuthRepo } from "@/lib/mcp/oauth-flow";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const user = await getAuthUser();
  if (!user) {
    const next = safeInternalPath(`${url.pathname}${url.search}`, "/dashboard");
    return NextResponse.redirect(new URL(`/login?redirectTo=${encodeURIComponent(next)}`, url.origin));
  }

  const outcome = await beginMcpAuthorization(
    {
      responseType: url.searchParams.get("response_type") ?? "",
      clientId: url.searchParams.get("client_id") ?? "",
      redirectUri: url.searchParams.get("redirect_uri") ?? "",
      codeChallenge: url.searchParams.get("code_challenge") ?? "",
      codeChallengeMethod: url.searchParams.get("code_challenge_method") ?? "",
      scope: url.searchParams.get("scope") ?? "",
      state: url.searchParams.get("state"),
      resource: url.searchParams.get("resource")
    },
    {
      userId: user.userId,
      email: user.email ?? "",
      sessionAal: user.email ? await readBrowserSessionAal() : null
    },
    supabaseMcpOAuthRepo(),
    Date.now()
  );

  if (outcome.kind === "redirect") {
    // Location is set directly so a private scheme (cursor://) is not rejected
    // by Response.redirect, which only allows http and https.
    return new NextResponse(null, { status: 302, headers: { location: outcome.url } });
  }
  if (outcome.kind === "consent") {
    const consent = new URL("/oauth/consent", url.origin);
    consent.searchParams.set("authorization_id", outcome.authorizationId);
    return NextResponse.redirect(consent);
  }
  return NextResponse.json(outcome.body, { status: outcome.status });
}
