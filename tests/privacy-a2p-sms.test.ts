/**
 * A2P 10DLC wording on the public privacy policy. The page is authored in
 * English (LegalPage shows a notice on other locales instead of translating
 * the binding text), so this file is the source of the sentences carriers
 * review at /privacy.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PRIVACY_EFFECTIVE_DATE, TERMS_EFFECTIVE_DATE } from "@/lib/legal/versions";

const page = readFileSync(
  join(import.meta.dirname, "../src/app/(marketing)/privacy/page.tsx"),
  "utf8"
);

/**
 * Emphasis tags and the JSX space token removed, so a sentence split by
 * strong still matches as prose. Literal replacements only: this is a
 * source-text check, not HTML sanitization.
 */
function prose(source: string): string {
  return source
    .replaceAll("<strong>", "")
    .replaceAll("</strong>", "")
    .replaceAll('{" "}', " ")
    .replaceAll("&apos;", "'")
    .replaceAll(/\s+/g, " ");
}

const REQUIRED_HEADINGS = [
  "Optional Text Message (SMS/MMS) Communications",
  "Automated, AI, and Prerecorded Communications"
] as const;

const REQUIRED_SENTENCES = [
  "Text message communications are optional and are sent only to individuals who have separately and affirmatively opted in by selecting an optional SMS consent checkbox on one of our forms.",
  "If you opt in, you consent to receive text messages (SMS/MMS), including messages sent using automated, artificial intelligence-assisted, or prerecorded technologies, at the phone number you provided, regarding the information you requested.",
  "If you do not opt in to SMS communications, we will not send you text messages, and your communications will be limited to phone calls and email only.",
  "Message frequency may vary. Message and data rates may apply.",
  "Communications may include the use of automated systems, prerecorded voice messages, or artificial intelligence-assisted technologies, where permitted by law.",
  "Automated or AI-assisted text messages are sent only to individuals who have explicitly opted in to receive SMS communications."
] as const;

describe("privacy policy A2P SMS wording", () => {
  const text = prose(page);

  it("shows October 7, 2026 as the privacy effective date and leaves the terms date alone", () => {
    expect(PRIVACY_EFFECTIVE_DATE).toBe("October 7, 2026");
    expect(TERMS_EFFECTIVE_DATE).toBe("August 1, 2026");
    expect(page).toContain("PRIVACY_EFFECTIVE_DATE");
  });

  it("includes both required headings and the required sentences verbatim", () => {
    // The policy numbers every section. The heading words themselves are unchanged.
    expect(page).toContain(`title="8. ${REQUIRED_HEADINGS[0]}"`);
    expect(page).toContain(`title="9. ${REQUIRED_HEADINGS[1]}"`);
    for (const sentence of REQUIRED_SENTENCES) {
      expect(text).toContain(sentence);
    }
  });

  it("bolds the phrases the required wording emphasizes", () => {
    expect(page).toContain("<strong>optional</strong>");
    expect(page).toContain(
      "<strong>only to individuals who have separately and affirmatively opted in</strong>"
    );
    expect(page).toContain("do <strong>not</strong> opt in to SMS communications");
    expect(page).toContain("we will <strong>not</strong> send you text messages");
    expect(page).toContain(
      "<strong>Automated or AI-assisted text messages are sent only to individuals who have explicitly opted in to receive SMS communications.</strong>"
    );
  });

  it("keeps STOP, START, and HELP, and states numbers are not shared for marketing", () => {
    expect(text).toContain("STOP");
    expect(text).toContain("START");
    expect(text).toContain("HELP");
    expect(text).toContain("to opt out of SMS alerts");
    expect(text).toContain("Carriers are not liable for delayed or undelivered messages.");
    expect(text).toContain(
      "Mobile phone numbers and SMS opt-in data are not shared with or sold to third parties or affiliates for their marketing purposes."
    );
    expect(text).toContain(
      "If you use SMS or calling features, you represent that you have the right to contact each recipient"
    );
  });

  it("adds no em dash", () => {
    expect(page).not.toContain("\u2014");
  });
});
