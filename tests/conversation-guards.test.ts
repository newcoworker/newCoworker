import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PARTNER_STAFF_SAFE_SUMMARY,
  PARTNER_STAFF_SUMMARY_INSTRUCTION,
  UNBACKED_EMAIL_SENTENCE,
  assistantEmailSucceeded,
  callbackPromiseWithoutClearConsent,
  classifyInboundHold,
  emailSendClaimReason,
  isClearSchedulingConsent,
  partnerStaffFromTranscript,
  partnerStaffSelfId,
  partnerStaffSummaryOrSafe,
  promisesSpecificCallback,
  rewriteUnbackedEmailClaim,
  schedulingTurnIsBlocked
} from "../supabase/functions/_shared/conversation_guards";

describe("classifyInboundHold", () => {
  it("holds an angry complaint and a partner portal reminder, and answers ordinary texts", () => {
    expect(classifyInboundHold("")).toBeNull();
    expect(classifyInboundHold("   ")).toBeNull();
    expect(
      classifyInboundHold(
        "the service was pathetic. I will provide a very discouraging review of this company."
      )?.kind
    ).toBe("complaint");
    expect(classifyInboundHold("This is outrageous and unacceptable.")?.kind).toBe("complaint");
    expect(
      classifyInboundHold("Reminder from Clever: please update your portal status for Smith.")?.kind
    ).toBe("partner_portal_reminder");
    expect(
      classifyInboundHold("HomeLight portal update: log in to review the new referral.")?.kind
    ).toBe("partner_portal_reminder");
    expect(classifyInboundHold("I found you on Clever and want a listing appointment.")).toBeNull();
    expect(classifyInboundHold("I found you on Clever, please update me when you can.")).toBeNull();
    expect(classifyInboundHold("Is this a scam?")).toBeNull();
    expect(classifyInboundHold("The other plumber was pathetic.")).toBeNull();
    expect(classifyInboundHold("Running ads now, zero anything from them.")).toBeNull();
    expect(classifyInboundHold("I'd love to leave you a 5 star review")).toBeNull();
    expect(classifyInboundHold("happy to write a review")).toBeNull();
    expect(classifyInboundHold("how do I leave a review?")).toBeNull();
    expect(classifyInboundHold("I will leave a bad Google review")).toMatchObject({ kind: "complaint" });
    expect(classifyInboundHold("This deserves a negative Yelp review.")).toMatchObject({ kind: "complaint" });
    expect(classifyInboundHold("Expect a poor review from me.")).toMatchObject({ kind: "complaint" });
    expect(classifyInboundHold("I will leave a zero-star review.")).toMatchObject({ kind: "complaint" });
  });
});

describe("partner staff", () => {
  it("recognizes Clever and HomeLight staff and ignores a lead who only mentions the site", () => {
    expect(partnerStaffSelfId("")).toBeNull();
    expect(partnerStaffSelfId("I'm with clever")?.partner).toBe("Clever");
    expect(partnerStaffSelfId("This is Dana from Clever")?.partner).toBe("Clever");
    expect(partnerStaffSelfId("calling from Clever")?.partner).toBe("Clever");
    expect(partnerStaffSelfId("I work for HomeLight")?.partner).toBe("HomeLight");
    expect(partnerStaffSelfId("I'm with Home Light")?.partner).toBe("HomeLight");
    expect(partnerStaffSelfId("I found you on Clever")).toBeNull();
    expect(partnerStaffSelfId("I'm a seller from Clever")).toBeNull();
    expect(partnerStaffSelfId("I am working with Clever")).toBeNull();
    expect(partnerStaffSelfId("I'm a homeowner with HomeLight")).toBeNull();
    expect(partnerStaffSelfId("I work with Clever")).toBeNull();
    expect(partnerStaffSelfId("I'm Dana from Clever")?.partner).toBe("Clever");
    expect(partnerStaffSelfId("I am Dana Smith from HomeLight")?.partner).toBe("HomeLight");
    expect(partnerStaffSelfId("Yeah. This is Dana Smith from Clever")?.partner).toBe("Clever");
    expect(partnerStaffFromTranscript("Caller: This is Dana from Clever")?.partner).toBe("Clever");
    expect(partnerStaffSelfId("I'm a Clever rep")?.partner).toBe("Clever");
    expect(partnerStaffSelfId("I got a call from Clever, they said you'd reach out")).toBeNull();
    expect(partnerStaffSelfId("the Clever rep told me to call you")).toBeNull();
    expect(partnerStaffSelfId("I'm with Clever, they told me to call you")).toBeNull();
    expect(partnerStaffSelfId("I'm with Clever, that's my team")?.partner).toBe("Clever");
    expect(partnerStaffSelfId("I'm with HomeLight, they're sending the file")).toBeNull();
    expect(partnerStaffSelfId("I'm with Clever, they're the ones who called me")).toBeNull();
    expect(partnerStaffSelfId("a call from HomeLight")).toBeNull();
  });

  it("reads caller lines and ignores the assistant", () => {
    expect(
      partnerStaffFromTranscript("AI: Are you with Clever?\nClient: I'm with clever.")?.partner
    ).toBe("Clever");
    expect(partnerStaffFromTranscript("I'm with HomeLight")).toMatchObject({ partner: "HomeLight" });
    expect(partnerStaffFromTranscript("AI: hello there")).toBeNull();
  });

  it("replaces a summary that calls partner staff a new lead", () => {
    expect(partnerStaffSummaryOrSafe("")).toBe(PARTNER_STAFF_SAFE_SUMMARY);
    expect(partnerStaffSummaryOrSafe("New lead, the team missed the warm handoff.")).toBe(
      PARTNER_STAFF_SAFE_SUMMARY
    );
    expect(partnerStaffSummaryOrSafe("Clever staff called about a portal status.")).toBe(
      "Clever staff called about a portal status."
    );
    expect(PARTNER_STAFF_SUMMARY_INSTRUCTION).toContain("not as a homeowner");
  });
});

describe("email send claims", () => {
  it("rewrites a past-tense email claim only when no send succeeded", () => {
    expect(emailSendClaimReason("I just emailed the link.")).toBe("email_send_claim");
    expect(emailSendClaimReason("I sent you an email with the details.")).toBe("email_send_claim");
    expect(emailSendClaimReason("Did I email the link?")).toBeNull();
    expect(emailSendClaimReason("I will email you the link.")).toBeNull();
    expect(emailSendClaimReason("I emailed you yesterday.")).toBeNull();
    expect(emailSendClaimReason("I've emailed you the link.")).toBe("email_send_claim");
    expect(emailSendClaimReason("I've sent you an email.")).toBe("email_send_claim");
    expect(emailSendClaimReason("I've emailed you yesterday.")).toBeNull();
    expect(emailSendClaimReason("I've emailed the last confirmation.")).toBe("email_send_claim");
    expect(emailSendClaimReason("I've emailed you last week.")).toBeNull();
    expect(emailSendClaimReason("I've emailed you last Friday.")).toBeNull();
    expect(emailSendClaimReason("I've emailed you last weekend.")).toBeNull();
    expect(emailSendClaimReason("I just sent you a text.")).toBeNull();
    expect(emailSendClaimReason("I just sent you the booking link.")).toBeNull();
    expect(emailSendClaimReason("I just sent the details over.")).toBeNull();
    expect(emailSendClaimReason("I just sent you an email.")).toBe("email_send_claim");
    expect(emailSendClaimReason("")).toBeNull();
    expect(emailSendClaimReason("   ")).toBeNull();
    expect(rewriteUnbackedEmailClaim("I just emailed the link.", true)).toEqual({ // pragma: allowlist secret
      text: "I just emailed the link.",
      rewritten: false
    });
    expect(rewriteUnbackedEmailClaim("See you then.", false)).toEqual({
      text: "See you then.",
      rewritten: false
    });
    expect(rewriteUnbackedEmailClaim("I just emailed the link. Talk soon.", false)).toEqual({
      text: `${UNBACKED_EMAIL_SENTENCE} Talk soon.`,
      rewritten: true // pragma: allowlist secret
    });
  });

  it("counts only an assistant outbound row at or after the turn", () => {
    const since = Date.parse("2026-12-11T18:00:00.000Z");
    expect(assistantEmailSucceeded(null, since)).toBe(false);
    expect(
      assistantEmailSucceeded(
        [{ source: "sms_assistant", direction: "inbound", created_at: "2026-12-11T18:01:00.000Z" }],
        since
      )
    ).toBe(false);
    expect(
      assistantEmailSucceeded(
        [{ source: "flow", direction: "outbound", created_at: "2026-12-11T18:01:00.000Z" }],
        since
      )
    ).toBe(false);
    expect(assistantEmailSucceeded([{ source: "sms_assistant", created_at: "not-a-date" }], since)).toBe(
      false
    );
    expect(
      assistantEmailSucceeded(
        [
          {
            source: "voice_assistant",
            direction: "outbound",
            created_at: "2026-12-11T18:02:00.000Z"
          }
        ],
        since
      )
    ).toBe(true); // pragma: allowlist secret
    expect(assistantEmailSucceeded([{ direction: "outbound", created_at: "2026-12-11T18:02:00.000Z" }], since)).toBe(
      false
    );
    expect(
      assistantEmailSucceeded([{ source: "sms_assistant", created_at: "2026-12-11T17:00:00.000Z" }], since)
    ).toBe(false);
    expect(assistantEmailSucceeded([{ source: "sms_assistant", direction: "outbound" }], since)).toBe(false);
    expect(
      assistantEmailSucceeded(
        [
          {
            source: "sms_assistant",
            direction: "outbound",
            created_at: "2026-12-11T18:02:00.000Z",
            to_email: "other@example.com"
          }
        ],
        since,
        ["lead@example.com"]
      )
    ).toBe(false);
    expect(
      assistantEmailSucceeded(
        [
          {
            source: "sms_assistant",
            direction: "outbound",
            created_at: "2026-12-11T18:02:00.000Z",
            to_email: null
          }
        ],
        since,
        ["lead@example.com"]
      )
    ).toBe(false);
    expect(
      assistantEmailSucceeded(
        [
          {
            source: "sms_assistant",
            direction: "outbound",
            created_at: "2026-12-11T18:02:00.000Z",
            to_email: "lead@example.com"
          }
        ],
        since,
        ["lead@example.com"]
      )
    ).toBe(true); // pragma: allowlist secret
    expect(assistantEmailSucceeded([], since, [])).toBe(false);
    expect(
      assistantEmailSucceeded(
        [
          {
            source: "sms_assistant",
            direction: "outbound",
            created_at: "2026-12-11T18:02:00.000Z",
            to_email: "lead@example.com"
          }
        ],
        since,
        []
      )
    ).toBe(true); // pragma: allowlist secret
  });
});

describe("scheduling consent", () => {
  it("blocks confused, filler, and non-Latin replies", () => {
    expect(schedulingTurnIsBlocked("")).toBe(true); // pragma: allowlist secret
    expect(schedulingTurnIsBlocked("uh")).toBe(true); // pragma: allowlist secret
    expect(schedulingTurnIsBlocked("什么意思")).toBe(true); // pragma: allowlist secret
    expect(schedulingTurnIsBlocked("I don't understand")).toBe(true); // pragma: allowlist secret
    expect(schedulingTurnIsBlocked("yes, 3pm works")).toBe(false);
    expect(schedulingTurnIsBlocked("Yes, that\u2019s fine")).toBe(false);
    expect(schedulingTurnIsBlocked("3\u20134pm works")).toBe(false);
    expect(isClearSchedulingConsent("Yes, that\u2019s fine")).toBe(true); // pragma: allowlist secret
  });

  it("treats a clear English or Spanish yes, or a named time, as agreement", () => {
    expect(isClearSchedulingConsent("")).toBe(false);
    expect(isClearSchedulingConsent("huh")).toBe(false);
    expect(isClearSchedulingConsent("yes")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("yes please")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("sí")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("ten works")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("a las diez")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("el primero")).toBe(false);
    expect(isClearSchedulingConsent("I have one question")).toBe(false);
    expect(isClearSchedulingConsent("no se preocupe, a las 3 esta bien")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("no, I can't do 3pm")).toBe(false);
    expect(isClearSchedulingConsent("that doesn't work at 3")).toBe(false);
    expect(isClearSchedulingConsent("no one is free at 5")).toBe(false);
    expect(isClearSchedulingConsent("does 3pm work?")).toBe(false);
    expect(isClearSchedulingConsent("how about 5pm")).toBe(false);
    expect(isClearSchedulingConsent("can you call at 5pm")).toBe(false);
    expect(isClearSchedulingConsent("I'm busy at 3")).toBe(false);
    expect(isClearSchedulingConsent("okay how about 5pm")).toBe(false);
    expect(isClearSchedulingConsent("ok, can we do 5pm instead")).toBe(false);
    expect(isClearSchedulingConsent("yes I'm busy at 3")).toBe(false);
    expect(isClearSchedulingConsent("3pm works, can we book it")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("3pm works, but how about 5")).toBe(false);
    expect(isClearSchedulingConsent("3 is fine, what about 4pm")).toBe(false);
    expect(isClearSchedulingConsent("3pm works, can you call me")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("yes, I have 2 kids")).toBe(false);
    expect(isClearSchedulingConsent("yes I need 3 quotes")).toBe(false);
    expect(isClearSchedulingConsent("yes, I have two kids")).toBe(false);
    expect(isClearSchedulingConsent("okay, once I get home")).toBe(false);
    expect(isClearSchedulingConsent("sí, una pregunta")).toBe(false);
    expect(isClearSchedulingConsent("at once")).toBe(false);
    expect(isClearSchedulingConsent("3pm works")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("3pm")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("yes, 3pm")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("sí, 3pm")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("sí, a las 3")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("si, a las 3")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("I'm free at 3")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("3 works")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("3 is fine")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("3 is ok")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("3 still works")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("yes, 3")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("yes, 3.")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("yes, ten")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("sí, diez")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("ten is fine")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("three o'clock works")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("3 o'clock works")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("10:00 works")).toBe(true); // pragma: allowlist secret
    expect(schedulingTurnIsBlocked("no sé, 3pm")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("no sé, 3pm")).toBe(false);
    expect(schedulingTurnIsBlocked("no entendí")).toBe(true); // pragma: allowlist secret
    expect(isClearSchedulingConsent("no entendí, a las 3")).toBe(false);
    expect(schedulingTurnIsBlocked("that\u2019s 3pm")).toBe(false); // pragma: allowlist secret
    expect(isClearSchedulingConsent("oui")).toBe(false);
    expect(isClearSchedulingConsent("bonjour")).toBe(false);
  });

  it("does not promise a callback time without clear agreement", () => {
    expect(promisesSpecificCallback("Will the owner call you at 3?")).toBe(false);
    expect(promisesSpecificCallback("The owner will call you at 3pm.")).toBe(true); // pragma: allowlist secret
    expect(promisesSpecificCallback("Someone will follow up.")).toBe(false);
    expect(
      callbackPromiseWithoutClearConsent("The owner will call you at 3pm.", "huh\n什么")
    ).toBe(true); // pragma: allowlist secret
    expect(
      callbackPromiseWithoutClearConsent("The owner will call you at 3pm.", "yes, 3pm works")
    ).toBe(false);
    expect(callbackPromiseWithoutClearConsent("Talk soon.", "yes")).toBe(false);
    expect(callbackPromiseWithoutClearConsent("The owner will call you at 3pm.", "oui")).toBe(true); // pragma: allowlist secret
    expect(callbackPromiseWithoutClearConsent("The owner will call you at 3pm.", "")).toBe(true); // pragma: allowlist secret
  });
});

describe("conversation guard lockstep", () => {
  it("keeps the voice-bridge copy identical", () => {
    const canonical = readFileSync("supabase/functions/_shared/conversation_guards.ts", "utf8");
    const bridge = readFileSync("vps/voice-bridge/src/conversation-guards.ts", "utf8");
    expect(bridge).toBe(canonical);
  });
});
