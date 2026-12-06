/**
 * The placeholder hint for owner-written booking copy lists the allowed
 * placeholders literally ({date} {time} ...), and BookingCapacityCard
 * renders it as a textarea placeholder with no values. next-intl parses
 * every {name} as a required ICU argument, so an unescaped hint throws a
 * formatting error and the placeholder falls back to the raw key or an
 * empty string instead of the hint. The braces must be ICU-quoted in both
 * locale files, so the translated string is the literal hint.
 */
import { describe, expect, it } from "vitest";
import { createTranslator } from "next-intl";
import en from "../messages/en.json";
import es from "../messages/es.json";

const EXPECTED = {
  en: "Blank keeps the usual message. Placeholders: {date} {time} {timezone} {relativeTime} {meetingLink} {rescheduleLink}",
  es: "En blanco mantiene el mensaje habitual. Marcadores: {date} {time} {timezone} {relativeTime} {meetingLink} {rescheduleLink}"
} as const;

describe("brandCopyPlaceholderHint", () => {
  it.each([
    ["en", en.dashboard.bookings, EXPECTED.en],
    ["es", es.dashboard.bookings, EXPECTED.es]
  ] as const)(
    "renders the literal placeholder list with no values (%s)",
    (locale, catalog, expected) => {
      const errors: unknown[] = [];
      const t = createTranslator({
        locale,
        messages: catalog,
        onError(error) {
          errors.push(error);
        }
      });
      // Exactly what BookingCapacityCard does at its four call sites:
      // the hint as a textarea placeholder, with no values passed.
      expect(t("brandCopyPlaceholderHint")).toBe(expected);
      expect(errors).toEqual([]);
    }
  );

  it("names every placeholder the owner copy may use", () => {
    for (const hint of [EXPECTED.en, EXPECTED.es]) {
      for (const name of ["date", "time", "timezone", "relativeTime", "meetingLink", "rescheduleLink"]) {
        expect(hint).toContain(`{${name}}`);
      }
    }
  });
});
