import { describe, expect, it, vi } from "vitest";
import {
  formatOwnerManualContext,
  isOwnerCorrection,
  isOwnerManualSmsSource,
  ownerManualUserTurnNote,
  postOwnerManualCorrection
} from "../supabase/functions/_shared/owner_manual_context";

describe("owner manual context", () => {
  it("recognizes correction language", () => {
    expect(isOwnerCorrection("That price was wrong.")).toBe(true);
    expect(isOwnerCorrection("Actually it is $100 a week.")).toBe(true);
    expect(isOwnerCorrection("It is not $200 a week.")).toBe(true);
    expect(isOwnerCorrection("not 200 a week")).toBe(true);
    expect(isOwnerCorrection("Sounds good, talk tomorrow.")).toBe(false);
    expect(isOwnerManualSmsSource("mcp")).toBe(true);
    expect(isOwnerManualSmsSource("owner_manual")).toBe(true);
    expect(isOwnerManualSmsSource("flow")).toBe(false);
    expect(isOwnerManualSmsSource(null)).toBe(false);
  });

  it("clips a long line and skips a blank body", () => {
    const long = "a".repeat(400);
    const block = formatOwnerManualContext([
      { at: "2026-10-26T17:00:00Z", body: `  ${long}  ` },
      { at: "2026-10-26T18:00:00Z", body: "   " }
    ]);
    expect(block).toContain("...");
    expect(block).not.toContain("a".repeat(320));
  });

  it("formats oldest-first and returns null when empty", () => {
    expect(formatOwnerManualContext([])).toBeNull();
    expect(formatOwnerManualContext([{ at: "", body: "hi" }])).toBeNull();
    const block = formatOwnerManualContext([
      { at: "2026-10-26T18:00:00Z", body: "second" },
      { at: "2026-10-26T17:00:00Z", body: "first" }
    ]);
    expect(block).toContain("OWNER MESSAGES ALREADY SENT");
    expect(block).toContain("Owner (human) sent: first");
    expect(block).toContain("booking");
    expect(block?.indexOf("first")).toBeLessThan(block?.indexOf("second") ?? 0);
    expect(ownerManualUserTurnNote([])).toBeNull();
    expect(ownerManualUserTurnNote([{ at: "", body: "no time" }])).toBeNull();
    const note = ownerManualUserTurnNote([
      { at: "2026-10-26T17:00:00Z", body: "I'm going to release the 11:30 slot" },
      { at: "2026-10-26T18:00:00Z", body: "later note" }
    ]);
    expect(note).toContain("The owner (a human)");
    expect(note).toContain("later note");
    expect(note).toContain("all set");
  });

  it("skips a post that is not a correction or has no platform", async () => {
    const fetchFn = vi.fn();
    expect(
      await postOwnerManualCorrection({
        platformBaseUrl: "https://example.com",
        bearer: "secret",
        businessId: "biz",
        toE164: "+15550001111",
        text: "hello",
        fetchFn
      })
    ).toBe("skipped");
    expect(fetchFn).not.toHaveBeenCalled();
    expect(
      await postOwnerManualCorrection({
        platformBaseUrl: "https://example.com",
        bearer: "",
        businessId: "biz",
        toE164: "+15550001111",
        text: "That was wrong",
        fetchFn
      })
    ).toBe("skipped");
    expect(
      await postOwnerManualCorrection({
        platformBaseUrl: "  ",
        bearer: "secret",
        businessId: "biz",
        toE164: "+15550001111",
        text: "That was wrong",
        fetchFn
      })
    ).toBe("skipped");
  });

  it("reports noted on ok and failed on a non-ok response or a throw", async () => {
    const ok = vi.fn(async (url: string) => new Response("{}", { status: 200 }));
    expect(
      await postOwnerManualCorrection({
        platformBaseUrl: "https://example.com/",
        bearer: "secret",
        businessId: "biz",
        toE164: "+15550001111",
        text: "Actually it is $100 a week",
        fetchFn: ok as typeof fetch
      })
    ).toBe("noted");
    expect(ok.mock.calls[0]?.[0]).toBe(
      "https://example.com/api/internal/owner-manual-correction"
    );

    const failed = vi.fn(async () => new Response("no", { status: 500 }));
    expect(
      await postOwnerManualCorrection({
        platformBaseUrl: "https://example.com",
        bearer: "secret",
        businessId: "biz",
        toE164: "+15550001111",
        text: "wrong price",
        fetchFn: failed
      })
    ).toBe("failed");

    const throwing = vi.fn(async () => {
      throw new Error("down");
    });
    expect(
      await postOwnerManualCorrection({
        platformBaseUrl: "https://example.com",
        bearer: "secret",
        businessId: "biz",
        toE164: "+15550001111",
        text: "wrong price",
        fetchFn: throwing
      })
    ).toBe("failed");
  });
});
