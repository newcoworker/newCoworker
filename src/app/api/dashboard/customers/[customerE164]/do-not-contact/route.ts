/**
 * Undo a do-not-contact flag.
 *
 * POST /api/dashboard/customers/:e164/do-not-contact?businessId=<uuid>
 *   → { cleared: boolean }
 *
 * Clears the flag so later follow-ups can include this contact. It does
 * not resume runs, scheduled texts, or outreach that were already canceled.
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { clearDoNotContact } from "../../../../../../../supabase/functions/_shared/do_not_contact";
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

    if (!user.isAdmin) await requireBusinessRole(businessId, "operate_messages");

    const limiter = rateLimit(`customer-dnc-undo:${businessId}:${customerE164}`, WRITE_RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many edits, slow down.", 429);
    }

    const db = await createSupabaseServiceClient();
    const result = await clearDoNotContact(db, businessId, customerE164);
    if (!result.ok) {
      const status = result.reason === "bad_phone" ? 400 : 500;
      return errorResponse(
        result.reason === "bad_phone" ? "VALIDATION_ERROR" : "INTERNAL_SERVER_ERROR",
        result.reason,
        status
      );
    }
    return successResponse({ cleared: result.cleared });
  } catch (err) {
    return handleRouteError(err);
  }
}
