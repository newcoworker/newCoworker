import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  FOLLOW_UP_STOP_LOOKUP_LIMIT,
  followUpStopLookupPatternSets,
  followUpStopLookupTruncated,
  followUpStopTruncatedText,
  handleFollowUpStopReply,
  parseFollowUpStopReply,
  type FollowUpStopCandidate,
  type FollowUpStopEffects
} from "../supabase/functions/_shared/ai_flows/follow_up_stop_reply.ts";

const leadA: FollowUpStopCandidate = {
  contactId: "contact-a",
  name: "Test Lead A",
  phone: "+15555550101",
  tags: ["Needs Follow Up", "Engaged"],
  neverAutoFollowUp: false
};
const leadB: FollowUpStopCandidate = {
  contactId: "contact-b",
  name: "Test Lead B",
  phone: "+15555550102",
  tags: ["needs follow up"],
  neverAutoFollowUp: false
};

function effects(): FollowUpStopEffects & {
  updateContact: ReturnType<typeof vi.fn>;
  cancelFollowUpRuns: ReturnType<typeof vi.fn>;
  cancelScheduledSms: ReturnType<typeof vi.fn>;
  reply: ReturnType<typeof vi.fn>;
} {
  return {
    updateContact: vi.fn(async () => undefined),
    cancelFollowUpRuns: vi.fn(async () => 2),
    cancelScheduledSms: vi.fn(async () => 1),
    reply: vi.fn(async () => undefined)
  };
}

describe("parseFollowUpStopReply", () => {
  it.each([
    ["Stop Test Lead A", "Test Lead A"],
    ["S, Test Lead A", "Test Lead A"],
    ["S Test Lead A", "Test Lead A"],
    ["Stop follow up for Test Lead B", "Test Lead B"],
    ["Stop follow-up for Test Lead B", "Test Lead B"],
    ["Stop following up with Test Lead B", "Test Lead B"],
    ["Stop follow ups for Test Lead B", "Test Lead B"],
    ["Test Lead A, S", "Test Lead A"],
    ["stop test lead a", "test lead a"]
  ])("accepts %s", (text, name) => {
    expect(parseFollowUpStopReply(text)).toBe(name);
  });

  it.each([
    "STOP",
    "stop",
    "STOPALL",
    "UNSUBSCRIBE",
    "S",
    "Can you stop by tomorrow?",
    "Stop by tomorrow",
    "F, Test Lead A",
    "Stop follow up",
    "S, !",
    "Stop stop",
    "S, unsubscribe",
    ""
  ])("rejects %s", (text) => {
    expect(parseFollowUpStopReply(text)).toBeNull();
  });
});

describe("handleFollowUpStopReply", () => {
  it("applies all four effects for exactly one match and confirms", async () => {
    const fx = effects();
    const outcome = await handleFollowUpStopReply({
      isStaff: true,
      name: "Test Lead A",
      candidates: [leadA, leadB],
      effects: fx
    });
    expect(outcome).toMatchObject({ kind: "stopped", canceledRuns: 2, canceledScheduledSms: 1 });
    expect(fx.updateContact).toHaveBeenCalledWith(leadA, ["Engaged"]);
    expect(fx.cancelFollowUpRuns).toHaveBeenCalledWith(leadA);
    expect(fx.cancelScheduledSms).toHaveBeenCalledWith(leadA);
    expect(fx.reply).toHaveBeenCalledWith(
      expect.stringContaining("Stopped AI follow-up for Test Lead A"),
      "fu-stop-ok"
    );
  });

  it("falls back to the command name and singularizes one run", async () => {
    const fx = effects();
    fx.cancelFollowUpRuns.mockResolvedValue(1);
    fx.cancelScheduledSms.mockResolvedValue(3);
    const unnamed = { ...leadA, name: "  " };
    const outcome = await handleFollowUpStopReply({
      isStaff: true,
      name: "",
      candidates: [unnamed],
      effects: fx
    });
    expect(outcome).toMatchObject({ kind: "stopped", canceledRuns: 1, canceledScheduledSms: 3 });
    expect(fx.reply).toHaveBeenCalledWith(
      expect.stringContaining("canceled 1 follow-up run and 3 scheduled texts."),
      "fu-stop-ok"
    );
  });

  it("changes nothing when ambiguous", async () => {
    const fx = effects();
    const outcome = await handleFollowUpStopReply({
      isStaff: true,
      name: "Test Lead",
      candidates: [leadA, leadB],
      effects: fx
    });
    expect(outcome).toEqual({ kind: "ambiguous", names: ["Test Lead A", "Test Lead B"] });
    expect(fx.updateContact).not.toHaveBeenCalled();
    expect(fx.cancelFollowUpRuns).not.toHaveBeenCalled();
    expect(fx.cancelScheduledSms).not.toHaveBeenCalled();
    expect(fx.reply).toHaveBeenCalledWith(
      expect.stringContaining("Which one should I stop follow-up for?"),
      "fu-stop-ambiguous"
    );
  });

  it("changes nothing when no contact matches", async () => {
    const fx = effects();
    const outcome = await handleFollowUpStopReply({
      isStaff: true,
      name: "Missing Lead",
      candidates: [leadA],
      effects: fx
    });
    expect(outcome).toEqual({ kind: "none" });
    expect(fx.updateContact).not.toHaveBeenCalled();
    expect(fx.reply).toHaveBeenCalledWith(
      expect.stringContaining("No contact with that name was found"),
      "fu-stop-none"
    );
  });

  it("never triggers for non-staff", async () => {
    const fx = effects();
    const outcome = await handleFollowUpStopReply({
      isStaff: false,
      name: "Test Lead A",
      candidates: [leadA],
      effects: fx
    });
    expect(outcome).toEqual({ kind: "not_staff" });
    expect(fx.updateContact).not.toHaveBeenCalled();
    expect(fx.reply).not.toHaveBeenCalled();
  });

  it("confirms an already stopped lead idempotently", async () => {
    const fx = effects();
    fx.cancelFollowUpRuns.mockResolvedValue(0);
    fx.cancelScheduledSms.mockResolvedValue(0);
    const stopped = { ...leadA, tags: ["Engaged"], neverAutoFollowUp: true };
    const outcome = await handleFollowUpStopReply({
      isStaff: true,
      name: "Test Lead A",
      candidates: [stopped],
      effects: fx
    });
    expect(outcome).toMatchObject({ kind: "already_stopped" });
    expect(fx.reply).toHaveBeenCalledWith(
      expect.stringContaining("was already stopped"),
      "fu-stop-already"
    );
  });
});

describe("followUpStopLookupTruncated", () => {
  it("is complete under the limit and truncated at it", () => {
    expect(followUpStopLookupTruncated(0)).toBe(false);
    expect(followUpStopLookupTruncated(FOLLOW_UP_STOP_LOOKUP_LIMIT - 1)).toBe(false);
    expect(followUpStopLookupTruncated(FOLLOW_UP_STOP_LOOKUP_LIMIT)).toBe(true);
  });

  it("refusal text says nothing was stopped and asks for the full name", () => {
    const text = followUpStopTruncatedText("Test");
    expect(text).toContain("nothing was stopped");
    expect(text).toContain("full name");
  });
});

describe("followUpStopLookupPatternSets", () => {
  // Simulate PostgREST ilike: % is any run, _ is one char, backslash escapes.
  function ilike(value: string, pattern: string): boolean {
    let source = "^";
    for (let i = 0; i < pattern.length; i += 1) {
      const ch = pattern[i]!;
      if (ch === "\\") {
        i += 1;
        source += pattern[i]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      } else if (ch === "%") source += ".*";
      else if (ch === "_") source += ".";
      else source += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp(`${source}$`, "i").test(value);
  }
  function fetched(typed: string, stored: string): boolean {
    return followUpStopLookupPatternSets(typed).some((set) =>
      set.every((pattern) => ilike(stored, pattern))
    );
  }

  it.each([
    // Typed initial, stored full name (the reported miss) and vice versa.
    ["John S.", "John Smith"],
    ["John S.", "John S."],
    ["John Smith", "John S."],
    ["John Smith", "John S"],
    ["J Smith", "John Smith"],
    ["John Smith", "J. Smith"],
    ["John Q Smith", "John Smith"],
    ["John Smith", "John Q. Smith"],
    // Accent-folded typing against accented storage, and the reverse.
    ["Jose Garcia", "José García"],
    ["José García", "Jose Garcia"],
    ["Test Lead A", "Test Lead A"],
    ["Villanueva", "Maria Villanueva"]
  ])("lookup for %s fetches stored %s", (typed, stored) => {
    expect(fetched(typed, stored)).toBe(true);
  });

  it("initials-only typing falls back to an unfiltered set", () => {
    expect(followUpStopLookupPatternSets("J S")).toEqual([[]]);
    expect(followUpStopLookupPatternSets("  ")).toEqual([[]]);
  });

  it("two-letter tokens need no separate truncated set", () => {
    const sets = followUpStopLookupPatternSets("Jo Sm");
    expect(sets).not.toContainEqual(["%Jo%", "%Sm%", "%Jo%", "%Sm%"]);
    expect(
      sets.filter((set) => set[0] === "%Jo%" && set[1] === "%Sm%")
    ).toHaveLength(1);
  });

  it("escapes ilike wildcards in typed tokens", () => {
    const sets = followUpStopLookupPatternSets("Jo%hn Sm_th");
    expect(sets[0]).toEqual(["%Jo\\%hn%", "%Sm\\_th%"]);
  });

  it("the webhook lookup runs every pattern set", () => {
    const webhook = readFileSync(
      "supabase/functions/telnyx-sms-inbound/index.ts",
      "utf8"
    );
    expect(webhook).toContain("followUpStopLookupPatternSets(name)");
  });
});
