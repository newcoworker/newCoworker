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
import {
  logSquareOAuthFailure,
  squareOAuthFailureMessage,
  type SquareOAuthFailureStep
} from "@/lib/square/oauth-failures";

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

  if (denied) {
    // Square sends the owner back with ?error=access_denied (or another
    // authorize error) when they decline or Square cannot authorize. The
    // log row is written only when the state verifies, which names the
    // business for the row; without a verified business there is no row.
    const verifiedForLog = state ? verifySquareOAuthState(state) : null;
    if (verifiedForLog?.businessId) {
      await logSquareOAuthFailure({
        businessId: verifiedForLog.businessId,
        step: "authorize",
        authorizeError: denied
      });
    }
    return dashboardRedirect(request, {
      error: squareOAuthFailureMessage({ authorizeError: denied })
    });
  }

  if (!code || !state) {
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

  let step: SquareOAuthFailureStep = "token_exchange";
  try {
    if (!user.isAdmin) {
      await requireBusinessRole(verified.businessId, "manage_settings");
    }

    const tokens = await exchangeSquareAuthCode(code, verified.environment);
    step = "load_account";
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
    await logSquareOAuthFailure({ businessId: verified.businessId, step, error: err });
    if (err instanceof SquareOAuthError) {
      logger.warn("square oauth callback failed", {
        businessId: verified.businessId,
        code: err.code,
        error: err.message
      });
      return dashboardRedirect(request, { error: squareOAuthFailureMessage({ error: err }) });
    }
    logger.error("square oauth callback error", { error: (err as Error).message });
    return dashboardRedirect(request, { error: "Square connection failed" });
  }
}
