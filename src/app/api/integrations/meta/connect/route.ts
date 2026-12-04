/**
 * GET /api/integrations/meta/connect?businessId=…, start the Facebook
 * Login dance for the direct Meta Lead Ads connection.
 *
 * Auth mirrors the other integration routes (owner/manager session with
 * `manage_settings`; admins bypass), then 302s to the Facebook Login
 * dialog with an HMAC-signed `state` that binds the callback to this
 * business. The registered redirect URI is /api/integrations/meta/callback
 * on the app's public origin.
 *
 * A document navigation (a link click, Accept: text/html) cannot show a
 * JSON error, so a refusal redirects back to the Meta integrations page,
 * where the ?error= banner already renders it. A JSON client (the card's
 * fetch, Accept: application/json) gets the refusal as JSON so it can
 * show it in the card banner without leaving the page, and gets the
 * Facebook login URL as JSON on success so it can navigate itself.
 */
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import {
  buildMetaLoginUrl,
  createMetaOAuthState,
  metaCallbackUrl
} from "@/lib/meta/client";
import { getMetaConnectionById } from "@/lib/db/meta-connections";
import {
  MAX_META_CONNECTIONS_ENTERPRISE,
  getMetaPageCapState,
  metaUnpauseAllowed
} from "@/lib/meta/tier-cap";

export const dynamic = "force-dynamic";

const connectQuerySchema = z.object({
  businessId: z.string().uuid(),
  mode: z.enum(["add"]).optional(),
  connectionId: z.string().uuid().optional()
});

function wantsJson(request: NextRequest): boolean {
  return (request.headers.get("accept") ?? "").includes("application/json");
}

function isDocumentNavigation(request: NextRequest): boolean {
  const accept = request.headers.get("accept") ?? "";
  return !accept.includes("application/json") && accept.includes("text/html");
}

/** A cap/tier refusal, answered the way this caller can show it. */
function refuse(request: NextRequest, message: string) {
  if (isDocumentNavigation(request)) {
    const url = new URL("/dashboard/integrations/meta", request.nextUrl.origin);
    url.searchParams.set("error", message);
    return NextResponse.redirect(url);
  }
  return errorResponse("VALIDATION_ERROR", message);
}

/** Hand the Facebook login URL over, as a redirect or as JSON. */
function startLogin(request: NextRequest, loginUrl: string) {
  if (wantsJson(request)) {
    return successResponse({ loginUrl });
  }
  return NextResponse.redirect(loginUrl);
}

export async function GET(request: NextRequest) {
  try {
    const parsed = connectQuerySchema.safeParse({
      businessId: request.nextUrl.searchParams.get("businessId"),
      mode: request.nextUrl.searchParams.get("mode") ?? undefined,
      connectionId: request.nextUrl.searchParams.get("connectionId") ?? undefined
    });
    if (!parsed.success) {
      const businessIdIssue = parsed.error.issues.find(
        (issue) => issue.path[0] === "businessId"
      );
      return errorResponse(
        "VALIDATION_ERROR",
        businessIdIssue
          ? "businessId is required"
          : (parsed.error.issues[0]?.message ?? "Invalid request")
      );
    }
    const { businessId, mode, connectionId } = parsed.data;
    const user = await getAuthUser();
    if (!user?.email) return errorResponse("UNAUTHORIZED", "Authentication required");
    if (!user.isAdmin) {
      await requireBusinessRole(businessId, "manage_settings");
    }

    if (mode === "add") {
      // A second Page needs an Enterprise tier and a free slot. Refuse
      // here, before any redirect, so the owner never lands on Facebook
      // for a login that cannot produce a usable connection.
      const capState = await getMetaPageCapState(businessId);
      if (capState.tier !== "enterprise") {
        return refuse(
          request,
          "Adding another Facebook Page needs the Enterprise plan."
        );
      }
      if (capState.connectedCount >= MAX_META_CONNECTIONS_ENTERPRISE) {
        return refuse(
          request,
          "This business already has 10 connected Facebook Pages."
        );
      }
      const loginUrl = buildMetaLoginUrl({
        redirectUri: metaCallbackUrl(request.nextUrl.origin),
        state: createMetaOAuthState(businessId, { mode: "add" })
      });
      return startLogin(request, loginUrl);
    }

    if (connectionId) {
      // Reconnect one named row (a paused or reauth row). Reconnecting a
      // paused extra would bring it live past the plan cap, the same as
      // an unpause, so refuse before any redirect. Reconnecting the
      // already-live row, or the only remaining Page when nothing else is
      // live, still starts the Facebook login: changing a Page never
      // consumes an extra slot.
      const row = await getMetaConnectionById(connectionId);
      if (!row || row.business_id !== businessId) {
        return errorResponse("NOT_FOUND", "No Meta connection");
      }
      const capState = await getMetaPageCapState(businessId);
      if (!metaUnpauseAllowed(capState.tier, capState.rows, connectionId)) {
        return refuse(
          request,
          "Unpausing this Page would exceed this business's Facebook Page limit."
        );
      }
      const loginUrl = buildMetaLoginUrl({
        redirectUri: metaCallbackUrl(request.nextUrl.origin),
        state: createMetaOAuthState(businessId, { connectionId })
      });
      return startLogin(request, loginUrl);
    }

    // A bare connect resets the business's first row. If that row is a
    // paused extra and another Page is still live on a 1-Page plan,
    // resetting it would clear its Page grant and unsubscribe it, and
    // then activate would refuse the pick, leaving the row pending with
    // no grant and no subscription. Refuse before any redirect, the same
    // as an unpause. A first-time connect (no row) still starts the
    // login; reconnecting the already-live first row is a no-op unpause,
    // so it still starts the login.
    const capState = await getMetaPageCapState(businessId);
    const firstRow = capState.rows[0];
    if (
      firstRow &&
      !metaUnpauseAllowed(capState.tier, capState.rows, firstRow.id)
    ) {
      return refuse(
        request,
        "Unpausing this Page would exceed this business's Facebook Page limit."
      );
    }

    const loginUrl = buildMetaLoginUrl({
      redirectUri: metaCallbackUrl(request.nextUrl.origin),
      state: createMetaOAuthState(businessId)
    });
    return startLogin(request, loginUrl);
  } catch (err) {
    return handleRouteError(err);
  }
}
