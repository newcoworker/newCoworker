import { describe, expect, it } from "vitest";
import {
  CALL_ALERT_MISSING,
  guardOwnerAlertField,
  guardOwnerFacingAlertText,
  ownerAlertHasReasonCode,
  scrubOwnerNotification
} from "../supabase/functions/_shared/owner_alert_text";
import { guardOwnerFacingAlertText as bridgeGuard } from "../vps/voice-bridge/src/owner-alert-text";

const SUMMARY =
  "Pat called to ask if she was speaking with a real person, and asked for a callback tomorrow.";

describe("owner alert reason-code guard", () => {
  it("leaves ordinary owner copy alone", () => {
    const text = "Pat Garcia called about selling a home in Mesa.";
    expect(ownerAlertHasReasonCode(text)).toBe(false);
    expect(guardOwnerFacingAlertText(text)).toBe(text);
    expect(guardOwnerFacingAlertText("")).toBe("");
  });

  it("replaces every internal reason code, including a quoted customer_called", () => {
    const text =
      'FOLLOW-UP REPLY: Pat Garcia (+14805550100) came back. They said: "customer_called". ' +
      "Status no_reply / not_placed / no_answer / not_a_number.";
    const out = guardOwnerFacingAlertText(text, { customer_called: SUMMARY });
    expect(out).not.toMatch(/\bcustomer_called\b/i);
    expect(out).not.toMatch(/\bno_reply\b/);
    expect(out).not.toMatch(/\bnot_placed\b/);
    expect(out).not.toMatch(/\bno_answer\b/);
    expect(out).not.toMatch(/\bnot_a_number\b/);
    expect(out).toContain(SUMMARY);
    expect(out).toContain("they did not reply");
    expect(out).toContain("the call was not placed");
    expect(out).toContain("there was no answer");
    expect(out).toContain("a number could not be read");
    expect(out).toContain("Pat Garcia");
  });

  it("uses the missing-summary sentence when no call text was supplied", () => {
    expect(guardOwnerFacingAlertText('They said: "CUSTOMER_CALLED"')).toContain(CALL_ALERT_MISSING);
    expect(guardOwnerFacingAlertText("customer_called", { customer_called: "  " })).toBe(
      CALL_ALERT_MISSING
    );
    expect(guardOwnerFacingAlertText("customer_called", { customer_called: null })).toBe(
      CALL_ALERT_MISSING
    );
  });

  it("guards an optional field without inventing one", () => {
    expect(guardOwnerAlertField(undefined)).toBeUndefined();
    expect(guardOwnerAlertField(null)).toBeNull();
    expect(guardOwnerAlertField("Hello")).toBe("Hello");
    expect(guardOwnerAlertField("no_reply")).toBe("they did not reply");
  });

  it("scrubs dashboard headlines and the free-text payload fields", () => {
    const clean = {
      summary: "Pat asked for a callback",
      payload: { summary: "Pat asked for a callback", count: 2 }
    };
    expect(scrubOwnerNotification(clean)).toBe(clean);

    const dirty = scrubOwnerNotification({
      summary: 'They said: "customer_called"',
      payload: {
        summary: "no_reply",
        message: "not_placed",
        quote: "no_answer",
        activitySummary: "not_a_number",
        count: 1,
        nested: { ok: true }
      }
    });
    expect(dirty.summary).toContain(CALL_ALERT_MISSING);
    const payload = dirty.payload as Record<string, unknown>;
    expect(payload.summary).toBe("they did not reply");
    expect(payload.message).toBe("the call was not placed");
    expect(payload.quote).toBe("there was no answer");
    expect(payload.activitySummary).toBe("a number could not be read");
    expect(payload.count).toBe(1);

    expect(scrubOwnerNotification({ summary: null, payload: null })).toEqual({
      summary: null,
      payload: null
    });
    expect(scrubOwnerNotification({ payload: ["customer_called"] }).payload).toEqual([
      "customer_called"
    ]);
    expect(
      scrubOwnerNotification({
        payload: { summary: 4, message: "Hello", quote: "", activitySummary: "fine" }
      }).payload
    ).toEqual({ summary: 4, message: "Hello", quote: "", activitySummary: "fine" });
    const headlineKept = scrubOwnerNotification({
      summary: "Hello",
      payload: { message: "no_reply" }
    });
    expect(headlineKept.summary).toBe("Hello");
    expect((headlineKept.payload as { message: string }).message).toBe("they did not reply");
  });
});

describe("voice-bridge owner alert guard lockstep", () => {
  const fixtures: Array<{ text: string; call?: string | null }> = [
    { text: "" },
    { text: "Pat asked for a callback tomorrow." },
    { text: 'They said: "customer_called"', call: SUMMARY },
    { text: "customer_called", call: "  " },
    { text: "customer_called", call: null },
    { text: "NO_REPLY and Not_Placed and no_answer and not_a_number" }
  ];

  it("matches the shared guard on every fixture", () => {
    for (const fixture of fixtures) {
      const opts = fixture.call === undefined ? undefined : { customer_called: fixture.call };
      expect(bridgeGuard(fixture.text, opts)).toBe(guardOwnerFacingAlertText(fixture.text, opts));
    }
  });
});
