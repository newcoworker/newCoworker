/**
 * Bookings leads with connected accounts. The paste box stays collapsed,
 * and there is no Bookings-only "connect another Google" button.
 *
 * The dashboard has no jsdom harness. This locks the rendered contract in
 * the component source, next to the route tests that lock the API.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const card = readFileSync("src/components/dashboard/BusyCalendarsCard.tsx", "utf8");
const manager = readFileSync("src/components/dashboard/BookingPageManager.tsx", "utf8");
const en = readFileSync("messages/en.json", "utf8");
const es = readFileSync("messages/es.json", "utf8");

describe("BusyCalendarsCard", () => {
  it("checks connected accounts first and keeps paste inside a collapsed details block", () => {
    expect(card).toContain('type="checkbox"');
    expect(card).toContain("busyCalendarsAccounts");
    expect(card).toContain('href="/dashboard/integrations"');
    expect(card).toContain("busyCalendarsNoneConnected");
    expect(card).toContain("busyCalendarsOnlyBooking");
    expect(card).toContain("busyCalendarsUnreadableAccount");
    expect(card).toContain("busyCalendarsStale");
    expect(card).toContain("busyCalendarsClearStale");
    expect(card).toContain("connectionRefs");
    expect(card.indexOf('type="checkbox"')).toBeLessThan(card.indexOf("<details"));
    const details = card.slice(card.indexOf("<details"), card.indexOf("</details>"));
    expect(details).toContain('id="busy-calendar-id"');
    expect(details).toContain("busyCalendarsPasteSummary");
    expect(card).toContain('loaded.provider === "google"');
    expect(card).not.toContain("Connect another Google");
    expect(card).not.toContain("google-busy");
    expect(card).not.toContain("bg-claw-green");
  });

  it("is shown for Google, Microsoft, and CalDAV bookings", () => {
    expect(manager).toContain('state.calendarProvider === "google"');
    expect(manager).toContain('state.calendarProvider === "microsoft"');
    expect(manager).toContain('state.calendarProvider === "caldav"');
    expect(manager).toContain("<BusyCalendarsCard");
  });

  it("uses provider-agnostic copy in both catalogs", () => {
    for (const catalog of [en, es]) {
      expect(catalog).toContain("busyCalendarsAccounts");
      expect(catalog).toContain("busyCalendarsIntegrations");
      expect(catalog).toContain("busyCalendarsUnreadableAccount");
      expect(catalog).not.toContain("Connect another Google");
      expect(catalog).not.toContain("google-busy");
    }
  });
});
