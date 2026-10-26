/**
 * Set or clear the "never auto follow up" marker.
 *
 * POST /api/dashboard/customers/:e164/never-auto-follow-up?businessId=<uuid>
 *   body { enabled: boolean }
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { setNeverAutoFollowUp } from "@/lib/contacts/never-auto-follow-up";
import { classifyContactKey } from "../../../../../../../supabase/functions/_shared/contact_key";

export const dynamic = "force-dynamic";

const WRITE_RATE = { interval: 60 * 1000, maxRequests: 20 };

const paramsSchema = z.object({
  customerE164: z.string().refine((v) => classifyContactKey(v) !== null, {
    message: "Not a contact key"
  })
});

const querySchema = z.object({
  businessId: z.string().uuid()
});

const bodySchema = z.object({
  enabled: z.boolean()
});

function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export async function POST(
  request: Request,
  ctx: { params: Promise<{ customerE164: string }> }
) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    const decoded = decodePathParam((await ctx.params).customerE164);
    const { customerE164 } = paramsSchema.parse({ customerE164: decoded });
    const url = new URL(request.url);
    const { businessId } = querySchema.parse({
      businessId: url.searchParams.get("businessId") ?? ""
    });
    const { enabled } = bodySchema.parse(await request.json());

    if (!user.isAdmin) await requireBusinessRole(businessId, "operate_messages");

    const limiter = rateLimit(
      `customer-never-auto-follow-up:${businessId}:${customerE164}`,
      WRITE_RATE
    );
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many edits, slow down.", 429);
    }

    const db = await createSupabaseServiceClient();
    const result = await setNeverAutoFollowUp(db, businessId, customerE164, enabled);
    if (!result.ok) {
      const status = result.reason === "bad_phone" ? 400 : result.reason === "not_found" ? 404 : 500;
      return errorResponse(
        result.reason === "bad_phone" ? "VALIDATION_ERROR" : "INTERNAL_SERVER_ERROR",
        result.reason,
        status
      );
    }
    return successResponse({ enabled });
  } catch (err) {
    return handleRouteError(err);
  }
}
