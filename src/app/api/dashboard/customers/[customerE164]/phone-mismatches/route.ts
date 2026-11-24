/**
 * Imported-phone review endpoint.
 *
 * POST /api/dashboard/customers/:e164/phone-mismatches?businessId=<uuid>
 *        body: { action: "use" | "alias" | "dismiss", phone: "+1..." }
 *        → { mismatches: string[], customerE164: string }
 *
 * No existing customer-mutation route covers mismatch review (the merge
 * route folds one profile into another; nothing touches
 * imported_phone_mismatches), so this is a minimal new route following the
 * merge route's conventions. Semantics live in
 * src/lib/contacts/phone-mismatches.ts.
 *
 * "use" rekeys the contact onto the imported number keeping history, and
 * refuses (409, number stays on the review list) when the number is opted
 * out, on do-not-contact, or owned by another contact. "alias" records it
 * as a second number. "dismiss" drops only that number from the list.
 *
 * Auth: getAuthUser + requireBusinessRole(businessId, "operate_messages"); admins bypass.
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  addMismatchAsAlias,
  dismissMismatchPhone,
  MismatchRefusedError,
  applyMismatchNumber
} from "@/lib/contacts/phone-mismatches";
import { classifyContactKey } from "../../../../../../../supabase/functions/_shared/contact_key";

export const dynamic = "force-dynamic";

const WRITE_RATE = { interval: 60 * 1000, maxRequests: 10 };

const E164 = /^\+[1-9]\d{6,15}$/;

const paramsSchema = z.object({
  customerE164: z.string().refine((v) => classifyContactKey(v) !== null, {
    message: "Not a contact key"
  })
});

const querySchema = z.object({ businessId: z.string().uuid() });

const bodySchema = z.object({
  action: z.enum(["use", "alias", "dismiss"]),
  phone: z.string().regex(E164, "Phone must be an E.164 number, e.g. +16025551234")
});

export async function POST(
  request: Request,
  ctx: { params: Promise<{ customerE164: string }> }
) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    const raw = (await ctx.params).customerE164;
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      decoded = raw;
    }
    const { customerE164 } = paramsSchema.parse({ customerE164: decoded });

    const url = new URL(request.url);
    const { businessId } = querySchema.parse({
      businessId: url.searchParams.get("businessId") ?? ""
    });

    if (!user.isAdmin) await requireBusinessRole(businessId, "operate_messages");

    const limiter = rateLimit(`customer-phone-mismatch:${businessId}`, WRITE_RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many edits, slow down.", 429);
    }

    const body = bodySchema.parse(await request.json());
    const db = await createSupabaseServiceClient();

    try {
      if (body.action === "use") {
        const result = await applyMismatchNumber(db, businessId, customerE164, body.phone);
        return successResponse({
          mismatches: result.remaining,
          customerE164: result.newE164
        });
      }
      if (body.action === "alias") {
        const result = await addMismatchAsAlias(db, businessId, customerE164, body.phone);
        return successResponse({ mismatches: result.remaining, customerE164 });
      }
      const remaining = await dismissMismatchPhone(db, businessId, customerE164, body.phone);
      return successResponse({ mismatches: remaining, customerE164 });
    } catch (err) {
      if (err instanceof MismatchRefusedError) {
        return errorResponse("CONFLICT", err.message, 409);
      }
      throw err;
    }
  } catch (err) {
    return handleRouteError(err);
  }
}
