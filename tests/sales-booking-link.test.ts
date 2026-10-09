import { describe, expect, it } from "vitest";
import { siteUrl } from "@/lib/marketing/site-url";
import {
  salesBookingMeetingsFromRows,
  salesBookingUrl,
  type SalesBookingMeeting
} from "@/lib/sales-mode/booking-link";

function meeting(overrides: Partial<SalesBookingMeeting> = {}): SalesBookingMeeting {
  return {
    slug: "discovery-call",
    enabled: true,
    hidden: false,
    sortOrder: 0,
    createdAt: "2026-07-01T00:00:00.000Z",
    ...overrides
  };
}

const page = { enabled: true, slug: "example", token: "ncb_tok" };

describe("salesBookingUrl", () => {
  it("returns null when the page is missing, off, or has no public ref", () => {
    const meetings = [meeting(), meeting({ slug: "support-call", sortOrder: 1 })];
    expect(salesBookingUrl(null, meetings)).toBeNull();
    expect(salesBookingUrl({ enabled: false, slug: "example", token: "ncb_tok" }, meetings)).toBeNull();
    expect(salesBookingUrl({ enabled: true, slug: "  ", token: "" }, meetings)).toBeNull();
    expect(salesBookingUrl({ enabled: true, slug: null, token: null }, meetings)).toBeNull();
  });

  it("keeps the page URL when fewer than two meetings are on the menu", () => {
    expect(salesBookingUrl(page, [])).toBe(siteUrl("/book/example"));
    expect(salesBookingUrl(page, [meeting()])).toBe(siteUrl("/book/example"));
    expect(
      salesBookingUrl(page, [
        meeting(),
        meeting({ slug: "white-glove", hidden: true, sortOrder: 1 })
      ])
    ).toBe(siteUrl("/book/example"));
    expect(
      salesBookingUrl(page, [
        meeting(),
        meeting({ slug: "support-call", enabled: false, sortOrder: 1 })
      ])
    ).toBe(siteUrl("/book/example"));
    expect(
      salesBookingUrl(page, [
        meeting({ slug: "no" }),
        meeting({ slug: "support-call", sortOrder: 1 })
      ])
    ).toBe(siteUrl("/book/example"));
  });

  it("links the meeting listed first when the page is a chooser", () => {
    const url = salesBookingUrl(page, [
      meeting({ slug: "support-call", sortOrder: 1, createdAt: "2026-01-01T00:00:00.000Z" }),
      meeting({ slug: "Discovery-Call", sortOrder: 0, createdAt: "2026-08-01T00:00:00.000Z" }),
      meeting({ slug: "white-glove", hidden: true, sortOrder: 2 }),
      meeting({ slug: "old-intro", enabled: false, sortOrder: -1 }),
      meeting({ slug: "follow-up", sortOrder: 4, createdAt: "2026-10-01T00:00:00.000Z" })
    ]);
    expect(url).toBe(siteUrl("/book/example/discovery-call"));
  });

  it("breaks a sort tie by created time and uses the token when the slug is blank", () => {
    const tied = salesBookingUrl(
      { enabled: true, slug: "   ", token: " abc " },
      [
        meeting({ slug: "later", sortOrder: 0, createdAt: "2026-09-01T00:00:00.000Z" }),
        meeting({ slug: "earlier", sortOrder: 0, createdAt: "2026-08-01T00:00:00.000Z" })
      ]
    );
    expect(tied).toBe(siteUrl("/book/abc/earlier"));

    const sameInstant = salesBookingUrl(page, [
      meeting({ slug: "first-listed", sortOrder: 3, createdAt: "2026-08-01T00:00:00.000Z" }),
      meeting({ slug: "second-listed", sortOrder: 3, createdAt: "2026-08-01T00:00:00.000Z" })
    ]);
    expect(sameInstant).toBe(siteUrl("/book/example/first-listed"));
  });
});

describe("salesBookingMeetingsFromRows", () => {
  it("drops junk rows and keeps a usable meeting", () => {
    expect(salesBookingMeetingsFromRows(null)).toEqual([]);
    expect(salesBookingMeetingsFromRows({ slug: "discovery-call" })).toEqual([]);
    const rows = salesBookingMeetingsFromRows([
      null,
      "bad",
      { enabled: true },
      { slug: 4, enabled: true },
      {
        slug: "discovery-call",
        enabled: true,
        hidden: false,
        sort_order: 0,
        created_at: "2026-07-01T00:00:00.000Z"
      },
      { slug: "support-call", enabled: 1, hidden: "yes", sort_order: "1" },
      { slug: "white-glove", enabled: true, hidden: true, sort_order: NaN, created_at: 3 }
    ]);
    expect(rows).toEqual([
      {
        slug: "discovery-call",
        enabled: true,
        hidden: false,
        sortOrder: 0,
        createdAt: "2026-07-01T00:00:00.000Z"
      },
      {
        slug: "support-call",
        enabled: false,
        hidden: false,
        sortOrder: Number.MAX_SAFE_INTEGER,
        createdAt: ""
      },
      {
        slug: "white-glove",
        enabled: true,
        hidden: true,
        sortOrder: Number.MAX_SAFE_INTEGER,
        createdAt: ""
      }
    ]);
  });
});
