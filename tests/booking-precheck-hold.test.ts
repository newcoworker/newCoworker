/**
 * Calendar-unread hold for the pre-send booking gate.
 *
 * A failed calendar read must not send the outreach message. The worker
 * parks the run and retries with backoff for 30 minutes, then sends.
 */
import { readFileSync } from "node:fs";
import { startFakeApp } from "./worker-integration/fake-app";
import { describe, expect, it } from "vitest";
import {
  BOOKING_PRECHECK_BOOKED_VAR,
  BOOKING_PRECHECK_STAMP_VAR
} from "../supabase/functions/_shared/ai_flows/calendar_check";
import {
  applyBookingPrecheckHoldVars,
  BOOKING_PRECHECK_HOLD_BUDGET_MS,
  BOOKING_PRECHECK_UNREAD_ATTEMPTS_VAR,
  BOOKING_PRECHECK_UNREAD_SINCE_VAR,
  bookingPrecheckHoldState,
  bookingPrecheckReadFromFetch,
  decideBookingPrecheckHold,
  type BookingPrecheckFetchInput,
  type BookingPrecheckRead,
  type BookingPrecheckUnreadCause
} from "../supabase/functions/_shared/ai_flows/booking_precheck_hold";

const T0 = Date.parse("2026-10-19T16:00:00.000Z");

function fetchInput(over: Partial<BookingPrecheckFetchInput> = {}): BookingPrecheckFetchInput {
  return {
    configured: true,
    error: null,
    httpStatus: 200,
    booked: false,
    calendarUnread: false,
    bodyUnreadable: false,
    ...over
  };
}

function unread(cause: BookingPrecheckUnreadCause): BookingPrecheckRead {
  return { kind: "unread", cause };
}

describe("bookingPrecheckReadFromFetch", () => {
  it("treats timeout, throw, 429, 5xx, a bad body, and an incomplete result as unread", () => {
    expect(
      bookingPrecheckReadFromFetch(fetchInput({ error: { name: "TimeoutError" } }))
    ).toEqual({ kind: "unread", cause: "timeout" });
    expect(
      bookingPrecheckReadFromFetch(fetchInput({ error: { name: "AbortError" } }))
    ).toEqual({ kind: "unread", cause: "timeout" });
    expect(bookingPrecheckReadFromFetch(fetchInput({ error: new Error("reset") }))).toEqual({
      kind: "unread",
      cause: "error"
    });
    expect(bookingPrecheckReadFromFetch(fetchInput({ error: "down" }))).toEqual({
      kind: "unread",
      cause: "error"
    });
    expect(bookingPrecheckReadFromFetch(fetchInput({ error: { code: 1 } }))).toEqual({
      kind: "unread",
      cause: "error"
    });
    expect(bookingPrecheckReadFromFetch(fetchInput({ bodyUnreadable: true }))).toEqual({
      kind: "unread",
      cause: "error"
    });
    expect(bookingPrecheckReadFromFetch(fetchInput({ httpStatus: 429 }))).toEqual({
      kind: "unread",
      cause: "rate_limited"
    });
    expect(bookingPrecheckReadFromFetch(fetchInput({ httpStatus: 503 }))).toEqual({
      kind: "unread",
      cause: "server_error"
    });
    expect(bookingPrecheckReadFromFetch(fetchInput({ calendarUnread: true }))).toEqual({
      kind: "unread",
      cause: "incomplete"
    });
  });

  it("sends on a real answer, a non-429 4xx, or a missing platform config", () => {
    expect(bookingPrecheckReadFromFetch(fetchInput())).toEqual({ kind: "clear" });
    expect(bookingPrecheckReadFromFetch(fetchInput({ httpStatus: null }))).toEqual({ kind: "clear" });
    expect(bookingPrecheckReadFromFetch(fetchInput({ booked: true, calendarUnread: true }))).toEqual({
      kind: "booked"
    });
    expect(bookingPrecheckReadFromFetch(fetchInput({ httpStatus: 400 }))).toEqual({ kind: "clear" });
    expect(bookingPrecheckReadFromFetch(fetchInput({ httpStatus: 403 }))).toEqual({ kind: "clear" });
    expect(
      bookingPrecheckReadFromFetch(
        fetchInput({ configured: false, httpStatus: 503, error: new Error("no") })
      )
    ).toEqual({ kind: "clear" });
  });
});

describe("calendar unread hold", () => {
  it("holds a transient failure, then sends when a later read succeeds", () => {
    const vars: Record<string, unknown> = {};
    const failed = bookingPrecheckReadFromFetch(fetchInput({ error: { name: "TimeoutError" } }));
    const held = decideBookingPrecheckHold(failed, bookingPrecheckHoldState(vars, T0));
    expect(held.action).toBe("hold");
    expect(held.resumeAtMs).toBe(T0 + 60_000);
    expect(held.log?.level).toBe("warn");
    expect(held.log?.event).toBe("ai_flow_booking_precheck_calendar_hold");
    expect(held.log?.message).toContain("the check timed out");
    expect(held.log?.message).toContain("2026-10-19T16:01:00.000Z");
    expect(held.log?.payload).toMatchObject({ outcome: "retry", cause: "timeout", failed_attempts: 1 });
    applyBookingPrecheckHoldVars(vars, held, new Date(T0).toISOString());
    expect(vars[BOOKING_PRECHECK_STAMP_VAR]).toBeUndefined();
    expect(vars[BOOKING_PRECHECK_BOOKED_VAR]).toBeUndefined();
    expect(vars[BOOKING_PRECHECK_UNREAD_SINCE_VAR]).toBe("2026-10-19T16:00:00.000Z");
    expect(vars[BOOKING_PRECHECK_UNREAD_ATTEMPTS_VAR]).toBe(1);

    const t1 = T0 + 60_000;
    const cleared = decideBookingPrecheckHold(
      bookingPrecheckReadFromFetch(fetchInput()),
      bookingPrecheckHoldState(vars, t1)
    );
    expect(cleared.action).toBe("proceed");
    expect(cleared.booked).toBe(false);
    expect(cleared.log?.level).toBe("info");
    expect(cleared.log?.payload).toMatchObject({ outcome: "readable", booked: false, failed_attempts: 1 });
    expect(cleared.log?.message).toContain("outreach message was sent");
    applyBookingPrecheckHoldVars(vars, cleared, new Date(t1).toISOString());
    expect(vars[BOOKING_PRECHECK_BOOKED_VAR]).toBe("0");
    expect(vars[BOOKING_PRECHECK_STAMP_VAR]).toBe("2026-10-19T16:01:00.000Z");
    expect(vars[BOOKING_PRECHECK_UNREAD_SINCE_VAR]).toBeUndefined();
    expect(vars[BOOKING_PRECHECK_UNREAD_ATTEMPTS_VAR]).toBeUndefined();
  });

  it("skips the message when the retry finds the lead is already booked", () => {
    const vars: Record<string, unknown> = {
      [BOOKING_PRECHECK_UNREAD_SINCE_VAR]: new Date(T0).toISOString(),
      [BOOKING_PRECHECK_UNREAD_ATTEMPTS_VAR]: 1
    };
    const decision = decideBookingPrecheckHold(
      { kind: "booked" },
      bookingPrecheckHoldState(vars, T0 + 60_000)
    );
    expect(decision.action).toBe("proceed");
    expect(decision.booked).toBe(true);
    expect(decision.log?.message).toContain("upcoming booking");
    expect(decision.log?.message).toContain("skipped");
    applyBookingPrecheckHoldVars(vars, decision, new Date(T0 + 60_000).toISOString());
    expect(vars[BOOKING_PRECHECK_BOOKED_VAR]).toBe("1");
  });

  it("holds an incomplete calendar result instead of sending", () => {
    const read = bookingPrecheckReadFromFetch(fetchInput({ calendarUnread: true }));
    expect(read).toEqual({ kind: "unread", cause: "incomplete" });
    const decision = decideBookingPrecheckHold(read, bookingPrecheckHoldState({}, T0));
    expect(decision.action).toBe("hold");
    expect(decision.log?.message).toContain("incomplete");
    expect(decision.log?.payload.outcome).toBe("retry");
    const vars: Record<string, unknown> = { [BOOKING_PRECHECK_STAMP_VAR]: "stale" };
    applyBookingPrecheckHoldVars(vars, decision, new Date(T0).toISOString());
    expect(vars[BOOKING_PRECHECK_STAMP_VAR]).toBe("stale");
    expect(vars[BOOKING_PRECHECK_BOOKED_VAR]).toBeUndefined();
  });

  it("sends after the calendar is still unreadable 30 minutes later", () => {
    const since = new Date(T0 - BOOKING_PRECHECK_HOLD_BUDGET_MS).toISOString();
    const vars: Record<string, unknown> = {
      [BOOKING_PRECHECK_UNREAD_SINCE_VAR]: since,
      [BOOKING_PRECHECK_UNREAD_ATTEMPTS_VAR]: "4"
    };
    const decision = decideBookingPrecheckHold(
      unread("server_error"),
      bookingPrecheckHoldState(vars, T0)
    );
    expect(decision.action).toBe("send_unread");
    expect(decision.booked).toBe(false);
    expect(decision.log?.level).toBe("warn");
    expect(decision.log?.message).toContain("30 minutes");
    expect(decision.log?.message).toContain("server error");
    expect(decision.log?.payload).toMatchObject({
      outcome: "send_unread",
      cause: "server_error",
      failed_attempts: 5,
      booked: false
    });
    applyBookingPrecheckHoldVars(vars, decision, new Date(T0).toISOString());
    expect(vars[BOOKING_PRECHECK_BOOKED_VAR]).toBe("0");
    expect(vars[BOOKING_PRECHECK_STAMP_VAR]).toBe(new Date(T0).toISOString());
    expect(vars[BOOKING_PRECHECK_UNREAD_SINCE_VAR]).toBeUndefined();
  });

  it("backs off 1, 2, 4, then 8 minutes, and clamps the last try to the 30 minute mark", () => {
    const since = new Date(T0).toISOString();
    const delays = [1, 2, 3, 4, 5].map((stored) => {
      const decision = decideBookingPrecheckHold(unread("error"), {
        nowMs: T0,
        unreadSinceIso: since,
        failedAttempts: stored - 1
      });
      expect(decision.action).toBe("hold");
      return decision.resumeAtMs! - T0;
    });
    expect(delays).toEqual([60_000, 120_000, 240_000, 480_000, 480_000]);

    const almost = T0 + BOOKING_PRECHECK_HOLD_BUDGET_MS - 1;
    const clamped = decideBookingPrecheckHold(unread("rate_limited"), {
      nowMs: almost,
      unreadSinceIso: since,
      failedAttempts: 4
    });
    expect(clamped.action).toBe("hold");
    expect(clamped.resumeAtMs).toBe(T0 + BOOKING_PRECHECK_HOLD_BUDGET_MS);
    expect(clamped.log?.message).toContain("429");

    const exact = decideBookingPrecheckHold(unread("incomplete"), {
      nowMs: T0 + BOOKING_PRECHECK_HOLD_BUDGET_MS,
      unreadSinceIso: since,
      failedAttempts: 6
    });
    expect(exact.action).toBe("send_unread");
  });

  it("does not log a first successful read, and restarts the clock on a bad hold stamp", () => {
    const first = decideBookingPrecheckHold({ kind: "clear" }, bookingPrecheckHoldState({}, T0));
    expect(first).toMatchObject({ action: "proceed", booked: false, log: null });
    const booked = decideBookingPrecheckHold({ kind: "booked" }, bookingPrecheckHoldState({ n: 1 }, T0));
    expect(booked).toMatchObject({ action: "proceed", booked: true, log: null });

    const restarted = decideBookingPrecheckHold(unread("timeout"), {
      nowMs: T0,
      unreadSinceIso: "not-a-date",
      failedAttempts: Number.NaN
    });
    expect(restarted.action).toBe("hold");
    expect(restarted.unreadSinceIso).toBe(new Date(T0).toISOString());
    expect(restarted.failedAttempts).toBe(1);
    expect(restarted.resumeAtMs).toBe(T0 + 60_000);

    const negative = decideBookingPrecheckHold(unread("error"), {
      nowMs: T0,
      unreadSinceIso: null,
      failedAttempts: -3
    });
    expect(negative.failedAttempts).toBe(1);

    const fractional = decideBookingPrecheckHold(unread("error"), {
      nowMs: T0,
      unreadSinceIso: new Date(T0).toISOString(),
      failedAttempts: 1.9
    });
    expect(fractional.action).toBe("hold");
    expect(fractional.failedAttempts).toBe(2);
    expect(fractional.resumeAtMs).toBe(T0 + 120_000);
  });

  it("reads hold state from run vars", () => {
    expect(bookingPrecheckHoldState({}, T0)).toEqual({
      nowMs: T0,
      unreadSinceIso: null,
      failedAttempts: 0
    });
    expect(
      bookingPrecheckHoldState(
        {
          [BOOKING_PRECHECK_UNREAD_SINCE_VAR]: "2026-10-19T16:00:00.000Z",
          [BOOKING_PRECHECK_UNREAD_ATTEMPTS_VAR]: 2
        },
        T0
      ).failedAttempts
    ).toBe(2);
    expect(
      bookingPrecheckHoldState(
        {
          [BOOKING_PRECHECK_UNREAD_SINCE_VAR]: 5,
          [BOOKING_PRECHECK_UNREAD_ATTEMPTS_VAR]: " 3 "
        },
        T0
      )
    ).toMatchObject({ unreadSinceIso: null, failedAttempts: 3 });
    expect(
      bookingPrecheckHoldState({ [BOOKING_PRECHECK_UNREAD_ATTEMPTS_VAR]: "  " }, T0).failedAttempts
    ).toBe(0);
  });
});

describe("worker wiring", () => {
  it("parks the run on an unread calendar instead of stamping a fresh miss", () => {
    const src = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
    const gateStart = src.indexOf("Pre-send booking gate");
    const gateEnd = src.indexOf("Event_end thread-activity gate");
    const gate = src.slice(gateStart, gateEnd);
    expect(gate).toContain("decideBookingPrecheckHold");
    expect(gate).toContain("readBookingPrecheck");
    expect(gate).toContain("earliest_claim_at: resumeIso");
    expect(gate).toContain("decision.log");
    expect(gate).not.toContain("BOOKING_PRECHECK_VAR] = new Date");
    expect(src).toContain("booking_precheck_hold.ts");
    expect(src).toContain("bookingPrecheckReadFromFetch");
  });

  it("keeps the fake platform listening for every worker-integration file", () => {
    const config = readFileSync("vitest.worker-integration.config.ts", "utf8");
    const setup = readFileSync("tests/worker-integration/fake-app-setup.ts", "utf8");
    expect(config).toContain("./tests/worker-integration/fake-app-setup.ts");
    expect(setup).toContain("startFakeApp");
  });
});

describe("fake platform listener", () => {
  it("reuses one server per process and lets a second close finish", async () => {
    const first = await startFakeApp(0);
    const again = await startFakeApp(0);
    expect(again).toBe(first);
    await first.close();
    await first.close();
    const restarted = await startFakeApp(0);
    expect(restarted).not.toBe(first);
    await restarted.close();
  });
});
