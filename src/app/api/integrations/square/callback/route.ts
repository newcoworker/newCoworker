/**
 * Square OAuth callback. The signed state names the business and the
 * environment that issued the code. The session must still be allowed to
 * manage that business. A merchant with no active location is not stored:
 * there is nowhere to charge.
 */
import { NextResponse } from "next/server";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { upsertSquareConnection } from "@/lib/db/square-connections";
import { logger } from "@/lib/logger";
import { loadSquareAccount } from "@/lib/square/api";
import { SquareOAuthError } from "@/lib/square/errors";
import { exchangeSquareAuthCode, verifySquareOAuthState } from "@/lib/square/oauth";

function dashboardRedirect(request: Request, params: Record<string, string>) {
  const url = new URL("/dashboard/integrations/square", request.url);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return NextResponse.redirect(url);
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const denied = url.searchParams.get("error");

  if (!code || !state || denied) {
    return dashboardRedirect(request, { error: "Square connection was cancelled" });
  }

  const verified = verifySquareOAuthState(state);
  if (!verified) {
    return dashboardRedirect(request, { error: "Square connection expired - please try again" });
  }

  const user = await getAuthUser();
  if (!user?.email) {
    const resume = `/api/integrations/square/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
    return NextResponse.redirect(
      new URL(`/login?redirectTo=${encodeURIComponent(resume)}`, request.url)
    );
  }

  try {
    if (!user.isAdmin) {
      await requireBusinessRole(verified.businessId, "manage_settings");
    }

    const tokens = await exchangeSquareAuthCode(code, verified.environment);
    const account = await loadSquareAccount(
      tokens.accessToken,
      verified.environment,
      tokens.merchantId
    );
    await upsertSquareConnection({
      businessId: verified.businessId,
      merchantId: tokens.merchantId,
      merchantName: account.merchantName,
      locationId: account.location.id,
      locationName: account.location.name,
      currency: account.location.currency,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      environment: verified.environment
    });
    return dashboardRedirect(request, { workspace: "connected" });
  } catch (err) {
    if (err instanceof SquareOAuthError) {
      logger.warn("square oauth callback failed", {
        businessId: verified.businessId,
        code: err.code,
        error: err.message
      });
      const message =
        err.code === "no_location"
          ? "Square has no active location to take payments"
          : err.code === "invalid_grant"
            ? "Square rejected the authorization - please try connecting again"
            : "Square connection failed - please try again";
      return dashboardRedirect(request, { error: message });
    }
    logger.error("square oauth callback error", { error: (err as Error).message });
    return dashboardRedirect(request, { error: "Square connection failed" });
  }
}
