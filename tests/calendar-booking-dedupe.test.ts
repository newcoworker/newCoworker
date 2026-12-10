import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));

import {
  BOOKING_DEDUPE_WINDOW_MS,
  BOOKING_IN_FLIGHT_TTL_MS,
  bookingAttendeeKey,
  claimBookingDedupe,
  CONFIRM_MAX_ATTEMPTS,
  confirmBookingDedupe,
  deleteBookingClaim,
  deleteBookingClaimsByEvent,
  LEDGER_BLOCK_MS,
  findBookingByZoomMeetingId,
  findBookingClaimStartsByEvent,
  isLedgerSlotOpen,
  releaseParkedSlotClaims,
  findUpcomingBookingClaim,
  findUpcomingBookingClaimByPhone,
  getLedgerBookingById,
  getLedgerClaimById,
  findZoomMeetingIdByEvent,
  recordExternalBookingClaim,
  releaseBookingDedupe,
  rescheduleBookingClaim
} from "@/lib/calendar-tools/booking-dedupe";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";

/**
 * Idempotency ledger for calendar_book_appointment. The 2026-07-13 incident:
 * worker-retried model turns re-ran a succeeded booking tool call, creating
 * FOUR identical Outlook events. The ledger makes a repeat attempt inside the
 * dedupe window return the recorded event instead of booking again, and it
 * must FAIL OPEN on every ledger error, because a blocked booking is worse
 * than a missed dedupe.
 */

const BIZ = "11111111-1111-4111-8111-111111111111";
const KEY = "phone:+15485773546";
const START = "2026-07-13T20:00:00.000Z";

type Scripted = { data?: unknown; error?: { code?: string; message: string } | null };

/**
 * Chainable supabase fake: every builder method records and returns the
 * builder; each terminal await (maybeSingle() or awaiting the builder
 * directly) consumes the next scripted result.
 */
function makeDb(results: Scripted[]) {
  const calls: Array<{ table: string; name: string; args: unknown[] }> = [];
  let idx = 0;
  const next = () => results[idx++] ?? { data: null, error: null };
  const from = (table: string) => {
    const builder: Record<string, unknown> = {};
    for (const m of [
      "insert",
      "select",
      "update",
      "delete",
      "eq",
      "neq",
      "is",
      "not",
      "gte",
      "lt",
      "like",
      "order",
      "limit"
    ]) {
      builder[m] = (...args: unknown[]) => {
        calls.push({ table, name: m, args });
        return builder;
      };
    }
    builder["maybeSingle"] = () => Promise.resolve(next());
    builder["then"] = (resolve: (v: unknown) => unknown) => Promise.resolve(next()).then(resolve);
    return builder;
  };
  return { db: { from }, calls };
}

function scriptClient(results: Scripted[]) {
  const { db, calls } = makeDb(results);
  vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
  return calls;
}

const freshIso = () => new Date().toISOString();
const olderThan = (ms: number) => new Date(Date.now() - ms - 60_000).toISOString();

beforeEach(() => {
  vi.clearAllMocks();
});

describe("bookingAttendeeKey", () => {
  it("prefers phone, then email (lowercased), then name (lowercased), then anonymous", () => {
    expect(bookingAttendeeKey("+15551234567", "a@b.co", "Joe")).toBe("phone:+15551234567");
    expect(bookingAttendeeKey("  ", "Joe@B.Co ", "Joe")).toBe("email:joe@b.co");
    expect(bookingAttendeeKey(null, undefined, " Joe Smith ")).toBe("name:joe smith");
    expect(bookingAttendeeKey(null, null, "  ")).toBe("anonymous");
  });
});

describe("claimBookingDedupe", () => {
  it("claims a free slot (insert succeeds)", async () => {
    const calls = scriptClient([{ data: { id: "row-1" }, error: null }]);
    const claim = await claimBookingDedupe(BIZ, KEY, START);
    expect(claim).toEqual({ kind: "claimed", id: "row-1" });
    const insert = calls.find((c) => c.name === "insert");
    expect(insert?.args[0]).toEqual({ business_id: BIZ, attendee_key: KEY, start_at: START });
  });

  it("fails open (null) on a non-unique-violation insert error", async () => {
    scriptClient([{ data: null, error: { code: "57014", message: "canceled" } }]);
    expect(await claimBookingDedupe(BIZ, KEY, START)).toBeNull();
    expect(logger.warn).toHaveBeenCalled();
  });

  it("returns the recorded event for a fresh confirmed duplicate", async () => {
    scriptClient([
      { data: null, error: { code: "23505", message: "dup" } },
      { data: { id: "row-1", event_id: "evt-1", created_at: freshIso() }, error: null }
    ]);
    expect(await claimBookingDedupe(BIZ, KEY, START)).toEqual({
      kind: "duplicate",
      eventId: "evt-1"
    });
  });

  it("reports in_flight for a fresh unconfirmed claim", async () => {
    scriptClient([
      { data: null, error: { code: "23505", message: "dup" } },
      { data: { id: "row-1", event_id: null, created_at: freshIso() }, error: null }
    ]);
    expect(await claimBookingDedupe(BIZ, KEY, START)).toEqual({ kind: "in_flight" });
  });

  it("reclaims an expired confirmed row in place via compare-and-swap on created_at", async () => {
    const staleIso = olderThan(BOOKING_DEDUPE_WINDOW_MS);
    const calls = scriptClient([
      { data: null, error: { code: "23505", message: "dup" } },
      { data: { id: "row-1", event_id: "evt-old", created_at: staleIso }, error: null },
      { data: { id: "row-1" }, error: null } // reclaim CAS matched
    ]);
    expect(await claimBookingDedupe(BIZ, KEY, START)).toEqual({ kind: "claimed", id: "row-1" });
    const update = calls.find((c) => c.name === "update");
    expect((update?.args[0] as { event_id: unknown }).event_id).toBeNull();
    // The CAS predicate: the update must be conditioned on the snapshot's
    // created_at so a rival reclaim (which bumps it) makes ours match nothing.
    const eqCreatedAt = calls.find((c) => c.name === "eq" && c.args[0] === "created_at");
    expect(eqCreatedAt?.args[1]).toBe(staleIso);
  });

  it("reclaims a dead unconfirmed claim after the in-flight TTL", async () => {
    scriptClient([
      { data: null, error: { code: "23505", message: "dup" } },
      {
        data: { id: "row-1", event_id: null, created_at: olderThan(BOOKING_IN_FLIGHT_TTL_MS) },
        error: null
      },
      { data: { id: "row-1" }, error: null }
    ]);
    expect(await claimBookingDedupe(BIZ, KEY, START)).toEqual({ kind: "claimed", id: "row-1" });
  });

  it("losing the reclaim CAS to a rival claimant reports in_flight, never a parallel claim", async () => {
    scriptClient([
      { data: null, error: { code: "23505", message: "dup" } },
      {
        data: { id: "row-1", event_id: null, created_at: olderThan(BOOKING_IN_FLIGHT_TTL_MS) },
        error: null
      },
      { data: null, error: null } // CAS matched zero rows: rival already reclaimed
    ]);
    expect(await claimBookingDedupe(BIZ, KEY, START)).toEqual({ kind: "in_flight" });
  });

  it("fails open when the conflict row cannot be read (error or missing)", async () => {
    scriptClient([
      { data: null, error: { code: "23505", message: "dup" } },
      { data: null, error: { message: "read boom" } }
    ]);
    expect(await claimBookingDedupe(BIZ, KEY, START)).toBeNull();

    scriptClient([
      { data: null, error: { code: "23505", message: "dup" } },
      { data: null, error: null }
    ]);
    expect(await claimBookingDedupe(BIZ, KEY, START)).toBeNull();
  });

  it("fails open when the reclaim update fails", async () => {
    scriptClient([
      { data: null, error: { code: "23505", message: "dup" } },
      {
        data: { id: "row-1", event_id: null, created_at: olderThan(BOOKING_IN_FLIGHT_TTL_MS) },
        error: null
      },
      { data: null, error: { message: "update boom" } }
    ]);
    expect(await claimBookingDedupe(BIZ, KEY, START)).toBeNull();
    expect(logger.warn).toHaveBeenCalled();
  });

  it("fails open when the client itself blows up", async () => {
    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    expect(await claimBookingDedupe(BIZ, KEY, START)).toBeNull();
    expect(logger.warn).toHaveBeenCalled();

    vi.mocked(createSupabaseServiceClient).mockRejectedValue("raw string");
    expect(await claimBookingDedupe(BIZ, KEY, START)).toBeNull();
  });
});

describe("confirmBookingDedupe", () => {
  it("stores the calendars an event was written to and drops a blank record", async () => {
    const calls = scriptClient([{ data: null, error: null }]);
    await confirmBookingDedupe("row-1", "evt-9", {
      writtenCalendars: [
        {
          role: "booking",
          provider: "google",
          calendarId: "8362f0db@group.calendar.google.com",
          eventId: "evt-9",
          accountRef: null,
          accountEmail: "booking-team@example.com",
          connectionId: "team",
          providerConfigKey: "google-calendar"
        },
        { role: "booking", provider: " ", calendarId: "primary", eventId: "evt-9" }
      ]
    });
    const update = calls.find((c) => c.name === "update");
    expect(update?.args[0]).toEqual({
      event_id: "evt-9",
      written_calendars: [
        {
          role: "booking",
          provider: "google",
          calendarId: "8362f0db@group.calendar.google.com",
          eventId: "evt-9",
          accountRef: null,
          accountEmail: "booking-team@example.com",
          connectionId: "team",
          providerConfigKey: "google-calendar"
        }
      ]
    });
  });

  it("stamps the event id on the claim row (first attempt, no retries)", async () => {
    const calls = scriptClient([{ data: null, error: null }]);
    await confirmBookingDedupe("row-1", "evt-9");
    const update = calls.find((c) => c.name === "update");
    expect(update?.args[0]).toEqual({ event_id: "evt-9" });
    const eq = calls.find((c) => c.name === "eq");
    expect(eq?.args).toEqual(["id", "row-1"]);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("stamps the booking's Zoom meeting id alongside the event id when present", async () => {
    const calls = scriptClient([{ data: null, error: null }]);
    await confirmBookingDedupe("row-1", "evt-9", { zoomMeetingId: "zm-1" });
    const update = calls.find((c) => c.name === "update");
    expect(update?.args[0]).toEqual({ event_id: "evt-9", zoom_meeting_id: "zm-1" });
  });

  it("stamps a Google Meet join URL, which is quoted later rather than called", async () => {
    // Unlike the Zoom id and the mirror id, this handle is never used to
    // reach a provider: the conference belongs to the calendar event. It is
    // stored so reminders and the manage page can show the link.
    const calls = scriptClient([{ data: null, error: null }]);
    await confirmBookingDedupe("row-1", "evt-9", {
      meetJoinUrl: "https://meet.google.com/abc-defg-hij"
    });
    const update = calls.find((c) => c.name === "update");
    expect(update?.args[0]).toEqual({
      event_id: "evt-9",
      meet_join_url: "https://meet.google.com/abc-defg-hij"
    });
  });

  it("keeps a Meet booking out of zoom_meeting_id, which only ever holds a Zoom handle", async () => {
    // The separation is the whole reason these are two columns: nine call
    // sites read zoom_meeting_id and immediately call the Zoom API.
    const calls = scriptClient([{ data: null, error: null }]);
    await confirmBookingDedupe("row-1", "evt-9", {
      zoomMeetingId: null,
      meetJoinUrl: "https://meet.google.com/abc-defg-hij"
    });
    const update = calls.find((c) => c.name === "update");
    expect(update?.args[0]).not.toHaveProperty("zoom_meeting_id");
  });

  it("stamps the shared-calendar mirror id so reschedule and cancel can find it", async () => {
    // Without a handle here, a mirror survives the cancellation of the
    // appointment it represents and the team acts on an event that is not
    // happening.
    const calls = scriptClient([{ data: null, error: null }]);
    await confirmBookingDedupe("row-1", "evt-9", { sharedCalendarEventId: "mirror-1" });
    const update = calls.find((c) => c.name === "update");
    expect(update?.args[0]).toEqual({
      event_id: "evt-9",
      shared_calendar_event_id: "mirror-1"
    });
  });

  it("retries a failed confirm and succeeds without escalating", async () => {
    // A lost confirm re-opens the duplicate window after the in-flight TTL
    // (Bugbot High on PR #566), one transient DB error must not be enough
    // to get there.
    scriptClient([
      { data: null, error: { message: "transient" } },
      { data: null, error: null }
    ]);
    await confirmBookingDedupe("row-1", "evt-9");
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("escalates to error-level after exhausting retries (update errors)", async () => {
    scriptClient([
      { data: null, error: { message: "boom-1" } },
      { data: null, error: { message: "boom-2" } },
      { data: null, error: { message: "boom-3" } }
    ]);
    await confirmBookingDedupe("row-1", "evt-9");
    expect(logger.warn).toHaveBeenCalledTimes(CONFIRM_MAX_ATTEMPTS);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("escalates after exhausting retries on client blow-ups (Error and non-Error)", async () => {
    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    await confirmBookingDedupe("row-1", "evt-9");
    expect(logger.warn).toHaveBeenCalledTimes(CONFIRM_MAX_ATTEMPTS);
    expect(logger.error).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    vi.mocked(createSupabaseServiceClient).mockRejectedValue("raw string");
    await confirmBookingDedupe("row-1", "evt-9");
    expect(logger.warn).toHaveBeenCalledTimes(CONFIRM_MAX_ATTEMPTS);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});

describe("releaseBookingDedupe", () => {
  it("deletes only an unconfirmed claim (event_id still null)", async () => {
    const calls = scriptClient([{ data: null, error: null }]);
    await releaseBookingDedupe("row-1");
    expect(calls.find((c) => c.name === "delete")).toBeTruthy();
    expect(calls.find((c) => c.name === "eq")?.args).toEqual(["id", "row-1"]);
    expect(calls.find((c) => c.name === "is")?.args).toEqual(["event_id", null]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("logs and swallows delete errors and client blow-ups", async () => {
    scriptClient([{ data: null, error: { message: "boom" } }]);
    await releaseBookingDedupe("row-1");
    expect(logger.warn).toHaveBeenCalledTimes(1);

    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    await releaseBookingDedupe("row-1");
    expect(logger.warn).toHaveBeenCalledTimes(2);

    vi.mocked(createSupabaseServiceClient).mockRejectedValue("raw string");
    await releaseBookingDedupe("row-1");
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });
});

describe("findUpcomingBookingClaim (reschedule/cancel event resolution)", () => {
  it("returns the attendee's next confirmed upcoming booking (with its Zoom meeting)", async () => {
    const calls = scriptClient([
      {
        data: {
          id: "row-1",
          event_id: "evt-1",
          start_at: "2026-07-14T20:00:00Z",
          zoom_meeting_id: "zm-1"
        },
        error: null
      }
    ]);
    expect(await findUpcomingBookingClaim(BIZ, KEY)).toEqual({
      id: "row-1",
      eventId: "evt-1",
      startAt: "2026-07-14T20:00:00Z",
      zoomMeetingId: "zm-1",
      sharedCalendarEventId: null
    });
    // Confirmed rows only (event_id set), upcoming only, soonest first.
    expect(calls.find((c) => c.name === "not")?.args).toEqual(["event_id", "is", null]);
    expect(calls.find((c) => c.name === "gte")?.args[0]).toBe("start_at");
    expect(calls.find((c) => c.name === "order")?.args[0]).toBe("start_at");
  });

  it("normalizes a missing zoom_meeting_id to null (pre-Zoom rows)", async () => {
    scriptClient([
      { data: { id: "row-1", event_id: "evt-1", start_at: "2026-07-14T20:00:00Z" }, error: null }
    ]);
    expect((await findUpcomingBookingClaim(BIZ, KEY))?.zoomMeetingId).toBeNull();
  });

  it("null on no row, read error, or client blow-up", async () => {
    scriptClient([{ data: null, error: null }]);
    expect(await findUpcomingBookingClaim(BIZ, KEY)).toBeNull();

    scriptClient([{ data: null, error: { message: "boom" } }]);
    expect(await findUpcomingBookingClaim(BIZ, KEY)).toBeNull();

    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    expect(await findUpcomingBookingClaim(BIZ, KEY)).toBeNull();
    expect(logger.warn).toHaveBeenCalled();

    vi.mocked(createSupabaseServiceClient).mockRejectedValue("raw string");
    expect(await findUpcomingBookingClaim(BIZ, KEY)).toBeNull();
  });
});

describe("findUpcomingBookingClaimByPhone (format-tolerant fallback)", () => {
  const ROWS = [
    // Someone else's booking, must be skipped, not matched.
    {
      id: "row-other",
      event_id: "evt-other",
      start_at: "2026-07-14T18:00:00Z",
      attendee_key: "phone:+15550001111"
    },
    // Degenerate key (no digits after the prefix), skipped.
    { id: "row-bare", event_id: "evt-bare", start_at: "2026-07-14T19:00:00Z", attendee_key: "phone:" },
    // The caller's booking, stored E.164 at booking time.
    {
      id: "row-mine",
      event_id: "evt-mine",
      start_at: "2026-07-14T20:00:00Z",
      attendee_key: "phone:+15485773546"
    }
  ];

  it("matches a differently formatted phone against the stored key and returns the ROW's key", async () => {
    const calls = scriptClient([{ data: ROWS, error: null }]);
    // National pretty-printed form vs the stored E.164, still a match.
    expect(await findUpcomingBookingClaimByPhone(BIZ, "(548) 577-3546")).toEqual({
      id: "row-mine",
      eventId: "evt-mine",
      startAt: "2026-07-14T20:00:00Z",
      zoomMeetingId: null,
      sharedCalendarEventId: null,
      attendeeKey: "phone:+15485773546"
    });
    const like = calls.find((c) => c.name === "like");
    expect(like?.args).toEqual(["attendee_key", "phone:%"]);
  });

  it("carries the row's Zoom meeting id when present", async () => {
    scriptClient([
      { data: [{ ...ROWS[2], zoom_meeting_id: "zm-9" }], error: null }
    ]);
    expect(
      (await findUpcomingBookingClaimByPhone(BIZ, "+15485773546"))?.zoomMeetingId
    ).toBe("zm-9");
  });

  it("null when no digits, no rows match, or the read fails", async () => {
    expect(await findUpcomingBookingClaimByPhone(BIZ, "ext. abc")).toBeNull();

    scriptClient([{ data: ROWS, error: null }]);
    expect(await findUpcomingBookingClaimByPhone(BIZ, "+16668884444")).toBeNull();

    scriptClient([{ data: null, error: { message: "boom" } }]);
    expect(await findUpcomingBookingClaimByPhone(BIZ, "+15485773546")).toBeNull();

    scriptClient([{ data: null, error: null }]);
    expect(await findUpcomingBookingClaimByPhone(BIZ, "+15485773546")).toBeNull();

    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    expect(await findUpcomingBookingClaimByPhone(BIZ, "+15485773546")).toBeNull();
    expect(logger.warn).toHaveBeenCalled();

    vi.mocked(createSupabaseServiceClient).mockRejectedValue("raw string");
    expect(await findUpcomingBookingClaimByPhone(BIZ, "+15485773546")).toBeNull();
  });
});

describe("findZoomMeetingIdByEvent (provider-search Zoom recovery)", () => {
  it("returns the meeting id recorded for the event under ANY attendee key", async () => {
    const calls = scriptClient([{ data: { zoom_meeting_id: "zm-1" }, error: null }]);
    expect(await findZoomMeetingIdByEvent(BIZ, "evt-1")).toBe("zm-1");
    // Only rows that actually carry a meeting id qualify.
    expect(calls.find((c) => c.name === "not")?.args).toEqual(["zoom_meeting_id", "is", null]);
    const eqs = calls.filter((c) => c.name === "eq").map((c) => c.args);
    expect(eqs).toContainEqual(["business_id", BIZ]);
    expect(eqs).toContainEqual(["event_id", "evt-1"]);
  });

  it("null on no row, a null id, a read error, or a client blow-up", async () => {
    scriptClient([{ data: null, error: null }]);
    expect(await findZoomMeetingIdByEvent(BIZ, "evt-1")).toBeNull();

    scriptClient([{ data: { zoom_meeting_id: null }, error: null }]);
    expect(await findZoomMeetingIdByEvent(BIZ, "evt-1")).toBeNull();

    scriptClient([{ data: null, error: { message: "boom" } }]);
    expect(await findZoomMeetingIdByEvent(BIZ, "evt-1")).toBeNull();

    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    expect(await findZoomMeetingIdByEvent(BIZ, "evt-1")).toBeNull();
    expect(logger.warn).toHaveBeenCalled();

    vi.mocked(createSupabaseServiceClient).mockRejectedValue("raw string");
    expect(await findZoomMeetingIdByEvent(BIZ, "evt-1")).toBeNull();
  });
});

describe("rescheduleBookingClaim", () => {
  it("moves the claim to the new start (created_at refreshed)", async () => {
    const calls = scriptClient([{ data: null, error: null }]);
    await rescheduleBookingClaim(BIZ, KEY, "row-1", "2026-07-15T20:00:00.000Z");
    const update = calls.find((c) => c.name === "update");
    expect((update?.args[0] as { start_at: string }).start_at).toBe("2026-07-15T20:00:00.000Z");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("a unique-index conflict evicts the rival row at the new slot and retries, the MOVED event stays tracked", async () => {
    // The provider event already moved (the attendee holds its updated
    // invitation), so its claim must win the slot; the displaced event
    // resolves later via provider search (Bugbot on PR #577).
    const calls = scriptClient([
      { data: null, error: { code: "23505", message: "dup" } },
      { data: null, error: null }, // delete the conflicting row
      { data: null, error: null } // retry the move
    ]);
    await rescheduleBookingClaim(BIZ, KEY, "row-1", "2026-07-15T20:00:00.000Z");
    expect(calls.find((c) => c.name === "delete")).toBeTruthy();
    const neq = calls.find((c) => c.name === "neq");
    expect(neq?.args).toEqual(["id", "row-1"]);
    const updates = calls.filter((c) => c.name === "update");
    expect(updates).toHaveLength(2);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("logs conflict-cleanup failures, retry failures, plain update failures, and client blow-ups", async () => {
    scriptClient([
      { data: null, error: { code: "23505", message: "dup" } },
      { data: null, error: { message: "delete boom" } }
    ]);
    await rescheduleBookingClaim(BIZ, KEY, "row-1", START);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    scriptClient([
      { data: null, error: { code: "23505", message: "dup" } },
      { data: null, error: null },
      { data: null, error: { message: "retry boom" } }
    ]);
    await rescheduleBookingClaim(BIZ, KEY, "row-1", START);
    expect(logger.warn).toHaveBeenCalledTimes(2);

    scriptClient([{ data: null, error: { message: "update boom" } }]);
    await rescheduleBookingClaim(BIZ, KEY, "row-1", START);
    expect(logger.warn).toHaveBeenCalledTimes(3);

    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    await rescheduleBookingClaim(BIZ, KEY, "row-1", START);
    expect(logger.warn).toHaveBeenCalledTimes(4);

    vi.mocked(createSupabaseServiceClient).mockRejectedValue("raw string");
    await rescheduleBookingClaim(BIZ, KEY, "row-1", START);
    expect(logger.warn).toHaveBeenCalledTimes(5);
  });
});

describe("deleteBookingClaim", () => {
  it("drops the claim row after a cancellation", async () => {
    const calls = scriptClient([{ data: null, error: null }]);
    await deleteBookingClaim("row-1");
    expect(calls.find((c) => c.name === "delete")).toBeTruthy();
    expect(calls.find((c) => c.name === "eq")?.args).toEqual(["id", "row-1"]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("logs and swallows delete errors and client blow-ups", async () => {
    scriptClient([{ data: null, error: { message: "boom" } }]);
    await deleteBookingClaim("row-1");
    expect(logger.warn).toHaveBeenCalledTimes(1);

    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    await deleteBookingClaim("row-1");
    expect(logger.warn).toHaveBeenCalledTimes(2);

    vi.mocked(createSupabaseServiceClient).mockRejectedValue("raw string");
    await deleteBookingClaim("row-1");
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });
});

describe("findBookingClaimStartsByEvent (vacated slots for the waitlist)", () => {
  it("returns every claim start recorded for the event", async () => {
    const calls = scriptClient([
      { data: [{ start_at: "2026-07-13T20:00:00Z" }, { start_at: "2026-07-14T20:00:00Z" }], error: null }
    ]);
    expect(await findBookingClaimStartsByEvent(BIZ, "evt-1")).toEqual([
      "2026-07-13T20:00:00Z",
      "2026-07-14T20:00:00Z"
    ]);
    const eqArgs = calls.filter((c) => c.name === "eq").map((c) => c.args);
    expect(eqArgs).toContainEqual(["event_id", "evt-1"]);
  });

  it("answers [] on read errors, null payloads, and thrown clients (any throw shape)", async () => {
    scriptClient([{ data: null, error: { message: "boom" } }]);
    expect(await findBookingClaimStartsByEvent(BIZ, "evt-1")).toEqual([]);

    scriptClient([{ data: null, error: null }]);
    expect(await findBookingClaimStartsByEvent(BIZ, "evt-1")).toEqual([]);

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce(new Error("db down"));
    expect(await findBookingClaimStartsByEvent(BIZ, "evt-1")).toEqual([]);
    expect(logger.warn).toHaveBeenCalled();

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce("string blast");
    expect(await findBookingClaimStartsByEvent(BIZ, "evt-1")).toEqual([]);
  });
});

describe("releaseParkedSlotClaims (a freed slot must not stay in_flight)", () => {
  it("deletes only the UNCONFIRMED claim on that start under that key", async () => {
    const calls = scriptClient([{ data: null, error: null }]);
    await releaseParkedSlotClaims(BIZ, "slot:public-booking-page", START);
    expect(calls.some((c) => c.name === "delete")).toBe(true);
    const eqArgs = calls.filter((c) => c.name === "eq").map((c) => c.args);
    expect(eqArgs).toContainEqual(["attendee_key", "slot:public-booking-page"]);
    expect(eqArgs).toContainEqual(["start_at", START]);
    // Confirmed bookings are never touched.
    expect(calls.filter((c) => c.name === "is").map((c) => c.args)).toContainEqual([
      "event_id",
      null
    ]);
  });

  it("never throws: the change that freed the slot already happened", async () => {
    scriptClient([{ data: null, error: { message: "denied" } }]);
    await expect(
      releaseParkedSlotClaims(BIZ, "slot:public-booking-page", START)
    ).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce("string blast");
    await expect(
      releaseParkedSlotClaims(BIZ, "slot:public-booking-page", START)
    ).resolves.toBeUndefined();
  });
});

describe("isLedgerSlotOpen (platform mode has no calendar to ask)", () => {
  const START = Date.parse("2026-07-27T16:00:00Z");
  const END = START + 30 * 60_000;

  it("is open when no ledger booking overlaps the window", async () => {
    const calls = scriptClient([{ data: [], error: null }]);
    expect(await isLedgerSlotOpen(BIZ, START, END)).toBe(true);
    // Confirmed bookings only, read from one block before the slot so an
    // earlier booking's hour is seen.
    expect(calls.filter((c) => c.name === "not").map((c) => c.args)).toContainEqual([
      "event_id",
      "is",
      null
    ]);
    expect(calls.find((c) => c.name === "gte")?.args[1]).toBe(
      new Date(START - LEDGER_BLOCK_MS).toISOString()
    );
  });

  it("is closed by a booking that starts inside the slot, or whose hour runs into it", async () => {
    scriptClient([{ data: [{ start_at: new Date(START + 5 * 60_000).toISOString() }], error: null }]);
    expect(await isLedgerSlotOpen(BIZ, START, END)).toBe(false);

    // Started 30 minutes earlier: its conservative hour still covers this.
    scriptClient([{ data: [{ start_at: new Date(START - 30 * 60_000).toISOString() }], error: null }]);
    expect(await isLedgerSlotOpen(BIZ, START, END)).toBe(false);
  });

  it("ignores a booking whose hour ends before the slot, and unparseable rows", async () => {
    scriptClient([{ data: [{ start_at: new Date(START - LEDGER_BLOCK_MS).toISOString() }], error: null }]);
    expect(await isLedgerSlotOpen(BIZ, START, END)).toBe(true);

    scriptClient([{ data: [{ start_at: "not-a-date" }], error: null }]);
    expect(await isLedgerSlotOpen(BIZ, START, END)).toBe(true);
  });

  it("fails CLOSED on read errors and thrown clients (a false offer is a broken promise)", async () => {
    scriptClient([{ data: null, error: { message: "rls" } }]);
    expect(await isLedgerSlotOpen(BIZ, START, END)).toBe(false);

    scriptClient([{ data: null, error: null }]);
    expect(await isLedgerSlotOpen(BIZ, START, END)).toBe(true);

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce(new Error("db down"));
    expect(await isLedgerSlotOpen(BIZ, START, END)).toBe(false);

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce("string blast");
    expect(await isLedgerSlotOpen(BIZ, START, END)).toBe(false);
  });
});

describe("deleteBookingClaimsByEvent (canceled/moved slot must not survive under ANY key)", () => {
  it("deletes every claim row recorded for the provider event", async () => {
    const calls = scriptClient([{ data: null, error: null }]);
    await deleteBookingClaimsByEvent(BIZ, "evt-9");
    expect(calls.find((c) => c.name === "delete")).toBeTruthy();
    const eqs = calls.filter((c) => c.name === "eq").map((c) => c.args);
    expect(eqs).toContainEqual(["business_id", BIZ]);
    expect(eqs).toContainEqual(["event_id", "evt-9"]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("logs and swallows delete errors and client blow-ups", async () => {
    scriptClient([{ data: null, error: { message: "boom" } }]);
    await deleteBookingClaimsByEvent(BIZ, "evt-9");
    expect(logger.warn).toHaveBeenCalledTimes(1);

    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    await deleteBookingClaimsByEvent(BIZ, "evt-9");
    expect(logger.warn).toHaveBeenCalledTimes(2);

    vi.mocked(createSupabaseServiceClient).mockRejectedValue("raw string");
    await deleteBookingClaimsByEvent(BIZ, "evt-9");
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });
});

describe("recordExternalBookingClaim (pre-ledger bookings discovered via provider search)", () => {
  it("inserts a confirmed row for the discovered event", async () => {
    const calls = scriptClient([{ data: null, error: null }]);
    await recordExternalBookingClaim(BIZ, KEY, START, "evt-9");
    const insert = calls.find((c) => c.name === "insert");
    expect(insert?.args[0]).toEqual({
      business_id: BIZ,
      attendee_key: KEY,
      start_at: START,
      event_id: "evt-9"
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("stores the copies that still exist and drops a blank or invalid list", async () => {
    const owner = {
      role: "owner" as const,
      provider: "google",
      calendarId: "primary",
      eventId: "copy-1",
      accountRef: null,
      accountEmail: "owner@example.com",
      connectionId: "conn-owner",
      providerConfigKey: "google-calendar"
    };
    const calls = scriptClient([{ data: null, error: null }]);
    await recordExternalBookingClaim(BIZ, KEY, START, "evt-9", [
      owner,
      { role: "extra", provider: " ", calendarId: "primary", eventId: "nope" }
    ]);
    expect(calls.find((call) => call.name === "insert")?.args[0]).toEqual({
      business_id: BIZ,
      attendee_key: KEY,
      start_at: START,
      event_id: "evt-9",
      written_calendars: [owner]
    });

    const empty = scriptClient([{ data: null, error: null }]);
    await recordExternalBookingClaim(BIZ, KEY, START, "evt-9", []);
    expect(empty.find((call) => call.name === "insert")?.args[0]).toEqual({
      business_id: BIZ,
      attendee_key: KEY,
      start_at: START,
      event_id: "evt-9"
    });
  });

  it("ignores unique-index conflicts (an existing claim already covers the slot)", async () => {
    scriptClient([{ data: null, error: { code: "23505", message: "dup" } }]);
    await recordExternalBookingClaim(BIZ, KEY, START, "evt-9");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("logs and swallows other insert errors and client blow-ups", async () => {
    scriptClient([{ data: null, error: { message: "boom" } }]);
    await recordExternalBookingClaim(BIZ, KEY, START, "evt-9");
    expect(logger.warn).toHaveBeenCalledTimes(1);

    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    await recordExternalBookingClaim(BIZ, KEY, START, "evt-9");
    expect(logger.warn).toHaveBeenCalledTimes(2);

    vi.mocked(createSupabaseServiceClient).mockRejectedValue("raw string");
    await recordExternalBookingClaim(BIZ, KEY, START, "evt-9");
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });
});

describe("findBookingByZoomMeetingId (who a recorded meeting was with)", () => {
  const ZOOM_ID = "89815540862";

  it("returns the attendee the booking recorded", async () => {
    // The deterministic half of meeting-minutes attribution: the booking
    // that CREATED the Zoom meeting already knows who it was for.
    const calls = scriptClient([
      {
        data: {
          attendee_key: KEY,
          attendee_email: "king@kinintegrated.com",
          attendee_name: "Kingsley Moyo",
          start_at: START
        },
        error: null
      }
    ]);
    expect(await findBookingByZoomMeetingId(BIZ, ZOOM_ID)).toEqual({
      attendeeKey: KEY,
      attendeeEmail: "king@kinintegrated.com",
      attendeeName: "Kingsley Moyo",
      startAt: START
    });
    const eqs = calls.filter((c) => c.name === "eq").map((c) => c.args);
    expect(eqs).toContainEqual(["business_id", BIZ]);
    expect(eqs).toContainEqual(["zoom_meeting_id", ZOOM_ID]);
  });

  it("takes the newest instance when a link reuses one meeting id", async () => {
    const calls = scriptClient([
      { data: { attendee_key: KEY, attendee_email: null, attendee_name: null, start_at: START }, error: null }
    ]);
    await findBookingByZoomMeetingId(BIZ, ZOOM_ID);
    expect(calls.find((c) => c.name === "order")?.args).toEqual([
      "start_at",
      { ascending: false }
    ]);
  });

  it("treats the anonymous placeholder as naming nobody", async () => {
    // bookingAttendeeKey's fallback for a booking with no identifying
    // detail at all. Attributing a meeting to it would be meaningless.
    scriptClient([
      { data: { attendee_key: "anonymous", attendee_email: null, attendee_name: null, start_at: START }, error: null }
    ]);
    expect(await findBookingByZoomMeetingId(BIZ, ZOOM_ID)).toBeNull();
  });

  it("blanks empty optional fields rather than returning whitespace", async () => {
    scriptClient([
      { data: { attendee_key: KEY, attendee_email: "  ", attendee_name: "", start_at: START }, error: null }
    ]);
    expect(await findBookingByZoomMeetingId(BIZ, ZOOM_ID)).toMatchObject({
      attendeeEmail: null,
      attendeeName: null
    });
  });

  it("null on a blank id, no row, a blank key, a read error, or a client blow-up", async () => {
    expect(await findBookingByZoomMeetingId(BIZ, "   ")).toBeNull();

    scriptClient([{ data: null, error: null }]);
    expect(await findBookingByZoomMeetingId(BIZ, ZOOM_ID)).toBeNull();

    scriptClient([
      { data: { attendee_key: null, attendee_email: null, attendee_name: null, start_at: START }, error: null }
    ]);
    expect(await findBookingByZoomMeetingId(BIZ, ZOOM_ID)).toBeNull();

    scriptClient([{ data: null, error: { message: "boom" } }]);
    expect(await findBookingByZoomMeetingId(BIZ, ZOOM_ID)).toBeNull();

    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    expect(await findBookingByZoomMeetingId(BIZ, ZOOM_ID)).toBeNull();
    expect(logger.warn).toHaveBeenCalled();

    vi.mocked(createSupabaseServiceClient).mockRejectedValue("raw string");
    expect(await findBookingByZoomMeetingId(BIZ, ZOOM_ID)).toBeNull();
  });
});

describe("getLedgerClaimById", () => {
  it("returns the claim fields a reschedule or cancel needs", async () => {
    const calls = scriptClient([
      {
        data: {
          id: "bk-1",
          event_id: "evt-1",
          start_at: START,
          zoom_meeting_id: "zm-1",
          shared_calendar_event_id: "mirror-1",
          attendee_key: KEY
        },
        error: null
      }
    ]);
    expect(await getLedgerClaimById(BIZ, "bk-1")).toEqual({
      id: "bk-1",
      eventId: "evt-1",
      startAt: START,
      zoomMeetingId: "zm-1",
      sharedCalendarEventId: "mirror-1",
      attendeeKey: KEY
    });
    expect(calls.find((c) => c.name === "eq" && c.args[0] === "business_id")?.args).toEqual([
      "business_id",
      BIZ
    ]);
    expect(calls.find((c) => c.name === "eq" && c.args[0] === "id")?.args).toEqual(["id", "bk-1"]);
  });

  it("normalizes a missing zoom meeting and mirror to null", async () => {
    scriptClient([
      {
        data: {
          id: "bk-2",
          event_id: "evt-2",
          start_at: START,
          attendee_key: KEY
        },
        error: null
      }
    ]);
    expect(await getLedgerClaimById(BIZ, "bk-2")).toMatchObject({
      zoomMeetingId: null,
      sharedCalendarEventId: null
    });
  });

  it("returns null on no row, a read error, or a client blow-up", async () => {
    scriptClient([{ data: null, error: null }]);
    expect(await getLedgerClaimById(BIZ, "bk-1")).toBeNull();

    scriptClient([{ data: null, error: { message: "boom" } }]);
    expect(await getLedgerClaimById(BIZ, "bk-1")).toBeNull();

    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    expect(await getLedgerClaimById(BIZ, "bk-1")).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      "booking-dedupe: claim lookup by id threw",
      expect.objectContaining({ businessId: BIZ, error: "no env" })
    );

    vi.mocked(createSupabaseServiceClient).mockRejectedValue("raw string");
    expect(await getLedgerClaimById(BIZ, "bk-1")).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      "booking-dedupe: claim lookup by id threw",
      expect.objectContaining({ error: "raw string" })
    );
  });
});

describe("getLedgerBookingById", () => {
  it("returns one confirmed booking scoped to this business", async () => {
    const calls = scriptClient([
      {
        data: {
          id: "bk-1",
          attendee_key: "phone:+14805551234",
          attendee_name: "Ada Lovelace",
          attendee_email: "ada@example.com",
          start_at: START,
          event_id: "evt-1"
        },
        error: null
      }
    ]);
    expect(await getLedgerBookingById(BIZ, "bk-1")).toEqual({
      id: "bk-1",
      attendeeKey: "phone:+14805551234",
      attendeeName: "Ada Lovelace",
      attendeeEmail: "ada@example.com",
      startAt: START,
      eventId: "evt-1"
    });
    expect(calls.find((c) => c.name === "eq" && c.args[0] === "business_id")?.args).toEqual([
      "business_id",
      BIZ
    ]);
    expect(calls.find((c) => c.name === "eq" && c.args[0] === "id")?.args).toEqual(["id", "bk-1"]);
    expect(calls.find((c) => c.name === "not")?.args).toEqual(["event_id", "is", null]);
  });

  it("passes through a row with no stored name or email", async () => {
    scriptClient([
      {
        data: {
          id: "bk-2",
          attendee_key: "name:ada",
          attendee_name: null,
          attendee_email: null,
          start_at: START,
          event_id: "evt-2"
        },
        error: null
      }
    ]);
    expect(await getLedgerBookingById(BIZ, "bk-2")).toMatchObject({
      attendeeName: null,
      attendeeEmail: null,
      attendeeKey: "name:ada"
    });
  });

  it("returns null on no row, a read error, or a client blow-up", async () => {
    scriptClient([{ data: null, error: null }]);
    expect(await getLedgerBookingById(BIZ, "bk-1")).toBeNull();

    scriptClient([{ data: null, error: { message: "boom" } }]);
    expect(await getLedgerBookingById(BIZ, "bk-1")).toBeNull();

    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    expect(await getLedgerBookingById(BIZ, "bk-1")).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      "booking-dedupe: lookup by id threw",
      expect.objectContaining({ businessId: BIZ, error: "no env" })
    );

    vi.mocked(createSupabaseServiceClient).mockRejectedValue("raw string");
    expect(await getLedgerBookingById(BIZ, "bk-1")).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      "booking-dedupe: lookup by id threw",
      expect.objectContaining({ businessId: BIZ, error: "raw string" })
    );
  });
});
