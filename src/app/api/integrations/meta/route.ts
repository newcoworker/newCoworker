/**
 * Owner-facing management for the business's DIRECT Meta (Facebook) Lead
 * Ads connection (mirrors /api/integrations/calendly).
 *
 *   GET    ?businessId=…[&connectionId=…] → connection state (masked) +
 *                               the Page picker options while the named
 *                               connection is pending, plus a `connections`
 *                               array (all public rows) for the UI. A GET
 *                               without connectionId never lists Pages: the
 *                               card's mount refresh must not wait on
 *                               Facebook, and each pending row loads its own
 *                               options with its connectionId.
 *   POST   {businessId, pageId[, connectionId]} → finish setup: store the
 *                               page token, subscribe the Page to leadgen,
 *                               activate
 *   PATCH  {businessId, isActive[, connectionId]} → soft-disable / re-enable
 *   PATCH  {businessId, datasetId[, connectionId]} → set/clear the
 *                               Conversions API dataset
 *   PATCH  {businessId, dmAutoReply[, connectionId]} → AI replies to
 *                               Messenger and Instagram DMs
 *   PATCH  {businessId, label[, connectionId]} → owner-facing label for
 *                               one Page (blank stores null)
 *   DELETE {businessId[, connectionId]} → best-effort unsubscribe, then
 *                               remove
 *
 * A connectionId names one row; missing means the business's first row
 * (the primary connection). A connectionId from another business answers
 * NOT_FOUND and reveals nothing about that row.
 *
 * Auth mirrors the other integration routes: owner/manager session with
 * `manage_settings` on the business (admins bypass).
 */
import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import {
  activateMetaConnection,
  deleteMetaConnection,
  deleteMetaConnectionById,
  getMetaConnection,
  getMetaConnectionById,
  getMetaPageClaim,
  getPublicMetaConnection,
  getPublicMetaConnectionById,
  listPublicMetaConnections,
  setMetaConnectionActive,
  setMetaConnectionActiveById,
  setMetaConnectionDataset,
  setMetaConnectionDatasetById,
  setMetaConnectionDmAutoReply,
  setMetaConnectionDmAutoReplyById,
  setMetaConnectionLabel,
  setMetaConnectionLabelById
} from "@/lib/db/meta-connections";
import {
  getLinkedInstagramAccount,
  listManagedPages,
  subscribePageToLeadgen,
  unsubscribePage
} from "@/lib/meta/client";
import { getMetaPageCapState, metaUnpauseAllowed } from "@/lib/meta/tier-cap";
import { logger } from "@/lib/logger";

const businessIdSchema = z.string().uuid();

const connectionIdSchema = z.string().uuid().optional();

const selectPageSchema = z.object({
  businessId: z.string().uuid(),
  pageId: z.string().min(1).max(64),
  connectionId: connectionIdSchema
});

/**
 * Exactly one of `isActive` (soft-disable/re-enable), `datasetId` (the
 * owner-entered Conversions API dataset, "" clearing it), `dmAutoReply`
 * (AI replies to Messenger and Instagram DMs), or `label` (the
 * owner-facing label for one Page, "" clearing it) per call, so a single
 * PATCH can never half-apply two unrelated intents.
 */
const patchSchema = z
  .object({
    businessId: z.string().uuid(),
    isActive: z.boolean().optional(),
    // Meta dataset (pixel) ids are numeric strings; reject anything else
    // rather than storing a value every upload would 400 on.
    datasetId: z.union([z.string().regex(/^\d{1,32}$/), z.literal("")]).optional(),
    dmAutoReply: z.boolean().optional(),
    // Owner-facing label for one Page; blank stores null (see the setter).
    label: z.string().max(64).optional(),
    connectionId: connectionIdSchema
  })
  .refine((b) => {
    const intents = [b.isActive, b.datasetId, b.dmAutoReply, b.label].filter(
      (v) => v !== undefined
    );
    return intents.length === 1;
  }, "Provide exactly one of isActive, datasetId, dmAutoReply, or label");

async function authorize(businessId: string) {
  const user = await getAuthUser();
  if (!user?.email) return null;
  if (!user.isAdmin) {
    await requireBusinessRole(businessId, "manage_settings");
  }
  return user;
}

/**
 * The connection the caller is acting on, dashboard-masked. A connectionId
 * names one row; it must belong to this business, otherwise the answer is
 * null and the caller 404s without revealing anything about the row.
 * Without a connectionId the business's first row (the primary connection)
 * is the target.
 */
async function resolvePublicConnection(businessId: string, connectionId?: string) {
  if (connectionId) {
    const row = await getPublicMetaConnectionById(connectionId);
    return row && row.business_id === businessId ? row : null;
  }
  return getPublicMetaConnection(businessId);
}

/** Same as resolvePublicConnection, with the tokens decrypted. */
async function resolveDecryptedConnection(businessId: string, connectionId?: string) {
  if (connectionId) {
    const row = await getMetaConnectionById(connectionId);
    return row && row.business_id === businessId ? row : null;
  }
  return getMetaConnection(businessId);
}

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const parsed = businessIdSchema.safeParse(url.searchParams.get("businessId"));
    if (!parsed.success) {
      return errorResponse("VALIDATION_ERROR", "businessId is required");
    }
    const connectionIdParam = url.searchParams.get("connectionId");
    let connectionId: string | undefined;
    if (connectionIdParam !== null) {
      const idParsed = z.string().uuid().safeParse(connectionIdParam);
      if (!idParsed.success) {
        return errorResponse("VALIDATION_ERROR", "connectionId must be a uuid");
      }
      connectionId = idParsed.data;
    }
    const user = await authorize(parsed.data);
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    const connection = await resolvePublicConnection(parsed.data, connectionId);
    if (connectionId && !connection) {
      return errorResponse("NOT_FOUND", "No Meta connection");
    }

    // Every public row, so the UI can list the business's Pages.
    const connections = await listPublicMetaConnections(parsed.data);

    // While pending, surface the Page options (ids + names only, the page
    // tokens stay server-side until one is chosen). Only for a named
    // connection: a list GET without connectionId has no row to offer
    // Pages for, and waiting on Facebook there would stall the card's
    // mount refresh behind a call whose Pages it never uses.
    let pages: Array<{ id: string; name: string }> = [];
    if (connectionId && connection?.status === "pending") {
      const decrypted = await resolveDecryptedConnection(parsed.data, connectionId);
      if (decrypted?.userToken) {
        try {
          pages = (await listManagedPages(decrypted.userToken)).map((p) => ({
            id: p.id,
            name: p.name
          }));
        } catch (err) {
          logger.warn("meta page listing failed", {
            businessId: parsed.data,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
    }

    return successResponse({ connection, connections, pages });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(request: Request) {
  try {
    const body = selectPageSchema.parse(await request.json());
    const user = await authorize(body.businessId);
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    const connection = await resolveDecryptedConnection(
      body.businessId,
      body.connectionId
    );
    if (body.connectionId && !connection) {
      return errorResponse("NOT_FOUND", "No Meta connection");
    }
    if (!connection?.userToken) {
      return errorResponse(
        "NOT_FOUND",
        "Connect Facebook first - there is no pending connection to finish"
      );
    }

    // Activating a pending add would flip it into a connected Page, taking
    // a slot under the tier cap. Refuse BEFORE listManagedPages/subscribe
    // so a refused pick never leaves a Meta-side subscription behind.
    // Re-picking on a row that already holds a Page is a reconnect: it
    // takes a live slot, not a new connected slot, so it is checked with
    // the unpause allowance instead. The row is pending after the
    // callback reset, so the live count excludes it: re-picking the row
    // that was live still fits, while a paused extra on a full plan is
    // refused, the same as an unpause.
    if (connection.page_id == null) {
      const capState = await getMetaPageCapState(body.businessId);
      if (capState.connectedCount >= capState.cap) {
        return errorResponse(
          "VALIDATION_ERROR",
          `This business is already at its Facebook Page limit (${capState.cap} Page${capState.cap > 1 ? "s" : ""}). Disconnect a Page first, then pick this one.`
        );
      }
    } else {
      const capState = await getMetaPageCapState(body.businessId);
      if (!metaUnpauseAllowed(capState.tier, capState.rows, connection.id)) {
        return errorResponse(
          "VALIDATION_ERROR",
          "Unpausing this Page would exceed this business's Facebook Page limit."
        );
      }
    }

    const pages = await listManagedPages(connection.userToken);
    const page = pages.find((p) => p.id === body.pageId);
    if (!page) {
      return errorResponse(
        "VALIDATION_ERROR",
        "That Page is not available on the connected Facebook account"
      );
    }

    // A Page routes webhooks to exactly ONE tenant (uq_meta_connections_page).
    // Without this check the activation below hits that unique index and the
    // owner is told "An unexpected error occurred", with no hint that the
    // Page is simply spoken for. Checked BEFORE the subscribe so a refused
    // pick never leaves a Meta-side subscription behind either. The claim
    // is compared by CONNECTION id, not business: a second connection in
    // this same business can otherwise pick a Page another of its rows
    // already holds, and activation then fails on the unique index (Bugbot
    // Y520). Re-picking the SAME Page on the SAME connection (reconnect)
    // still succeeds.
    const existingClaim = await getMetaPageClaim(page.id);
    if (existingClaim && existingClaim.id !== connection.id) {
      if (existingClaim.business_id === body.businessId) {
        return errorResponse(
          "VALIDATION_ERROR",
          `"${page.name}" is already connected on another of this business's connections. Disconnect it there first, then pick it here.`
        );
      }
      // Deliberately NAMELESS. uq_meta_connections_page is global, so the
      // holder can be an unrelated customer who merely shares a Facebook Page
      // admin with this caller; naming them would disclose another tenant's
      // business name, and that they use the product, to anyone holding Page
      // admin (Bugbot ddcefed0). We do not reveal one business to another,
      // and that rule does not bend for the case where the caller happens to
      // own both: the API cannot tell those apart cheaply enough to be worth
      // the risk. An operator who needs to know can see it in the admin
      // tools, or by looking at the Page in Facebook.
      return errorResponse(
        "VALIDATION_ERROR",
        `"${page.name}" is already connected to another business. A Facebook Page can send its leads to one business at a time, disconnect it there first, then pick it here.`
      );
    }

    // Subscribe FIRST: if Meta refuses, the connection stays pending and
    // the owner can retry, we never store an unsubscribed "active" row.
    await subscribePageToLeadgen(page.id, page.accessToken);

    // Linked IG professional account (best-effort, pages without one, or
    // tokens missing the instagram scopes, simply skip Instagram DMs).
    const instagram = await getLinkedInstagramAccount(page.accessToken, page.id);

    // Conversions API dataset: owner-entered, never derived (see the note
    // in src/lib/meta/client.ts). Carried across a reconnect that re-picks
    // the SAME Page so a working feedback loop survives reconnecting;
    // switching Pages drops it, because a dataset belongs to one Page.
    const datasetId = connection.page_id === page.id ? connection.dataset_id : null;

    let row;
    try {
      row = await activateMetaConnection({
        businessId: body.businessId,
        pageId: page.id,
        pageName: page.name,
        pageToken: page.accessToken,
        instagramAccountId: instagram?.id ?? null,
        instagramUsername: instagram?.username ?? null,
        datasetId,
        connectionId: body.connectionId
      });
    } catch (err) {
      // Roll the Meta side back (best-effort) so a failed activation never
      // leaves a dangling subscription delivering events no row routes.
      // The subscription is a single platform-app<->page edge shared by
      // whoever holds the Page, so only unsubscribe when no remaining row
      // claims it, or when the only remaining claim is the row being
      // activated. If another row, of this business or any other, still
      // holds the Page, leave that subscription in place: unsubscribing
      // because the claim's business matched would sever that row's
      // delivery (Bugbot Y520).
      const claim = await getMetaPageClaim(page.id).catch(() => null);
      if (!claim || claim.id === connection.id) {
        await unsubscribePage(page.id, page.accessToken);
      }
      throw err;
    }
    return successResponse(row);
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function PATCH(request: Request) {
  try {
    const body = patchSchema.parse(await request.json());
    const user = await authorize(body.businessId);
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    const existing = await resolvePublicConnection(body.businessId, body.connectionId);
    if (!existing) return errorResponse("NOT_FOUND", "No Meta connection");

    if (body.datasetId !== undefined) {
      const row = body.connectionId
        ? await setMetaConnectionDatasetById(
            body.connectionId,
            body.datasetId === "" ? null : body.datasetId
          )
        : await setMetaConnectionDataset(
            body.businessId,
            body.datasetId === "" ? null : body.datasetId
          );
      if (!row) {
        return errorResponse(
          "VALIDATION_ERROR",
          "Pick the Page that runs your lead ads first, a dataset attaches to a connected Page"
        );
      }
      return successResponse(row);
    }

    if (body.dmAutoReply !== undefined) {
      const row = body.connectionId
        ? await setMetaConnectionDmAutoReplyById(body.connectionId, body.dmAutoReply)
        : await setMetaConnectionDmAutoReply(body.businessId, body.dmAutoReply);
      return successResponse(row);
    }

    if (body.label !== undefined) {
      const row = body.connectionId
        ? await setMetaConnectionLabelById(body.connectionId, body.label)
        : await setMetaConnectionLabel(body.businessId, body.label);
      return successResponse(row);
    }

    // Unpausing takes a live slot under the tier cap; pausing never does.
    // `existing` is already the resolved target row, so this covers both
    // the by-id and the first-row unpause paths.
    if (body.isActive === true) {
      const capState = await getMetaPageCapState(body.businessId);
      if (!metaUnpauseAllowed(capState.tier, capState.rows, existing.id)) {
        return errorResponse(
          "VALIDATION_ERROR",
          "Unpausing this Page would exceed this business's Facebook Page limit."
        );
      }
    }

    const row = body.connectionId
      ? await setMetaConnectionActiveById(body.connectionId, body.isActive!)
      : await setMetaConnectionActive(body.businessId, body.isActive!);
    return successResponse(row);
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function DELETE(request: Request) {
  try {
    const body = z
      .object({ businessId: z.string().uuid(), connectionId: connectionIdSchema })
      .parse(await request.json());
    const user = await authorize(body.businessId);
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    // Best-effort: stop Meta deliveries for the page before dropping the
    // row (unsubscribePage never throws).
    const connection = await resolveDecryptedConnection(
      body.businessId,
      body.connectionId
    );
    if (body.connectionId && !connection) {
      return errorResponse("NOT_FOUND", "No Meta connection");
    }
    if (connection?.page_id && connection.pageToken) {
      await unsubscribePage(connection.page_id, connection.pageToken);
    }

    if (body.connectionId) {
      await deleteMetaConnectionById(body.connectionId);
    } else {
      await deleteMetaConnection(body.businessId);
    }
    return successResponse({ deleted: true });
  } catch (err) {
    return handleRouteError(err);
  }
}
