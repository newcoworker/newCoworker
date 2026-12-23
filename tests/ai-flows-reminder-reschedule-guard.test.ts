/**
 * Shared reminder reschedule guard (NCPO-132): an event_start reminder
 * for a booking the business already asked to move or cancel is held,
 * tied to THIS booking by its per-booking link, its cancellation, or a
 * human move statement after the booking was made. The new booking
 * after a reschedule still gets its reminder, conditional
 * confirmations and generic booking links never hold, and lookup
 * failure is the caller's fail-open path.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  REMINDER_CANCELLED_SKIP,
  REMINDER_GUARD_FALLBACK_WINDOW_MS,
  REMINDER_HELD_LOG_EVENT,
  REMINDER_RESCHEDULE_SKIP,
  bookingRowMatchesRecipient,
  decideReminderRescheduleGuard,
  evaluateReminderRescheduleGuard,
  extractPerBookingLinks,
  humanMoveRequestKind,
  inviteeIdentityFromWindowText,
  isEventStartDedupeKey,
  isHumanConfirmation,
  isHumanGuardSource,
  messagePerBookingLink,
  reminderGuardMarkerVar,
  reminderHeldOwnerMessage,
  resolveInviteeContact,
  smsShortLinkCodes,
  type ReminderGuardInput,
  type ReminderGuardMessage
} from "../supabase/functions/_shared/ai_flows/reminder_reschedule_guard";

const RESCHEDULE_ID = "9f2c1a4b-1111-4222-8333-444455556666";
const CANCEL_ID = "8e1b0a3c-2222-4333-8444-555566667777";
const RESCHEDULE_URL = `https://calendly.com/reschedulings/${RESCHEDULE_ID}`;
const CANCEL_URL = `https://calendly.com/cancellations/${CANCEL_ID}`;
const MANAGE_TOKEN = `ncbm_${"a".repeat(64)}`;
const STARTS = "2026-12-23T17:00:00.000Z";
const ANCHOR = "2026-12-20T17:00:00.000Z";
const NOW = "2026-12-23T16:00:00.000Z";
const PHONE = "+14805550177";
const EMAIL = "invitee@example.com";

const WINDOW_TEXT = [
  "title: KYP Ads Free Strategy Call",
  `starts: ${STARTS}`,
  "organizer: owner@example.com",
  `attendee: Pat Invitee <${EMAIL}>`,
  `invitee name: Pat Invitee`,
  `invitee email: ${EMAIL}`,
  `invitee phone: ${PHONE}`,
  `reschedule link: ${RESCHEDULE_URL}`,
  `cancel link: ${CANCEL_URL}`
].join("\n");

function sms(over: Partial<ReminderGuardMessage> = {}): ReminderGuardMessage {
  return {
    id: "sms-1",
    channel: "sms",
    source: "mcp",
    body: "hello",
    createdAt: "2026-12-22T17:00:00.000Z",
    toPhone: PHONE,
    ...over
  };
}

function email(over: Partial<ReminderGuardMessage> = {}): ReminderGuardMessage {
  return {
    id: "email-1",
    channel: "email",
    source: "owner_mailbox",
    body: "hello",
    createdAt: "2026-12-22T17:00:00.000Z",
    toEmail: EMAIL,
    ...over
  };
}

function input(over: Partial<ReminderGuardInput> = {}): ReminderGuardInput {
  return {
    windowText: WINDOW_TEXT,
    eventId: "event-1",
    startsAt: STARTS,
    nowIso: NOW,
    anchorIso: ANCHOR,
    inviteePhone: PHONE,
    inviteeEmail: EMAIL,
    messages: [],
    laterBookings: [],
    ...over
  };
}

describe("extractPerBookingLinks", () => {
  it("extracts Calendly reschedule and cancel links from the trigger text", () => {
    expect(extractPerBookingLinks(WINDOW_TEXT)).toEqual([
      { url: RESCHEDULE_URL, id: RESCHEDULE_ID, kind: "reschedule" },
      { url: CANCEL_URL, id: CANCEL_ID, kind: "cancelled" }
    ]);
  });

  it("never counts generic user or event-type booking links", () => {
    const text = [
      "description: book here https://calendly.com/kyp-ads/free-strategy-call",
      "or https://www.newcoworker.com/book/kyp-ads",
      "or https://calendly.com/kyp-ads"
    ].join("\n");
    expect(extractPerBookingLinks(text)).toEqual([]);
  });

  it("extracts the booking-page manage link and a caller-supplied token", () => {
    expect(
      extractPerBookingLinks(`manage https://www.newcoworker.com/book/manage/${MANAGE_TOKEN}.`)
    ).toEqual([
      {
        url: `https://www.newcoworker.com/book/manage/${MANAGE_TOKEN}`,
        id: MANAGE_TOKEN,
        kind: "reschedule"
      }
    ]);
    expect(extractPerBookingLinks("", MANAGE_TOKEN)).toEqual([
      { url: `/book/manage/${MANAGE_TOKEN}`, id: MANAGE_TOKEN, kind: "reschedule" }
    ]);
    expect(extractPerBookingLinks("", "short")).toEqual([]);
    expect(extractPerBookingLinks("", null)).toEqual([]);
    expect(extractPerBookingLinks("")).toEqual([]);
  });

  it("extracts other provider per-booking links and labelled links", () => {
    const text = [
      "https://provider.example.com/appointments/reschedule/abc12345",
      "https://provider.example.com/cancel/xyz98765",
      "https://provider.example.com/manage/token12345",
      "reschedule link: https://unknown.example.com/x/onlylabel1",
      "cancel link: https://unknown.example.com/short",
      "https://provider.example.com/reschedule/short"
    ].join("\n");
    expect(extractPerBookingLinks(text)).toEqual([
      {
        url: "https://provider.example.com/appointments/reschedule/abc12345",
        id: "abc12345",
        kind: "reschedule"
      },
      { url: "https://provider.example.com/cancel/xyz98765", id: "xyz98765", kind: "cancelled" },
      {
        url: "https://provider.example.com/manage/token12345",
        id: "token12345",
        kind: "reschedule"
      },
      {
        url: "https://unknown.example.com/x/onlylabel1",
        id: "onlylabel1",
        kind: "reschedule"
      },
      {
        url: "https://unknown.example.com/short",
        id: "https://unknown.example.com/short",
        kind: "cancelled"
      }
    ]);
  });

  it("a generic labelled segment matches by exact URL only, never by prose", () => {
    const links = extractPerBookingLinks(
      [
        "reschedule link: https://unknown.example.com/reschedule",
        "cancel link: https://unknown.example.com/appointment",
        "reschedule link: https://unknown.example.com/manage_booking_page",
        "reschedule link: https://unknown.example.com/free-strategy-call",
        "https://provider.example.com/cancel/appointment",
        "reschedule link: https://unknown.example.com"
      ].join("\n")
    );
    expect(links.map((link) => link.id)).toEqual(links.map((link) => link.url));
    expect(
      messagePerBookingLink(
        { body: "please reschedule your appointment, manage_booking_page free-strategy-call" },
        links
      )
    ).toBeNull();
    expect(
      messagePerBookingLink({ body: "use https://unknown.example.com/reschedule" }, links)?.kind
    ).toBe("reschedule");
  });

  it("id-shaped labelled segments still match by bare id", () => {
    const links = extractPerBookingLinks(
      [
        "reschedule link: https://unknown.example.com/x/123456",
        "reschedule link: https://unknown.example.com/x/AbCdEfGhIjKlMnOp",
        "reschedule link: https://unknown.example.com/x/ncbm_abcdefghijkl",
        "reschedule link: https://unknown.example.com/x/abcdefghijklmnop"
      ].join("\n")
    );
    expect(links.map((link) => link.id)).toEqual([
      "123456",
      "AbCdEfGhIjKlMnOp",
      "ncbm_abcdefghijkl",
      "https://unknown.example.com/x/abcdefghijklmnop"
    ]);
    expect(messagePerBookingLink({ body: "your code is 123456" }, links)?.id).toBe("123456");
  });

  it("dedupes repeated links and skips unparseable URLs", () => {
    const text = `${RESCHEDULE_URL} ${RESCHEDULE_URL} https://[broken`;
    expect(extractPerBookingLinks(text)).toHaveLength(1);
  });
});

describe("messagePerBookingLink and smsShortLinkCodes", () => {
  const links = extractPerBookingLinks(WINDOW_TEXT);

  it("matches by exact URL, by bare id, and by resolved short link", () => {
    expect(messagePerBookingLink({ body: `use ${RESCHEDULE_URL}` }, links)?.kind).toBe(
      "reschedule"
    );
    expect(
      messagePerBookingLink({ body: `calendly.com/reschedulings/${RESCHEDULE_ID}` }, links)?.id
    ).toBe(RESCHEDULE_ID);
    expect(
      messagePerBookingLink(
        { body: "use https://www.newcoworker.com/s/abcd2345", resolvedUrls: [CANCEL_URL] },
        links
      )?.kind
    ).toBe("cancelled");
    expect(messagePerBookingLink({ body: "see you soon" }, links)).toBeNull();
  });

  it("extracts short-link codes once each", () => {
    expect(
      smsShortLinkCodes("a /s/abcd2345 b https://x.example.com/s/wxyz6723 c /s/abcd2345")
    ).toEqual(["abcd2345", "wxyz6723"]);
    expect(smsShortLinkCodes("no links")).toEqual([]);
  });
});

describe("humanMoveRequestKind", () => {
  it("counts business move and cancel statements", () => {
    expect(humanMoveRequestKind("Hi, we need to move our call to Friday.")).toBe("reschedule");
    expect(humanMoveRequestKind("I have to cancel our meeting tomorrow.")).toBe("cancelled");
    expect(humanMoveRequestKind("We moved your appointment to Thursday.")).toBe("reschedule");
    expect(humanMoveRequestKind("Your appointment has been cancelled.")).toBe("cancelled");
    expect(humanMoveRequestKind("Please reschedule using the link below.")).toBe("reschedule");
    expect(humanMoveRequestKind("Please pick a new time that works.")).toBe("reschedule");
    expect(humanMoveRequestKind("Can we move our call to Thursday?")).toBe("reschedule");
    expect(humanMoveRequestKind("Could you cancel the booking?")).toBe("cancelled");
    expect(humanMoveRequestKind("Let's push back our call.")).toBe("reschedule");
    expect(humanMoveRequestKind("You need to reschedule before tomorrow.")).toBe("reschedule");
    expect(humanMoveRequestKind("Need to move our call to Friday")).toBe("reschedule");
    expect(humanMoveRequestKind("Moving your appointment to Thursday.")).toBe("reschedule");
    expect(humanMoveRequestKind("We are rescheduling, sorry about that.")).toBe("reschedule");
  });

  it("never counts conditional confirmations", () => {
    expect(
      humanMoveRequestKind("You are confirmed for Tuesday. Need to reschedule? Use this link.")
    ).toBeNull();
    expect(
      humanMoveRequestKind("If you need to cancel or reschedule, let us know.")
    ).toBeNull();
    expect(humanMoveRequestKind("Want to move it? Reply and we will help.")).toBeNull();
    expect(humanMoveRequestKind("Reply C to cancel your appointment.")).toBeNull();
    expect(
      humanMoveRequestKind("To reschedule, click the link in this email.")
    ).toBeNull();
    expect(
      humanMoveRequestKind("In case you need to move the call, here is a link.")
    ).toBeNull();
    expect(humanMoveRequestKind("No need to cancel, see you Tuesday.")).toBeNull();
    expect(humanMoveRequestKind("See you Tuesday at 10.")).toBeNull();
    expect(humanMoveRequestKind("")).toBeNull();
    expect(humanMoveRequestKind("\n\n")).toBeNull();
  });

  it("a genuine late-notice statement containing if still counts", () => {
    expect(
      humanMoveRequestKind("Sorry for the late notice, if it is okay we need to move our call.")
    ).toBe("reschedule");
    expect(
      humanMoveRequestKind("Running late. If possible, we need to reschedule to Friday.")
    ).toBe("reschedule");
    expect(humanMoveRequestKind("If we move our call to Friday, does that work?")).toBe(
      "reschedule"
    );
    expect(humanMoveRequestKind("Something came up, if you can, please cancel tomorrow.")).toBe(
      "cancelled"
    );
  });

  it("hypothetical if-you-need/want framing stays excluded", () => {
    expect(humanMoveRequestKind("If you want to reschedule, use this link.")).toBeNull();
    expect(humanMoveRequestKind("If you need a new time, let us know.")).toBeNull();
    expect(humanMoveRequestKind("Should you need to cancel, reply here.")).toBeNull();
    expect(humanMoveRequestKind("Whenever you need to move it, here is a link.")).toBeNull();
    expect(humanMoveRequestKind("If rescheduling is easier, use this link.")).toBeNull();
    expect(humanMoveRequestKind("If we have to cancel, I will let you know.")).toBeNull();
    expect(
      humanMoveRequestKind("If something came up and you need to reschedule, let us know.")
    ).toBeNull();
    expect(humanMoveRequestKind("If you would like to move it, reply here.")).toBeNull();
    expect(
      humanMoveRequestKind("If Tuesday does not work, we can reschedule.")
    ).toBeNull();
    expect(
      humanMoveRequestKind("If that time doesn't work, please reschedule using the link.")
    ).toBeNull();
    expect(
      humanMoveRequestKind("Please reschedule if that time doesn't work for you.")
    ).toBeNull();
    expect(humanMoveRequestKind("If you need to, feel free to reschedule.")).toBeNull();
    // Genuine late-notice statements stay counted beside the offers.
    expect(
      humanMoveRequestKind("Something came up and we need to reschedule to Friday.")
    ).toBe("reschedule");
    expect(
      humanMoveRequestKind("If possible, we need to reschedule to Friday.")
    ).toBe("reschedule");
  });

  it("negation scopes to its verb phrase and never hides a later clause", () => {
    expect(
      humanMoveRequestKind("I am unable to keep our time and need to reschedule.")
    ).toBe("reschedule");
    expect(
      humanMoveRequestKind("I am not able to keep our time and need to reschedule.")
    ).toBe("reschedule");
    expect(
      humanMoveRequestKind("Your appointment is not cancelled and we will reschedule it.")
    ).toBe("reschedule");
    expect(humanMoveRequestKind("No need to cancel or reschedule, see you Tuesday.")).toBeNull();
    expect(humanMoveRequestKind("We will not be moving your appointment.")).toBeNull();
    expect(humanMoveRequestKind("We do not need to reschedule.")).toBeNull();
    expect(
      humanMoveRequestKind("We are not at this time going to reschedule.")
    ).toBeNull();
    expect(
      humanMoveRequestKind("We are not rescheduling, just a change of venue.")
    ).toBeNull();
    expect(
      humanMoveRequestKind("No need to cancel; the change of venue is all set.")
    ).toBeNull();
  });

  it("a real move statement counts beside a conditional offer", () => {
    expect(
      humanMoveRequestKind(
        "We need to move our call. To reschedule, click the link below."
      )
    ).toBe("reschedule");
  });
});

describe("isHumanConfirmation and isHumanGuardSource", () => {
  it("counts confirmations with no move statement", () => {
    expect(isHumanConfirmation("Confirmed for Tuesday, see you then.")).toBe(true);
    expect(isHumanConfirmation("You are all set for tomorrow.")).toBe(true);
    expect(isHumanConfirmation("Still on for 10?")).toBe(true);
    expect(isHumanConfirmation("We need to move it, see you at the new time.")).toBe(false);
    expect(isHumanConfirmation("Thanks for booking.")).toBe(false);
  });

  it("human sources are owner surfaces only", () => {
    for (const source of ["mcp", "mcp_chatgpt", "owner_manual", "dashboard_chat", "owner_scheduled"]) {
      expect(isHumanGuardSource("sms", source)).toBe(true);
    }
    for (const source of ["ai_flow", "agent_offer", "owner_notify", "api", "voice_follow_up"]) {
      expect(isHumanGuardSource("sms", source)).toBe(false);
    }
    for (const source of ["owner_mailbox", "tenant_mailbox_outbound", "dashboard_chat"]) {
      expect(isHumanGuardSource("email", source)).toBe(true);
    }
    for (const source of ["ai_flow", "booking_reminder", "notification", "owner_manual"]) {
      expect(isHumanGuardSource("email", source)).toBe(false);
    }
  });
});

describe("inviteeIdentityFromWindowText", () => {
  it("reads invitee and attendee identity, excluding the organizer", () => {
    expect(inviteeIdentityFromWindowText(WINDOW_TEXT)).toEqual({
      phones: [PHONE],
      emails: [EMAIL],
      organizerEmail: "owner@example.com",
      pairs: [{ phone: PHONE, email: EMAIL }]
    });
  });

  it("handles duplicates, bad phones, and missing lines", () => {
    const text = [
      "organizer: not-an-email",
      "attendee: Owner <owner@example.com>",
      "attendee: Owner Again <OWNER@example.com>",
      "attendee: no email here",
      "invitee email: pat@example.com",
      "invitee email: PAT@example.com",
      "invitee phone: 480-555-0177",
      "invitee phone: +14805550177",
      "invitee phone: 123"
    ].join("\n");
    expect(inviteeIdentityFromWindowText(text)).toEqual({
      phones: [PHONE],
      emails: ["owner@example.com", "pat@example.com"],
      organizerEmail: null,
      pairs: [
        { phone: PHONE, email: "pat@example.com" },
        { phone: null, email: "owner@example.com" }
      ]
    });
    expect(inviteeIdentityFromWindowText("title: x")).toEqual({
      phones: [],
      emails: [],
      organizerEmail: null,
      pairs: []
    });
  });
});

describe("isEventStartDedupeKey", () => {
  it("matches the event_start key, with and without the guest suffix", () => {
    expect(isEventStartDedupeKey(`cal:event-1:${STARTS}`, "event-1", STARTS)).toBe(true);
    expect(
      isEventStartDedupeKey(`cal:event-1:${STARTS}:guest:${EMAIL}`, "event-1", STARTS)
    ).toBe(true);
    expect(isEventStartDedupeKey("cal:event-1", "event-1", STARTS)).toBe(false);
    expect(isEventStartDedupeKey(`cal:event-1:end:${STARTS}`, "event-1", STARTS)).toBe(false);
    expect(isEventStartDedupeKey("cal:event-1:cancelled", "event-1", STARTS)).toBe(false);
    expect(isEventStartDedupeKey(`cal:other:${STARTS}`, "event-1", STARTS)).toBe(false);
  });

  it("falls back to key shape without a known event id and start", () => {
    expect(isEventStartDedupeKey(`cal:event-1:${STARTS}`)).toBe(true);
    expect(isEventStartDedupeKey(`cal:event-1:${STARTS}:guest:${EMAIL}`)).toBe(true);
    expect(isEventStartDedupeKey("cal:event-1")).toBe(false);
    expect(isEventStartDedupeKey(`cal:event-1:end:${STARTS}`)).toBe(false);
    expect(isEventStartDedupeKey("cal:event-1:cancelled")).toBe(false);
    expect(isEventStartDedupeKey("cal:event-1:not-a-time")).toBe(false);
    expect(isEventStartDedupeKey("other:event-1")).toBe(false);
    expect(isEventStartDedupeKey(`cal::${STARTS}`)).toBe(false);
    expect(isEventStartDedupeKey(`cal:event-1:${STARTS}`, "", "")).toBe(true);
    expect(isEventStartDedupeKey(`cal:event-1:${STARTS}`, null, null)).toBe(true);
  });
});

describe("decideReminderRescheduleGuard", () => {
  it("Pardeep scenario: owner MCP text with the Calendly reschedule link is held", () => {
    const decision = decideReminderRescheduleGuard(
      input({
        messages: [
          sms({
            id: "sms-pardeep",
            body: `Hi, something came up on our end. Can you move our call? ${RESCHEDULE_URL}`
          })
        ]
      })
    );
    expect(decision).toEqual({
      action: "skip",
      skipReason: REMINDER_RESCHEDULE_SKIP,
      signal: "per_booking_link",
      kind: "reschedule",
      matchedId: "sms-pardeep",
      matchedAt: "2026-12-22T17:00:00.000Z"
    });
  });

  it("a cancel link is held with the cancelled reason", () => {
    const decision = decideReminderRescheduleGuard(
      input({ messages: [sms({ body: `Please cancel here: ${CANCEL_URL}` })] })
    );
    expect(decision).toMatchObject({
      action: "skip",
      skipReason: REMINDER_CANCELLED_SKIP,
      signal: "per_booking_link",
      kind: "cancelled"
    });
  });

  it("an ai_flow send carrying this booking link is held (signal A, any source)", () => {
    const decision = decideReminderRescheduleGuard(
      input({
        messages: [sms({ source: "ai_flow", body: `Need a new time? ${RESCHEDULE_URL}` })]
      })
    );
    expect(decision).toMatchObject({ action: "skip", signal: "per_booking_link" });
  });

  it("the booking confirmation manage link never holds (booking_reminder source)", () => {
    const decision = decideReminderRescheduleGuard(
      input({
        windowText: "",
        manageToken: MANAGE_TOKEN,
        messages: [
          email({
            source: "booking_reminder",
            body: `Confirmed. Change it here: https://www.newcoworker.com/book/manage/${MANAGE_TOKEN}`
          })
        ]
      })
    );
    expect(decision).toEqual({ action: "send" });
  });

  it("a human-sent manage link holds a booking-page reminder", () => {
    const decision = decideReminderRescheduleGuard(
      input({
        windowText: "",
        manageToken: MANAGE_TOKEN,
        messages: [
          sms({
            source: "owner_manual",
            body: `Can you move it? https://www.newcoworker.com/book/manage/${MANAGE_TOKEN}`
          })
        ]
      })
    );
    expect(decision).toMatchObject({ action: "skip", signal: "per_booking_link" });
  });

  it("a generic booking link sends (not held)", () => {
    const decision = decideReminderRescheduleGuard(
      input({
        messages: [
          sms({ body: "Book a time here: https://calendly.com/kyp-ads/free-strategy-call" })
        ]
      })
    );
    expect(decision).toEqual({ action: "send" });
  });

  it("a conditional confirmation sends (not held)", () => {
    const decision = decideReminderRescheduleGuard(
      input({
        messages: [
          sms({
            source: "owner_manual",
            body: "You are confirmed for tomorrow. Need to reschedule? Reply and let us know."
          })
        ]
      })
    );
    expect(decision).toEqual({ action: "send" });
  });

  it("owner move phrase with an anchor is held via signal C", () => {
    const decision = decideReminderRescheduleGuard(
      input({
        messages: [sms({ body: "Hi, we need to move our call to Friday, sorry." })]
      })
    );
    expect(decision).toMatchObject({
      action: "skip",
      skipReason: REMINDER_RESCHEDULE_SKIP,
      signal: "human_move_request"
    });
  });

  it("owner move phrase without an anchor sends (signal C skipped)", () => {
    const decision = decideReminderRescheduleGuard(
      input({
        anchorIso: null,
        messages: [sms({ body: "Hi, we need to move our call to Friday, sorry." })]
      })
    );
    expect(decision).toEqual({ action: "send" });
  });

  it("signal A without an anchor uses the starts-minus-30d window", () => {
    const inside = new Date(Date.parse(STARTS) - REMINDER_GUARD_FALLBACK_WINDOW_MS).toISOString();
    const outside = new Date(
      Date.parse(STARTS) - REMINDER_GUARD_FALLBACK_WINDOW_MS - 1000
    ).toISOString();
    expect(
      decideReminderRescheduleGuard(
        input({
          anchorIso: null,
          messages: [sms({ body: RESCHEDULE_URL, createdAt: inside })]
        })
      )
    ).toMatchObject({ action: "skip", signal: "per_booking_link" });
    expect(
      decideReminderRescheduleGuard(
        input({
          anchorIso: null,
          messages: [sms({ body: RESCHEDULE_URL, createdAt: outside })]
        })
      )
    ).toEqual({ action: "send" });
  });

  it("cancelled_at is held via signal B, with no messages at all", () => {
    const decision = decideReminderRescheduleGuard(
      input({ cancelledAt: "2026-12-22T18:00:00.000Z", cancelledId: "booking-row-1" })
    );
    expect(decision).toEqual({
      action: "skip",
      skipReason: REMINDER_CANCELLED_SKIP,
      signal: "cancelled_booking",
      kind: "cancelled",
      matchedId: "booking-row-1",
      matchedAt: "2026-12-22T18:00:00.000Z"
    });
  });

  it("a future or unparseable cancellation does not hold", () => {
    expect(
      decideReminderRescheduleGuard(
        input({ cancelledAt: "2026-12-24T00:00:00.000Z", cancelledId: "x" })
      )
    ).toEqual({ action: "send" });
    expect(decideReminderRescheduleGuard(input({ cancelledAt: "junk" }))).toEqual({
      action: "send"
    });
    expect(decideReminderRescheduleGuard(input({ cancelledAt: null }))).toEqual({
      action: "send"
    });
    expect(
      decideReminderRescheduleGuard(
        input({ cancelledAt: "2026-12-22T18:00:00.000Z", cancelledId: null })
      )
    ).toMatchObject({ action: "skip", matchedId: "" });
  });

  it("Sep 23 style: the new booking after a reschedule still gets its reminder", () => {
    // The reschedule link sent for the OLD booking does not tie to the
    // new booking: its windowText carries different per-booking links,
    // and its anchor is after the old move request.
    const newReschedule = "https://calendly.com/reschedulings/aaaa1111-2222-4333-8444-555566667777";
    const decision = decideReminderRescheduleGuard(
      input({
        windowText: WINDOW_TEXT.replace(RESCHEDULE_URL, newReschedule),
        eventId: "event-2",
        anchorIso: "2026-12-22T18:00:00.000Z",
        messages: [
          sms({
            body: `Can you move our call? ${RESCHEDULE_URL}`,
            createdAt: "2026-12-22T17:00:00.000Z"
          })
        ]
      })
    );
    expect(decision).toEqual({ action: "send" });
  });

  it("a human confirmation after the match supersedes and sends", () => {
    const decision = decideReminderRescheduleGuard(
      input({
        messages: [
          sms({ id: "sms-move", body: `Can you move it? ${RESCHEDULE_URL}` }),
          sms({
            id: "sms-confirm",
            source: "owner_manual",
            body: "Actually the original time still works, confirmed for tomorrow.",
            createdAt: "2026-12-22T19:00:00.000Z"
          })
        ]
      })
    );
    expect(decision).toEqual({ action: "send" });
  });

  it("a later confirmation never revives a cancelled booking", () => {
    for (const body of ["See you Tuesday.", "Looking forward to seeing you then."]) {
      const decision = decideReminderRescheduleGuard(
        input({
          cancelledAt: "2026-12-22T18:00:00.000Z",
          cancelledId: "booking-row-1",
          messages: [
            sms({
              id: "sms-confirm",
              source: "owner_manual",
              body,
              createdAt: "2026-12-22T19:00:00.000Z"
            })
          ]
        })
      );
      expect(decision).toMatchObject({
        action: "skip",
        skipReason: REMINDER_CANCELLED_SKIP,
        signal: "cancelled_booking"
      });
    }
  });

  it("a confirmation before a later signal does not supersede it", () => {
    const decision = decideReminderRescheduleGuard(
      input({
        messages: [
          sms({
            id: "sms-confirm",
            source: "owner_manual",
            body: "Confirmed for tomorrow.",
            createdAt: "2026-12-21T17:00:00.000Z"
          }),
          sms({ id: "sms-move", body: `Can you move it? ${RESCHEDULE_URL}` })
        ]
      })
    );
    expect(decision).toMatchObject({ action: "skip", matchedId: "sms-move" });
  });

  it("a later booking supersedes a phrase-only match, not a link-tied match", () => {
    const later = [
      {
        id: "booking-2",
        eventId: "event-2",
        createdAt: "2026-12-22T20:00:00.000Z",
        startAt: "2026-12-24T17:00:00.000Z"
      }
    ];
    expect(
      decideReminderRescheduleGuard(
        input({
          messages: [sms({ body: "We need to move our call." })],
          laterBookings: later
        })
      )
    ).toEqual({ action: "send" });
    // The rebooking after this booking's own reschedule link is the
    // reschedule happening: the original reminder stays held.
    expect(
      decideReminderRescheduleGuard(
        input({
          messages: [sms({ body: `Move it here: ${RESCHEDULE_URL}` })],
          laterBookings: later
        })
      )
    ).toMatchObject({ action: "skip", signal: "per_booking_link" });
    // A later booking for the same start slot supersedes even a link.
    expect(
      decideReminderRescheduleGuard(
        input({
          messages: [sms({ body: `Move it here: ${RESCHEDULE_URL}` })],
          laterBookings: [{ ...later[0], startAt: STARTS }]
        })
      )
    ).toEqual({ action: "send" });
  });

  it("later bookings that are this event, earlier, future, or undated do not supersede", () => {
    const phrase = [sms({ body: "We need to move our call." })];
    const base = { messages: phrase };
    expect(
      decideReminderRescheduleGuard(
        input({
          ...base,
          laterBookings: [
            { id: "b", eventId: "event-1", createdAt: "2026-12-22T20:00:00.000Z" }
          ]
        })
      )
    ).toMatchObject({ action: "skip" });
    expect(
      decideReminderRescheduleGuard(
        input({
          ...base,
          laterBookings: [
            { id: "b", eventId: null, createdAt: "2026-12-22T16:00:00.000Z" }
          ]
        })
      )
    ).toMatchObject({ action: "skip" });
    expect(
      decideReminderRescheduleGuard(
        input({
          ...base,
          laterBookings: [
            { id: "b", eventId: null, createdAt: "2026-12-24T20:00:00.000Z" }
          ]
        })
      )
    ).toMatchObject({ action: "skip" });
    expect(
      decideReminderRescheduleGuard(
        input({ ...base, laterBookings: [{ id: "b", eventId: null, createdAt: "junk" }] })
      )
    ).toMatchObject({ action: "skip" });
    expect(
      decideReminderRescheduleGuard(
        input({
          messages: [sms({ body: RESCHEDULE_URL })],
          laterBookings: [
            { id: "b", eventId: "event-2", createdAt: "2026-12-22T20:00:00.000Z", startAt: null }
          ]
        })
      )
    ).toMatchObject({ action: "skip" });
  });

  it("a later booking supersedes a phrase match with no event id known", () => {
    const decision = decideReminderRescheduleGuard(
      input({
        eventId: undefined,
        messages: [sms({ body: "We need to move our call." })],
        laterBookings: [
          { id: "b", eventId: "event-2", createdAt: "2026-12-22T20:00:00.000Z" }
        ]
      })
    );
    expect(decision).toEqual({ action: "send" });
  });

  it("messages outside the window, to someone else, or undated never match", () => {
    expect(
      decideReminderRescheduleGuard(
        input({
          messages: [
            sms({ body: RESCHEDULE_URL, createdAt: "2026-12-19T17:00:00.000Z" }),
            sms({ id: "sms-2", body: RESCHEDULE_URL, createdAt: "2026-12-24T17:00:00.000Z" }),
            sms({ id: "sms-3", body: RESCHEDULE_URL, createdAt: "junk" }),
            sms({ id: "sms-4", body: RESCHEDULE_URL, toPhone: "+14805550999" }),
            email({ id: "email-2", body: RESCHEDULE_URL, toEmail: "other@example.com" })
          ]
        })
      )
    ).toEqual({ action: "send" });
  });

  it("phone or email match either suffices, with E.164 normalization", () => {
    expect(
      decideReminderRescheduleGuard(
        input({
          inviteePhone: "480-555-0177",
          inviteeEmail: null,
          messages: [sms({ body: RESCHEDULE_URL, toPhone: "4805550177" })]
        })
      )
    ).toMatchObject({ action: "skip" });
    expect(
      decideReminderRescheduleGuard(
        input({
          inviteePhone: null,
          inviteeEmail: "INVITEE@example.com",
          messages: [email({ body: RESCHEDULE_URL })]
        })
      )
    ).toMatchObject({ action: "skip" });
    // No invitee identity known: the caller's lookup already scoped
    // the rows to the recipient, so they still count.
    expect(
      decideReminderRescheduleGuard(
        input({
          inviteePhone: null,
          inviteeEmail: "not-an-email",
          messages: [sms({ body: RESCHEDULE_URL, toPhone: null, toEmail: null })]
        })
      )
    ).toMatchObject({ action: "skip" });
    expect(
      decideReminderRescheduleGuard(
        input({
          inviteePhone: PHONE,
          inviteeEmail: null,
          messages: [sms({ body: RESCHEDULE_URL, toPhone: null, toEmail: null })]
        })
      )
    ).toMatchObject({ action: "skip" });
  });

  it("non-human sources never count for signal C", () => {
    for (const source of ["ai_flow", "agent_offer", "booking_reminder", "notification"]) {
      expect(
        decideReminderRescheduleGuard(
          input({
            messages: [
              sms({ source, body: "We need to move our call." }),
              email({ id: `e-${source}`, source, body: "We need to move our call." })
            ]
          })
        )
      ).toEqual({ action: "send" });
    }
  });

  it("the latest signal wins, with cancellation breaking ties", () => {
    const at = "2026-12-22T17:00:00.000Z";
    const decision = decideReminderRescheduleGuard(
      input({
        cancelledAt: at,
        cancelledId: "booking-row-1",
        messages: [sms({ body: `Move it: ${RESCHEDULE_URL}`, createdAt: at })]
      })
    );
    expect(decision).toMatchObject({ signal: "cancelled_booking", kind: "cancelled" });
    const laterLink = decideReminderRescheduleGuard(
      input({
        cancelledAt: at,
        cancelledId: "booking-row-1",
        messages: [
          sms({ body: `Move it: ${RESCHEDULE_URL}`, createdAt: "2026-12-22T18:00:00.000Z" })
        ]
      })
    );
    expect(laterLink).toMatchObject({ signal: "per_booking_link" });
  });

  it("unparseable start or now fails open", () => {
    expect(decideReminderRescheduleGuard(input({ startsAt: "junk" }))).toEqual({
      action: "send"
    });
    expect(decideReminderRescheduleGuard(input({ nowIso: "junk" }))).toEqual({
      action: "send"
    });
    expect(
      decideReminderRescheduleGuard(
        input({ anchorIso: "junk", messages: [sms({ body: RESCHEDULE_URL })] })
      )
    ).toMatchObject({ action: "skip" });
  });
});

describe("evaluateReminderRescheduleGuard", () => {
  it("resolves the anchor first, then loads the window", async () => {
    const windows: string[] = [];
    const decision = await evaluateReminderRescheduleGuard(
      {
        windowText: WINDOW_TEXT,
        eventId: "event-1",
        startsAt: STARTS,
        nowIso: NOW,
        inviteePhone: PHONE,
        inviteeEmail: EMAIL
      },
      {
        loadAnchor: async () => ({ anchorIso: ANCHOR, manageToken: null }),
        loadMessages: async (windowStartIso) => {
          windows.push(windowStartIso);
          return [sms({ body: `Move it: ${RESCHEDULE_URL}` })];
        },
        loadLaterBookings: async (windowStartIso) => {
          windows.push(windowStartIso);
          return [];
        }
      }
    );
    expect(decision).toMatchObject({ action: "skip", signal: "per_booking_link" });
    expect(windows).toEqual([ANCHOR, ANCHOR]);
  });

  it("without an anchor the window is starts minus 30 days", async () => {
    let window = "";
    const decision = await evaluateReminderRescheduleGuard(
      {
        windowText: "",
        manageToken: MANAGE_TOKEN,
        startsAt: STARTS,
        nowIso: NOW,
        inviteePhone: PHONE
      },
      {
        loadAnchor: async () => ({
          anchorIso: null,
          cancelledAt: null,
          cancelledId: null,
          manageToken: null
        }),
        loadMessages: async (windowStartIso) => {
          window = windowStartIso;
          return [];
        },
        loadLaterBookings: async () => []
      }
    );
    expect(decision).toEqual({ action: "send" });
    expect(window).toBe(
      new Date(Date.parse(STARTS) - REMINDER_GUARD_FALLBACK_WINDOW_MS).toISOString()
    );
  });

  it("lookup errors propagate so the caller can fail open", async () => {
    await expect(
      evaluateReminderRescheduleGuard(
        { windowText: WINDOW_TEXT, startsAt: STARTS, nowIso: NOW },
        {
          loadAnchor: async () => {
            throw new Error("lookup down");
          },
          loadMessages: async () => [],
          loadLaterBookings: async () => []
        }
      )
    ).rejects.toThrow("lookup down");
  });
});

describe("marker and owner wording", () => {
  it("marker var is per recipient", () => {
    expect(reminderGuardMarkerVar(PHONE)).toBe(`__reminder_reschedule_guard:${PHONE}`);
    expect(REMINDER_HELD_LOG_EVENT).toBe("ai_flow_reminder_held_reschedule_requested");
  });

  it("owner message names the hold reason", () => {
    expect(
      reminderHeldOwnerMessage({ who: "Pat", kind: "reschedule", startsAtLabel: "Tue 10 AM" })
    ).toContain("a reschedule was already requested");
    expect(reminderHeldOwnerMessage({ who: "Pat", kind: "cancelled" })).toContain(
      "the booking was cancelled"
    );
    expect(
      reminderHeldOwnerMessage({ who: "Pat", kind: "reschedule", startsAtLabel: "" })
    ).not.toContain("()");
    expect(
      reminderHeldOwnerMessage({ who: "Pat", kind: "reschedule", startsAtLabel: null })
    ).toContain("Reminder held for Pat:");
  });
});

describe("resolveInviteeContact", () => {
  const otherPhone = "+14805550199";
  const otherEmail = "other@example.com";
  const pairs = [
    { phone: PHONE, email: EMAIL },
    { phone: otherPhone, email: otherEmail }
  ];
  const known = { knownPhones: [PHONE, otherPhone], knownEmails: [EMAIL, otherEmail] };

  it("an SMS recipient gets only the email paired with their phone", () => {
    expect(resolveInviteeContact({ recipientPhone: otherPhone, pairs, ...known })).toEqual({
      phone: otherPhone,
      email: otherEmail
    });
    expect(resolveInviteeContact({ recipientPhone: PHONE, pairs, ...known })).toEqual({
      phone: PHONE,
      email: EMAIL
    });
  });

  it("an SMS recipient with no paired email stays unset in a multi-guest run", () => {
    expect(
      resolveInviteeContact({
        recipientPhone: otherPhone,
        pairs: [{ phone: PHONE, email: EMAIL }],
        ...known
      })
    ).toEqual({ phone: otherPhone, email: null });
    expect(
      resolveInviteeContact({
        recipientPhone: otherPhone,
        pairs: [{ phone: otherPhone, email: null }],
        ...known
      })
    ).toEqual({ phone: otherPhone, email: null });
  });

  it("a paired email outside the known set is not attached", () => {
    expect(
      resolveInviteeContact({
        recipientPhone: PHONE,
        pairs: [{ phone: PHONE, email: "organizer@example.com" }],
        knownPhones: [PHONE, otherPhone],
        knownEmails: [EMAIL, otherEmail]
      })
    ).toEqual({ phone: PHONE, email: null });
  });

  it("the sole known phone and email pair together", () => {
    expect(
      resolveInviteeContact({
        recipientPhone: PHONE,
        pairs: [],
        knownPhones: [PHONE],
        knownEmails: [EMAIL]
      })
    ).toEqual({ phone: PHONE, email: EMAIL });
    expect(
      resolveInviteeContact({
        recipientPhone: otherPhone,
        pairs: [],
        knownPhones: [PHONE],
        knownEmails: [EMAIL]
      })
    ).toEqual({ phone: otherPhone, email: null });
  });

  it("a single known identity on the other channel pairs with the recipient", () => {
    expect(
      resolveInviteeContact({
        recipientPhone: otherPhone,
        pairs: [{ phone: null, email: EMAIL }],
        knownPhones: [],
        knownEmails: [EMAIL]
      })
    ).toEqual({ phone: otherPhone, email: EMAIL });
    expect(
      resolveInviteeContact({
        recipientPhone: otherPhone,
        pairs: [],
        knownPhones: [],
        knownEmails: [EMAIL, otherEmail]
      })
    ).toEqual({ phone: otherPhone, email: null });
    expect(
      resolveInviteeContact({
        recipientEmail: otherEmail,
        pairs: [{ phone: PHONE, email: null }],
        knownPhones: [PHONE],
        knownEmails: []
      })
    ).toEqual({ phone: PHONE, email: otherEmail });
    expect(
      resolveInviteeContact({
        recipientEmail: otherEmail,
        pairs: [],
        knownPhones: [PHONE, otherPhone],
        knownEmails: []
      })
    ).toEqual({ phone: null, email: otherEmail });
  });

  it("an email recipient gets only the phone paired with their email", () => {
    expect(resolveInviteeContact({ recipientEmail: otherEmail, pairs, ...known })).toEqual({
      phone: otherPhone,
      email: otherEmail
    });
    expect(
      resolveInviteeContact({
        recipientEmail: otherEmail,
        pairs: [{ phone: PHONE, email: EMAIL }],
        ...known
      })
    ).toEqual({ phone: null, email: otherEmail });
    expect(
      resolveInviteeContact({
        recipientEmail: otherEmail,
        pairs: [{ phone: null, email: otherEmail }],
        ...known
      })
    ).toEqual({ phone: null, email: otherEmail });
    expect(
      resolveInviteeContact({
        recipientEmail: EMAIL,
        pairs: [{ phone: otherPhone, email: EMAIL }],
        knownPhones: [PHONE],
        knownEmails: [EMAIL, otherEmail]
      })
    ).toEqual({ phone: null, email: EMAIL });
    expect(
      resolveInviteeContact({
        recipientEmail: EMAIL,
        pairs: [],
        knownPhones: [PHONE],
        knownEmails: [EMAIL]
      })
    ).toEqual({ phone: PHONE, email: EMAIL });
    expect(
      resolveInviteeContact({
        recipientEmail: otherEmail,
        pairs: [],
        knownPhones: [PHONE],
        knownEmails: [EMAIL]
      })
    ).toEqual({ phone: null, email: otherEmail });
  });

  it("a pair counts when no known set constrains it, and raw values normalize", () => {
    expect(
      resolveInviteeContact({
        recipientPhone: "480-555-0177",
        pairs: [{ phone: PHONE, email: "INVITEE@example.com" }],
        knownPhones: [],
        knownEmails: []
      })
    ).toEqual({ phone: PHONE, email: EMAIL });
    expect(
      resolveInviteeContact({
        recipientEmail: "INVITEE@example.com",
        pairs: [{ phone: "480-555-0177", email: EMAIL }],
        knownPhones: [],
        knownEmails: []
      })
    ).toEqual({ phone: PHONE, email: EMAIL });
  });

  it("both channels set pass through, neither or invalid stays unset", () => {
    expect(
      resolveInviteeContact({
        recipientPhone: PHONE,
        recipientEmail: EMAIL,
        pairs: [],
        knownPhones: [],
        knownEmails: []
      })
    ).toEqual({ phone: PHONE, email: EMAIL });
    expect(
      resolveInviteeContact({
        recipientPhone: "123",
        recipientEmail: "not-an-email",
        pairs: [{ phone: "123", email: "junk" }],
        knownPhones: ["123"],
        knownEmails: ["junk"]
      })
    ).toEqual({ phone: null, email: null });
    expect(
      resolveInviteeContact({ pairs: [], knownPhones: [], knownEmails: [] })
    ).toEqual({ phone: null, email: null });
  });
});

describe("bookingRowMatchesRecipient", () => {
  it("matches by phone attendee_key", () => {
    expect(
      bookingRowMatchesRecipient({ attendeeKey: `phone:${PHONE}` }, PHONE, EMAIL)
    ).toBe(true);
    expect(
      bookingRowMatchesRecipient({ attendeeKey: "phone:+14805550199" }, PHONE, null)
    ).toBe(false);
  });

  it("matches by email attendee_key and attendee_email", () => {
    expect(
      bookingRowMatchesRecipient({ attendeeKey: `email:${EMAIL}` }, null, EMAIL)
    ).toBe(true);
    expect(
      bookingRowMatchesRecipient(
        { attendeeKey: "phone:+14805550199", attendeeEmail: "INVITEE@example.com" },
        PHONE,
        EMAIL
      )
    ).toBe(true);
    expect(
      bookingRowMatchesRecipient(
        { attendeeKey: "email:other@example.com", attendeeEmail: "other@example.com" },
        PHONE,
        EMAIL
      )
    ).toBe(false);
  });

  it("another guest's row and identity-less rows never match", () => {
    expect(
      bookingRowMatchesRecipient(
        { attendeeKey: "phone:+14805550199", attendeeEmail: "other@example.com" },
        PHONE,
        EMAIL
      )
    ).toBe(false);
    expect(bookingRowMatchesRecipient({ attendeeKey: "name:pat" }, PHONE, EMAIL)).toBe(false);
    expect(bookingRowMatchesRecipient({}, PHONE, EMAIL)).toBe(false);
    expect(
      bookingRowMatchesRecipient({ attendeeKey: `phone:${PHONE}` }, null, null)
    ).toBe(false);
    expect(
      bookingRowMatchesRecipient({ attendeeKey: `email:${EMAIL}` }, "123", "junk")
    ).toBe(false);
  });
});

describe("worker wiring pins", () => {
  const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
  const guardFn = worker.slice(
    worker.indexOf("async function reminderGuardStepSkip"),
    worker.indexOf("/** The pre-send gate must answer")
  );

  it("post-decision persistence runs outside the fail-open catch", () => {
    const skipStamp = guardFn.indexOf("scope.vars[markerVar] = decision.skipReason;");
    expect(skipStamp).toBeGreaterThan(-1);
    const lookupSection = guardFn.slice(0, skipStamp);
    const postDecision = guardFn.slice(skipStamp);
    // The fail-open send stamp lives in the lookup catch, before the
    // skip stamp; nothing after the skip stamp may stamp send again.
    expect(lookupSection).toContain("reminder reschedule guard lookup failed");
    expect(postDecision).not.toContain("REMINDER_GUARD_SEND");
    expect(postDecision).toContain("appendActionTaken(");
    expect(postDecision).toContain("await systemLog(supabase, {");
    expect(postDecision).toContain("await telemetryRecord(supabase, REMINDER_HELD_LOG_EVENT");
    expect(postDecision).toContain("await notifyOwnerStep(supabase, run, index, {");
    expect(postDecision).toContain("reminder stays held");
  });

  it("cancelled_at is scoped to the recipient's booking row", () => {
    expect(worker).toContain("attendee_key,attendee_email");
    expect(worker).toContain("bookingRowMatchesRecipient(");
    const anchor = worker.slice(
      worker.indexOf("const loadAnchor"),
      worker.indexOf("const loadMessages")
    );
    expect(anchor.indexOf("bookingRowMatchesRecipient(")).toBeLessThan(
      anchor.indexOf("considerCancelled(row.cancelled_at, row.id)")
    );
  });

  it("the invitee contact resolves by pairing, never first collected", () => {
    expect(worker).toContain("resolveInviteeContact({");
    expect(worker).not.toContain("[...emails][0]");
    expect(worker).not.toContain("[...phones][0]");
  });
});
