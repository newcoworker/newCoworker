import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { digitsOf, phoneDigitsMatch } from "@/lib/calendar-tools/phone-match";
import { logger } from "@/lib/logger";
import {
  mergeWrittenCalendars,
  type WrittenCalendarRecord
} from "@/lib/calendar-tools/write-account";

/**
 * Idempotency ledger for calendar_book_appointment (table
 * `calendar_booking_dedupe`, service-role-only).
 *
 * Why: the SMS worker retries a whole Rowboat turn when the model call fails
 * AFTER tool calls already ran (2026-07-13: Gemini 503s after a successful
 * booking tool call re-booked the same appointment on every retry, four
 * identical Outlook events). The provider APIs have no create-idempotency,
 * so the shared booking core claims a (business, attendee, start time) row
 * here before creating, and a repeat attempt inside the dedupe window gets
 * the already-created event back instead of a new one.
 *
 * Fail-open by design: any ledger error returns null and the booking
 * proceeds un-deduped, a missed dedupe is a nuisance, a blocked booking is
 * a lost customer.
 */

/** A confirmed booking blocks re-booking the same slot for this long. */
export const BOOKING_DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * An unconfirmed claim (event_id still null) blocks a rival claim for this
 * long. Covers the tiny crash window between the provider create and the
 * confirm write; after it, the claim is presumed dead and is reclaimed.
 */
export const BOOKING_IN_FLIGHT_TTL_MS = 10 * 60 * 1000;

export type BookingDedupeClaim =
  | { kind: "claimed"; id: string }
  | { kind: "duplicate"; eventId: string }
  | { kind: "in_flight" };

/**
 * Attendee identity for the dedupe key: phone (already E.164 on every
 * surface) wins, then email, then name. Falls back to a constant so a
 * fully-anonymous booking still dedupes against itself per slot.
 */
export function bookingAttendeeKey(
  phone: string | null | undefined,
  email: string | null | undefined,
  name: string | null | undefined
): string {
  const p = phone?.trim();
  if (p) return `phone:${p}`;
  const e = email?.trim().toLowerCase();
  if (e) return `email:${e}`;
  const n = name?.trim().toLowerCase();
  if (n) return `name:${n}`;
  return "anonymous";
}

type LedgerRow = { id: string; event_id: string | null; created_at: string };

/**
 * Claim the (business, attendee, start) slot. Outcomes:
 *  - `claimed`   → proceed to book; then confirm (success) or release (failure).
 *  - `duplicate` → a booking for this exact slot was already confirmed inside
 *                  the window; return its eventId to the model instead of
 *                  creating another provider event.
 *  - `in_flight` → another attempt claimed the slot moments ago and hasn't
 *                  confirmed yet; do not book (it will, or its claim expires).
 *  - `null`      → ledger unavailable; book without dedupe (fail-open).
 */
export async function claimBookingDedupe(
  businessId: string,
  attendeeKey: string,
  startAtIso: string
): Promise<BookingDedupeClaim | null> {
  try {
    const supabase = await createSupabaseServiceClient();
    const { data: inserted, error: insertErr } = await supabase
      .from("calendar_booking_dedupe")
      .insert({ business_id: businessId, attendee_key: attendeeKey, start_at: startAtIso })
      .select("id")
      .maybeSingle();

    if (!insertErr) {
      const id = (inserted as { id?: string } | null)?.id;
      /* c8 ignore next -- a successful insert always returns the row */
      if (!id) return null;
      return { kind: "claimed", id };
    }

    if ((insertErr as { code?: string }).code !== "23505") {
      logger.warn("booking-dedupe: claim insert failed (fail-open)", {
        businessId,
        error: insertErr.message
      });
      return null;
    }

    // Unique-violation: someone already holds this slot. Read the row to
    // decide duplicate vs in-flight vs expired-and-reclaimable.
    const { data: existingRaw, error: readErr } = await supabase
      .from("calendar_booking_dedupe")
      .select("id, event_id, created_at")
      .eq("business_id", businessId)
      .eq("attendee_key", attendeeKey)
      .eq("start_at", startAtIso)
      // Live rows only: a cancelled booking at this slot must not shadow
      // the rebooking (the partial unique index let the insert race here
      // only against a live rival).
      .is("cancelled_at", null)
      .maybeSingle();
    if (readErr || !existingRaw) {
      logger.warn("booking-dedupe: conflict row read failed (fail-open)", {
        businessId,
        error: readErr?.message ?? "row_missing"
      });
      return null;
    }
    const existing = existingRaw as LedgerRow;
    const ageMs = Date.now() - new Date(existing.created_at).getTime();

    if (existing.event_id && ageMs < BOOKING_DEDUPE_WINDOW_MS) {
      return { kind: "duplicate", eventId: existing.event_id };
    }
    if (!existing.event_id && ageMs < BOOKING_IN_FLIGHT_TTL_MS) {
      return { kind: "in_flight" };
    }

    // Expired row (old confirmed booking, or a claimant that died without
    // confirming): reclaim it in place. Compare-and-swap on created_at so two
    // concurrent claimants can't both win, the reclaim always bumps
    // created_at, so a rival's reclaim invalidates our snapshot and this
    // update matches zero rows (Bugbot Medium on PR #566).
    const { data: reclaimed, error: reclaimErr } = await supabase
      .from("calendar_booking_dedupe")
      .update({
        event_id: null,
        created_at: new Date().toISOString(),
        // The reclaimed row is a NEW booking: stamps from the expired one
        // (attribution, attendance) must not ride onto it.
        cancelled_at: null,
        cancelled_source: null,
        cancelled_by: null,
        booking_ref: null,
        booking_link_id: null,
        attendance_status: null,
        attendance_source: null,
        attendance_zoom_uuid: null,
        attendance_updated_at: null
      })
      .eq("id", existing.id)
      .eq("created_at", existing.created_at)
      .select("id")
      .maybeSingle();
    if (reclaimErr) {
      logger.warn("booking-dedupe: reclaim failed (fail-open)", {
        businessId,
        error: reclaimErr.message
      });
      return null;
    }
    if (!reclaimed) {
      // Lost the CAS: a rival claimant reclaimed (and is booking) this slot
      // between our read and our update. Refuse instead of failing open,
      // failing open here would book in parallel with the winner, which is
      // exactly the duplicate this ledger exists to prevent.
      return { kind: "in_flight" };
    }
    return { kind: "claimed", id: existing.id };
  } catch (err) {
    logger.warn("booking-dedupe: claim threw (fail-open)", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}

/** Confirm write attempts before giving up (see confirmBookingDedupe). */
export const CONFIRM_MAX_ATTEMPTS = 3;
const CONFIRM_RETRY_DELAY_MS = 250;

/**
 * Stamp the provider event id on a confirmed booking.
 *
 * Retried, because this write is what stops a FUTURE attempt from re-booking
 * an event that already exists: an unconfirmed row is reclaimable after
 * BOOKING_IN_FLIGHT_TTL_MS, so a lost confirm re-opens the duplicate window
 * (Bugbot High on PR #566). After the retries the failure is logged at error
 * level, the residual exposure is a sustained DB outage bracketed by two
 * working moments, at which point duplicate suppression is best-effort by
 * the module's fail-open contract.
 */
export type ConfirmBookingExtras = {
  /**
   * Zoom's lifecycle handle, so reschedule/cancel can move and delete the
   * meeting. Never a Meet value: a Meet conference belongs to the calendar
   * event and has nothing to call.
   */
  zoomMeetingId?: string | null;
  /** Mirror event on the shared "NewCoworker" calendar. */
  sharedCalendarEventId?: string | null;
  /** Google Meet join URL, stored outright because it has no lifecycle. */
  meetJoinUrl?: string | null;
  /** Every calendar this event was written to. Empty omits the column. */
  writtenCalendars?: readonly (Partial<WrittenCalendarRecord> | null | undefined)[] | null;
};

export async function confirmBookingDedupe(
  claimId: string,
  eventId: string,
  // An options bag rather than more positional arguments: three
  // interchangeable trailing `string | null`s is a call site nobody can read,
  // and transposing two of them would write a Zoom id into the mirror column
  // without a type error.
  extras: ConfirmBookingExtras = {}
): Promise<void> {
  const { zoomMeetingId, sharedCalendarEventId, meetJoinUrl } = extras;
  const writtenCalendars = mergeWrittenCalendars(extras.writtenCalendars ?? []);
  for (let attempt = 1; attempt <= CONFIRM_MAX_ATTEMPTS; attempt += 1) {
    try {
      const supabase = await createSupabaseServiceClient();
      const { error } = await supabase
        .from("calendar_booking_dedupe")
        .update({
          event_id: eventId,
          // The booking's Zoom meeting (when one was created) rides on the
          // same row so reschedule/cancel can move/delete it with the event.
          ...(zoomMeetingId ? { zoom_meeting_id: zoomMeetingId } : {}),
          // Same reasoning for the shared-calendar mirror: without a handle
          // here, a mirror survives the cancellation of the appointment it
          // represents, and the team acts on an event that is not happening.
          ...(sharedCalendarEventId
            ? { shared_calendar_event_id: sharedCalendarEventId }
            : {}),
          // The Meet link rides here for a different reason than the two
          // above: not to be called later, but to be QUOTED later. Reminders
          // and the manage page need the URL, and unlike Zoom there is no
          // handle to re-read it from.
          ...(meetJoinUrl ? { meet_join_url: meetJoinUrl } : {}),
          ...(writtenCalendars.length > 0 ? { written_calendars: writtenCalendars } : {})
        })
        .eq("id", claimId)
        .is("cancelled_at", null);
      if (!error) return;
      logger.warn("booking-dedupe: confirm attempt failed", {
        claimId,
        attempt,
        error: error.message
      });
    } catch (err) {
      logger.warn("booking-dedupe: confirm attempt threw", {
        claimId,
        attempt,
        error: err instanceof Error ? err.message : String(err)
      });
    }
    if (attempt < CONFIRM_MAX_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, CONFIRM_RETRY_DELAY_MS));
    }
  }
  logger.error("booking-dedupe: confirm exhausted retries, slot re-opens after in-flight TTL", {
    claimId,
    eventId
  });
}

export type UpcomingBookingClaim = {
  id: string;
  eventId: string;
  startAt: string;
  /** Zoom meeting created with this booking; null for non-video bookings. */
  zoomMeetingId: string | null;
  /**
   * Mirror event on the shared "NewCoworker" calendar; null when the booking
   * provider IS the calendar host (already on it) or no host is connected.
   */
  sharedCalendarEventId?: string | null;
  /**
   * The row's stored attendee key, set by the phone-tolerant lookup, where
   * it can differ from the caller's key (different phone formatting at
   * booking time). Ledger mutations should prefer it when present.
   */
  attendeeKey?: string;
};

/**
 * The attendee's next CONFIRMED upcoming booking (soonest first), from the
 * ledger. This is how reschedule/cancel find the provider event without a
 * provider-side search. Null on no row or any read error (callers fall back
 * to a provider search).
 */
export async function findUpcomingBookingClaim(
  businessId: string,
  attendeeKey: string
): Promise<UpcomingBookingClaim | null> {
  try {
    const supabase = await createSupabaseServiceClient();
    const { data, error } = await supabase
      .from("calendar_booking_dedupe")
      .select("id, event_id, start_at, zoom_meeting_id, shared_calendar_event_id")
      .eq("business_id", businessId)
      .eq("attendee_key", attendeeKey)
      .not("event_id", "is", null)
      .is("cancelled_at", null)
      .gte("start_at", new Date().toISOString())
      .order("start_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (error || !data) return null;
    const row = data as {
      id: string;
      event_id: string;
      start_at: string;
      zoom_meeting_id: string | null;
      shared_calendar_event_id: string | null;
    };
    return {
      id: row.id,
      eventId: row.event_id,
      startAt: row.start_at,
      zoomMeetingId: row.zoom_meeting_id ?? null,
      sharedCalendarEventId: row.shared_calendar_event_id ?? null
    };
  } catch (err) {
    logger.warn("booking-dedupe: upcoming lookup threw", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}

/** Upcoming phone-keyed rows scanned by the tolerant lookup. */
const PHONE_LOOKUP_SCAN = 50;

/**
 * Phone-tolerant fallback for findUpcomingBookingClaim: the exact-key lookup
 * misses when the booking stored one phone shape (E.164 from the SMS
 * surface) and the lifecycle call passes another (national/pretty-printed
 * from the model). Scans the business's upcoming phone-keyed rows and
 * matches on digits with country-code tolerance (Bugbot on PR #584). The
 * returned claim carries the ROW's attendee key so ledger mutations target
 * the right row. Null on no match or any read error.
 */
export async function findUpcomingBookingClaimByPhone(
  businessId: string,
  phone: string
): Promise<UpcomingBookingClaim | null> {
  const callerDigits = digitsOf(phone);
  if (!callerDigits) return null;
  try {
    const supabase = await createSupabaseServiceClient();
    const { data, error } = await supabase
      .from("calendar_booking_dedupe")
      .select("id, event_id, start_at, attendee_key, zoom_meeting_id, shared_calendar_event_id")
      .eq("business_id", businessId)
      .like("attendee_key", "phone:%")
      .not("event_id", "is", null)
      .is("cancelled_at", null)
      .gte("start_at", new Date().toISOString())
      .order("start_at", { ascending: true })
      .limit(PHONE_LOOKUP_SCAN);
    if (error || !data) return null;
    for (const raw of data as Array<{
      id: string;
      event_id: string;
      start_at: string;
      attendee_key: string;
      zoom_meeting_id: string | null;
      shared_calendar_event_id: string | null;
    }>) {
      const rowDigits = digitsOf(raw.attendee_key.slice("phone:".length));
      if (rowDigits.length > 0 && phoneDigitsMatch(rowDigits, callerDigits)) {
        return {
          id: raw.id,
          eventId: raw.event_id,
          startAt: raw.start_at,
          zoomMeetingId: raw.zoom_meeting_id ?? null,
          sharedCalendarEventId: raw.shared_calendar_event_id ?? null,
          attendeeKey: raw.attendee_key
        };
      }
    }
    return null;
  } catch (err) {
    logger.warn("booking-dedupe: phone-tolerant lookup threw", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}

/**
 * One confirmed ledger claim by row id, business-scoped, including the
 * fields reschedule and cancel need (event, Zoom, shared-calendar mirror).
 * Used when the caller already picked a bookingId: the next-upcoming lookup
 * must not substitute a different appointment. Null on no row or any read
 * error.
 */
export async function getLedgerClaimById(
  businessId: string,
  claimId: string
): Promise<UpcomingBookingClaim | null> {
  try {
    const supabase = await createSupabaseServiceClient();
    const { data, error } = await supabase
      .from("calendar_booking_dedupe")
      .select(
        "id, event_id, start_at, zoom_meeting_id, shared_calendar_event_id, attendee_key"
      )
      .eq("business_id", businessId)
      .eq("id", claimId)
      .not("event_id", "is", null)
      .is("cancelled_at", null)
      .maybeSingle();
    if (error || !data) return null;
    const row = data as {
      id: string;
      event_id: string;
      start_at: string;
      zoom_meeting_id: string | null;
      shared_calendar_event_id: string | null;
      attendee_key: string;
    };
    return {
      id: row.id,
      eventId: row.event_id,
      startAt: row.start_at,
      zoomMeetingId: row.zoom_meeting_id ?? null,
      sharedCalendarEventId: row.shared_calendar_event_id ?? null,
      attendeeKey: row.attendee_key
    };
  } catch (err) {
    logger.warn("booking-dedupe: claim lookup by id threw", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}

/**
 * Move a confirmed claim to its rescheduled start so the slot ledger keeps
 * matching the provider event.
 *
 * A unique-index conflict means a DIFFERENT claim already covers the new
 * slot (e.g. the model booked a second event there before rescheduling this
 * one). The provider event behind THIS claim has already moved, its
 * updated invitation is what the attendee just received, so this claim
 * must stay tracked: the conflicting row loses (deleted) and the move is
 * retried once. The displaced event, if real, resolves later through the
 * provider-search fallback (Bugbot on PR #577). Best-effort throughout.
 */
export async function rescheduleBookingClaim(
  businessId: string,
  attendeeKey: string,
  claimId: string,
  newStartIso: string
): Promise<void> {
  try {
    const supabase = await createSupabaseServiceClient();
    const move = () =>
      supabase
        .from("calendar_booking_dedupe")
        // reminders_sent resets with the move: the stamps belong to the OLD
        // time, and leaving them means the new time is never reminded.
        .update({
          start_at: newStartIso,
          created_at: new Date().toISOString(),
          reminders_sent: {}
        })
        .eq("id", claimId)
        .is("cancelled_at", null);
    const { error } = await move();
    if (!error) return;
    if ((error as { code?: string }).code === "23505") {
      const { error: delErr } = await supabase
        .from("calendar_booking_dedupe")
        .delete()
        .eq("business_id", businessId)
        .eq("attendee_key", attendeeKey)
        .eq("start_at", newStartIso)
        // Only a LIVE rival can conflict (partial unique index); a
        // cancelled row at the new start is analytics history, never
        // deleted to make room.
        .is("cancelled_at", null)
        .neq("id", claimId);
      if (delErr) {
        logger.warn("booking-dedupe: reschedule conflict cleanup failed", {
          claimId,
          error: delErr.message
        });
        return;
      }
      const { error: retryErr } = await move();
      if (retryErr) {
        logger.warn("booking-dedupe: reschedule retry failed", {
          claimId,
          error: retryErr.message
        });
      }
      return;
    }
    logger.warn("booking-dedupe: reschedule update failed", { claimId, error: error.message });
  } catch (err) {
    logger.warn("booking-dedupe: reschedule threw", {
      claimId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Hard-drop a claim row. Reserved for rows that were never a real booking
 * outcome: stale provider-missing rows on the reschedule path, written-copy
 * duplicates, capacity rollback. A REAL cancellation soft-marks instead
 * (markBookingCancelled) so analytics keeps the booking. Best-effort.
 */
export async function deleteBookingClaim(claimId: string): Promise<void> {
  try {
    const supabase = await createSupabaseServiceClient();
    const { error } = await supabase
      .from("calendar_booking_dedupe")
      .delete()
      .eq("id", claimId);
    if (error) {
      logger.warn("booking-dedupe: claim delete failed", { claimId, error: error.message });
    }
  } catch (err) {
    logger.warn("booking-dedupe: claim delete threw", {
      claimId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * The Zoom meeting recorded for a provider event under ANY attendee key.
 * Used by the provider-search resolution path in reschedule/cancel: the
 * caller's own key missed (booked by phone, canceled by email), but the
 * event's ledger row, about to be dropped by deleteBookingClaimsByEvent,
 * may still carry the booking's Zoom meeting id, and the meeting must move
 * or die with the event. Best-effort: null means "no meeting to touch".
 */
export async function findZoomMeetingIdByEvent(
  businessId: string,
  eventId: string
): Promise<string | null> {
  try {
    const supabase = await createSupabaseServiceClient();
    const { data, error } = await supabase
      .from("calendar_booking_dedupe")
      .select("zoom_meeting_id")
      .eq("business_id", businessId)
      .eq("event_id", eventId)
      .is("cancelled_at", null)
      .not("zoom_meeting_id", "is", null)
      .limit(1)
      .maybeSingle();
    if (error || !data) return null;
    return (data as { zoom_meeting_id: string | null }).zoom_meeting_id ?? null;
  } catch (err) {
    logger.warn("booking-dedupe: zoom-by-event lookup threw", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}

/** The attendee a Zoom meeting was booked for, as the ledger recorded them. */
export type ZoomMeetingAttendee = {
  /** `phone:+1...`, `email:someone@example.com`, `name:...`, or `anonymous`. */
  attendeeKey: string;
  attendeeEmail: string | null;
  attendeeName: string | null;
  startAt: string;
};

/**
 * Who a Zoom meeting was booked for, by its Zoom meeting id.
 *
 * The inverse of {@link findZoomMeetingIdByEvent}, and the reason meeting
 * minutes can be attributed to a person without guessing: the booking that
 * CREATED the Zoom meeting already recorded the attendee, so a transcript
 * carrying the same meeting id resolves to that contact deterministically.
 * A meeting the owner started themselves has no ledger row, which is a
 * clean null rather than a wrong answer.
 *
 * Most recent first: a recurring booking link reuses one Zoom meeting id
 * across instances, and the newest row is the one whose transcript just
 * arrived. Best-effort, like every other read here.
 */
export async function findBookingByZoomMeetingId(
  businessId: string,
  zoomMeetingId: string
): Promise<ZoomMeetingAttendee | null> {
  const trimmed = zoomMeetingId.trim();
  if (!trimmed) return null;
  try {
    const supabase = await createSupabaseServiceClient();
    const { data, error } = await supabase
      .from("calendar_booking_dedupe")
      .select("attendee_key, attendee_email, attendee_name, start_at")
      .eq("business_id", businessId)
      .eq("zoom_meeting_id", trimmed)
      .is("cancelled_at", null)
      .order("start_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error || !data) return null;
    const row = data as {
      attendee_key: string | null;
      attendee_email: string | null;
      attendee_name: string | null;
      start_at: string;
    };
    const attendeeKey = (row.attendee_key ?? "").trim();
    // "anonymous" is the ledger's placeholder for a booking with no
    // identifying detail at all; it names nobody, so it is not a match.
    if (!attendeeKey || attendeeKey === "anonymous") return null;
    return {
      attendeeKey,
      attendeeEmail: row.attendee_email?.trim() || null,
      attendeeName: row.attendee_name?.trim() || null,
      startAt: row.start_at
    };
  } catch (err) {
    logger.warn("booking-dedupe: attendee-by-zoom-meeting lookup threw", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}

/**
 * Drop any UNCONFIRMED claim still parked on a start under one key.
 *
 * A public-page booking leaves its slot-scoped claim behind on success (it
 * lapses with its lease rather than being released). When that booking is
 * then cancelled or moved, the lapse has not happened yet, so the freed
 * time keeps answering `in_flight` to the next booker for the rest of the
 * lease. Confirmed rows are never touched: only the parked claim goes.
 *
 * Best-effort: the change that freed the slot already happened.
 */
export async function releaseParkedSlotClaims(
  businessId: string,
  attendeeKey: string,
  startIso: string
): Promise<void> {
  try {
    const supabase = await createSupabaseServiceClient();
    const { error } = await supabase
      .from("calendar_booking_dedupe")
      .delete()
      .eq("business_id", businessId)
      .eq("attendee_key", attendeeKey)
      .eq("start_at", startIso)
      .is("event_id", null);
    if (error) throw new Error(error.message);
  } catch (err) {
    logger.warn("booking-dedupe: parked slot claim cleanup failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Conservative occupancy a ledger row implies: the ledger stores starts
 * only, so one booking blocks the hour after it (same rule the public
 * booking page uses for platform-mode busy blocks).
 */
export const LEDGER_BLOCK_MS = 60 * 60 * 1000;

/**
 * Is [startMs, endMs) free according to the LEDGER alone?
 *
 * The platform-mode answer to "is this slot actually open": those tenants
 * have no calendar to ask, and the ledger IS their calendar of record.
 * Fails CLOSED like its provider-side sibling (verifyFreedSlotOpen): a
 * missed waitlist offer is a nuisance, a false one is a broken promise.
 */
export async function isLedgerSlotOpen(
  businessId: string,
  startMs: number,
  endMs: number
): Promise<boolean> {
  try {
    const supabase = await createSupabaseServiceClient();
    const { data, error } = await supabase
      .from("calendar_booking_dedupe")
      .select("start_at")
      .eq("business_id", businessId)
      .not("event_id", "is", null)
      .is("cancelled_at", null)
      .gte("start_at", new Date(startMs - LEDGER_BLOCK_MS).toISOString())
      .lt("start_at", new Date(endMs).toISOString());
    if (error) throw new Error(error.message);
    return !((data ?? []) as Array<{ start_at: string }>).some((row) => {
      const bookedStart = Date.parse(row.start_at);
      if (!Number.isFinite(bookedStart)) return false;
      return bookedStart < endMs && bookedStart + LEDGER_BLOCK_MS > startMs;
    });
  } catch (err) {
    logger.warn("booking-dedupe: ledger slot check failed (treating as taken)", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}

/**
 * Start instants of every claim recorded for a provider event, read BEFORE
 * a by-event cleanup drops them: a moved off-platform appointment vacates
 * exactly these slots, and the cancellation waitlist must hear about them
 * (Bugbot Medium on PR #903). Best-effort: [] on any error.
 */
export async function findBookingClaimStartsByEvent(
  businessId: string,
  eventId: string
): Promise<string[]> {
  try {
    const supabase = await createSupabaseServiceClient();
    const { data, error } = await supabase
      .from("calendar_booking_dedupe")
      .select("start_at")
      .eq("business_id", businessId)
      .eq("event_id", eventId)
      .is("cancelled_at", null);
    if (error || !data) return [];
    return (data as Array<{ start_at: string }>).map((r) => r.start_at);
  } catch (err) {
    logger.warn("booking-dedupe: claim-starts-by-event lookup threw", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return [];
  }
}

/**
 * Hard-drop EVERY claim recorded for a provider event, regardless of
 * attendee key. The reschedule path uses this for a stale row it is about
 * to re-record at the new start. A real cancellation uses
 * markBookingCancelledByEvent instead. Used when an event was located via
 * provider search (no ledger hit
 * for the caller's key): the booking may still have a ledger row under a
 * DIFFERENT key (booked by phone, canceled by email), and leaving it would
 * make later duplicate checks treat a canceled/moved slot as still booked
 * (Bugbot High on PR #577). Best-effort.
 */
export async function deleteBookingClaimsByEvent(
  businessId: string,
  eventId: string
): Promise<void> {
  try {
    const supabase = await createSupabaseServiceClient();
    const { error } = await supabase
      .from("calendar_booking_dedupe")
      .delete()
      .eq("business_id", businessId)
      .eq("event_id", eventId);
    if (error) {
      logger.warn("booking-dedupe: by-event delete failed", {
        businessId,
        error: error.message
      });
    }
  } catch (err) {
    logger.warn("booking-dedupe: by-event delete threw", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/** Which surface cancelled a booking (the cancelled_source check values). */
export type BookingCancelledSource =
  | "manage_link"
  | "assistant"
  | "dashboard"
  | "mcp"
  | "acuity"
  | "vagaro"
  | "provider_missing"
  | "other";

/**
 * Release the rows a hard delete would have cascaded: resource capacity
 * holds and broadcast claim offers. A soft-cancelled booking holds no
 * machine and nobody can claim it, so both go even though the ledger row
 * stays for analytics. Best-effort, like every ledger write here.
 */
async function releaseCancelledRowDependents(
  supabase: Awaited<ReturnType<typeof createSupabaseServiceClient>>,
  claimIds: string[]
): Promise<void> {
  if (claimIds.length === 0) return;
  const holds = await supabase
    .from("booking_resource_holds")
    .delete()
    .in("dedupe_id", claimIds);
  if (holds.error) {
    logger.warn("booking-dedupe: capacity hold release failed", {
      claimIds,
      error: holds.error.message
    });
  }
  const offers = await supabase
    .from("booking_claim_offers")
    .delete()
    .in("dedupe_claim_id", claimIds);
  if (offers.error) {
    logger.warn("booking-dedupe: claim offer release failed", {
      claimIds,
      error: offers.error.message
    });
  }
}

/**
 * Soft-cancel ONE booking: stamp cancelled_at/source and keep the row for
 * analytics. Only a LIVE CONFIRMED row is marked. An unconfirmed hold
 * (event_id still null) was never a booking, so it is deleted instead, and
 * an already-cancelled row keeps its first stamp. Capacity holds and claim
 * offers are released either way. Best-effort: the provider cancellation
 * already happened, a ledger miss must not fail it.
 */
export async function markBookingCancelled(
  claimId: string,
  source: BookingCancelledSource,
  cancelledBy?: string | null
): Promise<void> {
  try {
    const supabase = await createSupabaseServiceClient();
    const { data, error } = await supabase
      .from("calendar_booking_dedupe")
      .update({
        cancelled_at: new Date().toISOString(),
        cancelled_source: source,
        cancelled_by: cancelledBy?.trim() || null
      })
      .eq("id", claimId)
      .not("event_id", "is", null)
      .is("cancelled_at", null)
      .select("id");
    if (error) {
      logger.warn("booking-dedupe: cancel mark failed", { claimId, error: error.message });
      return;
    }
    if (((data ?? []) as Array<{ id: string }>).length > 0) {
      await releaseCancelledRowDependents(supabase, [claimId]);
      return;
    }
    // No live confirmed row matched: an unconfirmed hold is deleted (it was
    // never a booking), an already-cancelled row is left exactly as stamped.
    const { error: delErr } = await supabase
      .from("calendar_booking_dedupe")
      .delete()
      .eq("id", claimId)
      .is("event_id", null);
    if (delErr) {
      logger.warn("booking-dedupe: hold delete on cancel failed", {
        claimId,
        error: delErr.message
      });
    }
  } catch (err) {
    logger.warn("booking-dedupe: cancel mark threw", {
      claimId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Soft-cancel EVERY live confirmed claim recorded for a provider event,
 * regardless of attendee key (booked by phone, cancelled by email, or an
 * Acuity/Vagaro webhook naming only the appointment). Unconfirmed holds
 * carry no event id, so none can match here; the slot-scoped parked claim
 * is released by releaseParkedSlotClaims on the surfaces that know it.
 * Best-effort, matching markBookingCancelled.
 */
export async function markBookingCancelledByEvent(
  businessId: string,
  eventId: string,
  source: BookingCancelledSource,
  cancelledBy?: string | null
): Promise<void> {
  try {
    const supabase = await createSupabaseServiceClient();
    const { data, error } = await supabase
      .from("calendar_booking_dedupe")
      .update({
        cancelled_at: new Date().toISOString(),
        cancelled_source: source,
        cancelled_by: cancelledBy?.trim() || null
      })
      .eq("business_id", businessId)
      .eq("event_id", eventId)
      .is("cancelled_at", null)
      .select("id");
    if (error) {
      logger.warn("booking-dedupe: by-event cancel mark failed", {
        businessId,
        eventId,
        error: error.message
      });
      return;
    }
    await releaseCancelledRowDependents(
      supabase,
      ((data ?? []) as Array<{ id: string }>).map((r) => r.id)
    );
  } catch (err) {
    logger.warn("booking-dedupe: by-event cancel mark threw", {
      businessId,
      eventId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Record a confirmed booking discovered OUTSIDE the ledger (a reschedule of
 * an event booked before the ledger shipped) so future duplicate checks and
 * reschedules resolve without a provider search. Conflicts are ignored, an
 * existing claim for the slot already serves that purpose.
 */
export async function recordExternalBookingClaim(
  businessId: string,
  attendeeKey: string,
  startAtIso: string,
  eventId: string,
  writtenCalendars?: readonly (Partial<WrittenCalendarRecord> | null | undefined)[] | null
): Promise<void> {
  const calendars = mergeWrittenCalendars(writtenCalendars ?? []);
  try {
    const supabase = await createSupabaseServiceClient();
    const { error } = await supabase.from("calendar_booking_dedupe").insert({
      business_id: businessId,
      attendee_key: attendeeKey,
      start_at: startAtIso,
      event_id: eventId,
      ...(calendars.length > 0 ? { written_calendars: calendars } : {})
    });
    if (error && (error as { code?: string }).code !== "23505") {
      logger.warn("booking-dedupe: external claim record failed", {
        businessId,
        error: error.message
      });
    }
  } catch (err) {
    logger.warn("booking-dedupe: external claim record threw", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Release a claim whose booking did NOT produce a confirmed event, so the
 * next attempt can book cleanly. Best-effort: an unreleased claim only
 * blocks its slot for BOOKING_IN_FLIGHT_TTL_MS.
 */
export async function releaseBookingDedupe(claimId: string): Promise<void> {
  try {
    const supabase = await createSupabaseServiceClient();
    const { error } = await supabase
      .from("calendar_booking_dedupe")
      .delete()
      .eq("id", claimId)
      .is("event_id", null);
    if (error) {
      logger.warn("booking-dedupe: release failed", { claimId, error: error.message });
    }
  } catch (err) {
    logger.warn("booking-dedupe: release threw", {
      claimId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}
