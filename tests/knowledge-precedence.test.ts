import { describe, expect, it } from "vitest";
import {
  assertsBanned,
  guardLeadPricingReply,
  KNOWLEDGE_WINS_LINE,
  memoryForPrompt,
  moneySlots,
  policyClaims,
  safePricingSentence,
  stripConflictingBullets,
  textConflictsWithAuthority
} from "../supabase/functions/_shared/knowledge_precedence";

const IDENTITY =
  "Management is $100 a week. Meta has no minimum. A sensible start is $25-$30 a day.";

describe("knowledge precedence", () => {
  it("treats 100.00 and 100 as the same weekly price", () => {
    expect(moneySlots("Management is $100.00 a week").week).toBe("100");
    expect(moneySlots("Management is $100 a week").week).toBe("100");
    expect(textConflictsWithAuthority("Management is $100.00 a week", IDENTITY)).toBe(false);
  });

  it("flags a different weekly price and a stated minimum", () => {
    expect(textConflictsWithAuthority("Offer: $200 a week", IDENTITY)).toBe(true);
    expect(textConflictsWithAuthority("Meta requires a $30-$50 a day minimum", IDENTITY)).toBe(true);
    expect(policyClaims(IDENTITY).metaMinimum).toBe("none");
    expect(policyClaims("commit to $30 a day minimum").metaMinimum).toBe("required");
  });

  it("returns the original string when no bullet conflicts", () => {
    const md = "- Keep replies short\n\nWe open at 9.";
    const stripped = stripConflictingBullets(md, IDENTITY);
    expect(stripped.removed).toEqual([]);
    expect(stripped.kept).toBe(md);
  });

  it("drops a conflicting prose line and keeps headings and blank lines", () => {
    const memory = "# memory\n\n- Keep replies short\nOffer: $200 a week for everyone.";
    const safe = memoryForPrompt(IDENTITY, memory);
    expect(safe).toContain("# memory\n\n");
    expect(safe).toContain("Keep replies short");
    expect(safe).not.toContain("$200");
    expect(stripConflictingBullets("", IDENTITY)).toEqual({ kept: "", removed: [] });
  });

  it("rewrites a lead reply that quotes the stale price and a Meta minimum", () => {
    const reply = "It is $200 a week. Meta requires a $30-$50/day minimum.";
    const guarded = guardLeadPricingReply(reply, IDENTITY);
    expect(guarded).not.toContain("Meta requires");
    expect(guarded).not.toContain("$200");
    expect(guarded).toContain("$100");
    expect(guarded.toLowerCase()).toContain("no minimum");
  });

  it("returns the original reply when the knowledge document states no price or ban", () => {
    const reply = "Hello there.";
    expect(guardLeadPricingReply(reply, "We are a friendly team.")).toBe(reply);
    expect(guardLeadPricingReply("", IDENTITY)).toBe("");
    expect(guardLeadPricingReply(reply, "  ")).toBe(reply);
  });

  it("does not treat a ban instruction, or an unrelated minimum, as a claim", () => {
    expect(assertsBanned("Never say Meta requires a minimum", ["meta requires", "minimum"])).toBe(
      false
    );
    expect(assertsBanned("There is a 15 minute minimum", ["minimum"])).toBe(false);
    expect(assertsBanned("Meta requires a $30 a day minimum", ["meta requires", "minimum"])).toBe(
      true
    );
  });

  it("covers month prices, a second price in the same slot, and a document with only a daily figure", () => {
    expect(moneySlots("$100 a week then $200 a week and $40 a month").month).toBe("40");
    expect(moneySlots("$100 a week then $200 a week").week).toBe("100");
    expect(moneySlots("$100 a week then $200 a week then $100 a week").all.week).toEqual([
      "100",
      "200"
    ]);
    expect(textConflictsWithAuthority("$400 a month", "The plan is $800 a month.")).toBe(true);
    expect(textConflictsWithAuthority("", IDENTITY)).toBe(false);
    expect(safePricingSentence("Meta has no minimum.").toLowerCase()).toContain("no minimum");
    expect(safePricingSentence("About $25 a day.")).toContain("$25");
    expect(safePricingSentence("We are a friendly team.")).toContain("knowledge document");
    const rewritten = guardLeadPricingReply("We commit to $30 a day.", "Meta has no minimum.");
    expect(rewritten.toLowerCase()).toContain("no minimum");
    expect(assertsBanned("The minimum is $30", ["minimum"])).toBe(true);
    expect(assertsBanned("meta minimum spend", ["minimum"])).toBe(true);
    expect(assertsBanned("ad spend minimum", ["minimum"])).toBe(true);
    expect(assertsBanned("minimum /day", ["minimum"])).toBe(true);
    expect(assertsBanned("minimum per day", ["minimum"])).toBe(true);
    expect(assertsBanned("minimum a day", ["minimum"])).toBe(true);
    expect(policyClaims("Never say").banned).toEqual([]);
    expect(policyClaims("Never say meta requires a floor").banned).toContain("meta requires");
    expect(stripConflictingBullets("- Keep replies short", "")).toEqual({
      kept: "- Keep replies short",
      removed: []
    });
    expect(memoryForPrompt("", "- Offer: $200 a week")).toBe("- Offer: $200 a week");
  });

  it("builds one safe sentence from the document", () => {
    const sentence = safePricingSentence(IDENTITY);
    expect(sentence).toContain("$100 a week");
    expect(sentence.toLowerCase()).toContain("no minimum");
    expect(sentence).toContain("$25-30");
    expect(KNOWLEDGE_WINS_LINE.toLowerCase()).toContain("knowledge document wins");
  });

  it("flags a minimum claim that names no dollar amount", () => {
    expect(textConflictsWithAuthority("Meta requires a change.", "Meta has no minimum.")).toBe(
      true
    );
    expect(textConflictsWithAuthority("Meta requires a change.", "We are a friendly team.")).toBe(
      false
    );
    expect(textConflictsWithAuthority("There is no minimum.", "There is no minimum.")).toBe(
      false
    );
    expect(textConflictsWithAuthority("Hello there.", "Meta has no minimum.")).toBe(false);
  });

  it("rewrites a monthly price and inserts the safe sentence once", () => {
    const month = guardLeadPricingReply("It is $400 a month.", "The plan is $800 a month.");
    expect(month).toContain("$800 a month");
    expect(month).not.toContain("$400");

    const twice = guardLeadPricingReply(
      "Meta requires a change. We commit to $40 a day.",
      "Meta has no minimum."
    );
    expect(twice.split("Meta has no minimum.").length - 1).toBe(1);
    expect(twice).not.toContain("commit");

    const already = "Management is $100 a week.";
    expect(guardLeadPricingReply(already, IDENTITY)).toBe(already);

    const extra = guardLeadPricingReply(
      "Management is $100 a week. Setup is $50 a month.",
      IDENTITY
    );
    expect(extra).toContain("$50 a month");
    expect(extra).toContain("$100 a week");
  });

  it("keeps a second allowed price and replaces only a figure the document never states", () => {
    const tiers =
      "Management is $100 a week. With a content manager the total is $200 a week.";
    expect(textConflictsWithAuthority("With the content manager it is $200 a week.", tiers)).toBe(
      false
    );
    expect(textConflictsWithAuthority("Premium is $100 a month. Basic is $40 a month.", "Plans are $40 a month and $100 a month.")).toBe(
      false
    );
    expect(textConflictsWithAuthority("$400 a month", "Meta has no minimum.")).toBe(false);
    expect(
      textConflictsWithAuthority("$100 a week and $400 a week", "Management is $100 a week.")
    ).toBe(true);
    const kept = guardLeadPricingReply(
      "With the content manager it is $200 a week total.",
      tiers
    );
    expect(kept).toContain("$200 a week");
    expect(kept).not.toContain("$100");

    const invented = guardLeadPricingReply("The plan is $400 a week.", tiers);
    expect(invented).not.toContain("$400");
    expect(invented).toContain("$100 a week");
  });
});
