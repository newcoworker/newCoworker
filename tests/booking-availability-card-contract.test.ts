/**
 * The Bookings page links out to the two places where booking-link
 * availability is actually edited, instead of duplicating those editors
 * here. The card sits right after Staff and equipment, never inside the
 * shared section that applies to every meeting.
 *
 * Source-level assertions, matching busy-calendars-card-contract.test.ts:
 * the manager is a client component fed by API state, so its wiring is
 * cheaper to verify by reading it than by standing up a render harness.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const card = readFileSync("src/components/dashboard/BookingAvailabilityCard.tsx", "utf8");
const manager = readFileSync("src/components/dashboard/BookingPageManager.tsx", "utf8");
const form = readFileSync("src/components/dashboard/BusinessProfileForm.tsx", "utf8");
const en = readFileSync("messages/en.json", "utf8");
const es = readFileSync("messages/es.json", "utf8");

describe("BookingAvailabilityCard", () => {
  it("is a plain presentational card: links only, no fetch, no save, no click handler", () => {
    expect(card).toContain('useTranslations("dashboard.bookings")');
    expect(card).toContain("availabilityTitle");
    expect(card).toContain("availabilitySubtitle");
    expect(card).toContain("availabilityEditBusinessHours");
    expect(card).toContain("availabilityEditEmployeeAvailability");
    expect(card).toContain('href="/dashboard/settings/business#business-hours"');
    expect(card).toContain('href="/dashboard/employees"');
    expect(card).toContain('from "next/link"');
    expect(card).toContain("<Link");
    expect(card).not.toContain("onClick");
    expect(card).not.toContain("useRouter");
    expect(card).not.toContain("fetch(");
    expect(card).not.toContain("useState");
    expect(card).not.toContain("useEffect");
  });

  it("is rendered from BookingPageManager right after the capacity card, outside the shared section", () => {
    expect(manager).toContain("<BookingAvailabilityCard");
    expect(manager).toContain("<BookingCapacityCard");
    const capacityAt = manager.indexOf("<BookingCapacityCard");
    const cardAt = manager.indexOf("<BookingAvailabilityCard");
    const sharedAt = manager.indexOf("sharedOpen ?");
    expect(capacityAt).toBeGreaterThan(-1);
    expect(cardAt).toBeGreaterThan(capacityAt);
    expect(sharedAt).toBeGreaterThan(-1);
    expect(cardAt).toBeLessThan(sharedAt);
  });

  it("has translated copy in both catalogs", () => {
    for (const catalog of [en, es]) {
      expect(catalog).toContain("availabilityTitle");
      expect(catalog).toContain("availabilitySubtitle");
      expect(catalog).toContain("availabilityEditBusinessHours");
      expect(catalog).toContain("availabilityEditEmployeeAvailability");
    }
    expect(en).toContain("Edit availability");
    expect(en).toContain("Edit Business Hours");
    expect(en).toContain("Edit Employee Availability");
    expect(es).toContain("Editar disponibilidad");
    expect(es).toContain("Editar horario comercial");
    expect(es).toContain("Editar disponibilidad de empleados");
  });

  it("links the business-hours control at the hours block it names", () => {
    expect(form).toContain('id="business-hours"');
  });
});
