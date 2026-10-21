import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/setmore/db", () => ({ getSetmoreSettings: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn() } }));

import { getSetmoreSettings } from "@/lib/setmore/db";
import {
  nativeBookingSuppressed,
  readSetmoreLinkMode,
  setmoreLinkBookResult,
  setmoreLinkChangeResult,
  setmoreLinkFindResult,
  setmoreSettingsActive
} from "@/lib/setmore/link";

const BIZ = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("setmoreSettingsActive", () => {
  it("is active for a url, a feed, or a webhook, and not for a secret alone", () => {
    expect(setmoreSettingsActive(null)).toBe(false);
    expect(
      setmoreSettingsActive({ booking_page_url: null, ical_feed_url: null, last_webhook_at: null })
    ).toBe(false);
    expect(
      setmoreSettingsActive({ booking_page_url: "  ", ical_feed_url: "", last_webhook_at: "" })
    ).toBe(false);
    expect(
      setmoreSettingsActive({
        booking_page_url: "https://setmore.com/book",
        ical_feed_url: null,
        last_webhook_at: null
      })
    ).toBe(true);
    expect(
      setmoreSettingsActive({ booking_page_url: null, ical_feed_url: "https://x/f", last_webhook_at: null })
    ).toBe(true);
    expect(
      setmoreSettingsActive({
        booking_page_url: null,
        ical_feed_url: null,
        last_webhook_at: "2026-06-01T00:00:00Z"
      })
    ).toBe(true);
  });
});

describe("readSetmoreLinkMode", () => {
  it("returns the trimmed url, or null when there is none", async () => {
    vi.mocked(getSetmoreSettings).mockResolvedValue({
      booking_page_url: "  https://setmore.com/book  "
    } as never);
    expect(await readSetmoreLinkMode(BIZ)).toEqual({ url: "https://setmore.com/book" });
    vi.mocked(getSetmoreSettings).mockResolvedValue({ booking_page_url: "  " } as never);
    expect(await readSetmoreLinkMode(BIZ)).toBeNull();
    vi.mocked(getSetmoreSettings).mockResolvedValue(null);
    expect(await readSetmoreLinkMode(BIZ)).toBeNull();
  });

  it("fails open when the read throws", async () => {
    vi.mocked(getSetmoreSettings).mockRejectedValueOnce(new Error("down"));
    expect(await readSetmoreLinkMode(BIZ)).toBeNull();
    vi.mocked(getSetmoreSettings).mockRejectedValueOnce("down");
    expect(await readSetmoreLinkMode(BIZ)).toBeNull();
  });
});

describe("nativeBookingSuppressed", () => {
  it("is true only when the flag is set, and fails open", async () => {
    vi.mocked(getSetmoreSettings).mockResolvedValue({ disable_native_booking: true } as never);
    expect(await nativeBookingSuppressed(BIZ)).toBe(true);
    vi.mocked(getSetmoreSettings).mockResolvedValue({ disable_native_booking: false } as never);
    expect(await nativeBookingSuppressed(BIZ)).toBe(false);
    vi.mocked(getSetmoreSettings).mockResolvedValue(null);
    expect(await nativeBookingSuppressed(BIZ)).toBe(false);
    vi.mocked(getSetmoreSettings).mockRejectedValueOnce(new Error("down"));
    expect(await nativeBookingSuppressed(BIZ)).toBe(false);
    vi.mocked(getSetmoreSettings).mockRejectedValueOnce("down");
    expect(await nativeBookingSuppressed(BIZ)).toBe(false);
  });
});

describe("link results", () => {
  it("never claims the appointment is booked", () => {
    expect(setmoreLinkFindResult("https://setmore.com/book").detail).toBe("setmore_link_only");
    const booked = setmoreLinkBookResult("https://setmore.com/book");
    expect(booked.detail).toBe("booking_link_created");
    expect(booked.data).toMatchObject({ eventId: null, provider: "setmore" });
    expect(setmoreLinkChangeResult("https://setmore.com/book", "move").message).toMatch(/move/);
    expect(setmoreLinkChangeResult("https://setmore.com/book", "cancel").message).toMatch(/cancel/);
  });
});
