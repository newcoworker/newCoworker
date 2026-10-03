import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mergeSmsThreadServerPage } from "@/components/dashboard/sms-thread-history-merge";

type Row = { id: string; content: string; timestamp: string };

function row(id: string, content: string, timestamp: string): Row {
  return { id, content, timestamp };
}

describe("mergeSmsThreadServerPage", () => {
  it("shows a just-sent reply and keeps older pages already loaded", () => {
    const older = [row("o1", "earlier", "2026-10-02T15:00:00.000Z")];
    const firstPage = [
      row("a", "claim notice", "2026-10-02T19:19:00.000Z"),
      row("b", "still there", "2026-10-02T20:00:00.000Z")
    ];
    const refreshed = [
      ...firstPage,
      row("c", "owner reply", "2026-10-02T21:00:00.000Z")
    ];
    const merged = mergeSmsThreadServerPage([...older, ...firstPage], false, refreshed, true);
    expect(merged.messages.map((m) => m.id)).toEqual(["o1", "a", "b", "c"]);
    expect(merged.messages[3]?.content).toBe("owner reply");
    expect(merged.hasMore).toBe(false);
  });

  it("adopts the server page when no earlier page is loaded", () => {
    const current = [row("a", "old", "2026-10-02T19:19:00.000Z")];
    const refreshed = [
      row("a", "old", "2026-10-02T19:19:00.000Z"),
      row("c", "owner reply", "2026-10-02T21:00:00.000Z")
    ];
    const merged = mergeSmsThreadServerPage(current, true, refreshed, true);
    expect(merged.messages.map((m) => m.content)).toEqual(["old", "owner reply"]);
    expect(merged.hasMore).toBe(true);
  });

  it("keeps a row the newest page dropped when a send pushed it past the cap", () => {
    const current = [
      row("m0", "slid off", "2026-10-02T12:00:00.000Z"),
      row("m1", "still on page", "2026-10-02T12:01:00.000Z")
    ];
    const refreshed = [
      row("m1", "still on page", "2026-10-02T12:01:00.000Z"),
      row("m2", "new reply", "2026-10-02T12:02:00.000Z")
    ];
    const merged = mergeSmsThreadServerPage(current, true, refreshed, true);
    expect(merged.messages.map((m) => m.id)).toEqual(["m0", "m1", "m2"]);
    expect(merged.hasMore).toBe(true);
  });

  it("uses the server copy when a row already on screen was updated", () => {
    const current = [row("a", "sending", "2026-10-02T19:19:00.000Z")];
    const refreshed = [row("a", "delivered", "2026-10-02T19:19:00.000Z")];
    const merged = mergeSmsThreadServerPage(current, false, refreshed, false);
    expect(merged.messages).toEqual(refreshed);
  });

  it("replaces the list when the page shares no id", () => {
    const current = [row("old-thread", "other number", "2026-10-02T19:19:00.000Z")];
    const refreshed = [row("new-thread", "this number", "2026-10-02T20:00:00.000Z")];
    const merged = mergeSmsThreadServerPage(current, false, refreshed, true);
    expect(merged.messages).toEqual(refreshed);
    expect(merged.hasMore).toBe(true);
  });

  it("clears the thread when the server page is empty", () => {
    const current = [row("a", "gone", "2026-10-02T19:19:00.000Z")];
    const merged = mergeSmsThreadServerPage(current, true, [], false);
    expect(merged.messages).toEqual([]);
    expect(merged.hasMore).toBe(false);
  });

  it("drops a duplicate id in the older prefix", () => {
    const older = row("o1", "earlier", "2026-10-02T15:00:00.000Z");
    const current = [older, { ...older }, row("a", "page", "2026-10-02T19:19:00.000Z")];
    const refreshed = [
      row("a", "page", "2026-10-02T19:19:00.000Z"),
      row("c", "reply", "2026-10-02T21:00:00.000Z")
    ];
    const merged = mergeSmsThreadServerPage(current, false, refreshed, true);
    expect(merged.messages.map((m) => m.id)).toEqual(["o1", "a", "c"]);
  });
});

describe("SmsThreadHistory applies a refreshed server page", () => {
  const source = readFileSync(
    join(process.cwd(), "src/components/dashboard/SmsThreadHistory.tsx"),
    "utf8"
  );

  it("merges initialMessages during render instead of leaving useState on the first copy", () => {
    expect(source).toContain("mergeSmsThreadServerPage");
    expect(source).toMatch(/if \(seenPage !== initialMessages \|\| seenHasMore !== initialHasMore\)/);
    expect(source).not.toMatch(/useEffect\(\(\) => \{\s*setMessages\(initialMessages\)/);
  });
});
