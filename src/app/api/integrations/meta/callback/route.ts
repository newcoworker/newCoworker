/**
 * GET /api/integrations/meta/callback, Facebook Login redirect target.
 *
 * Validates the HMAC-signed `state` (binds the code to a business and a
 * 15-minute window), exchanges the code for a long-lived user token, and
 * stores a `pending` meta_connection. The owner finishes on
 * /dashboard/integrations/meta, where the Meta card lists their Pages for
 * the final pick (which activates the connection and subscribes leadgen).
 *
 * Always redirects back to the integrations page, errors land as a
 * `?error=` banner, never a JSON 500, because this URL is user-facing.
 */
import { NextResponse, type NextRequest } from "next/server";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import {
  exchangeCodeForToken,
  exchangeForLongLivedToken,
  getUserProfile,
  metaCallbackUrl,
  unsubscribePage,
  verifyMetaOAuthState
} from "@/lib/meta/client";
import {
  MetaConnectionValidationError,
  getMetaConnection,
  getMetaConnectionById,
  getMetaPageClaim,
  insertPendingMetaConnection,
  savePendingMetaConnection
} from "@/lib/db/meta-connections";
import { getMetaPageCapState, metaUnpauseAllowed } from "@/lib/meta/tier-cap";
import { logger } from "@/lib/logger";

export const dynamic = "force-dynamic";

function dashboardRedirect(request: NextRequest, params: Record<string, string>) {
  const url = new URL("/dashboard/integrations/meta", request.nextUrl.origin);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return NextResponse.redirect(url);
}

export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams;

  // The user clicked "Cancel" on the Facebook dialog.
  if (q.get("error")) {
    return dashboardRedirect(request, {
      error: q.get("error_description") ?? "Facebook connection was cancelled"
    });
  }

  const code = q.get("code");
  const stateParam = q.get("state");
  if (!code || !stateParam) {
    return dashboardRedirect(request, { error: "Missing Facebook login response" });
  }

  const oauthState = verifyMetaOAuthState(stateParam);
  if (!oauthState) {
    return dashboardRedirect(request, {
      error: "Facebook login session expired - please try connecting again"
    });
  }
  const businessId = oauthState.businessId;

  try {
    // Same session gate as the connect route: the signed state alone stops
    // cross-business forgery, but the browser completing the dance must
    // also hold a session allowed to manage this business.
    const user = await getAuthUser();
    if (!user?.email) {
      return dashboardRedirect(request, { error: "Sign in and try connecting again" });
    }
    if (!user.isAdmin) {
      await requireBusinessRole(businessId, "manage_settings");
    }

    const shortLived = await exchangeCodeForToken(
      code,
      metaCallbackUrl(request.nextUrl.origin)
    );
    const longLived = await exchangeForLongLivedToken(shortLived);
    // The id is what Meta's deauthorize / data-deletion callbacks match on;
    // the name is display only. A failed lookup must not block connecting,
    // so both fall back to null and the backfill script can recover the id
    // later from the page token.
    const profile = await getUserProfile(longLived).catch(() => ({ id: null, name: null }));
    const accountName = profile.name;

    if (oauthState.mode === "add") {
      // A fresh login for an additional Page: insert a NEW pending row.
      // No pre-reset capture and no unsubscribe, nothing is being reset.
      // A second unfinished add surfaces its clear message in the banner.
      try {
        await insertPendingMetaConnection({
          businessId,
          userToken: longLived,
          accountName,
          metaUserId: profile.id
        });
      } catch (err) {
        if (err instanceof MetaConnectionValidationError) {
          return dashboardRedirect(request, { error: err.message });
        }
        throw err;
      }
      return dashboardRedirect(request, { meta: "connected" });
    }

    // A reconnect resets an ACTIVE connection back to pending, which clears
    // its Page. Capture the previous Page BEFORE the reset, persist first,
    // and only then unsubscribe (best-effort, like DELETE): if the DB write
    // fails, the row is still active AND still subscribed (consistent); if
    // the unsubscribe fails, stray deliveries are ignored because the row
    // is no longer active.
    //
    // A connectionId names the row to reset (a paused or reauth row); the
    // bare path keeps resetting the business's first row.
    const existing = oauthState.connectionId
      ? await getMetaConnectionById(oauthState.connectionId)
      : await getMetaConnection(businessId);

    if (oauthState.connectionId) {
      // A reconnect of a paused extra would bring it live past the plan
      // cap, the same as an unpause. Refuse with the dashboard error
      // banner before the reset, while the row is still paused, so the
      // owner never lands on a pending pick they cannot finish.
      const capState = await getMetaPageCapState(businessId);
      if (!metaUnpauseAllowed(capState.tier, capState.rows, oauthState.connectionId)) {
        return dashboardRedirect(request, {
          error: "Unpausing this Page would exceed this business's Facebook Page limit."
        });
      }
    } else if (existing) {
      // A bare callback resets the business's first row. If that row is
      // a paused extra and another Page is still live on a 1-Page plan,
      // resetting it would clear its Page grant and unsubscribe it, and
      // then activate would refuse the pick. Refuse with the dashboard
      // error banner before the reset, leaving the row untouched: still
      // paused, still subscribed. A first-time connect (no row) skips
      // this check and still starts the login; reconnecting the
      // already-live first row is a no-op unpause, so it still completes.
      const capState = await getMetaPageCapState(businessId);
      if (!metaUnpauseAllowed(capState.tier, capState.rows, existing.id)) {
        return dashboardRedirect(request, {
          error: "Unpausing this Page would exceed this business's Facebook Page limit."
        });
      }
    }

    await savePendingMetaConnection({
      businessId,
      userToken: longLived,
      accountName,
      metaUserId: profile.id,
      ...(oauthState.connectionId ? { connectionId: oauthState.connectionId } : {})
    });

    if (existing?.page_id && existing.pageToken) {
      // The leadgen subscription is an app<->page edge shared by whoever
      // holds the Page. If another business claimed it (active OR paused)
      // between the reset and here, unsubscribing would sever THEIR
      // delivery, so only unsubscribe while the Page is unclaimed.
      const claim = await getMetaPageClaim(existing.page_id).catch(() => null);
      if (!claim) {
        await unsubscribePage(existing.page_id, existing.pageToken);
      }
    }

    return dashboardRedirect(request, { meta: "connected" });
  } catch (err) {
    logger.warn("meta oauth callback failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return dashboardRedirect(request, {
      error: "Could not complete the Facebook connection - please try again"
    });
  }
}
