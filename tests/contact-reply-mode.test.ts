import { describe, expect, it } from "vitest";
import { SMS_REPLY_MODES as APP_SMS_REPLY_MODES } from "@/lib/customer-memory/types";
import {
  OWNER_REPLY_PROMPT_FRESHNESS_MS,
  SMS_REPLY_MODES,
  buildOwnerReplyAck,
  resolveSmsReplyMode,
  buildOwnerReplyPromptSms,
  chooseOwnerReplyTarget,
  isPromptFresh,
  isRelayableOwnerReply,
  ownerReplyWhichContactText,
  type PendingOwnerPrompt
} from "../supabase/functions/_shared/contact_reply_mode";

describe("SMS_REPLY_MODES lockstep (app types vs edge _shared vs DB check)", () => {
  it("app and edge lists are identical", () => {
    expect([...APP_SMS_REPLY_MODES]).toEqual([...SMS_REPLY_MODES]);
  });
});

describe("resolveSmsReplyMode", () => {
  it("passes through known modes", () => {
    expect(resolveSmsReplyMode("auto")).toBe("auto");
    expect(resolveSmsReplyMode("suppress")).toBe("suppress");
    expect(resolveSmsReplyMode("forward_owner")).toBe("forward_owner");
  });

  it("degrades anything unknown to 'auto' (fail-open to today's behavior)", () => {
    expect(resolveSmsReplyMode(null)).toBe("auto");
    expect(resolveSmsReplyMode(undefined)).toBe("auto");
    expect(resolveSmsReplyMode("")).toBe("auto");
    expect(resolveSmsReplyMode("SUPPRESS")).toBe("auto");
    expect(resolveSmsReplyMode(42)).toBe("auto");
    expect(resolveSmsReplyMode({})).toBe("auto");
  });
});

describe("isPromptFresh", () => {
  const now = Date.parse("2026-07-02T12:00:00Z");

  it("fresh within the window, stale after", () => {
    expect(isPromptFresh("2026-07-02T11:00:00Z", now)).toBe(true);
    expect(
      isPromptFresh(new Date(now - OWNER_REPLY_PROMPT_FRESHNESS_MS).toISOString(), now)
    ).toBe(true);
    expect(
      isPromptFresh(new Date(now - OWNER_REPLY_PROMPT_FRESHNESS_MS - 1000).toISOString(), now)
    ).toBe(false);
  });

  it("unparseable timestamps are never fresh (fail-closed: no accidental relay)", () => {
    expect(isPromptFresh("not-a-date", now)).toBe(false);
    expect(isPromptFresh("", now)).toBe(false);
  });
});

describe("buildOwnerReplyPromptSms", () => {
  it("includes the contact label, the message, and the question", () => {
    const text = buildOwnerReplyPromptSms({
      customerLabel: "Ken",
      inboundText: "Is the house still available?"
    });
    expect(text).toContain("[Reply needed] Ken: Is the house still available?");
    expect(text).toContain("What would you like me to say?");
  });

  it("caps the inbound body at 1000 chars and the whole SMS at 1600 (Safe-Mode forward contract)", () => {
    const text = buildOwnerReplyPromptSms({
      customerLabel: "+15555550123",
      inboundText: "x".repeat(5000)
    });
    // Inbound slice: exactly 1000 x's present, not 1001.
    expect(text).toContain("x".repeat(1000));
    expect(text).not.toContain("x".repeat(1001));
    expect(text.length).toBeLessThanOrEqual(1600);
  });
});

describe("buildOwnerReplyAck", () => {
  it("names the recipient", () => {
    expect(buildOwnerReplyAck("Ken")).toBe("Sent to Ken.");
  });
});

describe("isRelayableOwnerReply", () => {
  it("relays ordinary free text", () => {
    expect(isRelayableOwnerReply("Tell him the house sold last week, sorry!")).toBe(true);
    expect(isRelayableOwnerReply("  Yes, 3pm works.  ")).toBe(true);
    // Digits inside a sentence are fine. A digit-led command is not.
    expect(isRelayableOwnerReply("Call me at 602-555-1234")).toBe(true);
    expect(isRelayableOwnerReply("12 people coming")).toBe(true);
    expect(isRelayableOwnerReply("Call me")).toBe(true);
    // A time or a duration starts with digits and a separator, then another
    // digit. That is an answer for the customer, not a claim command.
    expect(isRelayableOwnerReply("3:30 works for me")).toBe(true);
    expect(isRelayableOwnerReply("2-3 days")).toBe(true);
    expect(isRelayableOwnerReply("10.5 hours")).toBe(true);
    expect(isRelayableOwnerReply("12:30 tomorrow")).toBe(true);
  });

  it("never relays bare digits, 86, or a digit-led command such as 1, Fred Stewart", () => {
    expect(isRelayableOwnerReply("1")).toBe(false);
    expect(isRelayableOwnerReply("2")).toBe(false);
    expect(isRelayableOwnerReply(" 9 ")).toBe(false);
    expect(isRelayableOwnerReply("86")).toBe(false);
    expect(isRelayableOwnerReply("1, Fred Stewart")).toBe(false);
    expect(isRelayableOwnerReply("  1, Fred Stewart  ")).toBe(false);
    expect(isRelayableOwnerReply("1,Fred Stewart")).toBe(false);
    expect(isRelayableOwnerReply("86, note")).toBe(false);
    expect(isRelayableOwnerReply("1. Fred")).toBe(false);
    expect(isRelayableOwnerReply("1: Fred")).toBe(false);
    expect(isRelayableOwnerReply("1- note")).toBe(false);
    expect(isRelayableOwnerReply("*1, Fred Stewart*")).toBe(false);
    expect(isRelayableOwnerReply('"1, Fred Stewart"')).toBe(false);
  });

  it("never relays a bare CALL restart, or a body that is only wrapper marks", () => {
    expect(isRelayableOwnerReply("CALL")).toBe(false);
    expect(isRelayableOwnerReply("call.")).toBe(false);
    expect(isRelayableOwnerReply("Call!")).toBe(false);
    expect(isRelayableOwnerReply("*")).toBe(false);
    expect(isRelayableOwnerReply("***")).toBe(false);
  });

  it("never relays empty/whitespace", () => {
    expect(isRelayableOwnerReply("")).toBe(false);
    expect(isRelayableOwnerReply("   ")).toBe(false);
  });
});

describe("ownerReplyWhichContactText", () => {
  it("names the contacts the owner can choose", () => {
    expect(ownerReplyWhichContactText([])).toBe(
      "Which contact should I send that to? Reply with the name: one of them."
    );
    expect(ownerReplyWhichContactText(["Ken"])).toBe(
      "Which contact should I send that to? Reply with the name: Ken."
    );
    expect(ownerReplyWhichContactText(["Ken", "Fred Stewart"])).toBe(
      "Which contact should I send that to? Reply with the name: Ken or Fred Stewart."
    );
    expect(ownerReplyWhichContactText(["Ken", "Amy", "Fred Stewart"])).toBe(
      "Which contact should I send that to? Reply with the name: Ken, Amy or Fred Stewart."
    );
    expect(ownerReplyWhichContactText(["  ", "Ken"])).toBe(
      "Which contact should I send that to? Reply with the name: Ken."
    );
  });
});

describe("chooseOwnerReplyTarget", () => {
  const now = Date.parse("2026-10-23T15:00:00.000Z");
  const freshAt = "2026-10-23T14:00:00.000Z";
  const staleAt = "2026-10-22T14:00:00.000Z";

  function prompt(over: Partial<PendingOwnerPrompt> & Pick<PendingOwnerPrompt, "id">): PendingOwnerPrompt {
    return {
      customerE164: "+14805550100",
      customerLabel: "Ken",
      createdAt: freshAt,
      stagedReply: null,
      ...over
    };
  }

  it("relays the only fresh prompt and ignores a stale one", () => {
    expect(
      chooseOwnerReplyTarget({
        prompts: [prompt({ id: "old", createdAt: staleAt }), prompt({ id: "ken" })],
        body: "Yes, 3pm works.",
        nowMs: now
      })
    ).toEqual({ kind: "relay", promptId: "ken", text: "Yes, 3pm works.", clearIds: [] });
  });

  it("returns none when every prompt is stale or unreadable", () => {
    expect(
      chooseOwnerReplyTarget({
        prompts: [prompt({ id: "old", createdAt: staleAt }), prompt({ id: "bad", createdAt: "nope" })],
        body: "Yes",
        nowMs: now
      })
    ).toEqual({ kind: "none" });
  });

  it("asks which contact instead of picking the newest when several are open", () => {
    const choice = chooseOwnerReplyTarget({
      prompts: [
        prompt({ id: "fred", customerE164: "+14805550222", customerLabel: "Fred Stewart" }),
        prompt({ id: "ken", customerE164: "+14805550111", customerLabel: "Ken" })
      ],
      body: "Yes, 3pm works.",
      nowMs: now
    });
    expect(choice.kind).toBe("ask");
    if (choice.kind !== "ask") return;
    expect(choice.promptIds).toEqual(["fred", "ken"]);
    expect(choice.stageText).toBe("Yes, 3pm works.");
    expect(choice.askText).toBe(
      "Which contact should I send that to? Reply with the name: Fred Stewart or Ken."
    );
    expect(choice.askText).not.toContain("Yes, 3pm");
  });

  it("sends the staged reply to the contact the owner names", () => {
    const choice = chooseOwnerReplyTarget({
      prompts: [
        prompt({
          id: "fred",
          customerE164: "+14805550222",
          customerLabel: "Fred Stewart",
          stagedReply: "Yes, 3pm works."
        }),
        prompt({
          id: "ken",
          customerE164: "+14805550111",
          customerLabel: "Ken Adams",
          stagedReply: null
        })
      ],
      body: "Ken",
      nowMs: now
    });
    expect(choice).toEqual({
      kind: "relay",
      promptId: "ken",
      text: "Yes, 3pm works.",
      clearIds: ["fred"]
    });
  });

  it("matches a full name, a surname, the phone, or a longer typed name", () => {
    const prompts = [
      prompt({ id: "fred", customerE164: "+14805550222", customerLabel: "Fred Stewart", stagedReply: "On my way" }),
      prompt({ id: "amy", customerE164: "+14805550333", customerLabel: "Amy", stagedReply: "On my way" })
    ];
    expect(
      chooseOwnerReplyTarget({ prompts, body: "Fred Stewart", nowMs: now })
    ).toMatchObject({ kind: "relay", promptId: "fred", text: "On my way" });
    expect(chooseOwnerReplyTarget({ prompts, body: "Amy", nowMs: now })).toMatchObject({
      kind: "relay",
      promptId: "amy",
      text: "On my way"
    });
    expect(chooseOwnerReplyTarget({ prompts, body: "Stewart", nowMs: now })).toMatchObject({
      kind: "relay",
      promptId: "fred"
    });
    expect(chooseOwnerReplyTarget({ prompts, body: "+14805550333", nowMs: now })).toMatchObject({
      kind: "relay",
      promptId: "amy"
    });
    expect(
      chooseOwnerReplyTarget({ prompts, body: "Amy from the office", nowMs: now })
    ).toMatchObject({ kind: "relay", promptId: "amy" });
  });

  it("asks again when the name fits two contacts or there is no staged text", () => {
    const twoFreds = chooseOwnerReplyTarget({
      prompts: [
        prompt({ id: "a", customerLabel: "Fred Stewart", stagedReply: "Hi" }),
        prompt({ id: "b", customerE164: "+14805550999", customerLabel: "Fred Jones", stagedReply: "Hi" })
      ],
      body: "Fred",
      nowMs: now
    });
    expect(twoFreds.kind).toBe("ask");

    const unnamed = chooseOwnerReplyTarget({
      prompts: [
        prompt({ id: "a", customerLabel: "Ken", stagedReply: null }),
        prompt({ id: "b", customerE164: "+14805550222", customerLabel: "Fred Stewart", stagedReply: null })
      ],
      body: "Ken",
      nowMs: now
    });
    expect(unnamed.kind).toBe("ask");

    const blank = chooseOwnerReplyTarget({
      prompts: [
        prompt({ id: "a", customerLabel: "", customerE164: "+14805550111" }),
        prompt({ id: "b", customerLabel: " ", customerE164: "+14805550222" })
      ],
      body: "   ",
      nowMs: now
    });
    expect(blank.kind).toBe("ask");
    if (blank.kind !== "ask") return;
    expect(blank.askText).toContain("+14805550111");
    expect(blank.stageText).toBe("");
    const unlabeled = chooseOwnerReplyTarget({
      prompts: [
        prompt({ id: "a", customerLabel: "", customerE164: "+14805550111" }),
        prompt({ id: "b", customerLabel: "", customerE164: "+14805550222" })
      ],
      body: "hello there",
      nowMs: now
    });
    expect(unlabeled.kind).toBe("ask");
  });

  it("does not reuse a staged reply that disagrees across prompts", () => {
    const choice = chooseOwnerReplyTarget({
      prompts: [
        prompt({ id: "a", customerLabel: "Ken", stagedReply: null }),
        prompt({ id: "b", customerE164: "+14805550222", customerLabel: "Fred", stagedReply: "Evening" }),
        prompt({ id: "c", customerE164: "+14805550333", customerLabel: "Amy", stagedReply: "Morning" })
      ],
      body: "Ken",
      nowMs: now
    });
    expect(choice.kind).toBe("ask");
  });

  it("caps the staged text at 1600 characters", () => {
    const choice = chooseOwnerReplyTarget({
      prompts: [prompt({ id: "a" }), prompt({ id: "b", customerE164: "+14805550222", customerLabel: "Fred" })],
      body: "x".repeat(2000),
      nowMs: now
    });
    expect(choice.kind).toBe("ask");
    if (choice.kind !== "ask") return;
    expect(choice.stageText.length).toBe(1600);
  });
});
