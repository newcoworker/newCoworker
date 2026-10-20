/**
 * Owner settings for free-tier Setmore.
 *
 *   GET  ?businessId=…  → row, including the webhook secret (it only
 *                         authenticates inbound Zapier deliveries)
 *   PUT  {businessId, bookingPageUrl?, disableNativeBooking?, icalFeedUrl?}
 */
import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { ensureSetmoreSettings } from "@/lib/setmore/db";
import { saveSetmoreOwnerSettings } from "@/lib/setmore/save";
import { SetmoreSettingsError } from "@/lib/setmore/urls";

export const dynamic = "force-dynamic";

const businessIdSchema = z.string().uuid();
const SETTINGS_RATE = { interval: 60 * 1000, maxRequests: 20 };

const putSchema = z.object({
  businessId: z.string().uuid(),
  bookingPageUrl: z.string().nullable().optional(),
  disableNativeBooking: z.boolean().optional(),
  icalFeedUrl: z.string().nullable().optional()
});

async function authorize(businessId: string) {
  const user = await getAuthUser();
  if (!user?.email) return null;
  if (!user.isAdmin) await requireBusinessRole(businessId, "manage_settings");
  return user;
}

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const parsed = businessIdSchema.safeParse(url.searchParams.get("businessId"));
    if (!parsed.success) return errorResponse("VALIDATION_ERROR", "businessId is required");
    const user = await authorize(parsed.data);
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    const limiter = rateLimit(`setmore-settings:${parsed.data}`, SETTINGS_RATE);
    if (!limiter.success) return errorResponse("CONFLICT", "Rate limit exceeded, retry shortly.", 429);
    const row = await ensureSetmoreSettings(parsed.data);
    return successResponse(row);
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function PUT(request: Request) {
  try {
    const body = putSchema.parse(await request.json());
    const user = await authorize(body.businessId);
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    const limiter = rateLimit(`setmore-settings:${body.businessId}`, SETTINGS_RATE);
    if (!limiter.success) return errorResponse("CONFLICT", "Rate limit exceeded, retry shortly.", 429);
    const saved = await saveSetmoreOwnerSettings(body.businessId, {
      bookingPageUrl: body.bookingPageUrl,
      disableNativeBooking: body.disableNativeBooking,
      icalFeedUrl: body.icalFeedUrl
    });
    return successResponse(saved);
  } catch (err) {
    if (err instanceof SetmoreSettingsError) return errorResponse("VALIDATION_ERROR", err.message);
    return handleRouteError(err);
  }
}
