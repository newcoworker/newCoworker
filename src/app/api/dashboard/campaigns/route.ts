/**
 * Email campaigns, dashboard management API.
 *
 *   GET  /api/dashboard/campaigns?businessId=…   → list campaigns
 *   POST /api/dashboard/campaigns                → create (draft or scheduled)
 *
 * A campaign is subject + markdown body + an audience (a contact tag, or
 * everyone with an email), sent by the per-minute sweep once its send time
 * passes. Everything customer-facing stays owner-reviewed: nothing sends
 * without an explicit schedule.
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import {
  insertEmailCampaign,
  listCampaignEngagementCounts,
  listEmailCampaigns
} from "@/lib/campaigns/db";
import {
  MARKETING_AUTOMATION_UPGRADE_MESSAGE,
  marketingAutomationAllowedForBusiness
} from "@/lib/plans/marketing-automation";

export const dynamic = "force-dynamic";

const WRITE_RATE = { interval: 60 * 1000, maxRequests: 20 };

const createSchema = z.object({
  businessId: z.string().uuid(),
  subject: z.string().trim().min(1).max(300),
  bodyMd: z.string().trim().min(1).max(8000),
  audienceTag: z.string().trim().max(40).optional(),
  // The two subtractions. Both optional; the DB defaults are the safe
  // reading (subtract nothing by tag, leave closed customers alone).
  excludeTag: z.string().trim().max(40).optional(),
  includeClosed: z.boolean().optional(),
  /** ISO datetime; present = scheduled, absent = draft. */
  sendAt: z.string().datetime({ offset: true }).optional()
});

export async function GET(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    const businessId = z
      .string()
      .uuid()
      .safeParse(new URL(request.url).searchParams.get("businessId"));
    if (!businessId.success) return errorResponse("VALIDATION_ERROR", "businessId is required");
    if (!user.isAdmin) await requireBusinessRole(businessId.data, "manage_settings");

    const [campaigns, counts] = await Promise.all([
      listEmailCampaigns(businessId.data),
      listCampaignEngagementCounts(businessId.data)
    ]);
    return successResponse({
      campaigns: campaigns.map((campaign) => {
        const engagement = counts.get(campaign.id);
        return {
          ...campaign,
          recipients_opened: engagement?.opened ?? 0,
          recipients_clicked: engagement?.clicked ?? 0
        };
      })
    });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    const body = createSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) {
      return errorResponse("VALIDATION_ERROR", body.error.issues[0]?.message ?? "Invalid body");
    }
    if (!user.isAdmin) await requireBusinessRole(body.data.businessId, "manage_settings");

    const limiter = rateLimit(`campaigns-write:${body.data.businessId}`, WRITE_RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, slow down.", 429);
    }

    if (body.data.sendAt && Date.parse(body.data.sendAt) < Date.now() - 60_000) {
      return errorResponse("VALIDATION_ERROR", "The send time is in the past");
    }

    if (!(await marketingAutomationAllowedForBusiness(body.data.businessId))) {
      return errorResponse("FORBIDDEN", MARKETING_AUTOMATION_UPGRADE_MESSAGE, 403);
    }

    const campaign = await insertEmailCampaign({
      business_id: body.data.businessId,
      subject: body.data.subject,
      body_md: body.data.bodyMd,
      audience_tag: body.data.audienceTag ?? "",
      exclude_tag: body.data.excludeTag ?? "",
      include_closed: body.data.includeClosed ?? false,
      ...(body.data.sendAt
        ? { status: "scheduled" as const, send_at: new Date(body.data.sendAt).toISOString() }
        : {})
    });
    return successResponse({ campaign });
  } catch (err) {
    return handleRouteError(err);
  }
}
