/**
 * Calendar MCP tools, thin adapters over the shared calendar core in
 * src/lib/calendar-tools/handlers.ts (the same code path the voice bridge
 * and Rowboat tool webhook use), so provider resolution (Vagaro > Acuity >
 * Google/Microsoft > Calendly > CalDAV) and booking semantics come free.
 */

import { z } from "zod";
import {
  McpToolError,
  requireMcpBusinessRole,
  resolveMcpBusinessId
} from "@/lib/mcp/auth";
import { defineMcpTool, TOOL_BEHAVIOR } from "@/lib/mcp/tooling";

const businessIdField = z
  .string()
  .uuid()
  .optional()
  .describe("Business whose calendar to use. Optional when the account has exactly one business.");

/** Model-facing failure text per calendar-core detail code. */
export function calendarFailureMessage(detail: string | undefined): string {
  if (detail === "calendar_not_connected") {
    return "No calendar is connected to this business, connect one on the Integrations page first.";
  }
  if (detail === "calendar_book_failed") {
    return "The booking did not go through, treat that time as no longer available, re-check with calendar_find_slots, and offer a fresh option.";
  }
  return `Calendar request failed${detail ? ` (${detail})` : ""}.`;
}

/**
 * Model-facing failure text for the lifecycle cores (reschedule/cancel),
 * whose detail codes name the step that refused. The bookingId the caller
 * passed is the only handle the model has, so a missing booking points it
 * back at calendar_list_bookings.
 */
function calendarLifecycleFailureMessage(detail: string | undefined): string {
  if (detail === "calendar_not_connected") {
    return "No calendar is connected to this business, connect one on the Integrations page first.";
  }
  if (detail === "booking_not_found") {
    return "No upcoming appointment matches that booking. Use calendar_list_bookings to find the bookingId.";
  }
  if (detail === "invalid_window") {
    return "The new end time must be after the new start time.";
  }
  if (detail === "calendar_reschedule_failed") {
    return "The reschedule did not go through, the appointment is unchanged, try again shortly.";
  }
  if (detail === "calendar_cancel_failed") {
    return "The cancellation did not go through, the appointment is unchanged, try again shortly.";
  }
  return `Calendar request failed${detail ? ` (${detail})` : ""}.`;
}

export const calendarFindSlotsTool = defineMcpTool({
  name: "calendar_find_slots",
  title: "Find open appointment times",
  annotations: TOOL_BEHAVIOR.readExternal,
  // Only `slots` is guaranteed. The shared calendar core returns a slightly
  // different `data` per provider, and a field required here that one of them
  // omits would turn a working slot lookup into an error result.
  outputSchema: z.looseObject({
    slots: z.array(z.looseObject({ startIso: z.string(), endIso: z.string() })),
    timezone: z.string().optional(),
    purpose: z.string().nullable().optional(),
    durationMinutes: z.number().optional()
  }),
  description:
    "Find open appointment slots on the business's connected calendar (Google, Microsoft 365, Calendly, Vagaro, Acuity Scheduling, CalDAV, or a saved Setmore booking page). Returns up to 3 bookable start/end times. A saved Setmore booking page returns no held slots: text bookingLink and do not describe a time as reserved. A connected Setmore account returns real slots and a book with an eventId is a real appointment.",
  schema: {
    business_id: businessIdField,
    durationMinutes: z
      .number()
      .int()
      .min(5)
      .max(480)
      .describe("Appointment length in minutes."),
    earliest: z
      .string()
      .optional()
      .describe("ISO 8601 earliest acceptable start; defaults to now."),
    latest: z
      .string()
      .optional()
      .describe("ISO 8601 latest acceptable start; defaults to 7 days after earliest."),
    purpose: z.string().max(200).optional().describe("What the appointment is for."),
    timezone: z.string().optional().describe("IANA timezone for the returned times."),
    serviceId: z
      .string()
      .max(120)
      .optional()
      .describe("Vagaro/Acuity only: explicit service to search."),
    meetingTypeId: z
      .string()
      .uuid()
      .optional()
      .describe("Booking-page meeting. Pass it when that meeting names staff or equipment.")
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "operate_messages");
    const { findCalendarSlots } = await import("@/lib/calendar-tools/handlers");
    const result = await findCalendarSlots(businessId, {
      durationMinutes: args.durationMinutes,
      earliest: args.earliest,
      latest: args.latest,
      purpose: args.purpose,
      timezone: args.timezone,
      serviceId: args.serviceId,
      meetingTypeId: args.meetingTypeId
    });
    if (!result.ok) throw new McpToolError(calendarFailureMessage(result.detail));
    return result.data;
  }
});

export const calendarBookAppointmentTool = defineMcpTool({
  name: "calendar_book_appointment",
  title: "Book an appointment",
  annotations: TOOL_BEHAVIOR.writeExternal,
  outputSchema: z.looseObject({
    startLocal: z.string().optional(),
    endLocal: z.string().optional(),
    timezone: z.string().optional(),
    schedulingUrl: z.string().optional()
  }),
  description:
    "Book an appointment on the business's connected calendar. Use calendar_find_slots first and book one of the returned slots. Confirm the booked day/time from the result's startLocal field verbatim. If it fails because the person already has an upcoming appointment (attendee_already_booked), offer to keep, reschedule, or cancel the existing one instead of booking again. Note: with Calendly, or a saved Setmore booking page, this returns a scheduling link to send the customer instead of a confirmed booking. Text bookingLink and do not say the appointment is booked. A connected Setmore account is different: an eventId means the appointment is booked in Setmore.",
  schema: {
    business_id: businessIdField,
    startIso: z.string().describe("Appointment start, ISO 8601 with timezone offset."),
    endIso: z.string().describe("Appointment end, ISO 8601 with timezone offset."),
    summary: z.string().min(1).max(200).describe("Calendar event title."),
    attendeeName: z.string().min(1).max(200).describe("Customer's name."),
    attendeeEmail: z.string().email().optional(),
    attendeePhone: z.string().max(32).optional(),
    notes: z.string().max(2000).optional(),
    timezone: z.string().optional().describe("IANA timezone."),
    serviceId: z
      .string()
      .max(120)
      .optional()
      .describe("Vagaro/Acuity only: explicit service to book."),
    allowAdditional: z
      .boolean()
      .optional()
      .describe(
        "Set true ONLY after the customer explicitly confirmed they want an additional appointment on top of an existing upcoming one (bypasses the attendee_already_booked guard)."
      ),
    meetingTypeId: z
      .string()
      .uuid()
      .optional()
      .describe(
        "Booking-page meeting. Pass it when that meeting names staff or equipment, and put the meeting's exact name in the summary."
      )
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "operate_messages");
    const { bookCalendarAppointment } = await import("@/lib/calendar-tools/handlers");
    const result = await bookCalendarAppointment(businessId, {
      startIso: args.startIso,
      endIso: args.endIso,
      summary: args.summary,
      attendeeName: args.attendeeName,
      attendeeEmail: args.attendeeEmail,
      attendeePhone: args.attendeePhone,
      notes: args.notes,
      timezone: args.timezone,
      serviceId: args.serviceId,
      allowAdditional: args.allowAdditional,
      meetingTypeId: args.meetingTypeId
    });
    if (!result.ok) {
      // The duplicate guard's result carries its own precise guidance
      // (existing time + keep/move/cancel options), surface it verbatim.
      throw new McpToolError(result.message ?? calendarFailureMessage(result.detail));
    }
    return result.data;
  }
});

export const calendarTools = [calendarFindSlotsTool, calendarBookAppointmentTool];

/** Attendee identity for the lifecycle cores, read off the shared ledger row. */
type LedgerRowForLifecycle = {
  id: string;
  attendee_key: string;
  attendee_name: string | null;
  attendee_email: string | null;
  start_at: string;
};

function attendeeFieldsFromRow(row: LedgerRowForLifecycle): {
  attendeeName?: string;
  attendeeEmail?: string;
  attendeePhone?: string;
} {
  // The dedupe key is the stored attendee_key. A side column must not
  // outrank it: bookingAttendeeKey prefers email over name, so a name-keyed
  // row plus attendee_email would retarget a different person's claim.
  const key = row.attendee_key;
  const phone = key.startsWith("phone:") ? key.slice("phone:".length) : undefined;
  const email = key.startsWith("email:") ? key.slice("email:".length) : undefined;
  const nameFromKey = key.startsWith("name:") ? key.slice("name:".length) : undefined;
  const name = nameFromKey || row.attendee_name || undefined;
  return {
    ...(name ? { attendeeName: name } : {}),
    ...(email ? { attendeeEmail: email } : {}),
    // Phone wins the key, so the email column is safe extra contact info.
    ...(phone && row.attendee_email ? { attendeeEmail: row.attendee_email } : {}),
    ...(phone ? { attendeePhone: phone } : {})
  };
}

/** The core's loose `data` bag, read defensively: providers differ. */
function coreData(result: { data?: unknown }): Record<string, unknown> {
  return (result.data ?? {}) as Record<string, unknown>;
}

function stringField(data: Record<string, unknown>, key: string): string | undefined {
  return typeof data[key] === "string" ? (data[key] as string) : undefined;
}

/** Setmore's cancel result uses the British key. Other cores use canceled. */
function coreCanceled(data: Record<string, unknown>): boolean {
  return data.canceled === true || data.cancelled === true; // pragma: allowlist secret
}

const lifecycleResultSchema = (changed: "rescheduled" | "canceled") =>
  z.looseObject({
    [changed]: z.boolean(),
    eventId: z.string().optional(),
    provider: z.string().optional(),
    startIso: z.string().optional(),
    endIso: z.string().optional(),
    startLocal: z.string().optional(),
    timezone: z.string().optional(),
    rescheduleLink: z.string().optional(),
    bookingLink: z.string().optional(),
    detail: z.string().optional(),
    candidates: z
      .array(z.looseObject({ startIso: z.string(), startLocal: z.string() }))
      .optional(),
    message: z.string().optional()
  });

const calendarRescheduleAppointmentTool = defineMcpTool({
  name: "calendar_reschedule_appointment",
  title: "Reschedule an appointment",
  annotations: TOOL_BEHAVIOR.mutateExternal,
  outputSchema: lifecycleResultSchema("rescheduled"),
  description:
    "Move a booked appointment to a new time, by its bookingId from calendar_list_bookings. The appointment moves in place on the connected calendar (Google, Microsoft 365, Vagaro, Acuity Scheduling, Cal, Setmore account, or CalDAV) and the attendee gets an updated invitation. Confirm the new time from the result's startLocal field verbatim. With Calendly, or a saved Setmore booking page, the appointment cannot be moved directly: the result carries a rescheduleLink or bookingLink to send the customer instead of a moved booking, so text the link and do not say it moved. If several appointments match, the result lists candidate start times: ask which one they mean, match it against calendar_list_bookings, and call again with that bookingId.",
  schema: {
    business_id: businessIdField,
    bookingId: z.string().min(1).describe("Ledger booking id from calendar_list_bookings."),
    newStartIso: z.string().describe("New appointment start, ISO 8601 with timezone offset."),
    newEndIso: z.string().describe("New appointment end, ISO 8601 with timezone offset."),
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
    const { rescheduleCalendarAppointment } = await import("@/lib/calendar-tools/reschedule");
    const { formatBookingStartLocal, resolveToolTimezone } = await import(
      "@/lib/calendar-tools/handlers"
    );
    const timezone = await resolveToolTimezone(businessId, args.timezone);
    const result = await rescheduleCalendarAppointment(businessId, {
      newStartIso: args.newStartIso,
      newEndIso: args.newEndIso,
      ...attendeeFieldsFromRow(row),
      appointmentStartIso: row.start_at,
      claimId: row.id,
      timezone
    });
    if (!result.ok) {
      if (result.detail === "multiple_matches") {
        const candidates = (
          (coreData(result).candidates as Array<{ startIso: string | null }> | undefined) ?? []
        )
          .map((c) => c.startIso)
          .filter((s): s is string => !!s)
          .map((startIso) => ({ startIso, startLocal: formatBookingStartLocal(startIso, timezone) }));
        return {
          rescheduled: false,
          detail: "multiple_matches",
          candidates,
          message:
            "Several upcoming appointments match that attendee. Ask which one they mean, naming the start times in candidates, then match the start time they pick against calendar_list_bookings to find its bookingId and call again with that bookingId."
        };
      }
      throw new McpToolError(result.message ?? calendarLifecycleFailureMessage(result.detail));
    }
    const data = coreData(result);
    const moved = data.rescheduled === true; // pragma: allowlist secret
    // A link-only success (Calendly, saved Setmore page) does not move the
    // appointment. Filling startLocal from the requested window would make
    // the model read back a time that was never booked.
    const startIso = stringField(data, "startIso") ?? (moved ? args.newStartIso : undefined);
    const endIso = stringField(data, "endIso") ?? (moved ? args.newEndIso : undefined);
    return {
      rescheduled: moved,
      ...(stringField(data, "eventId") ? { eventId: stringField(data, "eventId") } : {}),
      ...(stringField(data, "provider") ? { provider: stringField(data, "provider") } : {}),
      ...(startIso ? { startIso, startLocal: formatBookingStartLocal(startIso, timezone) } : {}),
      ...(endIso ? { endIso } : {}),
      timezone,
      ...(stringField(data, "rescheduleLink")
        ? { rescheduleLink: stringField(data, "rescheduleLink") }
        : {}),
      ...(stringField(data, "bookingLink") ? { bookingLink: stringField(data, "bookingLink") } : {}),
      ...(typeof result.detail === "string" ? { detail: result.detail } : {})
    };
  }
});

const calendarCancelAppointmentTool = defineMcpTool({
  name: "calendar_cancel_appointment",
  title: "Cancel an appointment",
  annotations: TOOL_BEHAVIOR.mutateExternal,
  outputSchema: lifecycleResultSchema("canceled"),
  description:
    "Cancel a booked appointment, by its bookingId from calendar_list_bookings. The appointment is deleted on the connected calendar (Google, Microsoft 365, Vagaro, Acuity Scheduling, Cal, Setmore account, CalDAV, or Calendly) and the provider sends one cancellation. Confirm with the owner first: a cancelled appointment cannot be undone. With a saved Setmore booking page the result carries a bookingLink to send the customer instead of a cancellation, so text the link and do not say it was cancelled. If several appointments match, the result lists candidate start times: ask which one they mean, match it against calendar_list_bookings, and call again with that bookingId.",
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
    const { cancelCalendarAppointment } = await import("@/lib/calendar-tools/reschedule");
    const { formatBookingStartLocal, resolveToolTimezone } = await import(
      "@/lib/calendar-tools/handlers"
    );
    const timezone = await resolveToolTimezone(businessId, args.timezone);
    const result = await cancelCalendarAppointment(businessId, {
      ...attendeeFieldsFromRow(row),
      appointmentStartIso: row.start_at,
      claimId: row.id,
      cancelledSource: "mcp"
    });
    if (!result.ok) {
      if (result.detail === "multiple_matches") {
        const candidates = (
          (coreData(result).candidates as Array<{ startIso: string | null }> | undefined) ?? []
        )
          .map((c) => c.startIso)
          .filter((s): s is string => !!s)
          .map((startIso) => ({ startIso, startLocal: formatBookingStartLocal(startIso, timezone) }));
        return {
          canceled: false,
          detail: "multiple_matches",
          candidates,
          message:
            "Several upcoming appointments match that attendee. Ask which one they mean, naming the start times in candidates, then match the start time they pick against calendar_list_bookings to find its bookingId and call again with that bookingId."
        };
      }
      throw new McpToolError(result.message ?? calendarLifecycleFailureMessage(result.detail));
    }
    const data = coreData(result);
    return {
      canceled: coreCanceled(data),
      ...(stringField(data, "eventId") ? { eventId: stringField(data, "eventId") } : {}),
      ...(stringField(data, "provider") ? { provider: stringField(data, "provider") } : {}),
      startIso: row.start_at,
      startLocal: formatBookingStartLocal(row.start_at, timezone),
      timezone,
      ...(stringField(data, "bookingLink") ? { bookingLink: stringField(data, "bookingLink") } : {}),
      ...(typeof result.detail === "string" ? { detail: result.detail } : {})
    };
  }
});

// The registry imports this array. The tools stay unexported so a test-only
// named import is not a production-unused export.
export const calendarLifecycleTools = [
  calendarRescheduleAppointmentTool,
  calendarCancelAppointmentTool
];
