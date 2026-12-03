import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChannelIndexList } from "@/components/dashboard/ChannelIndexList";
import type { ChannelIndexRow } from "@/components/dashboard/channel-index-rows";

const ROOT = join(__dirname, "..");

const PAGES = [
  "src/app/dashboard/webchat/page.tsx",
  "src/app/dashboard/messenger/page.tsx",
  "src/app/dashboard/whatsapp/page.tsx",
  "src/app/admin/(protected)/[businessId]/webchat/page.tsx"
];

function source(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

describe("ChannelIndexList receives a string href base, not a function", () => {
  it("accepts hrefBase and no page passes hrefFor", () => {
    const list = source("src/components/dashboard/ChannelIndexList.tsx");
    expect(list).toContain("hrefBase: string");
    expect(list).not.toContain("hrefFor");
    for (const page of PAGES) {
      expect(source(page)).not.toContain("hrefFor");
    }
  });

  it("passes the matching hrefBase from each page", () => {
    expect(source("src/app/dashboard/webchat/page.tsx")).toContain('hrefBase="/dashboard/webchat"');
    expect(source("src/app/dashboard/messenger/page.tsx")).toContain('hrefBase="/dashboard/messenger"');
    expect(source("src/app/dashboard/whatsapp/page.tsx")).toContain('hrefBase="/dashboard/messenger"');
    expect(source("src/app/admin/(protected)/[businessId]/webchat/page.tsx")).toContain("hrefBase={`/admin/${businessId}/webchat`}");
  });

  it("renders rows linking to `${hrefBase}/${id}`", () => {
    const rows: ChannelIndexRow[] = [
      { id: "session-1", title: "Ada", detail: "ada@example.com", count: 3, at: "2026-12-03T10:00:00.000Z" },
      { id: "session-2", title: "Bo", detail: "No contact details captured", count: 1, at: "2026-12-03T09:00:00.000Z" }
    ];
    const html = renderToString(
      createElement(ChannelIndexList, {
        businessId: "00000000-0000-0000-0000-000000000001",
        rows,
        initialCursor: null,
        hrefBase: "/dashboard/webchat",
        endpoint: "webchat",
        emptyTitle: "No web chats yet.",
        emptyDetail: "Enable the widget.",
        labels: { loading: "Loading", failed: "Failed", end: "End" }
      })
    );
    expect(html).toContain('href="/dashboard/webchat/session-1"');
    expect(html).toContain('href="/dashboard/webchat/session-2"');
  });
});
