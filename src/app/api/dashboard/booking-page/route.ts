/**
 * Bookings dashboard endpoint (the /dashboard/bookings page).
 *
 * GET   /api/dashboard/booking-page?businessId=<uuid>
 *         → { page, calendarProvider, upcoming }
 * PATCH /api/dashboard/booking-page?businessId=<uuid>
 *         body: settings patch (enable, durations, notice, advance, buffer,
 *         daily cap, staff gate, description) → { page }
 * POST  /api/dashboard/booking-page?businessId=<uuid>
 *         body: { action: "rotate" } → { page }   (mints a fresh link)
 *
 * Auth: getAuthUser + requireBusinessRole(businessId, "manage_settings");
 * admins bypass the ownership check (existing dashboard convention).
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { listTeamMembers } from "@/lib/db/employees";
import { resolveImplicitContactOwner } from "@/lib/db/implicit-contact-owner";
import { rateLimit } from "@/lib/rate-limit";
import {
  BookingPageValidationError,
  getBookingPageForBusiness,
  listRecentBookingsPage,
  listUpcomingBookingsPage,
  rotateBookingPageToken,
  upsertBookingPage,
  updateBookingPageById,
  createBrandBookingPage
} from "@/lib/booking-page/db";
import {
  labelUpcomingGuestWithoutContact,
  resolveUpcomingBookingGuests,
  type UpcomingBookingGuestSource
} from "@/lib/booking-page/upcoming-guests";
import { ensureDefaultMeetingType } from "@/lib/booking-page/meeting-types";
import { logger } from "@/lib/logger";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
import { probeCalendarAvailability } from "@/lib/booking-page/service";

export const dynamic = "force-dynamic";

const READ_RATE = { interval: 60 * 1000, maxRequests: 60 };
const WRITE_RATE = { interval: 60 * 1000, maxRequests: 20 };

const querySchema = z.object({ businessId: z.string().uuid() });

const patchSchema = z.object({
  enabled: z.boolean().optional(),
  allowedDurations: z.array(z.number().int()).optional(),
  minNoticeMinutes: z.number().int().optional(),
  maxAdvanceDays: z.number().int().optional(),
  bufferMinutes: z.number().int().optional(),
  maxDailyBookings: z.number().int().nullable().optional(),
  requireStaffOnShift: z.boolean().optional(),
  description: z.string().nullable().optional(),
  waitlistEnabled: z.boolean().optional(),
  waitlistOfferTtlMinutes: z.number().int().optional(),
  slug: z.string().max(80).nullable().optional(),
  sendConfirmationEmail: z.boolean().optional(),
  remindersEnabled: z.boolean().optional(),
  reminderEmailHours: z.number().int().optional(),
  reminderSmsHours: z.number().int().optional(),
  assignmentMode: z.enum(["any", "round_robin", "fixed", "broadcast"]).optional(),
  employeeId: z.string().uuid().nullable().optional(),
  notifyAssignee: z.boolean().optional(),
  intakeQuestions: z.array(z.unknown()).max(20).optional(),
  brandName: z.string().max(80).nullable().optional(),
  logoUrl: z.string().max(500).nullable().optional(),
  hidePoweredBy: z.boolean().optional(),
  brandPrimaryColor: z.string().max(7).nullable().optional(),
  brandTextColor: z.string().max(7).nullable().optional(),
  brandBackgroundColor: z.string().max(7).nullable().optional(),
  senderDisplayName: z.string().max(120).nullable().optional(),
  replyToEmail: z.string().max(254).nullable().optional(),
  confirmationText: z.string().max(2000).nullable().optional(),
  reminderText: z.string().max(2000).nullable().optional(),
  logoUrlLight: z.string().max(500).nullable().optional(),
  logoUrlWide: z.string().max(500).nullable().optional(),
  logoUrlWideLight: z.string().max(500).nullable().optional(),
  faviconUrl: z.string().max(500).nullable().optional(),
  /** When set, the patch targets that page (the second brand page), not the primary. */
  pageId: z.string().uuid().optional()
});

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("rotate") }),
  z.object({
    action: z.literal("brand"),
    brandName: z.string().min(1).max(80),
    slug: z.string().min(1).max(80)
  })
]);

/**
 * Guest name plus contact link. A contacts read failure must not take the
 * list down: it still renders, labeled from the booking itself, with no link.
 */
async function labelGuests<T extends UpcomingBookingGuestSource>(
  businessId: string,
  rows: readonly T[]
) {
  try {
    return await resolveUpcomingBookingGuests(businessId, rows);
  } catch (err) {
    logger.warn("booking-page: guest labels failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return rows.map(labelUpcomingGuestWithoutContact);
  }
}

/** Guest labels for an upcoming page, including its cursor. */
async function upcomingPayload(
  businessId: string,
  page: Awaited<ReturnType<typeof listUpcomingBookingsPage>>
) {
  return {
    upcoming: await labelGuests(businessId, page.rows),
    nextCursor: page.nextCursor
  };
}

async function authedBusinessId(request: Request): Promise<string> {
  const user = await getAuthUser();
  if (!user) throw Object.assign(new Error("Authentication required"), { status: 401 });
  const url = new URL(request.url);
  const { businessId } = querySchema.parse({ businessId: url.searchParams.get("businessId") });
  if (!user.isAdmin) await requireBusinessRole(businessId, "manage_settings");
  return businessId;
}

export async function GET(request: Request) {
  try {
    const businessId = await authedBusinessId(request);
    const limiter = rateLimit(`booking-page-read:${businessId}`, READ_RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, please wait a moment.", 429);
    }
    const cursor = new URL(request.url).searchParams.get("cursor");
    if (cursor) {
      const upcomingPage = await listUpcomingBookingsPage(businessId, { cursor });
      return successResponse(await upcomingPayload(businessId, upcomingPage));
    }

    const [existingPage, conn, upcomingPage, recentPage, availability] = await Promise.all([
      getBookingPageForBusiness(businessId),
      resolveCalendarConnection(businessId),
      listUpcomingBookingsPage(businessId),
      listRecentBookingsPage(businessId),
      // Live free/busy probe: surfaces a connection that can write events
      // but cannot READ availability (missing Calendar consent scope) to
      // the owner, while the public page keeps failing safe for visitors.
      probeCalendarAvailability(businessId)
    ]);
    const [{ upcoming, nextCursor }, recent] = await Promise.all([
      upcomingPayload(businessId, upcomingPage),
      labelGuests(businessId, recentPage.rows)
    ]);

    // Auto-provision on first view: the link should already exist when the
    // owner lands on Bookings, not sit behind a create button. Enabled from
    // birth is safe because the token is unguessable until the owner shares
    // it. Vagaro/Acuity/Calendly tenants are skipped: booking lives on the
    // provider's own page and the dashboard card explains that instead.
    const provider = conn?.provider ?? null;
    let page = existingPage;
    if (
      !page &&
      provider !== "vagaro" &&
      provider !== "acuity" &&
      provider !== "cal" &&
      provider !== "calendly"
    ) {
      try {
        page = await upsertBookingPage(businessId, { enabled: true });
      } catch (err) {
        // Two overlapping first-time loads can race the insert; the loser
        // hits the business_id unique constraint. Re-read the winner's row
        // and only surface the error when there is genuinely no page.
        page = await getBookingPageForBusiness(businessId);
        if (!page) throw err;
      }
    }

    // Meetings are the only way a visitor books, so a page with none has
    // nothing to offer. Best-effort: a failed provision costs the default
    // meeting, never the dashboard load.
    if (page) {
      try {
        const ensured = await ensureDefaultMeetingType(page);
        // The ensure pass may have moved the page's questions onto the
        // meetings that were inheriting them. Answer with the page as it now
        // is, or the dashboard would keep offering a list the row no longer
        // holds.
        if (ensured.pageQuestionsCleared) page = { ...page, intake_questions: [] };
      } catch (err) {
        logger.warn("booking-page: default meeting provision failed", {
          businessId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }

    // The roster drives the assignment controls: an owner picking who a page
    // books needs the names, and there is nowhere else on this page to get
    // them.
    const members = await listTeamMembers(businessId);
    const roster = members.filter((m) => m.active).map((m) => ({ id: m.id, name: m.name }));
    // Solo-owner hint (read-time, the #1500 rule): reuses the members just
    // loaded, so a real team pays no extra query. Display-only sibling of
    // `page`; the PATCH schema does not accept it, so nothing echoes it
    // back into a write.
    const implicitOwner = await resolveImplicitContactOwner(businessId, undefined, members);

    return successResponse({
      page,
      calendarProvider: provider,
      availability,
      upcoming,
      nextCursor,
      recent,
      roster,
      implicitOwner
    });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function PATCH(request: Request) {
  try {
    const businessId = await authedBusinessId(request);
    const limiter = rateLimit(`booking-page-write:${businessId}`, WRITE_RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, please wait a moment.", 429);
    }

    const { pageId, ...patch } = patchSchema.parse(await request.json());
    // A pageId routes the patch to that page (the second brand page). The
    // db layer re-checks the logo shape and the resulting-state rules, and
    // reads a foreign page as not found, so a bad pageId never touches the
    // primary.
    const page = pageId
      ? await updateBookingPageById(businessId, pageId, patch)
      : await upsertBookingPage(businessId, patch);
    return successResponse({ page });
  } catch (error) {
    if (error instanceof BookingPageValidationError) {
      return errorResponse("VALIDATION_ERROR", error.message);
    }
    return handleRouteError(error);
  }
}

export async function POST(request: Request) {
  try {
    const businessId = await authedBusinessId(request);
    const limiter = rateLimit(`booking-page-write:${businessId}`, WRITE_RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, please wait a moment.", 429);
    }

    const body = actionSchema.parse(await request.json());
    const existing = await getBookingPageForBusiness(businessId);
    if (!existing) {
      return errorResponse("NOT_FOUND", "Set up the booking page before changing it.");
    }
    if (body.action === "brand") {
      const page = await createBrandBookingPage(businessId, {
        brandName: body.brandName,
        slug: body.slug
      });
      return successResponse({ page });
    }
    const page = await rotateBookingPageToken(businessId);
    return successResponse({ page });
  } catch (error) {
    if (error instanceof BookingPageValidationError) {
      return errorResponse("VALIDATION_ERROR", error.message);
    }
    return handleRouteError(error);
  }
}
