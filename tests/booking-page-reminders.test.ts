/**
 * The reminder sweep: lead-time windows, per-channel claiming (so an
 * overlapping tick can never double-send), the STOP-list gate, and the
 * per-booking failure isolation that keeps one dead mailbox from stopping
 * the fleet's reminders.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/db/businesses", () => ({ getBusiness: vi.fn() }));
vi.mock("@/lib/booking-page/db", () => ({
  getBookingPageForBusiness: vi.fn(),
  getBookingPageById: vi.fn(),
  // Same one-line rule as the real helper (unit-tested in booking-page-db):
  // the page brand when set, else the business name.
  bookingPageDisplayName: (page: { brand_name?: string | null }, businessName: string) =>
    page?.brand_name?.trim() || businessName,
  BOOKING_PAGE_SOURCE: "booking_page",
  DASHBOARD_BOOKING_SOURCE: "dashboard"
}));
vi.mock("@/lib/email/owner-mailbox", () => ({ sendFromOwnerMailbox: vi.fn() }));
vi.mock("@/lib/db/email-log", () => ({ recordOutboundAssistantEmail: vi.fn() }));
vi.mock("@/lib/telnyx/messaging", () => ({
  getTelnyxMessagingForBusiness: vi.fn(),
  sendTelnyxSms: vi.fn()
}));
vi.mock("@/lib/sms/opt-outs", () => ({ checkSmsOptOut: vi.fn() }));
vi.mock("@/lib/do-not-contact/guard", () => ({
  checkDoNotContactByPhone: vi.fn(),
  checkDoNotContactByEmail: vi.fn()
}));
vi.mock("@/lib/zoom/meetings", () => ({ getZoomJoinUrl: vi.fn() }));
vi.mock("@/lib/db/contact-language", () => ({ getContactLanguage: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/booking-page/reminder-reschedule-guard", () => ({
  bookingReminderGuardDecision: vi.fn(),
  notifyBookingReminderHeld: vi.fn()
}));

import {
  REMINDER_BATCH_LIMIT,
  attendeePhoneFromKey,
  reminderDue,
  sweepBookingReminders
} from "@/lib/booking-page/reminders";
import { getBusiness } from "@/lib/db/businesses";
import { getBookingPageById, getBookingPageForBusiness } from "@/lib/booking-page/db";
import { sendFromOwnerMailbox } from "@/lib/email/owner-mailbox";
import { recordOutboundAssistantEmail } from "@/lib/db/email-log";
import { getTelnyxMessagingForBusiness, sendTelnyxSms } from "@/lib/telnyx/messaging";
import { checkSmsOptOut } from "@/lib/sms/opt-outs";
import { checkDoNotContactByEmail, checkDoNotContactByPhone } from "@/lib/do-not-contact/guard";
import { getZoomJoinUrl } from "@/lib/zoom/meetings";
import { getContactLanguage } from "@/lib/db/contact-language";
import {
  bookingReminderGuardDecision,
  notifyBookingReminderHeld
} from "@/lib/booking-page/reminder-reschedule-guard";
import { logger } from "@/lib/logger";

const BIZ = "11111111-1111-4111-8111-111111111111";
const SITE = "https://www.newcoworker.com";
const NOW = Date.parse("2026-07-26T16:00:00.000Z");

const mockBusiness = vi.mocked(getBusiness);
const mockPage = vi.mocked(getBookingPageForBusiness);
const mockPageById = vi.mocked(getBookingPageById);
const mockSendEmail = vi.mocked(sendFromOwnerMailbox);
const mockRecord = vi.mocked(recordOutboundAssistantEmail);
const mockTelnyxConfig = vi.mocked(getTelnyxMessagingForBusiness);
const mockSendSms = vi.mocked(sendTelnyxSms);
const mockOptOut = vi.mocked(checkSmsOptOut);
const mockJoinUrl = vi.mocked(getZoomJoinUrl);
const mockLanguage = vi.mocked(getContactLanguage);
const mockGuard = vi.mocked(bookingReminderGuardDecision);
const mockGuardNotify = vi.mocked(notifyBookingReminderHeld);

function booking(over: Record<string, unknown> = {}) {
  return {
    id: "row-1",
    business_id: BIZ,
    attendee_key: "phone:+14805550177",
    attendee_email: "liz@example.com",
    attendee_name: "Liz",
    // 20 hours out: inside a 24h email window, outside a 2h SMS window.
    start_at: new Date(NOW + 20 * 60 * 60 * 1000).toISOString(),
    duration_minutes: 30,
    zoom_meeting_id: null,
    meet_join_url: null,
    manage_token: `ncbm_${"a".repeat(64)}`,
    reminders_sent: {},
    event_id: "event-1",
    created_at: new Date(NOW - 3 * 24 * 60 * 60 * 1000).toISOString(),
    ...over
  };
}

/** Ledger reads (the scan) plus the per-channel claim updates. */
function db(rows: Array<Record<string, unknown>>, claimResults: Array<{ data: unknown }> = []) {
  let claimIdx = 0;
  const claims: Array<Record<string, unknown>> = [];
  const from = vi.fn(() => {
    const b: Record<string, unknown> = {};
    for (const m of ["select", "eq", "in", "is", "not", "gte", "lt", "order"]) {
      b[m] = vi.fn(() => b);
    }
    b.limit = vi.fn(() => Promise.resolve({ data: rows, error: null }));
    return b;
  });
  // The claim is a server-side jsonb merge (claim_booking_reminder), so it
  // rides rpc rather than an update payload.
  const rpc = vi.fn((_fn: string, args: Record<string, unknown>) => {
    claims.push(args);
    return Promise.resolve(claimResults[claimIdx++] ?? { data: true, error: null });
  });
  return { client: { from, rpc } as never, claims };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPage.mockResolvedValue({
    reminders_enabled: true,
    reminder_email_hours: 24,
    reminder_sms_hours: 2
  } as never);
  mockBusiness.mockResolvedValue({ name: "New Coworker", timezone: "America/Phoenix" } as never);
  mockSendEmail.mockResolvedValue({
    ok: true,
    provider: "google",
    messageId: "m-1",
    threadId: "t-1",
    fromEmail: "owner@biz.com"
  });
  mockRecord.mockResolvedValue(undefined);
  mockTelnyxConfig.mockResolvedValue({ fromE164: "+16026886672" } as never);
  mockSendSms.mockResolvedValue({ id: "sms-1", channel: "sms" } as never);
  mockOptOut.mockResolvedValue({ ok: true, optedOut: false } as never);
  vi.mocked(checkDoNotContactByPhone).mockResolvedValue({
    ok: true,
    blocked: false,
    matchedBy: null
  });
  vi.mocked(checkDoNotContactByEmail).mockResolvedValue({
    ok: true,
    blocked: false,
    matchedBy: null
  });
  mockJoinUrl.mockResolvedValue(null);
  mockLanguage.mockResolvedValue({ preferred_language: null, language_source: null } as never);
  mockGuard.mockResolvedValue({ action: "send" });
  mockGuardNotify.mockResolvedValue(undefined);
});

describe("reminderDue", () => {
  it("is due inside the lead window, and never for a disabled channel or a past start", () => {
    const start = NOW + 3 * 60 * 60 * 1000;
    expect(reminderDue(start, 24, NOW)).toBe(true);
    expect(reminderDue(start, 2, NOW)).toBe(false); // still too early
    expect(reminderDue(start, 0, NOW)).toBe(false); // channel off
    expect(reminderDue(NOW - 60_000, 24, NOW)).toBe(false); // already started
  });

  it("still fires after a missed moment (a late reminder beats none)", () => {
    // 30 minutes out with a 2 hour lead: the exact moment passed, but the
    // appointment has not.
    expect(reminderDue(NOW + 30 * 60_000, 2, NOW)).toBe(true);
  });
});

describe("attendeePhoneFromKey", () => {
  it("reads a phone-keyed booking and nothing else", () => {
    expect(attendeePhoneFromKey("phone:+14805550177")).toBe("+14805550177");
    expect(attendeePhoneFromKey("email:liz@example.com")).toBeNull();
    expect(attendeePhoneFromKey("anonymous")).toBeNull();
  });
});

describe("sweepBookingReminders", () => {
  it("emails the 24h reminder and files it, without texting yet", async () => {
    const { client, claims } = db([booking()]);
    const out = await sweepBookingReminders(SITE, client, NOW);
    expect(out).toMatchObject({ scanned: 1, emailsSent: 1, textsSent: 0 });
    expect(mockSendEmail).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ toEmail: "liz@example.com" })
    );
    // The manage link rides the reminder so a change is still self-serve.
    expect(String(mockSendEmail.mock.calls[0][1].bodyText)).toContain("/book/manage/ncbm_");
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({ source: "booking_reminder" })
    );
    // Claimed before sending, on the email channel only, through the
    // merge-safe function.
    expect(claims[0]).toEqual({ p_booking_id: "row-1", p_channel: "email" });
    expect(mockSendSms).not.toHaveBeenCalled();
  });

  it("texts inside the SMS window, with the time and the manage link", async () => {
    const { client } = db([
      booking({ start_at: new Date(NOW + 90 * 60_000).toISOString(), reminders_sent: { email: "x" } })
    ]);
    const out = await sweepBookingReminders(SITE, client, NOW);
    expect(out).toMatchObject({ textsSent: 1, emailsSent: 0 });
    const body = String(mockSendSms.mock.calls[0][2]);
    expect(body).toContain("New Coworker");
    expect(body).toMatch(/MST/);
    expect(body).toContain("/book/manage/ncbm_");
  });

  it("skips both reminders for a tag-only do-not-contact attendee", async () => {
    vi.mocked(checkDoNotContactByPhone).mockResolvedValue({
      ok: true,
      blocked: true,
      matchedBy: "tag"
    });
    vi.mocked(checkDoNotContactByEmail).mockResolvedValue({
      ok: true,
      blocked: true,
      matchedBy: "tag"
    });
    // 20 hours out: the email channel is due.
    const email = await sweepBookingReminders(SITE, db([booking()]).client, NOW);
    expect(email.emailsSent).toBe(0);
    expect(mockSendEmail).not.toHaveBeenCalled();
    // 90 minutes out, email already stamped: the SMS channel is due.
    const sms = await sweepBookingReminders(
      SITE,
      db([
        booking({
          start_at: new Date(NOW + 90 * 60_000).toISOString(),
          reminders_sent: { email: "x" }
        })
      ]).client,
      NOW
    );
    expect(sms.textsSent).toBe(0);
    expect(mockSendSms).not.toHaveBeenCalled();
  });

  it("skips the email reminder when only the booking's phone contact is do-not-contact", async () => {
    vi.mocked(checkDoNotContactByPhone).mockResolvedValue({
      ok: true,
      blocked: true,
      matchedBy: "tag"
    });
    const out = await sweepBookingReminders(SITE, db([booking()]).client, NOW);
    expect(out.emailsSent).toBe(0);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("skips the SMS reminder when only the booking's email contact is do-not-contact", async () => {
    vi.mocked(checkDoNotContactByEmail).mockResolvedValue({
      ok: true,
      blocked: true,
      matchedBy: "flag"
    });
    const out = await sweepBookingReminders(
      SITE,
      db([
        booking({
          start_at: new Date(NOW + 90 * 60_000).toISOString(),
          reminders_sent: { email: "x" }
        })
      ]).client,
      NOW
    );
    expect(out.textsSent).toBe(0);
    expect(mockSendSms).not.toHaveBeenCalled();
  });

  it("still texts a phone-only booking with no attendee email", async () => {
    const out = await sweepBookingReminders(
      SITE,
      db([
        booking({
          attendee_email: null,
          start_at: new Date(NOW + 90 * 60_000).toISOString(),
          reminders_sent: { email: "x" }
        })
      ]).client,
      NOW
    );
    expect(out.textsSent).toBe(1);
    expect(mockSendSms).toHaveBeenCalledTimes(1);
    expect(checkDoNotContactByEmail).not.toHaveBeenCalled();
  });

  it("never sends a channel twice (an existing stamp is respected)", async () => {
    const { client } = db([booking({ reminders_sent: { email: "2026-07-26T00:00:00Z" } })]);
    const out = await sweepBookingReminders(SITE, client, NOW);
    expect(out.emailsSent).toBe(0);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("loses the claim race quietly (another pass is sending)", async () => {
    const { client } = db([booking()], [{ data: false }]);
    const out = await sweepBookingReminders(SITE, client, NOW);
    expect(out.emailsSent).toBe(0);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("skips a page with reminders off, a missing page, and a missing business", async () => {
    mockPage.mockResolvedValue({
      reminders_enabled: false,
      reminder_email_hours: 24,
      reminder_sms_hours: 2
    } as never);
    expect((await sweepBookingReminders(SITE, db([booking()]).client, NOW)).skipped).toBe(1);

    mockPage.mockResolvedValue(null as never);
    expect((await sweepBookingReminders(SITE, db([booking()]).client, NOW)).skipped).toBe(1);

    mockPage.mockResolvedValue({
      reminders_enabled: true,
      reminder_email_hours: 24,
      reminder_sms_hours: 2
    } as never);
    mockBusiness.mockResolvedValue(null as never);
    expect((await sweepBookingReminders(SITE, db([booking()]).client, NOW)).skipped).toBe(1);
  });

  it("scans page and dashboard bookings (AI, voice, and synced appointments are not opted in)", async () => {
    const { client } = db([booking()]);
    await sweepBookingReminders(SITE, client, NOW);
    const from = (client as unknown as { from: ReturnType<typeof vi.fn> }).from;
    const builder = from.mock.results[0].value as Record<string, ReturnType<typeof vi.fn>>;
    // Keyed on the provenance stamp, not the manage token: a booking whose
    // manage-link stamp failed must still be reminded. Dashboard bookings
    // share the public submit path, so they are reminded too.
    expect(builder.in.mock.calls).toContainEqual([
      "booking_source",
      ["booking_page", "dashboard"]
    ]);
  });

  it("claims both channels without either wiping the other's stamp", async () => {
    // Both due in one pass: the merge happens server-side, so the second
    // claim cannot drop the first channel's stamp (which a later pass would
    // otherwise re-send).
    const { client, claims } = db([
      booking({ start_at: new Date(NOW + 90 * 60_000).toISOString(), reminders_sent: {} })
    ]);
    const out = await sweepBookingReminders(SITE, client, NOW);
    expect(out).toMatchObject({ emailsSent: 1, textsSent: 1 });
    expect(claims).toEqual([
      { p_booking_id: "row-1", p_channel: "email" },
      { p_booking_id: "row-1", p_channel: "sms" }
    ]);
  });

  it("reminds a Spanish-speaking contact in Spanish, both channels", async () => {
    mockLanguage.mockResolvedValue({
      preferred_language: "es",
      language_source: "detected"
    } as never);
    const { client } = db([
      booking({ start_at: new Date(NOW + 90 * 60_000).toISOString(), reminders_sent: {} })
    ]);
    await sweepBookingReminders(SITE, client, NOW);
    expect(String(mockSendEmail.mock.calls[0][1].subject)).toContain("Recordatorio");
    expect(String(mockSendSms.mock.calls[0][2])).toContain("Recordatorio");
  });

  it("brands reminders with the page the booking was made on, both channels", async () => {
    mockPageById.mockResolvedValue({
      reminders_enabled: true,
      reminder_email_hours: 24,
      reminder_sms_hours: 2,
      brand_name: "Fillrate",
      logo_url: "https://cdn.example.com/fillrate.png",
      hide_powered_by: true
    } as never);
    const { client } = db([
      booking({
        booking_page_id: "page-2",
        start_at: new Date(NOW + 90 * 60_000).toISOString(),
        reminders_sent: {}
      })
    ]);
    const out = await sweepBookingReminders(SITE, client, NOW);
    expect(out).toMatchObject({ emailsSent: 1, textsSent: 1 });
    expect(mockPageById).toHaveBeenCalledWith("page-2", BIZ);
    expect(String(mockSendEmail.mock.calls[0][1].subject)).toContain("Fillrate");
    expect(String(mockSendEmail.mock.calls[0][1].subject)).not.toContain("New Coworker");
    expect(String(mockSendSms.mock.calls[0][2])).toContain("Fillrate");
    expect(String(mockSendSms.mock.calls[0][2])).not.toContain("New Coworker");
  });

  it("falls back to the primary page when the stamped page is gone", async () => {
    mockPageById.mockResolvedValue(null as never);
    await sweepBookingReminders(
      SITE,
      db([booking({ booking_page_id: "page-2" })]).client,
      NOW
    );
    expect(String(mockSendEmail.mock.calls[0][1].subject)).toContain("New Coworker");
  });

  it("brands reminders with the primary page brand when no page was stamped", async () => {
    mockPage.mockResolvedValue({
      reminders_enabled: true,
      reminder_email_hours: 24,
      reminder_sms_hours: 2,
      brand_name: "Fillrate"
    } as never);
    await sweepBookingReminders(SITE, db([booking()]).client, NOW);
    expect(mockPageById).not.toHaveBeenCalled();
    expect(String(mockSendEmail.mock.calls[0][1].subject)).toContain("Fillrate");
  });

  it("honors the stamped page's own reminder lead times, not the primary's", async () => {
    // The booking is 20 hours out. The primary page wants email at 24h
    // (due) and SMS at 2h (not due); the stamped page wants email at 1h
    // (not due) and SMS at 24h (due). Only the stamped page's windows may
    // fire, so this pass texts and does not email.
    mockPageById.mockResolvedValue({
      reminders_enabled: true,
      reminder_email_hours: 1,
      reminder_sms_hours: 24,
      brand_name: "Fillrate"
    } as never);
    const { client } = db([booking({ booking_page_id: "page-2" })]);
    const out = await sweepBookingReminders(SITE, client, NOW);
    expect(out).toMatchObject({ emailsSent: 0, textsSent: 1 });
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(mockSendSms).toHaveBeenCalledTimes(1);
  });

  it("reads the stamped page once for two bookings on it in the same pass", async () => {
    mockPageById.mockResolvedValue({
      reminders_enabled: true,
      reminder_email_hours: 24,
      reminder_sms_hours: 24,
      brand_name: "Fillrate"
    } as never);
    const { client } = db([
      booking({ id: "bk-1", booking_page_id: "page-2" }),
      booking({ id: "bk-2", booking_page_id: "page-2" })
    ]);
    const out = await sweepBookingReminders(SITE, client, NOW);
    expect(out).toMatchObject({ emailsSent: 2, textsSent: 2 });
    expect(mockPageById).toHaveBeenCalledTimes(1);
  });

  it("sends the stamped page reminder under its sender with its custom copy", async () => {
    mockPageById.mockResolvedValue({
      reminders_enabled: true,
      reminder_email_hours: 24,
      reminder_sms_hours: 2,
      brand_name: "Fillrate",
      sender_display_name: "Samantha from Fillrate",
      reply_to_email: "hello@fillrate.media",
      reminder_text: "Quick one, {relativeTime}: {date} at {time}. Move it: {rescheduleLink}"
    } as never);
    const { client } = db([
      booking({
        booking_page_id: "page-2",
        start_at: new Date(NOW + 90 * 60_000).toISOString(),
        reminders_sent: {}
      })
    ]);
    const out = await sweepBookingReminders(SITE, client, NOW);
    expect(out).toMatchObject({ emailsSent: 1, textsSent: 1 });
    expect(mockSendEmail).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        fromDisplayName: "Samantha from Fillrate",
        replyTo: "hello@fillrate.media"
      })
    );
    const emailBody = String(mockSendEmail.mock.calls[0][1].bodyText);
    expect(emailBody).toContain("Quick one,");
    expect(emailBody).not.toContain("{");
    const smsBody = String(mockSendSms.mock.calls[0][2]);
    expect(smsBody).toContain("Quick one,");
    expect(smsBody).toContain("/book/manage/");
    expect(smsBody).not.toContain("{");
  });

  it("falls back to English when the language read fails or the booking has no phone", async () => {
    mockLanguage.mockRejectedValue(new Error("db down"));
    await sweepBookingReminders(SITE, db([booking()]).client, NOW);
    expect(String(mockSendEmail.mock.calls[0][1].subject)).toContain("Reminder");

    mockSendEmail.mockClear();
    await sweepBookingReminders(
      SITE,
      db([booking({ attendee_key: "email:liz@example.com" })]).client,
      NOW
    );
    expect(String(mockSendEmail.mock.calls[0][1].subject)).toContain("Reminder");
  });

  it("never claims a channel it cannot use (no address, no phone)", async () => {
    // Claiming an unusable channel would stamp it and stop every later pass.
    const noEmail = db([booking({ attendee_email: null })]);
    await sweepBookingReminders(SITE, noEmail.client, NOW);
    expect(noEmail.claims).toEqual([]);

    const noPhone = db([
      booking({
        attendee_key: "email:liz@example.com",
        start_at: new Date(NOW + 90 * 60_000).toISOString(),
        reminders_sent: { email: "x" }
      })
    ]);
    await sweepBookingReminders(SITE, noPhone.client, NOW);
    expect(noPhone.claims).toEqual([]);
  });

  it("is a cheap no-op with nothing upcoming", async () => {
    const out = await sweepBookingReminders(SITE, db([]).client, NOW);
    expect(out).toEqual({ scanned: 0, emailsSent: 0, textsSent: 0, skipped: 0 });
    expect(mockPage).not.toHaveBeenCalled();
  });

  it("respects the STOP list and a booking with no phone", async () => {
    const soon = new Date(NOW + 90 * 60_000).toISOString();
    mockOptOut.mockResolvedValue({ ok: true, optedOut: true } as never);
    let out = await sweepBookingReminders(
      SITE,
      db([booking({ start_at: soon, reminders_sent: { email: "x" } })]).client,
      NOW
    );
    expect(out.textsSent).toBe(0);
    expect(mockSendSms).not.toHaveBeenCalled();

    // A failed opt-out read also refuses (fail closed).
    mockOptOut.mockResolvedValue({ ok: false, error: "db down" } as never);
    out = await sweepBookingReminders(
      SITE,
      db([booking({ start_at: soon, reminders_sent: { email: "x" } })]).client,
      NOW
    );
    expect(out.textsSent).toBe(0);

    mockOptOut.mockResolvedValue({ ok: true, optedOut: false } as never);
    out = await sweepBookingReminders(
      SITE,
      db([
        booking({
          start_at: soon,
          attendee_key: "email:liz@example.com",
          reminders_sent: { email: "x" }
        })
      ]).client,
      NOW
    );
    expect(out.textsSent).toBe(0);
  });

  it("skips the email for a booking with no address, and attaches a join link when there is one", async () => {
    let out = await sweepBookingReminders(
      SITE,
      db([booking({ attendee_email: null })]).client,
      NOW
    );
    expect(out.emailsSent).toBe(0);
    expect(mockSendEmail).not.toHaveBeenCalled();

    mockJoinUrl.mockResolvedValue("https://zoom.example.com/j/1?pwd=x");
    out = await sweepBookingReminders(
      SITE,
      db([booking({ zoom_meeting_id: "934123" })]).client,
      NOW
    );
    expect(out.emailsSent).toBe(1);
    expect(String(mockSendEmail.mock.calls[0][1].bodyText)).toContain("pwd=x");
  });

  it("serves a stored Meet link without a provider round trip", async () => {
    // The reason Zoom needs the round trip (a live `?pwd=` the id cannot
    // reproduce) has no Meet counterpart, so the sweep spends no call here.
    mockJoinUrl.mockClear();
    const meetUrl = "https://meet.google.com/abc-defg-hij";
    const out = await sweepBookingReminders(
      SITE,
      db([booking({ meet_join_url: meetUrl })]).client,
      NOW
    );
    expect(out.emailsSent).toBe(1);
    expect(String(mockSendEmail.mock.calls[0][1].bodyText)).toContain(meetUrl);
    expect(mockJoinUrl).not.toHaveBeenCalled();
  });

  it("prefers Zoom when a row somehow carries both", async () => {
    // Defensive: the booking core never writes both, and Zoom is the
    // provider whose link the customer was actually sent.
    mockJoinUrl.mockResolvedValue("https://zoom.example.com/j/1?pwd=x");
    const out = await sweepBookingReminders(
      SITE,
      db([
        booking({
          zoom_meeting_id: "934123",
          meet_join_url: "https://meet.google.com/abc-defg-hij"
        })
      ]).client,
      NOW
    );
    expect(out.emailsSent).toBe(1);
    expect(String(mockSendEmail.mock.calls[0][1].bodyText)).toContain("pwd=x");
  });

  it("treats a refused mailbox as not sent, and isolates a thrown booking", async () => {
    mockSendEmail.mockResolvedValue({ ok: false, detail: "email_not_connected" });
    let out = await sweepBookingReminders(SITE, db([booking()]).client, NOW);
    expect(out.emailsSent).toBe(0);
    expect(mockRecord).not.toHaveBeenCalled();

    mockSendEmail.mockRejectedValue(new Error("gmail 500"));
    out = await sweepBookingReminders(SITE, db([booking()]).client, NOW);
    expect(out.skipped).toBe(1);

    mockSendEmail.mockRejectedValue("string boom");
    out = await sweepBookingReminders(SITE, db([booking()]).client, NOW);
    expect(out.skipped).toBe(1);
  });

  it("defaults a missing duration and tolerates missing stamps", async () => {
    const { client } = db([booking({ duration_minutes: null, reminders_sent: null })]);
    const out = await sweepBookingReminders(SITE, client, NOW);
    expect(out.emailsSent).toBe(1);
    expect(String(mockSendEmail.mock.calls[0][1].bodyText)).toContain("30 minutes");
  });

  it("omits the manage line when the booking has no token", async () => {
    const { client } = db([booking({ manage_token: null })]);
    await sweepBookingReminders(SITE, client, NOW);
    expect(String(mockSendEmail.mock.calls[0][1].bodyText)).not.toContain("/book/manage/");
  });

  it("bounds one pass, and reuses the page and business per tenant", async () => {
    const { client } = db([booking({ id: "a" }), booking({ id: "b" })]);
    await sweepBookingReminders(SITE, client, NOW);
    // Two bookings, one tenant: one page read, one business read.
    expect(mockPage).toHaveBeenCalledTimes(1);
    expect(mockBusiness).toHaveBeenCalledTimes(1);
    expect(REMINDER_BATCH_LIMIT).toBeGreaterThan(0);
  });

  it("omits the manage link from the TEXT when the booking has no token", async () => {
    const { client } = db([
      booking({
        start_at: new Date(NOW + 90 * 60_000).toISOString(),
        reminders_sent: { email: "x" },
        manage_token: null
      })
    ]);
    await sweepBookingReminders(SITE, client, NOW);
    expect(String(mockSendSms.mock.calls[0][2])).not.toContain("/book/manage/");
  });

  it("reads a business with no timezone as UTC", async () => {
    mockBusiness.mockResolvedValue({ name: "New Coworker", timezone: "" } as never);
    const { client } = db([booking()]);
    await sweepBookingReminders(SITE, client, NOW);
    // The start instant rendered in UTC rather than Phoenix.
    expect(String(mockSendEmail.mock.calls[0][1].bodyText)).toMatch(/UTC|GMT/);
  });

  it("surfaces a ledger read failure and a failed claim write", async () => {
    const failingRead = {
      from: vi.fn(() => {
        const b: Record<string, unknown> = {};
        for (const m of ["select", "eq", "in", "is", "not", "gte", "lt", "order"]) {
          b[m] = vi.fn(() => b);
        }
        b.limit = vi.fn(() => Promise.resolve({ data: null, error: { message: "rls" } }));
        return b;
      }),
      rpc: vi.fn(() => Promise.resolve({ data: true, error: null }))
    } as never;
    await expect(sweepBookingReminders(SITE, failingRead, NOW)).rejects.toThrow(
      /upcomingBookings: rls/
    );

    // A failed claim is isolated to that booking, not the whole pass.
    const failingClaim = {
      from: vi.fn(() => {
        const b: Record<string, unknown> = {};
        for (const m of ["select", "eq", "in", "is", "not", "gte", "lt", "order"]) {
          b[m] = vi.fn(() => b);
        }
        b.limit = vi.fn(() => Promise.resolve({ data: [booking()], error: null }));
        return b;
      }),
      rpc: vi.fn(() => Promise.resolve({ data: null, error: { message: "denied" } }))
    } as never;
    const out = await sweepBookingReminders(SITE, failingClaim, NOW);
    expect(out.skipped).toBe(1);
    expect(out.emailsSent).toBe(0);
  });

  it("tolerates a driver that answers data: null (scan, claim, and SMS claim)", async () => {
    const nullScan = {
      from: vi.fn(() => {
        const b: Record<string, unknown> = {};
        for (const m of ["select", "eq", "in", "is", "not", "gte", "lt", "order"]) {
          b[m] = vi.fn(() => b);
        }
        b.limit = vi.fn(() => Promise.resolve({ data: null, error: null }));
        return b;
      }),
      rpc: vi.fn(() => Promise.resolve({ data: true, error: null }))
    } as never;
    expect((await sweepBookingReminders(SITE, nullScan, NOW)).scanned).toBe(0);

    // A claim whose select answers null reads as "not claimed".
    const soon = new Date(NOW + 90 * 60_000).toISOString();
    const nullClaim = db(
      [booking({ start_at: soon, reminders_sent: {} })],
      [{ data: null }, { data: null }]
    );
    const out = await sweepBookingReminders(SITE, nullClaim.client, NOW);
    expect(out.emailsSent).toBe(0);
    expect(out.textsSent).toBe(0);
  });


  it("holds a due reminder when the reschedule guard hits, notifying the owner once", async () => {
    mockGuard.mockResolvedValue({
      action: "skip",
      skipReason: "reminder_superseded_by_reschedule_request",
      signal: "per_booking_link",
      kind: "reschedule",
      matchedId: "sms-1",
      matchedAt: new Date(NOW - 60 * 60 * 1000).toISOString()
    });
    const { client, claims } = db([booking()]);
    const out = await sweepBookingReminders(SITE, client, NOW);
    expect(out).toMatchObject({ scanned: 1, emailsSent: 0, textsSent: 0, skipped: 1 });
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(mockSendSms).not.toHaveBeenCalled();
    // Only the notify-once stamp is claimed, neither reminder channel:
    // a later human confirmation can still let the remaining channel send.
    expect(claims).toEqual([{ p_booking_id: "row-1", p_channel: "reschedule_guard" }]);
    expect(mockGuardNotify).toHaveBeenCalledTimes(1);
    expect(mockGuard).toHaveBeenCalledWith(
      client,
      expect.objectContaining({ id: "row-1", phone: "+14805550177", event_id: "event-1" }),
      NOW
    );
  });

  it("a held reminder whose notify stamp is already claimed does not notify again", async () => {
    mockGuard.mockResolvedValue({
      action: "skip",
      skipReason: "reminder_superseded_by_cancelled",
      signal: "human_move_request",
      kind: "cancelled",
      matchedId: "sms-1",
      matchedAt: new Date(NOW - 60 * 60 * 1000).toISOString()
    });
    const { client } = db([booking()], [{ data: false }]);
    const out = await sweepBookingReminders(SITE, client, NOW);
    expect(out).toMatchObject({ emailsSent: 0, textsSent: 0, skipped: 1 });
    expect(mockGuardNotify).not.toHaveBeenCalled();
  });

  it("a guard lookup failure fails open and the reminder still sends", async () => {
    mockGuard.mockRejectedValue(new Error("guard down"));
    const first = await sweepBookingReminders(SITE, db([booking()]).client, NOW);
    expect(first.emailsSent).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("reschedule guard lookup failed"),
      expect.objectContaining({ bookingId: "row-1", error: "guard down" })
    );
    mockGuard.mockRejectedValue("string failure");
    const second = await sweepBookingReminders(SITE, db([booking()]).client, NOW);
    expect(second.emailsSent).toBe(1);
  });

  it("falls back to the service client", async () => {
    const { client } = db([]);
    const { createSupabaseServiceClient } = await import("@/lib/supabase/server");
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);
    expect((await sweepBookingReminders(SITE)).scanned).toBe(0);
  });
});
