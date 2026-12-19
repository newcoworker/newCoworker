import { describe, expect, it, vi } from "vitest";
import {
  FOLLOW_UP_STOP_LOOKUP_LIMIT,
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
