/**
 * The dashboard has no jsdom harness. This locks the two entry points to
 * the one booking dialog: the contact page passes the person, the meetings
 * list passes the meeting and searches contacts in this business only.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dialog = readFileSync("src/components/dashboard/ContactBookDialog.tsx", "utf8");
const card = readFileSync("src/components/dashboard/MeetingTypesCard.tsx", "utf8");
const action = readFileSync("src/components/dashboard/ContactBookAction.tsx", "utf8");
const page = readFileSync("src/app/dashboard/bookings/page.tsx", "utf8");
const en = readFileSync("messages/en.json", "utf8");
const es = readFileSync("messages/es.json", "utf8");

describe("contact book dialog", () => {
  it("is shared by the contact page and each meeting row", () => {
    expect(action).toContain("<ContactBookDialog");
    expect(action).toContain("meeting={null}");
    expect(card).toContain("<ContactBookDialog");
    expect(card).toContain("contact={null}");
    expect(card).toContain('t("bookContact")');
    expect(card).toContain("canBook ?");
    expect(card.indexOf('t("meetingCopyLink")')).toBeGreaterThan(-1);
    expect(card.indexOf('t("bookContact")')).toBeGreaterThan(card.indexOf('t("meetingView")'));
    expect(card.indexOf('t("meetingEdit")')).toBeGreaterThan(card.indexOf('t("bookContact")'));
    expect(dialog).toContain("/api/dashboard/customers?");
    expect(dialog).toContain("search=");
    expect(dialog).toContain("&limit=8");
    expect(dialog).toContain("/book?businessId=");
    expect(dialog).not.toContain("createCustomerMemory");
    expect(page).toContain('=== "owner"');
    expect(page).toContain("canBook={canBook}");
  });

  it("ignores a slot response that is no longer the request in flight", () => {
    expect(dialog).toContain("const slotGen = useRef(0)");
    expect(dialog).toContain("const gen = ++slotGen.current");
    expect(dialog).toContain("if (slotGen.current !== gen) return");
    expect(dialog).toContain("if (slotGen.current === gen) setLoadingSlots(false)");
    expect(dialog).toContain("slotGen.current += 1");
  });

  it("names the action in both catalogs", () => {
    for (const catalog of [en, es]) {
      expect(catalog).toContain("bookContact");
      expect(catalog).toContain("searchPlaceholder");
      expect(catalog).toContain("changeContact");
    }
  });
});
