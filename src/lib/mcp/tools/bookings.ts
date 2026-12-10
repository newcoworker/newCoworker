/**
 * Bookings MCP tools: read the appointments already on the books.
 *
 * Both read the `calendar_booking_dedupe` ledger, the same list the
 * dashboard Bookings page shows: platform bookings on every provider plus
 * synced external Vagaro/Calendly claims, without a provider API fan-out
 * per call. A booking completed on a Calendly link may never have landed
 * in the ledger, so an empty list does not prove nothing is booked there.
 *
 * The provider on each row is the business's connected calendar (or
 * "platform" when no calendar is connected and the ledger itself is the
 * calendar of record). The meeting name comes from the booking-page
 * meeting type the booking was made on; bookings made elsewhere carry
 * none, and the field is null rather than guessed.
 */

import { z } from "zod";
import {
  McpToolError,
  requireMcpBusinessRole,
  resolveMcpBusinessId
} from "@/lib/mcp/auth";
import { defineMcpTool, TOOL_BEHAVIOR } from "@/lib/mcp/tooling";
import type { UpcomingBookingPage } from "@/lib/booking-page/db";

type BookingRow = UpcomingBookingPage["rows"][number];

const businessIdField = z
  .string()
  .uuid()
  .optional()
  .describe("Business whose bookings to read. Optional when the account has exactly one business.");

/** Phone is the ledger key's first segment; an email-keyed row has none. */
function attendeePhoneOf(row: BookingRow): string | null {
  if (!row.attendee_key.startsWith("phone:")) return null;
  return row.attendee_key.slice("phone:".length) || null;
}

/** The stored email wins; an email-keyed row carries it in the key. */
function attendeeEmailOf(row: BookingRow): string | null {
  if (row.attendee_email) return row.attendee_email;
  if (!row.attendee_key.startsWith("email:")) return null;
  return row.attendee_key.slice("email:".length) || null;
}

/**
 * The stored name wins. A booking with no phone or email keeps the name
 * only in a `name:` key, and that column is null, so the key is the name.
 */
function attendeeNameOf(row: BookingRow): string | null {
  const column = row.attendee_name?.trim();
  if (column) return column;
  if (!row.attendee_key.startsWith("name:")) return null;
  return row.attendee_key.slice("name:".length).trim() || null;
}

/** Meeting-type names for the rows that carry one; no query when none do. */
async function meetingNameMap(
  businessId: string,
  rows: readonly BookingRow[]
): Promise<Map<string, string>> {
  const ids = [...new Set(rows.map((r) => r.meeting_type_id).filter((id): id is string => !!id))];
  if (ids.length === 0) return new Map();
  const { listMeetingTypes } = await import("@/lib/booking-page/meeting-types");
  const types = await listMeetingTypes(businessId);
  return new Map(types.filter((t) => ids.includes(t.id)).map((t) => [t.id, t.name]));
}

/** One ledger row shaped for the model, with its start in the business timezone. */
function shapeBooking(
  row: BookingRow,
  timezone: string,
  startLocal: string,
  meetingName: string | null,
  provider: string
) {
  return {
    bookingId: row.id,
    attendeeName: attendeeNameOf(row),
    attendeeEmail: attendeeEmailOf(row),
    attendeePhone: attendeePhoneOf(row),
    startIso: row.start_at,
    startLocal,
    timezone,
    meetingName,
    videoJoinUrl: row.meet_join_url,
    provider
  };
}

const bookingSchema = z.looseObject({
  bookingId: z.string(),
  attendeeName: z.string().nullable(),
  attendeeEmail: z.string().nullable(),
  attendeePhone: z.string().nullable(),
  startIso: z.string(),
  startLocal: z.string(),
  timezone: z.string(),
  meetingName: z.string().nullable(),
  videoJoinUrl: z.string().nullable(),
  provider: z.string()
});

/** ISO 8601 window bound, or null when the caller left it out. */
function parseWindowBound(value: string | undefined, label: string): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new McpToolError(`The ${label} time is not a valid ISO 8601 time.`);
  }
  return parsed;
}

const calendarListBookingsTool = defineMcpTool({
  name: "calendar_list_bookings",
  title: "List upcoming bookings",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: z.looseObject({
    bookings: z.array(bookingSchema),
    nextCursor: z.string().nullable()
  }),
  description:
    "List the business's upcoming booked appointments from the booking ledger, soonest first, with keyset pagination. Each booking carries its bookingId, attendee name, email and phone, start time in the business timezone, meeting name when it was booked through a booking page, video join link when there is one, and provider. Pass from and to to look at a window instead of upcoming only, and attendee to match a name, email, or phone. Bookings completed on a Calendly link may be missing from the ledger, so an empty list does not prove nothing is booked on Calendly.",
  schema: {
    business_id: businessIdField,
    from: z
      .string()
      .optional()
      .describe("ISO 8601 start of the window; defaults to now, so the list is upcoming."),
    to: z.string().optional().describe("ISO 8601 end of the window, exclusive."),
    attendee: z
      .string()
      .max(200)
      .optional()
      .describe("Match against the attendee name, email, or phone."),
    cursor: z
      .string()
      .optional()
      .describe("Keyset cursor from a previous page's nextCursor."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("How many bookings to return, defaults to 40."),
    timezone: z.string().optional().describe("IANA timezone for the returned start times.")
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "operate_messages");
    const from = parseWindowBound(args.from, "from");
    const to = parseWindowBound(args.to, "to");
    if (from && to && to.getTime() <= from.getTime()) {
      throw new McpToolError("The to time must be after the from time.");
    }
    const { listLedgerBookingsPage } = await import("@/lib/booking-page/db");
    const { resolveCalendarConnection } = await import("@/lib/voice-tools/connections");
    const { formatBookingStartLocal, resolveToolTimezone } = await import(
      "@/lib/calendar-tools/handlers"
    );
    const timezone = await resolveToolTimezone(businessId, args.timezone);
    const page = await listLedgerBookingsPage(businessId, {
      limit: args.limit,
      cursor: args.cursor,
      query: args.attendee,
      from: from?.toISOString() ?? null,
      to: to?.toISOString() ?? null
    });
    const conn = await resolveCalendarConnection(businessId);
    const provider = conn?.provider ?? "platform";
    const meetingNames = await meetingNameMap(businessId, page.rows);
    return {
      bookings: page.rows.map((row) =>
        shapeBooking(
          row,
          timezone,
          formatBookingStartLocal(row.start_at, timezone),
          row.meeting_type_id ? (meetingNames.get(row.meeting_type_id) ?? null) : null,
          provider
        )
      ),
      nextCursor: page.nextCursor
    };
  }
});

const calendarGetBookingTool = defineMcpTool({
  name: "calendar_get_booking",
  title: "Get a booking",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: bookingSchema,
  description:
    "Get one booked appointment by its bookingId from calendar_list_bookings. Returns the attendee name, email and phone, start time in the business timezone, meeting name when it was booked through a booking page, video join link when there is one, and provider. The bookingId belongs to this business only; an id from another business answers as not found.",
  schema: {
    business_id: businessIdField,
    bookingId: z.string().min(1).describe("Ledger booking id from calendar_list_bookings."),
    timezone: z.string().optional().describe("IANA timezone for the returned start time.")
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "operate_messages");
    const { getLedgerBookingById } = await import("@/lib/booking-page/db");
    const row = await getLedgerBookingById(businessId, args.bookingId);
    if (!row) {
      throw new McpToolError(
        "No booking with that id for this business. Use calendar_list_bookings to find the bookingId."
      );
    }
    const { resolveCalendarConnection } = await import("@/lib/voice-tools/connections");
    const { formatBookingStartLocal, resolveToolTimezone } = await import(
      "@/lib/calendar-tools/handlers"
    );
    const timezone = await resolveToolTimezone(businessId, args.timezone);
    const conn = await resolveCalendarConnection(businessId);
    const provider = conn?.provider ?? "platform";
    const meetingNames = await meetingNameMap(businessId, [row]);
    return shapeBooking(
      row,
      timezone,
      formatBookingStartLocal(row.start_at, timezone),
      row.meeting_type_id ? (meetingNames.get(row.meeting_type_id) ?? null) : null,
      provider
    );
  }
});

export const bookingsTools = [calendarListBookingsTool, calendarGetBookingTool];
