/**
 * Booking-page reminder reschedule guard glue: signals A and C over
 * the outbound logs, residency-routed for vps tenants, with the
 * booking row's created_at as anchor and its manage token as the
 * per-booking link. The confirmation email's own manage link
 * (source booking_reminder) never holds.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/residency/read", () => ({
  isVpsReadMode: vi.fn(),
  readMovedRows: vi.fn()
}));
vi.mock("@/lib/notifications/dispatch", () => ({ dispatchUrgentNotification: vi.fn() }));
vi.mock("@/lib/db/system-logs", () => ({ recordSystemLog: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import {
  bookingReminderGuardDecision,
  notifyBookingReminderHeld,
  type BookingReminderGuardRow
} from "@/lib/booking-page/reminder-reschedule-guard";
import { isVpsReadMode, readMovedRows } from "@/lib/residency/read";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { recordSystemLog } from "@/lib/db/system-logs";
import { logger } from "@/lib/logger";

const BIZ = "11111111-1111-4111-8111-111111111111";
const MANAGE_TOKEN = `ncbm_${"b".repeat(64)}`;
const MANAGE_URL = `https://www.newcoworker.com/book/manage/${MANAGE_TOKEN}`;
const NOW = Date.parse("2026-12-23T16:00:00.000Z");

const mockVps = vi.mocked(isVpsReadMode);
const mockReadMoved = vi.mocked(readMovedRows);
const mockDispatch = vi.mocked(dispatchUrgentNotification);
const mockLog = vi.mocked(recordSystemLog);

function row(over: Partial<BookingReminderGuardRow> = {}): BookingReminderGuardRow {
  return {
    id: "booking-1",
    business_id: BIZ,
    attendee_email: "liz@example.com",
    attendee_name: "Liz",
    start_at: "2026-12-23T17:00:00.000Z",
    created_at: "2026-12-20T17:00:00.000Z",
    event_id: "event-1",
    manage_token: MANAGE_TOKEN,
    phone: "+14805550177",
    ...over
  };
}

type TableResult = { data: unknown; error: { message: string } | null };

/** Table-aware fake: each table answers its configured result. */
function fakeDb(results: Record<string, TableResult> = {}) {
  const from = vi.fn((table: string) => {
    const b: Record<string, unknown> = {};
    for (const m of ["select", "eq", "in", "is", "ilike", "gte", "gt", "order"]) {
      b[m] = vi.fn(() => b);
    }
    b.limit = vi.fn(() => Promise.resolve(results[table] ?? { data: [], error: null }));
    return b;
  });
  return { from } as never;
}

const smsRow = (over: Record<string, unknown> = {}) => ({
  id: "sms-1",
  body: "hello",
  source: "owner_manual",
  created_at: "2026-12-22T17:00:00.000Z",
  to_e164: "+14805550177",
  ...over
});

const emailRow = (over: Record<string, unknown> = {}) => ({
  id: "email-1",
  subject: "Your appointment",
  body_preview: "hello",
  body_full: null,
  source: "owner_mailbox",
  created_at: "2026-12-22T17:00:00.000Z",
  to_email: "liz@example.com",
  ...over
});

beforeEach(() => {
  vi.clearAllMocks();
  mockVps.mockResolvedValue(false);
  mockReadMoved.mockResolvedValue([]);
  mockDispatch.mockResolvedValue({ results: [] } as never);
  mockLog.mockResolvedValue(undefined);
});

describe("bookingReminderGuardDecision", () => {
  it("holds when a human texted the manage link asking to move", async () => {
    const db = fakeDb({
      sms_outbound_log: {
        data: [smsRow({ body: `Can you move it? ${MANAGE_URL}` })],
        error: null
      }
    });
    const decision = await bookingReminderGuardDecision(db, row(), NOW);
    expect(decision).toMatchObject({
      action: "skip",
      signal: "per_booking_link",
      matchedId: "sms-1"
    });
  });

  it("the confirmation email manage link never holds", async () => {
    const db = fakeDb({
      email_log: {
        data: [
          emailRow({
            source: "booking_reminder",
            body_full: `Confirmed. Change it here: ${MANAGE_URL}`,
            body_preview: "Confirmed."
          })
        ],
        error: null
      }
    });
    expect(await bookingReminderGuardDecision(db, row(), NOW)).toEqual({ action: "send" });
  });

  it("holds on a human move phrase by email, subject included", async () => {
    const db = fakeDb({
      email_log: {
        data: [emailRow({ subject: "We need to move our call", body_preview: "Sorry!" })],
        error: null
      }
    });
    expect(await bookingReminderGuardDecision(db, row(), NOW)).toMatchObject({
      action: "skip",
      signal: "human_move_request"
    });
  });

  it("resolves sms short links to the manage link", async () => {
    const db = fakeDb({
      sms_outbound_log: {
        data: [smsRow({ body: "Move it here: https://www.newcoworker.com/s/abcd2345" })],
        error: null
      },
      sms_links: {
        data: [{ short_code: "abcd2345", original_url: MANAGE_URL }],
        error: null
      }
    });
    expect(await bookingReminderGuardDecision(db, row(), NOW)).toMatchObject({
      action: "skip",
      signal: "per_booking_link"
    });
  });

  it("email-only and phone-only bookings only read their channel", async () => {
    const emailOnly = fakeDb({
      email_log: { data: [emailRow({ body_full: `Move: ${MANAGE_URL}` })], error: null }
    });
    expect(
      await bookingReminderGuardDecision(emailOnly, row({ phone: null }), NOW)
    ).toMatchObject({ action: "skip" });
    const phoneOnly = fakeDb({
      sms_outbound_log: { data: [smsRow({ body: `Move: ${MANAGE_URL}` })], error: null }
    });
    expect(
      await bookingReminderGuardDecision(
        phoneOnly,
        row({ attendee_email: null, attendee_name: null }),
        NOW
      )
    ).toMatchObject({ action: "skip" });
    const neither = fakeDb({});
    expect(
      await bookingReminderGuardDecision(
        neither,
        row({ phone: null, attendee_email: "  " }),
        NOW
      )
    ).toEqual({ action: "send" });
  });

  it("a later booking supersedes a phrase-only match", async () => {
    const db = fakeDb({
      sms_outbound_log: {
        data: [smsRow({ body: "We need to move our call." })],
        error: null
      },
      calendar_booking_dedupe: {
        data: [
          {
            id: "booking-2",
            event_id: "event-2",
            created_at: "2026-12-22T20:00:00.000Z",
            start_at: "2026-12-24T17:00:00.000Z"
          },
          { id: 42, event_id: null, created_at: null, start_at: null }
        ],
        error: null
      }
    });
    expect(await bookingReminderGuardDecision(db, row(), NOW)).toEqual({ action: "send" });
  });

  it("reads the tenant box for a vps tenant", async () => {
    mockVps.mockResolvedValue(true);
    mockReadMoved.mockImplementation(async (_biz, request) => {
      if (request.table === "sms_outbound_log") {
        return [smsRow({ body: `Move: ${MANAGE_URL}` })] as never;
      }
      return [emailRow({ body_full: "See you soon." })] as never;
    });
    const decision = await bookingReminderGuardDecision(fakeDb({}), row(), NOW);
    expect(decision).toMatchObject({ action: "skip", signal: "per_booking_link" });
    expect(mockReadMoved).toHaveBeenCalledTimes(2);
  });

  it("lookup errors propagate for the caller fail-open path", async () => {
    await expect(
      bookingReminderGuardDecision(
        fakeDb({ sms_outbound_log: { data: null, error: { message: "sms down" } } }),
        row(),
        NOW
      )
    ).rejects.toThrow("sms down");
    await expect(
      bookingReminderGuardDecision(
        fakeDb({
          sms_outbound_log: {
            data: [smsRow({ body: "x /s/abcd2345" })],
            error: null
          },
          sms_links: { data: null, error: { message: "links down" } }
        }),
        row(),
        NOW
      )
    ).rejects.toThrow("links down");
    await expect(
      bookingReminderGuardDecision(
        fakeDb({ email_log: { data: null, error: { message: "email down" } } }),
        row({ phone: null }),
        NOW
      )
    ).rejects.toThrow("email down");
    await expect(
      bookingReminderGuardDecision(
        fakeDb({ calendar_booking_dedupe: { data: null, error: { message: "ledger down" } } }),
        row(),
        NOW
      )
    ).rejects.toThrow("ledger down");
  });

  it("tolerates null data and sparse rows", async () => {
    const db = fakeDb({
      sms_outbound_log: { data: null, error: null },
      email_log: {
        data: [{ id: undefined, subject: null, body_preview: null, body_full: null }],
        error: null
      },
      calendar_booking_dedupe: { data: null, error: null }
    });
    expect(await bookingReminderGuardDecision(db, row(), NOW)).toEqual({ action: "send" });
    const sparseSms = fakeDb({
      sms_outbound_log: {
        data: [
          { id: undefined, body: null, source: null, created_at: null, to_e164: null },
          smsRow({ id: "sms-2", body: "x /s/abcd2345" })
        ],
        error: null
      },
      sms_links: { data: null, error: null },
      email_log: { data: null, error: null },
      calendar_booking_dedupe: {
        data: [{ id: "booking-9", event_id: 7, created_at: 7, start_at: 7 }],
        error: null
      }
    });
    expect(await bookingReminderGuardDecision(sparseSms, row(), NOW)).toEqual({
      action: "send"
    });
    const badLinkRow = fakeDb({
      sms_outbound_log: {
        data: [smsRow({ body: "x /s/abcd2345" })],
        error: null
      },
      sms_links: { data: [{ short_code: 1, original_url: null }], error: null }
    });
    expect(await bookingReminderGuardDecision(badLinkRow, row(), NOW)).toEqual({
      action: "send"
    });
  });
});

describe("notifyBookingReminderHeld", () => {
  const held = {
    action: "skip",
    skipReason: "reminder_superseded_by_reschedule_request",
    signal: "per_booking_link",
    kind: "reschedule",
    matchedId: "sms-1",
    matchedAt: "2026-12-22T17:00:00.000Z"
  } as const;

  it("logs and notifies the owner once with the held wording", async () => {
    await notifyBookingReminderHeld(row(), held);
    expect(mockLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_reminder_held_reschedule_requested",
        payload: expect.objectContaining({ booking_id: "booking-1", signal: "per_booking_link" })
      })
    );
    expect(mockDispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        kind: "booking_reminder_held",
        summary: expect.stringContaining("a reschedule was already requested")
      })
    );
  });

  it("cancelled wording and attendee fallbacks", async () => {
    await notifyBookingReminderHeld(
      row({ attendee_name: "  ", attendee_email: null, phone: null }),
      { ...held, kind: "cancelled", skipReason: "reminder_superseded_by_cancelled" }
    );
    expect(mockDispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: expect.stringContaining("the booking was cancelled")
      })
    );
    await notifyBookingReminderHeld(row({ attendee_name: null }), held);
    expect(mockDispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ summary: expect.stringContaining("liz@example.com") })
    );
    await notifyBookingReminderHeld(
      row({ attendee_name: null, attendee_email: null }),
      held
    );
    expect(mockDispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ summary: expect.stringContaining("+14805550177") })
    );
  });

  it("a dispatch failure is logged, never thrown", async () => {
    mockDispatch.mockRejectedValue(new Error("dispatch down"));
    await expect(notifyBookingReminderHeld(row(), held)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
    mockDispatch.mockRejectedValue("string failure");
    await expect(notifyBookingReminderHeld(row(), held)).resolves.toBeUndefined();
  });
});
