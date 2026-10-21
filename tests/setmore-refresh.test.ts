import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/businesses", () => ({ getBusinessTimezone: vi.fn() }));
vi.mock("@/lib/setmore/db", () => ({
  listSetmoreFeedsDue: vi.fn(),
  markSetmoreFeedFetched: vi.fn(),
  replaceSetmoreIcalBlocks: vi.fn()
}));
vi.mock("@/lib/setmore/feed", () => ({ fetchIcsFeed: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn() } }));

import { getBusinessTimezone } from "@/lib/db/businesses";
import { fetchIcsFeed } from "@/lib/setmore/feed";
import {
  listSetmoreFeedsDue,
  markSetmoreFeedFetched,
  replaceSetmoreIcalBlocks
} from "@/lib/setmore/db";
import { refreshDueSetmoreFeeds, refreshSetmoreFeed } from "@/lib/setmore/refresh";

const ROW = {
  business_id: "biz",
  ical_feed_url: "https://setmore.com/feed.ics",
  ical_etag: "old"
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getBusinessTimezone).mockResolvedValue("America/Phoenix");
});

describe("refreshSetmoreFeed", () => {
  it("errors when there is no url or the fetch fails, and does not mark a failed fetch", async () => {
    expect(await refreshSetmoreFeed({ ...ROW, ical_feed_url: "  " })).toEqual({
      kind: "error",
      detail: "no calendar feed"
    });
    expect(await refreshSetmoreFeed({ ...ROW, ical_feed_url: null })).toEqual({
      kind: "error",
      detail: "no calendar feed"
    });
    vi.mocked(fetchIcsFeed).mockResolvedValue({ kind: "error", detail: "down" });
    expect(await refreshSetmoreFeed(ROW)).toEqual({ kind: "error", detail: "down" });
    expect(markSetmoreFeedFetched).not.toHaveBeenCalled();
  });

  it("keeps the etag on 304 and refuses an unreadable body", async () => {
    vi.mocked(fetchIcsFeed).mockResolvedValue({ kind: "not_modified" });
    expect(await refreshSetmoreFeed(ROW)).toEqual({ kind: "not_modified" });
    expect(markSetmoreFeedFetched).toHaveBeenCalledWith("biz", "old");

    vi.mocked(fetchIcsFeed).mockResolvedValue({
      kind: "ok",
      body: "BEGIN:VEVENT\nSUMMARY:no start\nEND:VEVENT",
      etag: "new",
      url: ROW.ical_feed_url
    });
    expect(await refreshSetmoreFeed(ROW)).toEqual({
      kind: "error",
      detail: "calendar feed could not be read"
    });
    expect(replaceSetmoreIcalBlocks).not.toHaveBeenCalled();
    expect(markSetmoreFeedFetched).toHaveBeenCalledTimes(1);
  });

  it("stores active events and drops cancelled ones", async () => {
    vi.mocked(fetchIcsFeed).mockResolvedValue({
      kind: "ok",
      body: [
        "BEGIN:VEVENT",
        "UID:keep",
        "DTSTART:20260601T150000Z",
        "DTEND:20260601T153000Z",
        "SUMMARY:Keep",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:gone",
        "DTSTART:20260601T160000Z",
        "DTEND:20260601T163000Z",
        "STATUS:CANCELLED",
        "END:VEVENT"
      ].join("\n"),
      etag: "new",
      url: ROW.ical_feed_url
    });
    const result = await refreshSetmoreFeed(ROW);
    expect(result).toEqual({ kind: "refreshed", events: 1 });
    expect(replaceSetmoreIcalBlocks).toHaveBeenCalledWith("biz", [
      expect.objectContaining({ externalId: "keep", source: "ical", title: "Keep" })
    ]);
    expect(markSetmoreFeedFetched).toHaveBeenNthCalledWith(1, "biz", "old");
    expect(markSetmoreFeedFetched).toHaveBeenNthCalledWith(2, "biz", "new");
    const claimedAt = vi.mocked(markSetmoreFeedFetched).mock.invocationCallOrder[0];
    const wroteAt = vi.mocked(replaceSetmoreIcalBlocks).mock.invocationCallOrder[0];
    const finishedAt = vi.mocked(markSetmoreFeedFetched).mock.invocationCallOrder[1];
    expect(claimedAt).toBeLessThan(wroteAt);
    expect(wroteAt).toBeLessThan(finishedAt);
  });

  it("uses UTC when the business zone is missing or unusable", async () => {
    vi.mocked(getBusinessTimezone).mockResolvedValueOnce(null);
    vi.mocked(fetchIcsFeed).mockResolvedValue({
      kind: "ok",
      body: "BEGIN:VCALENDAR\nEND:VCALENDAR",
      etag: null,
      url: ROW.ical_feed_url
    });
    expect(await refreshSetmoreFeed(ROW)).toEqual({ kind: "refreshed", events: 0 });

    vi.mocked(getBusinessTimezone).mockResolvedValueOnce("Not/AZone");
    vi.mocked(fetchIcsFeed).mockResolvedValue({
      kind: "ok",
      body: "BEGIN:VCALENDAR\nEND:VCALENDAR",
      etag: null,
      url: ROW.ical_feed_url
    });
    expect((await refreshSetmoreFeed(ROW)).kind).toBe("refreshed");

    vi.mocked(getBusinessTimezone).mockRejectedValueOnce("no zone");
    vi.mocked(fetchIcsFeed).mockResolvedValue({
      kind: "ok",
      body: "BEGIN:VCALENDAR\nEND:VCALENDAR",
      etag: null,
      url: ROW.ical_feed_url
    });
    expect((await refreshSetmoreFeed(ROW)).kind).toBe("refreshed");
  });
});

describe("refreshDueSetmoreFeeds", () => {
  it("counts successes and keeps going after an error", async () => {
    vi.mocked(listSetmoreFeedsDue).mockResolvedValue([
      ROW,
      { ...ROW, business_id: "bad" },
      { ...ROW, business_id: "thrown" },
      { ...ROW, business_id: "err" }
    ] as never);
    vi.mocked(fetchIcsFeed)
      .mockResolvedValueOnce({ kind: "not_modified" })
      .mockResolvedValueOnce({ kind: "error", detail: "down" })
      .mockRejectedValueOnce("boom")
      .mockRejectedValueOnce(new Error("explode"));
    const result = await refreshDueSetmoreFeeds(new Date("2026-06-01T00:00:00Z"));
    expect(result.checked).toBe(4);
    expect(result.refreshed).toBe(1);
    expect(result.errors).toEqual(["bad: down", "thrown: boom", "err: explode"]);
  });
});
