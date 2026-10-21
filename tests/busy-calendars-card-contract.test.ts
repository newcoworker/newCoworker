/**
 * Bookings leads with connected accounts. There is no paste box for a
 * calendar id, and there is no Bookings-only "connect another Google" button.
 * The card is on the Bookings page for every tenant, inside the section
 * that applies to every meeting.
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
  it("checks read and write on connected accounts and has no paste section", () => {
    expect(card).toContain('type="checkbox"');
    expect(card).toContain("busyCalendarsAccounts");
    expect(card).toContain('href="/dashboard/integrations"');
    expect(card).toContain("busyCalendarsNoneConnected");
    expect(card).toContain("busyCalendarsRead");
    expect(card).toContain("busyCalendarsWrite");
    expect(card).toContain("busyCalendarsWriteTo");
    expect(card).toContain("busyCalendarsMismatch");
    expect(card).toContain("busyCalendarsWriteChoose");
    expect(card).toContain("<select");
    expect(card).toContain("readExclusions");
    expect(card).toContain("writeExtras");
    expect(card).toContain("row.ref !== busyReadRef");
    expect(card).toContain("busyCalendarsUnreadableAccount");
    expect(card).toContain("busyCalendarsStale");
    expect(card).toContain("busyCalendarsClearStale");
    expect(card).not.toContain("<details");
    expect(card).not.toContain('id="busy-calendar-id"');
    expect(card).not.toContain("calendarIds");
    expect(card).not.toContain("connectionRefs");
    expect(card).not.toContain("normalizeBusyCalendarIdsForSave");
    expect(card).not.toContain("Connect another Google");
    expect(card).not.toContain("google-busy");
    expect(card).not.toContain("bg-claw-green");
  });

  it("is shown for every booking provider, inside the shared section", () => {
    expect(manager).toContain("<BusyCalendarsCard");
    expect(manager).not.toContain('state.calendarProvider === "google" ||');
    const sharedAt = manager.indexOf("sharedOpen ?");
    const cardAt = manager.indexOf("<BusyCalendarsCard");
    expect(sharedAt).toBeGreaterThan(-1);
    expect(cardAt).toBeGreaterThan(sharedAt);
  });

  it("uses provider-agnostic copy in both catalogs and drops the paste strings", () => {
    const removed = [
      "busyCalendarsPasteSummary",
      "busyCalendarsHow",
      "busyCalendarsPlaceholder",
      "busyCalendarsAdd",
      "busyCalendarsEmpty",
      "busyCalendarsNotShared",
      "busyCalendarsInvalid",
      "busyCalendarsLimit",
      "busyCalendarsProbeFailed",
      "busyCalendarsAlways",
      "busyCalendarsAlwaysAccount",
      "busyCalendarsOnlyBooking"
    ];
    for (const catalog of [en, es]) {
      expect(catalog).toContain("busyCalendarsAccounts");
      expect(catalog).toContain("busyCalendarsIntegrations");
      expect(catalog).toContain("busyCalendarsRead");
      expect(catalog).toContain("busyCalendarsWrite");
      expect(catalog).toContain("busyCalendarsWriteTo");
      expect(catalog).toContain("busyCalendarsWriteToPrimary");
      expect(catalog).toContain("busyCalendarsWriteUnknown");
      expect(catalog).toContain("busyCalendarsWriteChoose");
      expect(catalog).toContain("busyCalendarsWriteDefault");
      expect(catalog).toContain("busyCalendarsMismatch");
      expect(catalog).toContain("busyCalendarsOwnerCopy");
      expect(catalog).toContain("busyCalendarsCalendarId");
      expect(catalog).toContain("busyCalendarsUnreadableAccount");
      expect(catalog).not.toContain("Connect another Google");
      expect(catalog).not.toContain("google-busy");
      for (const key of removed) expect(catalog).not.toContain(key);
    }
  });
});
