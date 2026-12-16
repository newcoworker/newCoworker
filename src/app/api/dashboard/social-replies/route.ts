/**
 * Owner queue for drafted Facebook and Instagram comment replies and
 * Facebook Page reviews.
 *
 * GET  ?businessId=  pending drafts plus the auto-praise switch
 * PUT  { businessId, autoPositive }  the per-business rule
 * POST { businessId, action, id, text?, confirmUncertain? }
 *   action "approve" posts the draft (optional text replaces it first)
 *   A failed row, where an earlier send may already be on the post,
 *   posts only when confirmUncertain is set.
 *   action "dismiss" drops it without posting
 *
 * manage_settings: posting on the Page is a public action, same bar as
 * the Facebook publish switch.
 */
import { z } from "zod";
import { requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import {
  isSocialReplyAutoPositive,
  listSocialReplyQueue,
  updateSocialReplyAutoPositive
} from "@/lib/db/social-replies";
import { approveSocialReply, dismissSocialReply } from "@/lib/social/engagement-runtime";
import { INSTAGRAM_COMMENT_MAX_LENGTH } from "@/lib/meta/client";

export const dynamic = "force-dynamic";

const businessSchema = z.object({
  businessId: z.string().uuid()
});

const settingsSchema = businessSchema.extend({
  autoPositive: z.boolean()
});

const actionSchema = businessSchema.extend({
  action: z.enum(["approve", "dismiss"]),
  id: z.string().uuid(),
  text: z.string().min(1).max(INSTAGRAM_COMMENT_MAX_LENGTH).optional(),
  confirmUncertain: z.boolean().optional()
});

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const businessId = businessSchema.parse({ businessId: url.searchParams.get("businessId") }).businessId;
    await requireBusinessRole(businessId, "manage_settings");
    const [autoPositive, drafts] = await Promise.all([
      isSocialReplyAutoPositive(businessId),
      listSocialReplyQueue(businessId)
    ]);
    return successResponse({ autoPositive, drafts });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function PUT(request: Request) {
  try {
    const body = settingsSchema.parse(await request.json());
    await requireBusinessRole(body.businessId, "manage_settings");
    await updateSocialReplyAutoPositive(body.businessId, body.autoPositive);
    return successResponse({ autoPositive: body.autoPositive });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(request: Request) {
  try {
    const body = actionSchema.parse(await request.json());
    await requireBusinessRole(body.businessId, "manage_settings");
    if (body.action === "dismiss") {
      const dismissed = await dismissSocialReply(body.businessId, body.id);
      if (!dismissed) return errorResponse("CONFLICT", "That draft is no longer waiting.", 409);
      return successResponse({ dismissed: true }); // pragma: allowlist secret
    }
    const result = await approveSocialReply(body.businessId, body.id, body.text, {
      confirmUncertain: body.confirmUncertain === true // pragma: allowlist secret
    });
    if (!result.ok) {
      return errorResponse("CONFLICT", "That reply was not posted. It is still waiting if it was not already sent.", 409);
    }
    return successResponse({
      posted: true, // pragma: allowlist secret
      alreadyPosted: result.alreadyPosted,
      graphReplyId: result.graphReplyId
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
