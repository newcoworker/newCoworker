/**
 * PATCH /api/dashboard/booking-attendance?businessId=<uuid>
 *   body: { bookingId, attendanceStatus: "attended" | "no_show" | "unknown" }
 *
 * Owner override of Zoom attendance. A manual value is not replaced by a
 * later meeting.ended delivery. attended and no_show also add the contact
 * tag (Call Done / No-show) through the normal tag_changed path.
 */
import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { setBookingAttendanceManual } from "@/lib/bookings/attendance";

export const dynamic = "force-dynamic";

const WRITE_RATE = { interval: 60 * 1000, maxRequests: 30 };

const querySchema = z.object({ businessId: z.string().uuid() });
const bodySchema = z.object({
  bookingId: z.string().uuid(),
  attendanceStatus: z.enum(["attended", "no_show", "unknown"])
});

export async function PATCH(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required", 401);
    const url = new URL(request.url);
    const { businessId } = querySchema.parse({
      businessId: url.searchParams.get("businessId")
    });
    if (!user.isAdmin) await requireBusinessRole(businessId, "manage_settings");

    const limiter = rateLimit(`booking-attendance:${businessId}`, WRITE_RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, please wait a moment.", 429);
    }

    const body = bodySchema.parse(await request.json());
    const result = await setBookingAttendanceManual(
      businessId,
      body.bookingId,
      body.attendanceStatus
    );
    if (!result.ok) return errorResponse("NOT_FOUND", "Booking not found.", 404);
    return successResponse({ attendanceStatus: body.attendanceStatus });
  } catch (error) {
    return handleRouteError(error);
  }
}
