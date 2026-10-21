import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/booking-page/db", () => ({
  getBookingPageForBusiness: vi.fn(),
  upsertBookingPage: vi.fn()
}));
vi.mock("@/lib/setmore/db", () => ({
  replaceSetmoreIcalBlocks: vi.fn(),
  saveSetmoreSettings: vi.fn()
}));
vi.mock("@/lib/setmore/feed", () => ({
  assertPublicFeedUrl: vi.fn(async (url: string) => url)
}));
vi.mock("@/lib/setmore/refresh", () => ({ refreshSetmoreFeed: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn() } }));

import { getBookingPageForBusiness, upsertBookingPage } from "@/lib/booking-page/db";
import { replaceSetmoreIcalBlocks, saveSetmoreSettings } from "@/lib/setmore/db";
import { assertPublicFeedUrl } from "@/lib/setmore/feed";
import { refreshSetmoreFeed } from "@/lib/setmore/refresh";
import { saveSetmoreOwnerSettings } from "@/lib/setmore/save";
import { SetmoreSettingsError } from "@/lib/setmore/urls";

const BIZ = "11111111-1111-4111-8111-111111111111";
const ROW = {
  business_id: BIZ,
  booking_page_url: "https://setmore.com/book",
  disable_native_booking: false,
  ical_feed_url: null,
  ical_etag: null,
  ical_fetched_at: null,
  webhook_secret: "a".repeat(48),
  last_webhook_at: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z"
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(saveSetmoreSettings).mockResolvedValue(ROW as never);
  vi.mocked(assertPublicFeedUrl).mockImplementation(async (url: string) => url);
});

describe("saveSetmoreOwnerSettings", () => {
  it("rejects a bad url, a non-boolean toggle, and a private feed", async () => {
    await expect(
      saveSetmoreOwnerSettings(BIZ, { bookingPageUrl: "http://setmore.com/book" })
    ).rejects.toBeInstanceOf(SetmoreSettingsError);
    await expect(
      saveSetmoreOwnerSettings(BIZ, { disableNativeBooking: "yes" })
    ).rejects.toBeInstanceOf(SetmoreSettingsError);
    vi.mocked(assertPublicFeedUrl).mockRejectedValueOnce(new Error("private"));
    await expect(
      saveSetmoreOwnerSettings(BIZ, { icalFeedUrl: "https://setmore.com/feed.ics" })
    ).rejects.toThrow(/private/);
    vi.mocked(assertPublicFeedUrl).mockRejectedValueOnce("nope");
    await expect(
      saveSetmoreOwnerSettings(BIZ, { icalFeedUrl: "https://setmore.com/feed.ics" })
    ).rejects.toThrow(/public address/);
  });

  it("rewrites webcal, skips the feed when it was not in the patch, and clears it", async () => {
    const skipped = await saveSetmoreOwnerSettings(BIZ, {
      bookingPageUrl: "https://setmore.com/book"
    });
    expect(skipped.feed).toEqual({ kind: "skipped" });
    expect(refreshSetmoreFeed).not.toHaveBeenCalled();

    const cleared = await saveSetmoreOwnerSettings(BIZ, { icalFeedUrl: "" });
    expect(cleared.feed).toEqual({ kind: "cleared" });
    expect(replaceSetmoreIcalBlocks).toHaveBeenCalledWith(BIZ, []);

    await saveSetmoreOwnerSettings(BIZ, { icalFeedUrl: "webcal://setmore.com/feed.ics" });
    expect(assertPublicFeedUrl).toHaveBeenCalledWith("https://setmore.com/feed.ics", undefined);
  });

  it("reports each feed refresh outcome, including a thrown refresh", async () => {
    vi.mocked(refreshSetmoreFeed).mockResolvedValueOnce({ kind: "refreshed", events: 2 });
    const refreshed = await saveSetmoreOwnerSettings(BIZ, { icalFeedUrl: "https://setmore.com/feed.ics" });
    expect(refreshed.feed).toEqual({ kind: "refreshed", events: 2 });

    vi.mocked(refreshSetmoreFeed).mockResolvedValueOnce({ kind: "not_modified" });
    expect((await saveSetmoreOwnerSettings(BIZ, { icalFeedUrl: "https://setmore.com/feed.ics" })).feed).toEqual({
      kind: "not_modified"
    });

    vi.mocked(refreshSetmoreFeed).mockResolvedValueOnce({ kind: "error", detail: "down" });
    expect((await saveSetmoreOwnerSettings(BIZ, { icalFeedUrl: "https://setmore.com/feed.ics" })).feed).toEqual({
      kind: "error",
      detail: "down"
    });

    vi.mocked(refreshSetmoreFeed).mockRejectedValueOnce(new Error("boom"));
    expect((await saveSetmoreOwnerSettings(BIZ, { icalFeedUrl: "https://setmore.com/feed.ics" })).feed).toEqual({
      kind: "error",
      detail: "boom"
    });
    vi.mocked(refreshSetmoreFeed).mockRejectedValueOnce("boom");
    expect((await saveSetmoreOwnerSettings(BIZ, { icalFeedUrl: "https://setmore.com/feed.ics" })).feed).toEqual({
      kind: "error",
      detail: "boom"
    });
  });

  it("turns the native page on and off, and reports a page update failure", async () => {
    vi.mocked(getBookingPageForBusiness).mockResolvedValue({ enabled: true } as never);
    await saveSetmoreOwnerSettings(BIZ, { disableNativeBooking: true });
    expect(upsertBookingPage).toHaveBeenCalledWith(BIZ, { enabled: false });

    vi.mocked(getBookingPageForBusiness).mockResolvedValue(null);
    await saveSetmoreOwnerSettings(BIZ, { disableNativeBooking: true });
    expect(upsertBookingPage).toHaveBeenCalledTimes(1);

    vi.mocked(getBookingPageForBusiness).mockResolvedValue({ enabled: false } as never);
    await saveSetmoreOwnerSettings(BIZ, { disableNativeBooking: false });
    expect(upsertBookingPage).toHaveBeenCalledWith(BIZ, { enabled: true });

    vi.mocked(getBookingPageForBusiness).mockResolvedValue({ enabled: true } as never);
    await saveSetmoreOwnerSettings(BIZ, { disableNativeBooking: false });
    expect(upsertBookingPage).toHaveBeenCalledTimes(2);

    vi.mocked(getBookingPageForBusiness).mockRejectedValueOnce(new Error("page"));
    const failed = await saveSetmoreOwnerSettings(BIZ, { disableNativeBooking: true });
    expect(failed.nativePageError).toBe("page");

    vi.mocked(getBookingPageForBusiness).mockRejectedValueOnce("page");
    const stringy = await saveSetmoreOwnerSettings(BIZ, { disableNativeBooking: true });
    expect(stringy.nativePageError).toBe("page");
  });
});
