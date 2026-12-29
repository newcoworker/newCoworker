/**
 * Owner-summary SMS must stay inside Telnyx's 10-segment cap.
 *
 * Live failure, Amy Laidlaw, 2026-12-28: a voicemail follow-up summary
 * quoted a muted tool line containing backticks. Backticks are ASCII but
 * not GSM-7, so Telnyx encoded the body as UCS-2 and rejected it with
 * 40302 ("divided into 12 parts. The maximum is 10."). The email fallback
 * then 401'd, and the owner got nothing.
 */
import { describe, expect, it } from "vitest";
import { composeIntakeLeadSms } from "../vps/voice-bridge/src/intake";
import {
  applyLeadAlertCategoryHeader,
  fitCategoryHeaderToIntakeCap
} from "../vps/voice-bridge/src/lead-alert-category-header";
import {
  OWNER_SUMMARY_SMS_MAX_SEGMENTS,
  fitOwnerSummarySms,
  isTelnyxMessageTooLarge
} from "../vps/voice-bridge/src/owner-summary";
import { smsSegmentCount } from "../vps/voice-bridge/src/sms-text-units";

const AMY = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";

const VOICEMAIL_TRANSCRIPT = [
  "AI: Hi Barbara, Amy Laidlaw's office at HomeSmart",
  "Client: Please leave your message for 5412728066.",
  "AI: [Muted] The `voicemail_reached` tool was successfully called. I will now wait for the platform to finish leaving",
  "Client: Nothing has been recorded. Record your message after the tone. Simply hang up when done or for delivery options, press the pound sign.",
  "AI: [Voicemail] Hi Barbara, Amy Laidlaw's office at HomeSmart again about buying a home. Amy has worked this market since 1989 and is happy to answer a question or two with no obligation. 602-695-1142."
].join("\n");

function composedOwnerSummary(): string {
  const text = composeIntakeLeadSms({
    businessName: "Amy Laidlaw Real Estate",
    lead: {},
    transcript: VOICEMAIL_TRANSCRIPT,
    maxChars: 3000,
    callDirection: "outbound",
    leadE164: "+15412728066",
    known: {
      name: "Barbara Richard",
      email: "pat@example.com",
      leadSource: "Clever"
    },
    flowContextNote:
      "Their name: Barbara Richard. They inquired about buying a home (source: Clever). Do not ask them for details we already have.",
    voicemail: { detected: true, messageLeft: true, claimed: true, beepDetected: true }, // pragma: allowlist secret
    noAnswerSummaryNote: "and sent text",
    callerTurns: 2,
    callDurationSec: 38,
    runVars: {
      lead_type: "buyer",
      lead_name: "Barbara Richard",
      lead_phone: "+15412728066"
    }
  });
  return fitCategoryHeaderToIntakeCap(
    text,
    applyLeadAlertCategoryHeader(AMY, text, { explicit: "follow_up" })
  );
}

describe("owner summary SMS segment cap", () => {
  it("counts a backtick body as UCS-2, so a 999-char summary is over the 10-segment cap", () => {
    const raw = `Lead: Barbara Richard (+15412728066)\nThe \`voicemail_reached\` tool\n${"detail ".repeat(140)}`;
    expect(raw.length).toBeGreaterThan(670);
    expect(smsSegmentCount(raw)).toBeGreaterThan(OWNER_SUMMARY_SMS_MAX_SEGMENTS);
  });

  it("fits the live voicemail summary under the cap and keeps caller, outcome, and callback", () => {
    const fitted = fitOwnerSummarySms(composedOwnerSummary());
    expect(smsSegmentCount(fitted)).toBeLessThanOrEqual(OWNER_SUMMARY_SMS_MAX_SEGMENTS);
    expect(fitted).toContain("Barbara Richard");
    expect(fitted).toContain("+15412728066");
    expect(fitted).toMatch(/Outcome:/);
  });

  it("leaves a short summary unchanged", () => {
    const short = "FOLLOW-UP\n***\nAI FOLLOW-UP CALL SUMMARY\nLead: Pat Example (+16025550100)";
    expect(fitOwnerSummarySms(short)).toBe(short);
  });

  it("hard-truncates a UCS-2 body that is still over the cap after a 40302", () => {
    const huge = `Lead: Pat Example (+16025550100)\nOutcome: reached voicemail.\n${"\u{1F60A} detail ".repeat(200)}`;
    const fitted = fitOwnerSummarySms(huge, { hard: true }); // pragma: allowlist secret
    expect(smsSegmentCount(fitted)).toBeLessThanOrEqual(OWNER_SUMMARY_SMS_MAX_SEGMENTS);
    expect(fitted).toContain("Pat Example");
    expect(fitted).toContain("+16025550100");
  });

  it("recognizes a Telnyx 40302 rejection", () => {
    expect(
      isTelnyxMessageTooLarge(
        400,
        '{"errors":[{"code":"40302","title":"Message too large","detail":"The SMS message would be divided into 12 parts. The maximum is 10."}]}'
      )
    ).toBe(true); // pragma: allowlist secret
    expect(isTelnyxMessageTooLarge(400, '{"errors":[{"code":"40310"}]}')).toBe(false);
    expect(isTelnyxMessageTooLarge(500, "40302")).toBe(false);
  });
});
