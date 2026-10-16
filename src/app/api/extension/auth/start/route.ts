/**
 * Starts extension sign-in from the owner's existing website session.
 *
 * chrome.identity.launchWebAuthFlow opens this URL. If the owner is
 * already signed in, we redirect back to the extension with a 90-second
 * code. If not, we send them through the normal login page and back here.
 * The code is useless without the PKCE verifier that never leaves the
 * extension.
 */

import { NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth";
import { errorResponse, handleRouteError } from "@/lib/api-response";
import {
  isExtensionAuthState,
  isExtensionRedirectUri,
  isPkceCodeChallenge,
  issueAuthorizationCode
} from "@/lib/extension/tokens";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const codeChallenge = url.searchParams.get("code_challenge") ?? "";
    if (
      !isExtensionRedirectUri(redirectUri) ||
      !isExtensionAuthState(state) ||
      !isPkceCodeChallenge(codeChallenge)
    ) {
      return errorResponse(
        "VALIDATION_ERROR",
        "Sign-in request is missing a valid redirect, state, or code challenge"
      );
    }

    const user = await getAuthUser();
    if (!user) {
      const login = new URL("/login", url.origin);
      login.searchParams.set("redirectTo", `${url.pathname}${url.search}`);
      return NextResponse.redirect(login);
    }
    if (!user.email) {
      return errorResponse(
        "VALIDATION_ERROR",
        "This account has no email address, so it cannot use the extension"
      );
    }

    const code = issueAuthorizationCode({
      userId: user.userId,
      email: user.email,
      redirectUri,
      codeChallenge
    });
    if (!code) {
      return errorResponse("INTERNAL_SERVER_ERROR", "Sign-in is not configured");
    }

    const dest = new URL(redirectUri);
    dest.searchParams.set("code", code);
    dest.searchParams.set("state", state);
    const response = NextResponse.redirect(dest);
    response.headers.set("cache-control", "no-store");
    return response;
  } catch (err) {
    return handleRouteError(err);
  }
}
