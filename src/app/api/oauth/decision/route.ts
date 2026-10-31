/**
 * POST /api/oauth/decision, the consent page's Approve/Deny handler.
 *
 * Session-cookie authenticated (the browser form post from /oauth/consent;
 * CSRF origin checks apply normally). An authorization id prefixed `ncwoa_`
 * is decided by this app. Anything else is an in-flight Supabase Auth grant,
 * approved or denied AS THE SIGNED-IN USER. The browser is then redirected
 * back to the OAuth client with the authorization code (or access_denied).
 */

import { NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth";
import { signedInMcpUser } from "@/lib/mcp/browser-session";
import { decideMcpAuthorization, supabaseMcpOAuthRepo } from "@/lib/mcp/oauth-flow";
import { isMcpOAuthAuthorizationId } from "@/lib/mcp/oauth-tokens";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const user = await getAuthUser();
  if (!user) {
    return NextResponse.json(
      { error: "UNAUTHORIZED", message: "Sign in to continue" },
      { status: 401 }
    );
  }

  const formData = await request.formData().catch(() => null);
  const authorizationId = formData?.get("authorization_id");
  const decision = formData?.get("decision");
  if (typeof authorizationId !== "string" || !authorizationId.trim()) {
    return NextResponse.json(
      { error: "VALIDATION_ERROR", message: "Missing authorization_id" },
      { status: 400 }
    );
  }
  if (decision !== "approve" && decision !== "deny") {
    return NextResponse.json(
      { error: "VALIDATION_ERROR", message: "decision must be approve or deny" },
      { status: 400 }
    );
  }

  if (isMcpOAuthAuthorizationId(authorizationId)) {
    if (!user.email) {
      return NextResponse.json(
        { error: "VALIDATION_ERROR", message: "This account has no email" },
        { status: 400 }
      );
    }
    const sessionUser = await signedInMcpUser();
    if (!sessionUser) {
      return NextResponse.json(
        { error: "UNAUTHORIZED", message: "Sign in to continue" },
        { status: 401 }
      );
    }
    const outcome = await decideMcpAuthorization(
      authorizationId,
      decision,
      sessionUser,
      supabaseMcpOAuthRepo(),
      Date.now()
    );
    if (outcome.kind === "error") {
      return NextResponse.json(
        { error: "OAUTH_DECISION_FAILED", message: outcome.message },
        { status: outcome.status }
      );
    }
    // Location is set directly so a private scheme (cursor://) survives.
    // 303: the browser arrived via form POST; the client callback must be GET.
    return new NextResponse(null, { status: 303, headers: { location: outcome.url } });
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } =
    decision === "approve"
      ? await supabase.auth.oauth.approveAuthorization(authorizationId, {
          skipBrowserRedirect: true
        })
      : await supabase.auth.oauth.denyAuthorization(authorizationId, {
          skipBrowserRedirect: true
        });

  if (error || !data?.redirect_url) {
    return NextResponse.json(
      {
        error: "OAUTH_DECISION_FAILED",
        message: error?.message ?? "Could not record the decision, start the flow again."
      },
      { status: 400 }
    );
  }

  // 303: the browser arrived via form POST; the client callback must be GET.
  return NextResponse.redirect(data.redirect_url, { status: 303 });
}
