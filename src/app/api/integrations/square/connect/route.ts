/**
 * Starts Square OAuth. The browser goes to Square's consent screen with an
 * HMAC state bound to this business. Failures come back as a banner.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { logger } from "@/lib/logger";
import { getSquareAppConfig } from "@/lib/square/config";
import { SquareOAuthError } from "@/lib/square/errors";
import { buildSquareAuthorizeUrl, createSquareOAuthState } from "@/lib/square/oauth";

const businessIdSchema = z.string().uuid();

function dashboardRedirect(request: Request, params: Record<string, string>) {
  const url = new URL("/dashboard/integrations/square", request.url);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return NextResponse.redirect(url);
}

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const parsed = businessIdSchema.safeParse(url.searchParams.get("businessId"));
    if (!parsed.success) {
      return dashboardRedirect(request, { error: "A business is required to connect Square" });
    }

    const user = await getAuthUser();
    if (!user?.email) {
      return NextResponse.redirect(
        new URL("/login?redirectTo=/dashboard/integrations/square", request.url)
      );
    }
    if (!user.isAdmin) {
      await requireBusinessRole(parsed.data, "manage_settings");
    }

    const config = getSquareAppConfig();
    const state = createSquareOAuthState(parsed.data, config.environment);
    return NextResponse.redirect(buildSquareAuthorizeUrl(state, config.environment));
  } catch (err) {
    if (err instanceof SquareOAuthError && err.code === "not_configured") {
      return dashboardRedirect(request, { error: "Square is not configured on this server" });
    }
    const status = (err as Error & { status?: number }).status;
    if (status === 401 || status === 403) {
      return dashboardRedirect(request, {
        error: "You don't have permission to connect Square for this business"
      });
    }
    logger.error("square connect start failed", { error: (err as Error).message });
    return dashboardRedirect(request, { error: "Could not start the Square connection" });
  }
}
