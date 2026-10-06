/**
 * Starts Google OAuth for a busy-source account.
 *
 * Same frozen scopes and the same callback as the booking connection. The
 * signed state carries purpose "busy", so the callback stores a `google-busy`
 * row instead of adopting the mailbox. The browser is sent to Google; failures
 * land on Bookings as a `busyAccount` code.
 *
 * This does not consult the workspace-connection cap. A busy source is not a
 * mailbox seat. The busy-source limit is enforced here, before consent, and
 * again in the callback.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { listWorkspaceOAuthConnections } from "@/lib/db/workspace-oauth-connections";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
import {
  buildGoogleAuthorizeUrl,
  createGoogleOAuthState,
  GoogleOAuthError
} from "@/lib/google/oauth";
import { BUSY_GOOGLE_ACCOUNT_MAX, isGoogleBusySourceKey } from "@/lib/google/busy-source";
import { logger } from "@/lib/logger";

const businessIdSchema = z.string().uuid();

function bookingsRedirect(request: Request, code: string) {
  const url = new URL("/dashboard/bookings", request.url);
  url.searchParams.set("busyAccount", code);
  return NextResponse.redirect(url);
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  try {
    const parsed = businessIdSchema.safeParse(url.searchParams.get("businessId"));
    if (!parsed.success) {
      return bookingsRedirect(request, "failed");
    }

    const user = await getAuthUser();
    if (!user?.email) {
      const resume = `/api/integrations/google/busy-connect?businessId=${encodeURIComponent(parsed.data)}`;
      return NextResponse.redirect(
        new URL(`/login?redirectTo=${encodeURIComponent(resume)}`, request.url)
      );
    }
    if (!user.isAdmin) {
      await requireBusinessRole(parsed.data, "manage_settings");
    }

    const booking = await resolveCalendarConnection(parsed.data);
    if (!booking || booking.provider !== "google") {
      return bookingsRedirect(request, "not_google");
    }

    const rows = await listWorkspaceOAuthConnections(parsed.data);
    const busyCount = rows.filter((row) => isGoogleBusySourceKey(row.provider_config_key)).length;
    if (busyCount >= BUSY_GOOGLE_ACCOUNT_MAX) {
      return bookingsRedirect(request, "limit");
    }

    const state = createGoogleOAuthState(parsed.data, Date.now(), "busy");
    return NextResponse.redirect(buildGoogleAuthorizeUrl(state, { selectAccount: true }));
  } catch (err) {
    if (err instanceof GoogleOAuthError && err.code === "not_configured") {
      return bookingsRedirect(request, "failed");
    }
    const status = (err as Error & { status?: number }).status;
    if (status === 401 || status === 403) {
      return bookingsRedirect(request, "failed");
    }
    logger.error("google busy-source connect start failed", { error: (err as Error).message });
    return bookingsRedirect(request, "failed");
  }
}
