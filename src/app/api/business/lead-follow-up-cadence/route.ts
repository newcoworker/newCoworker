/**
 * Owner-editable lead follow-up schedule
 * (business_configs.lead_follow_up_cadence).
 *
 * The follow_up_cadence step reads this row on every touch. Saving rebuilds
 * the texts and emails from the preset, the links, and the quiet hours.
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { patchBusinessConfig } from "@/lib/db/configs";
import { cadenceFromSettings } from "@/lib/follow-up/cadence";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

const bodySchema = z.object({
  businessId: z.string().uuid(),
  preset: z.enum(["first_week", "decay_until_stop"]),
  senderFirstName: z.string().max(80).optional().default(""),
  signupUrl: z.string().max(500).optional().default(""),
  onboardingUrl: z.string().max(500).optional().default(""),
  quietHours: z.object({
    timezone: z.string().min(1).max(80),
    resumeAt: z.string().regex(/^\d{2}:\d{2}$/),
    noSendAfter: z.string().regex(/^\d{2}:\d{2}$/)
  })
});

export async function POST(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    const body = bodySchema.parse(await request.json());
    if (!user.isAdmin) await requireBusinessRole(body.businessId, "manage_settings");

    const db = await createSupabaseServiceClient();
    const { data: business, error } = await db
      .from("businesses")
      .select("name")
      .eq("id", body.businessId)
      .maybeSingle();
    if (error) throw new Error(`lead follow-up business: ${error.message}`);

    const built = cadenceFromSettings({
      businessId: body.businessId,
      preset: body.preset,
      brand: ((business as { name?: string | null } | null)?.name ?? "").trim(),
      senderFirstName: body.senderFirstName,
      signupUrl: body.signupUrl,
      onboardingUrl: body.onboardingUrl,
      quietHours: body.quietHours
    });
    if (!built.ok) {
      return errorResponse("VALIDATION_ERROR", built.errors[0] ?? "Invalid schedule");
    }

    await patchBusinessConfig(body.businessId, { lead_follow_up_cadence: built.cadence });
    return successResponse({ preset: built.cadence.preset, touches: built.cadence.touches.length });
  } catch (err) {
    return handleRouteError(err);
  }
}
