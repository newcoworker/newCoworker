/**
 * Messenger inbox Page filter (PR 6): ChannelIndexList offers a Page
 * select when the caller passes Pages, and renders each row's Page badge.
 */
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChannelIndexList } from "@/components/dashboard/ChannelIndexList";
import type { ChannelIndexRow } from "@/components/dashboard/channel-index-rows";

const ROWS: ChannelIndexRow[] = [
  {
    id: "conv-1",
    title: "Ada",
    detail: "Messenger",
    count: 3,
    at: "2026-12-03T10:00:00.000Z",
    badge: "Second Page"
  }
];

const PAGES = [
  { id: "page-A", label: "First Page" },
  { id: "page-B", label: "Second Page" }
];

function list(extra: Record<string, unknown> = {}) {
  return renderToString(
    createElement(ChannelIndexList, {
      businessId: "00000000-0000-0000-0000-000000000001",
      rows: ROWS,
      initialCursor: null,
      hrefBase: "/dashboard/messenger",
      endpoint: "messenger",
      emptyTitle: "No conversations yet.",
      emptyDetail: "When someone messages, they appear here.",
      labels: { loading: "Loading", failed: "Failed", end: "End" },
      ...extra
    })
  );
}

describe("ChannelIndexList Page filter", () => {
  it("offers a Page select when Pages are passed, and renders the badge", () => {
    const html = list({ pages: PAGES });
    expect(html).toContain("All Pages");
    expect(html).toContain("First Page");
    expect(html).toContain("Second Page");
    // The badge sits on the row, next to the title.
    expect(html).toContain(">Second Page<");
  });

  it("shows no select when no Pages are passed (webchat and other lists)", () => {
    const html = list();
    expect(html).not.toContain("All Pages");
    expect(html).not.toContain("<select");
  });

  it("shows no select for a single Page", () => {
    const html = list({ pages: [PAGES[0]] });
    expect(html).not.toContain("<select");
  });
});
