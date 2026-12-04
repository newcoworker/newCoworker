import { describe, expect, it } from "vitest";
import { correctClaimNotice } from "../supabase/functions/_shared/claim_notice_accuracy";

/**
 * Claim and accept notices must describe what actually happened (Joseph
 * Fellenz, Amy Laidlaw, Dec 2 2026): after Gabrielle Mota claimed Joseph,
 * Amy got email (fce0fc5d) and SMS (45daa857) ending with "The AI has
 * stopped working this lead." The cadence outreach did stop, but SMS
 * auto-replies did not: Joseph stayed on "Text replies: Auto-reply" and
 * the coworker kept answering him on Dec 3. The notice sounded like all
 * AI work had stopped.
 */

const JOSEPH_BODY =
  "Gabrielle Mota claimed the lead Joseph Fellenz (+14802988069).\nThe AI has stopped working this lead.";

describe("correctClaimNotice", () => {
  it("rewrites the Joseph claim notice: cadence stopped, auto-replies continue", () => {
    expect(
      correctClaimNotice(JOSEPH_BODY, { cadenceStopped: true, smsReplyMode: "auto" })
    ).toBe(
      "Gabrielle Mota claimed the lead Joseph Fellenz (+14802988069).\n" +
        "Automated follow-up calls and texts have stopped. SMS auto-replies will continue."
    );
  });

  it("states the mode honestly when auto-replies are off", () => {
    expect(
      correctClaimNotice(JOSEPH_BODY, { cadenceStopped: true, smsReplyMode: "suppress" })
    ).toBe(
      "Gabrielle Mota claimed the lead Joseph Fellenz (+14802988069).\n" +
        "Automated follow-up calls and texts have stopped. SMS auto-replies are off for this contact."
    );
  });

  it("states the mode honestly when replies forward to the owner", () => {
    expect(
      correctClaimNotice(JOSEPH_BODY, { cadenceStopped: true, smsReplyMode: "forward_owner" })
    ).toBe(
      "Gabrielle Mota claimed the lead Joseph Fellenz (+14802988069).\n" +
        "Automated follow-up calls and texts have stopped. SMS replies will be forwarded to the owner instead of auto-answered."
    );
  });

  it("does not claim a stop when the cadence did not stop", () => {
    expect(
      correctClaimNotice(JOSEPH_BODY, { cadenceStopped: false, smsReplyMode: "auto" })
    ).toBe(
      "Gabrielle Mota claimed the lead Joseph Fellenz (+14802988069).\n" +
        "Automated follow-up continues. SMS auto-replies will continue."
    );
  });

  it("rewrites every over-claiming variant, not just the Joseph wording", () => {
    const variants = [
      "Dave claimed Joe.\nThe AI has stopped calling this lead.",
      "Dave claimed Joe.\nThe AI has stopped texting this lead.",
      "Dave claimed Joe.\nThe AI has stopped following up with this lead.",
      "Dave claimed Joe.\nThe AI will no longer reach out to this lead.",
      "Dave claimed Joe.\nThe AI is no longer working this lead.",
      "Dave claimed Joe.\nThe AI has stopped working the lead."
    ];
    for (const body of variants) {
      const out = correctClaimNotice(body, { cadenceStopped: true, smsReplyMode: "auto" });
      expect(out).not.toMatch(/stopped working|stopped calling|stopped texting|no longer/i);
      expect(out).toContain("Automated follow-up calls and texts have stopped.");
      expect(out).toContain("SMS auto-replies will continue.");
    }
  });

  it("leaves a notice that claims no stop untouched", () => {
    const body = "Dave claimed Joe (+15551212000).";
    expect(correctClaimNotice(body, { cadenceStopped: true, smsReplyMode: "auto" })).toBe(body);
    expect(correctClaimNotice(body, { cadenceStopped: false, smsReplyMode: "suppress" })).toBe(
      body
    );
  });

  it("keeps the rest of the notice (ETA, names) when rewriting", () => {
    const body =
      "Gabrielle Mota claimed the lead Joseph Fellenz (+14802988069).\n" +
        "The AI has stopped working this lead.\n" +
        "ETA to contact lead: 20 min";
    expect(
      correctClaimNotice(body, { cadenceStopped: true, smsReplyMode: "auto" })
    ).toBe(
      "Gabrielle Mota claimed the lead Joseph Fellenz (+14802988069).\n" +
        "ETA to contact lead: 20 min\n" +
        "Automated follow-up calls and texts have stopped. SMS auto-replies will continue."
    );
  });

  it("handles an empty body without throwing", () => {
    expect(correctClaimNotice("", { cadenceStopped: true, smsReplyMode: "auto" })).toBe("");
    expect(correctClaimNotice("   ", { cadenceStopped: true, smsReplyMode: "auto" })).toBe("   ");
  });

  it("returns just the accurate line when the whole body is the over-claim", () => {
    expect(
      correctClaimNotice("The AI has stopped working this lead.", {
        cadenceStopped: true,
        smsReplyMode: "auto"
      })
    ).toBe(
      "Automated follow-up calls and texts have stopped. SMS auto-replies will continue."
    );
  });
});
