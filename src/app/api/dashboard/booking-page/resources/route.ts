/**
 * Staff and equipment for the Bookings dashboard.
 *
 * GET    ?businessId=<uuid>            → { resources, requirements, pages }
 * POST   ?businessId=<uuid>            body: a new resource → { resource }
 * PATCH  ?businessId=<uuid>&id=<uuid>  body: a full resource edit → { resource }
 * DELETE ?businessId=<uuid>&id=<uuid>  → { ok: true }
 * PUT    ?businessId=<uuid>            body: { meetingTypeId, requirements }
 *
 * Auth matches the booking-page route: getAuthUser plus
 * requireBusinessRole(businessId, "manage_settings"). Admins skip the
 * ownership check.
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { BookingPageValidationError, listBookingPages } from "@/lib/booking-page/db";
import {
  createResource,
  deleteResource,
  listRequirements,
  listResources,
  setMeetingRequirements,
  updateResource
} from "@/lib/booking-page/capacity-store";

export const dynamic = "force-dynamic";

const READ_RATE = { interval: 60 * 1000, maxRequests: 60 };
const WRITE_RATE = { interval: 60 * 1000, maxRequests: 30 };

const querySchema = z.object({ businessId: z.string().uuid() });
const idSchema = z.object({ id: z.string().uuid() });

const resourceSchema = z.object({
  name: z.string().max(80),
  kind: z.enum(["equipment", "staff"]),
  quantity: z.number().int(),
  employeeId: z.string().uuid().nullable().optional(),
  calendarRef: z.string().max(200).nullable().optional(),
  active: z.boolean().optional()
});

const requirementsSchema = z.object({
  meetingTypeId: z.string().uuid(),
  requirements: z
    .array(
      z.object({
        resourceId: z.string().uuid(),
        quantity: z.number().int()
      })
    )
    .max(20)
});

async function authedBusinessId(request: Request): Promise<string> {
  const user = await getAuthUser();
  if (!user) throw Object.assign(new Error("Authentication required"), { status: 401 });
  const url = new URL(request.url);
  const { businessId } = querySchema.parse({ businessId: url.searchParams.get("businessId") });
  if (!user.isAdmin) await requireBusinessRole(businessId, "manage_settings");
  return businessId;
}

function resourceId(request: Request): string {
  const url = new URL(request.url);
  return idSchema.parse({ id: url.searchParams.get("id") }).id;
}

function limited(businessId: string, write: boolean): Response | null {
  const limiter = rateLimit(
    `booking-resources-${write ? "write" : "read"}:${businessId}`,
    write ? WRITE_RATE : READ_RATE
  );
  return limiter.success
    ? null
    : errorResponse("CONFLICT", "Too many requests, please wait a moment.", 429);
}

function validation(error: unknown): Response | null {
  if (error instanceof BookingPageValidationError) {
    return errorResponse("VALIDATION_ERROR", error.message);
  }
  return null;
}

export async function GET(request: Request) {
  try {
    const businessId = await authedBusinessId(request);
    const blocked = limited(businessId, false);
    if (blocked) return blocked;
    const [resources, requirements, pages] = await Promise.all([
      listResources(businessId),
      listRequirements(businessId),
      listBookingPages(businessId)
    ]);
    return successResponse({
      resources,
      requirements,
      pages: pages.map((page) => ({
        id: page.id,
        slug: page.slug,
        token: page.token,
        brand_name: page.brand_name ?? null,
        logo_url: page.logo_url ?? null,
        logo_url_light: page.logo_url_light ?? null,
        logo_url_wide: page.logo_url_wide ?? null,
        logo_url_wide_light: page.logo_url_wide_light ?? null,
        favicon_url: page.favicon_url ?? null,
        hide_powered_by: page.hide_powered_by ?? false,
        brand_primary_color: page.brand_primary_color ?? null,
        brand_text_color: page.brand_text_color ?? null,
        brand_background_color: page.brand_background_color ?? null,
        sender_display_name: page.sender_display_name ?? null,
        reply_to_email: page.reply_to_email ?? null,
        confirmation_text: page.confirmation_text ?? null,
        reminder_text: page.reminder_text ?? null,
        is_primary: page.is_primary !== false
      }))
    });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(request: Request) {
  try {
    const businessId = await authedBusinessId(request);
    const blocked = limited(businessId, true);
    if (blocked) return blocked;
    const body = resourceSchema.parse(await request.json());
    return successResponse({ resource: await createResource(businessId, body) });
  } catch (error) {
    return validation(error) ?? handleRouteError(error);
  }
}

export async function PATCH(request: Request) {
  try {
    const businessId = await authedBusinessId(request);
    const blocked = limited(businessId, true);
    if (blocked) return blocked;
    const body = resourceSchema.parse(await request.json());
    return successResponse({
      resource: await updateResource(businessId, resourceId(request), body)
    });
  } catch (error) {
    return validation(error) ?? handleRouteError(error);
  }
}

export async function PUT(request: Request) {
  try {
    const businessId = await authedBusinessId(request);
    const blocked = limited(businessId, true);
    if (blocked) return blocked;
    const body = requirementsSchema.parse(await request.json());
    await setMeetingRequirements(businessId, body.meetingTypeId, body.requirements);
    return successResponse({ ok: true });
  } catch (error) {
    return validation(error) ?? handleRouteError(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const businessId = await authedBusinessId(request);
    const blocked = limited(businessId, true);
    if (blocked) return blocked;
    await deleteResource(businessId, resourceId(request));
    return successResponse({ ok: true });
  } catch (error) {
    return validation(error) ?? handleRouteError(error);
  }
}
