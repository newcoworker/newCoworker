/**
 * Book a live meeting for an existing contact.
 *
 * GET  ?businessId=<uuid>                         → { meetingTypes }
 * GET  ?businessId=<uuid>&meetingTypeId=<uuid>    → { timezone, durationMinutes, slots }
 * POST ?businessId=<uuid>
 *      { meetingTypeId, startIso, note?, allowAdditional? }
 *      → the same confirmation shape as a public booking
 *
 * Owner only. The attendee is the saved contact (name, canonical phone,
 * email). The body cannot substitute a different person, and a missing
 * contact is a 404 rather than a new row.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { getAuthUser, requireOwner } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { getCustomerMemory } from "@/lib/customer-memory/db";
import { getContactLanguage } from "@/lib/db/contact-language";
import {
  listDashboardBookingSlots,
  listLiveBookingMeetingTypes,
  submitDashboardContactBooking,
  type BookingPageFailure
} from "@/lib/booking-page/service";
import { classifyContactKey } from "../../../../../../../supabase/functions/_shared/contact_key";

export const dynamic = "force-dynamic";

const READ_RATE = { interval: 60 * 1000, maxRequests: 60 };
const WRITE_RATE = { interval: 60 * 1000, maxRequests: 20 };

const paramsSchema = z.object({
  customerE164: z.string().refine((v) => classifyContactKey(v) !== null, {
    message: "Not a contact key"
  })
});

const querySchema = z.object({
  businessId: z.string().uuid(),
  meetingTypeId: z.string().uuid().optional()
});

const postBodySchema = z.object({
  meetingTypeId: z.string().uuid(),
  startIso: z.string().min(10).max(40),
  note: z.string().max(1000).optional(),
  allowAdditional: z.boolean().optional()
});

function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function bookingFailure(result: BookingPageFailure): NextResponse {
  if (result.detail === "not_found") {
    return errorResponse("NOT_FOUND", "That meeting is not available.", 404);
  }
  if (result.detail === "contact_incomplete") {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "VALIDATION_ERROR",
          message: "Add a name, mobile number, and email on this contact before booking.",
          detail: "contact_incomplete",
          missing: result.missing ?? null
        }
      },
      { status: 400 }
    );
  }
  if (result.detail === "already_booked") {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "CONFLICT",
          message: "This contact already has an upcoming appointment.",
          detail: "already_booked",
          existingStartIso: result.existingStartIso ?? null,
          existingStartLocal: result.existingStartLocal ?? null
        }
      },
      { status: 409 }
    );
  }
  if (result.detail === "slot_taken") {
    return errorResponse("CONFLICT", "That time is no longer available.", 409);
  }
  if (result.detail === "payment_required") {
    return errorResponse(
      "CONFLICT",
      "This meeting takes payment through Square on the booking page. Connect Square if you have not yet, then send the customer the booking link.",
      409
    );
  }
  if (
    result.detail === "invalid_request" ||
    result.detail === "invalid_duration" ||
    result.detail === "missing_answers"
  ) {
    return errorResponse("VALIDATION_ERROR", "Please check the booking and try again.");
  }
  return errorResponse("CONFLICT", "Booking failed, please try again.", 503);
}

async function authorized(
  request: Request,
  customerE164Raw: string,
  write: boolean
): Promise<
  | {
      businessId: string;
      customerE164: string;
      name: string | null;
      email: string | null;
      meetingTypeId?: string;
    }
  | NextResponse
> {
  const user = await getAuthUser();
  if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

  const customerE164 = paramsSchema.parse({ customerE164: decodePathParam(customerE164Raw) })
    .customerE164;
  const url = new URL(request.url);
  const query = querySchema.parse({
    businessId: url.searchParams.get("businessId") ?? "",
    meetingTypeId: url.searchParams.get("meetingTypeId") ?? undefined
  });
  await requireOwner(query.businessId);

  const limiter = rateLimit(
    `contact-book-${write ? "write" : "read"}:${query.businessId}`,
    write ? WRITE_RATE : READ_RATE
  );
  if (!limiter.success) {
    return errorResponse("CONFLICT", "Too many requests, please wait a moment.", 429);
  }

  const memory = await getCustomerMemory(query.businessId, customerE164);
  if (!memory) return errorResponse("NOT_FOUND", "Contact not found.", 404);

  return {
    businessId: query.businessId,
    customerE164: memory.customer_e164,
    name: memory.display_name,
    email: memory.email,
    ...(query.meetingTypeId ? { meetingTypeId: query.meetingTypeId } : {})
  };
}

export async function GET(
  request: Request,
  ctx: { params: Promise<{ customerE164: string }> }
) {
  try {
    const raw = (await ctx.params).customerE164;
    const auth = await authorized(request, raw, false);
    if (auth instanceof NextResponse) return auth;

    if (auth.meetingTypeId) {
      const slots = await listDashboardBookingSlots(auth.businessId, auth.meetingTypeId);
      if (!slots.ok) return bookingFailure(slots);
      return successResponse({
        timezone: slots.timezone,
        durationMinutes: slots.durationMinutes,
        slots: slots.slots
      });
    }

    const listed = await listLiveBookingMeetingTypes(auth.businessId);
    if (!listed.ok) return bookingFailure(listed);
    return successResponse({ meetingTypes: listed.meetingTypes });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(
  request: Request,
  ctx: { params: Promise<{ customerE164: string }> }
) {
  try {
    const raw = (await ctx.params).customerE164;
    const auth = await authorized(request, raw, true);
    if (auth instanceof NextResponse) return auth;

    const body = postBodySchema.parse(await request.json());
    // Reminders already speak the contact's saved language. The confirmation
    // email takes its locale at submit time, so an owner-created booking
    // uses that same saved language. A lookup failure still books.
    const language = await getContactLanguage(auth.businessId, auth.customerE164).catch(
      () => null
    );
    const result = await submitDashboardContactBooking({
      businessId: auth.businessId,
      customerE164: auth.customerE164,
      name: auth.name,
      email: auth.email,
      meetingTypeId: body.meetingTypeId,
      startIso: body.startIso,
      note: body.note,
      allowAdditional: body.allowAdditional === true,
      locale: language?.preferred_language ?? null
    });
    if (!result.ok) return bookingFailure(result);
    return successResponse({
      startIso: result.startIso,
      endIso: result.endIso,
      startLocal: result.startLocal,
      videoJoinUrl: result.videoJoinUrl,
      manageLink: result.manageLink
    });
  } catch (error) {
    return handleRouteError(error);
  }
}
