/**
 * SMS reply binding: an approval digit and a wait_for_reply only consume
 * a text that still belongs to them. The Oct 19 incident is the composition
 * case: a warm-call "1" thirteen hours after the five-minute window, plus
 * a contact-form approval parked since Oct 8, must claim the lead and
 * must not approve the old gate.
 */
import { describe, expect, it, vi } from "vitest";
import { matchLateClaimReply } from "../supabase/functions/_shared/ai_flows/late_claim";
import {
  APPROVAL_SMS_TTL_MS,
  ambiguousOffersYieldToApproval,
  approvalActionLabel,
  approvalDecisionAck,
  approvalParkStamps,
  approvalPromptAtMs,
  approvalSmsEligible,
  claimYieldsToNewerApproval,
  lookupLatestReplyPromptAtMs,
  maxReplyPromptAtMs,
  offerReplyPromptAtMs,
  pickApprovalSmsRun,
  replyWaitStillOpen,
  timeOf,
  warmCallClaimAck,
  type ApprovalSmsRun,
  type ReplyPromptRun
} from "../supabase/functions/_shared/ai_flows/reply_binding";

const OWNER = "+16025550100";
const NOW = Date.parse("2026-10-19T18:00:00.000Z");
const DAY = APPROVAL_SMS_TTL_MS;

describe("timeOf", () => {
  it("accepts finite numbers and parseable strings, and rejects the rest", () => {
    expect(timeOf(NOW)).toBe(NOW);
    expect(timeOf(0)).toBe(0);
    expect(timeOf("2026-10-19T18:00:00.000Z")).toBe(NOW);
    expect(timeOf("  2026-10-19T18:00:00.000Z  ")).toBe(NOW);
    expect(timeOf(Number.NaN)).toBeNull();
    expect(timeOf(Number.POSITIVE_INFINITY)).toBeNull();
    expect(timeOf("")).toBeNull();
    expect(timeOf("   ")).toBeNull();
    expect(timeOf("not-a-date")).toBeNull();
    expect(timeOf(null)).toBeNull();
    expect(timeOf(undefined)).toBeNull();
    expect(timeOf({ at: NOW })).toBeNull();
    expect(timeOf(true)).toBeNull();
  });
});

describe("approvalParkStamps", () => {
  it("stores the prompt time and a 24 hour expiry", () => {
    expect(approvalParkStamps(NOW)).toEqual({
      prompted_at: "2026-10-19T18:00:00.000Z",
      expires_at: "2026-10-20T18:00:00.000Z"
    });
  });
});

describe("approvalSmsEligible", () => {
  const fresh = {
    expiresAt: new Date(NOW + DAY).toISOString(),
    promptedAt: new Date(NOW).toISOString(),
    parkedAt: new Date(NOW).toISOString(),
    latestPromptAtMs: null as number | null,
    nowMs: NOW + 1000
  };

  it("matches a fresh gate that is the latest prompt", () => {
    expect(approvalSmsEligible(fresh)).toBe(true);
    expect(approvalSmsEligible({ ...fresh, latestPromptAtMs: NOW })).toBe(true);
    expect(approvalSmsEligible({ ...fresh, latestPromptAtMs: NOW - 1 })).toBe(true);
  });

  it("rejects a strictly newer prompt, an expired gate, and a gate with no clock", () => {
    expect(approvalSmsEligible({ ...fresh, latestPromptAtMs: NOW + 1 })).toBe(false);
    expect(approvalSmsEligible({ ...fresh, nowMs: NOW + DAY })).toBe(false);
    expect(approvalSmsEligible({ ...fresh, nowMs: NOW + DAY + 1 })).toBe(false);
    expect(
      approvalSmsEligible({
        expiresAt: null,
        promptedAt: null,
        parkedAt: null,
        latestPromptAtMs: null,
        nowMs: NOW
      })
    ).toBe(false);
    expect(
      approvalSmsEligible({
        expiresAt: "nope",
        promptedAt: "nope",
        parkedAt: "nope",
        latestPromptAtMs: null,
        nowMs: NOW
      })
    ).toBe(false);
  });

  it("falls back to the park time when the gate never stored stamps", () => {
    expect(
      approvalSmsEligible({
        expiresAt: null,
        promptedAt: null,
        parkedAt: new Date(NOW - 60_000).toISOString(),
        latestPromptAtMs: null,
        nowMs: NOW
      })
    ).toBe(true);
    expect(
      approvalSmsEligible({
        expiresAt: null,
        promptedAt: null,
        parkedAt: NOW - DAY - 1,
        latestPromptAtMs: null,
        nowMs: NOW
      })
    ).toBe(false);
  });

  it("uses a numeric expiry and a prompted_at that is not the park time", () => {
    expect(
      approvalSmsEligible({
        expiresAt: NOW + 1000,
        promptedAt: NOW - 5000,
        parkedAt: NOW,
        latestPromptAtMs: NOW - 5000,
        nowMs: NOW
      })
    ).toBe(true);
  });
});

describe("replyWaitStillOpen", () => {
  it("closes a passed deadline and a deadline-less wait older than 24 hours", () => {
    expect(
      replyWaitStillOpen({
        respondByAt: new Date(NOW - 1).toISOString(),
        promptedAt: null,
        parkedAt: new Date(NOW).toISOString(),
        latestPromptAtMs: null,
        nowMs: NOW
      })
    ).toBe(false);
    expect(
      replyWaitStillOpen({
        respondByAt: null,
        promptedAt: null,
        parkedAt: new Date(NOW - DAY - 1).toISOString(),
        latestPromptAtMs: null,
        nowMs: NOW
      })
    ).toBe(false);
  });

  it("stays open at exactly 24 hours, with a future deadline, and with no timestamps", () => {
    expect(
      replyWaitStillOpen({
        respondByAt: null,
        promptedAt: null,
        parkedAt: NOW - DAY,
        latestPromptAtMs: null,
        nowMs: NOW
      })
    ).toBe(true);
    expect(
      replyWaitStillOpen({
        respondByAt: new Date(NOW + 60_000).toISOString(),
        promptedAt: new Date(NOW).toISOString(),
        parkedAt: new Date(NOW - DAY - 1).toISOString(),
        latestPromptAtMs: NOW,
        nowMs: NOW
      })
    ).toBe(true);
    expect(
      replyWaitStillOpen({
        respondByAt: null,
        promptedAt: null,
        parkedAt: null,
        latestPromptAtMs: NOW,
        nowMs: NOW
      })
    ).toBe(true);
    expect(
      replyWaitStillOpen({
        respondByAt: "nope",
        promptedAt: "nope",
        parkedAt: "nope",
        latestPromptAtMs: null,
        nowMs: NOW
      })
    ).toBe(true);
  });

  it("closes when a newer prompt was sent to this sender", () => {
    expect(
      replyWaitStillOpen({
        respondByAt: new Date(NOW + 60_000).toISOString(),
        promptedAt: new Date(NOW - 1000).toISOString(),
        parkedAt: new Date(NOW - 1000).toISOString(),
        latestPromptAtMs: NOW,
        nowMs: NOW
      })
    ).toBe(false);
    expect(
      replyWaitStillOpen({
        respondByAt: null,
        promptedAt: null,
        parkedAt: NOW - 1000,
        latestPromptAtMs: NOW,
        nowMs: NOW
      })
    ).toBe(false);
  });
});

describe("approvalActionLabel", () => {
  it("names the channel, the lead, and the flow", () => {
    expect(
      approvalActionLabel({
        flowName: "contact form",
        leadName: "Eli",
        guardedTypes: ["send_email"]
      })
    ).toBe("email to Eli (contact form)");
    expect(
      approvalActionLabel({
        flowName: "contact form",
        leadName: "Eli",
        guardedTypes: ["send_sms", "send_email"]
      })
    ).toBe("text to Eli (contact form)");
    expect(
      approvalActionLabel({
        flowName: "contact form",
        leadName: "Eli",
        guardedTypes: ["send_whatsapp"]
      })
    ).toBe("WhatsApp to Eli (contact form)");
    expect(
      approvalActionLabel({
        flowName: "contact form",
        leadName: "Eli",
        guardedTypes: ["notify_owner"]
      })
    ).toBe("message to Eli (contact form)");
  });

  it("drops a blank flow and a blank lead", () => {
    expect(approvalActionLabel({ flowName: "  ", leadName: "  ", guardedTypes: [] })).toBe(
      "message to the contact"
    );
    expect(approvalActionLabel({ flowName: "", leadName: "", guardedTypes: [""] })).toBe(
      "message to the contact"
    );
  });
});

describe("approvalDecisionAck", () => {
  const action = "email to Eli (contact form)";

  it("names the action when a label was stored", () => {
    expect(approvalDecisionAck("approve", action)).toBe(`Approved: ${action}`);
    expect(approvalDecisionAck("bypass_quiet_hours", action)).toBe(
      `Approved: ${action}, and I'll skip quiet hours for the rest of this workflow.`
    );
    expect(approvalDecisionAck("skip", action)).toBe(
      `Skipped: ${action}. The rest of the workflow continues.`
    );
    expect(approvalDecisionAck("deny", action)).toBe(`Canceled: ${action}`);
  });

  it("keeps the original sentence when no label was stored", () => {
    expect(approvalDecisionAck("approve", "")).toBe("Approved, sending it now.");
    expect(approvalDecisionAck("approve", "  ")).toBe("Approved, sending it now.");
    expect(approvalDecisionAck("bypass_quiet_hours", "")).toBe(
      "Approved, sending now, and I'll skip quiet hours for the rest of this workflow."
    );
    expect(approvalDecisionAck("skip", "")).toBe(
      "Skipped, I won't send that, but the rest of the workflow continues."
    );
    expect(approvalDecisionAck("deny", "")).toBe("Canceled, I stopped the whole workflow.");
    expect(approvalDecisionAck("nope", action)).toBe(
      "That request was already handled, no change made."
    );
  });
});

describe("warmCallClaimAck", () => {
  it("names the lead, and falls back when the offer stored none", () => {
    expect(warmCallClaimAck("Pagt")).toBe("Claimed Pagt, calling you shortly.");
    expect(warmCallClaimAck("  ")).toBe("Claimed this lead, calling you shortly.");
  });
});

describe("pickApprovalSmsRun", () => {
  function gate(id: string, promptedMs: number, expiresMs: number): ApprovalSmsRun {
    return {
      id,
      updated_at: new Date(promptedMs).toISOString(),
      context: {
        approval: {
          prompted_at: new Date(promptedMs).toISOString(),
          expires_at: new Date(expiresMs).toISOString(),
          options: ["approve", "skip", "cancel"]
        }
      }
    };
  }

  it("skips an expired newer row and returns the still-open one", () => {
    const older = gate("older", NOW - 1000, NOW + DAY);
    const expired = gate("expired", NOW, NOW - 1);
    expect(pickApprovalSmsRun([expired, older], null, NOW)?.id).toBe("older");
  });

  it("returns null when every row is ineligible, including a non-object approval", () => {
    const weird: ApprovalSmsRun = {
      id: "weird",
      updated_at: null,
      context: { approval: "nope" }
    };
    const listed: ApprovalSmsRun = {
      id: "listed",
      updated_at: null,
      context: { approval: ["approve"] }
    };
    const empty: ApprovalSmsRun = { id: "empty", updated_at: null, context: null };
    expect(pickApprovalSmsRun([weird, listed, empty], null, NOW)).toBeNull();
    expect(pickApprovalSmsRun([], null, NOW)).toBeNull();
  });

  it("accepts a legacy row from its park time when that park is still inside 24 hours", () => {
    const legacy: ApprovalSmsRun = {
      id: "legacy",
      updated_at: new Date(NOW - 60_000).toISOString(),
      context: {}
    };
    expect(pickApprovalSmsRun([legacy], null, NOW)?.id).toBe("legacy");
  });
});

describe("maxReplyPromptAtMs", () => {
  const sender = OWNER;

  it("takes the newest offer, wait, approval, or owner relay sent to this person", () => {
    const runs: ReplyPromptRun[] = [
      {
        context: {
          routing: { offered: sender, last_offer_sms_at_ms: NOW - 5000 }
        }
      },
      {
        context: {
          routing: { offered_all: [sender], last_offer_sms_at_ms: "nope" }
        }
      },
      {
        context: {
          routing: { offered_log: [sender], last_offer_sms_at_ms: NOW - 1000 }
        }
      },
      {
        updated_at: new Date(NOW - 8000).toISOString(),
        context: { waiting_reply: { from: sender, prompted_at: new Date(NOW - 4000).toISOString() } }
      },
      {
        status: "awaiting_approval",
        updated_at: new Date(NOW - 9000).toISOString(),
        context: { approval: { prompted_at: new Date(NOW - 2000).toISOString() } }
      }
    ];
    expect(
      maxReplyPromptAtMs({
        runs,
        sender,
        ownerPromptAt: [new Date(NOW - 50).toISOString()],
        countOwnerPrompts: true
      })
    ).toBe(NOW - 50);
  });

  it("ignores prompts that were not sent to this sender, and owner prompts when the sender is not the owner", () => {
    const runs: ReplyPromptRun[] = [
      { context: null },
      { context: { routing: null } },
      { context: { routing: { offered: "+1999", offered_all: "nope", offered_log: ["+1999"], last_offer_sms_at_ms: NOW } } },
      { context: { waiting_reply: { from: "+1999", prompted_at: NOW } } },
      { context: { waiting_reply: null } },
      {
        status: "awaiting_approval",
        updated_at: new Date(NOW).toISOString(),
        context: { approval: { prompted_at: new Date(NOW).toISOString() } }
      }
    ];
    expect(
      maxReplyPromptAtMs({
        runs,
        sender,
        ownerPromptAt: [NOW],
        countOwnerPrompts: false
      })
    ).toBeNull();
  });

  it("uses updated_at for a legacy approval and for a wait that stored no prompt time", () => {
    const runs: ReplyPromptRun[] = [
      {
        status: "awaiting_approval",
        updated_at: new Date(NOW - 3000).toISOString(),
        context: { approval: {} }
      },
      {
        status: "done",
        updated_at: new Date(NOW).toISOString(),
        context: { approval: { prompted_at: null } }
      },
      {
        status: "queued",
        updated_at: new Date(NOW - 1000).toISOString(),
        context: { waiting_reply: { from: sender } }
      },
      {
        context: { routing: 4 as unknown as Record<string, unknown>, waiting_reply: "nope" as unknown as Record<string, never>, approval: ["approve"] as unknown as Record<string, never> },
        status: "awaiting_approval",
        updated_at: "nope"
      }
    ];
    expect(maxReplyPromptAtMs({ runs, sender, countOwnerPrompts: true })).toBe(NOW - 1000);
    expect(maxReplyPromptAtMs({ runs: [], sender, countOwnerPrompts: true })).toBeNull();
    expect(
      maxReplyPromptAtMs({
        runs: [
          {
            context: { routing: { offered: sender, last_offer_sms_at_ms: NOW - 10 } }
          },
          {
            context: { routing: { offered_log: [sender], last_offer_sms_at_ms: NOW - 10 } }
          }
        ],
        sender,
        countOwnerPrompts: true,
        ownerPromptAt: ["nope", NOW - 10]
      })
    ).toBe(NOW - 10);
  });

  it("keeps the owner-relay clock and drops sibling approval stamps when asked", () => {
    const runs: ReplyPromptRun[] = [
      {
        status: "awaiting_approval",
        updated_at: new Date(NOW).toISOString(),
        context: { approval: { prompted_at: new Date(NOW).toISOString() } }
      }
    ];
    expect(
      maxReplyPromptAtMs({
        runs,
        sender,
        countOwnerPrompts: true, // pragma: allowlist secret
        countApprovalStamps: false,
        ownerPromptAt: [NOW - 4000]
      })
    ).toBe(NOW - 4000);
    expect(
      maxReplyPromptAtMs({
        runs,
        sender,
        countOwnerPrompts: true, // pragma: allowlist secret
        ownerPromptAt: [NOW - 4000]
      })
    ).toBe(NOW);
  });

  it("does not treat a later updated_at as the prompt once prompted_at is stored", () => {
    const runs: ReplyPromptRun[] = [
      {
        status: "awaiting_approval",
        updated_at: new Date(NOW).toISOString(),
        context: { approval: { prompted_at: new Date(NOW - 5000).toISOString() } }
      }
    ];
    expect(maxReplyPromptAtMs({ runs, sender, countOwnerPrompts: true })).toBe(NOW - 5000);
  });

  it("ignores sibling waits when countWaitingReplies is false", () => {
    const runs: ReplyPromptRun[] = [
      {
        updated_at: new Date(NOW).toISOString(),
        context: { waiting_reply: { from: sender, prompted_at: new Date(NOW).toISOString() } }
      },
      {
        context: { routing: { offered: sender, last_offer_sms_at_ms: NOW - 5000 } }
      }
    ];
    expect(
      maxReplyPromptAtMs({ runs, sender, countOwnerPrompts: false, countWaitingReplies: false })
    ).toBe(NOW - 5000);
    expect(
      maxReplyPromptAtMs({
        runs: [runs[0]],
        sender,
        countOwnerPrompts: false,
        countWaitingReplies: false
      })
    ).toBeNull();
  });
});

describe("claim yield versus an approval prompt", () => {
  it("reads the approval prompt from prompted_at, then the park time", () => {
    expect(
      approvalPromptAtMs({
        updated_at: new Date(NOW).toISOString(),
        context: { approval: { prompted_at: new Date(NOW - 5000).toISOString() } }
      })
    ).toBe(NOW - 5000);
    expect(
      approvalPromptAtMs({
        updated_at: new Date(NOW - 1000).toISOString(),
        context: {}
      })
    ).toBe(NOW - 1000);
    expect(approvalPromptAtMs({ context: null })).toBeNull();
    expect(
      approvalPromptAtMs({
        updated_at: "nope",
        context: { approval: ["approve"] as unknown as Record<string, unknown> }
      })
    ).toBeNull();
  });

  it("uses the offer SMS, and updated_at only for mine and owner-direct acks", () => {
    expect(
      offerReplyPromptAtMs({ lastOfferSmsAtMs: NOW - 50, updatedAt: NOW, kind: "mine" })
    ).toBe(NOW - 50);
    expect(
      offerReplyPromptAtMs({ lastOfferSmsAtMs: null, updatedAt: new Date(NOW - 10).toISOString(), kind: "mine" })
    ).toBe(NOW - 10);
    expect(
      offerReplyPromptAtMs({ lastOfferSmsAtMs: null, updatedAt: NOW, kind: "owner_ack" })
    ).toBe(NOW);
    expect(offerReplyPromptAtMs({ lastOfferSmsAtMs: null, updatedAt: NOW, kind: "late" })).toBeNull();
    expect(offerReplyPromptAtMs({ lastOfferSmsAtMs: "nope", updatedAt: NOW, kind: "live" })).toBeNull();
    expect(offerReplyPromptAtMs({ lastOfferSmsAtMs: null, updatedAt: "nope", kind: "mine" })).toBeNull();
  });

  it("yields unless the offer text is strictly newer than the approval", () => {
    expect(
      claimYieldsToNewerApproval({
        offerPromptAtMs: NOW,
        approvalPromptAtMs: null,
        missingOfferClockYields: true
      })
    ).toBe(false);
    expect(
      claimYieldsToNewerApproval({
        offerPromptAtMs: NOW,
        approvalPromptAtMs: NOW - 1,
        missingOfferClockYields: true
      })
    ).toBe(false);
    expect(
      claimYieldsToNewerApproval({
        offerPromptAtMs: NOW - 1,
        approvalPromptAtMs: NOW,
        missingOfferClockYields: true
      })
    ).toBe(true);
    expect(
      claimYieldsToNewerApproval({
        offerPromptAtMs: NOW,
        approvalPromptAtMs: NOW,
        missingOfferClockYields: false
      })
    ).toBe(true);
    expect(
      claimYieldsToNewerApproval({
        offerPromptAtMs: null,
        approvalPromptAtMs: NOW,
        missingOfferClockYields: true
      })
    ).toBe(true);
    expect(
      claimYieldsToNewerApproval({
        offerPromptAtMs: null,
        approvalPromptAtMs: NOW,
        missingOfferClockYields: false
      })
    ).toBe(false);
  });
});

describe("ambiguous offers versus an approval prompt", () => {
  it("yields only when every known offer text is older than or equal to the approval", () => {
    expect(
      ambiguousOffersYieldToApproval({
        offerPromptAtMs: [NOW],
        unknownOfferClock: true,
        approvalPromptAtMs: NOW + 1
      })
    ).toBe(false);
    expect(
      ambiguousOffersYieldToApproval({
        offerPromptAtMs: [NOW - 1],
        unknownOfferClock: false,
        approvalPromptAtMs: null
      })
    ).toBe(false);
    expect(
      ambiguousOffersYieldToApproval({
        offerPromptAtMs: [null, null],
        unknownOfferClock: false,
        approvalPromptAtMs: NOW
      })
    ).toBe(true);
    expect(
      ambiguousOffersYieldToApproval({
        offerPromptAtMs: [NOW - 50, null, NOW - 10],
        unknownOfferClock: false,
        approvalPromptAtMs: NOW
      })
    ).toBe(true);
    expect(
      ambiguousOffersYieldToApproval({
        offerPromptAtMs: [NOW - 50, NOW],
        unknownOfferClock: false,
        approvalPromptAtMs: NOW
      })
    ).toBe(true);
    expect(
      ambiguousOffersYieldToApproval({
        offerPromptAtMs: [NOW, NOW - 10],
        unknownOfferClock: false,
        approvalPromptAtMs: NOW
      })
    ).toBe(true);
    expect(
      ambiguousOffersYieldToApproval({
        offerPromptAtMs: [NOW - 50, NOW + 1],
        unknownOfferClock: false,
        approvalPromptAtMs: NOW
      })
    ).toBe(false);
    expect(
      ambiguousOffersYieldToApproval({
        offerPromptAtMs: [],
        unknownOfferClock: false,
        approvalPromptAtMs: NOW
      })
    ).toBe(true);
  });
});

describe("lookupLatestReplyPromptAtMs", () => {
  function scripted(results: Array<{ data?: unknown; error?: unknown }>) {
    const calls: string[] = [];
    let idx = 0;
    const from = (table: string) => {
      calls.push(table);
      const builder: Record<string, unknown> = {};
      const terminal = () => Promise.resolve(results[idx++] ?? { data: null, error: null });
      for (const m of ["select", "eq", "order", "limit", "not"]) {
        builder[m] = () => builder;
      }
      builder.maybeSingle = terminal;
      builder.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        terminal().then(resolve, reject);
      return builder;
    };
    return { db: { from }, calls };
  }

  it("merges run rows with the newest owner relay", async () => {
    const offerAt = new Date(NOW - 1000).toISOString();
    const { db, calls } = scripted([
      { data: [{ id: "a", status: "queued", updated_at: offerAt, context: {} }], error: null },
      {
        data: [
          {
            id: "warm",
            status: "queued",
            updated_at: offerAt,
            context: {
              routing: { offered_log: [OWNER], last_offer_sms_at_ms: NOW - 1000 }
            }
          }
        ],
        error: null
      },
      { data: { created_at: new Date(NOW).toISOString() }, error: null }
    ]);
    const out = await lookupLatestReplyPromptAtMs(db, "biz", OWNER, { countOwnerPrompts: true });
    expect(out).toEqual({ ok: true, atMs: NOW });
    expect(calls).toEqual(["ai_flow_runs", "ai_flow_runs", "sms_owner_reply_prompts"]);
  });

  it("skips the owner relay when the sender is not the owner, and ignores a null created_at", async () => {
    const { db, calls } = scripted([
      { data: null, error: null },
      { data: null, error: null }
    ]);
    expect(
      await lookupLatestReplyPromptAtMs(db, "biz", "+1999", { countOwnerPrompts: false })
    ).toEqual({ ok: true, atMs: null });
    expect(calls).toEqual(["ai_flow_runs", "ai_flow_runs"]);

    const withNull = scripted([
      { data: [], error: null },
      { data: [], error: null },
      { data: { created_at: null }, error: null }
    ]);
    expect(
      await lookupLatestReplyPromptAtMs(withNull.db, "biz", OWNER, { countOwnerPrompts: true })
    ).toEqual({ ok: true, atMs: null });

    const missing = scripted([
      { data: [], error: null },
      { data: [], error: null },
      { data: null, error: null }
    ]);
    expect(
      await lookupLatestReplyPromptAtMs(missing.db, "biz", OWNER, { countOwnerPrompts: true })
    ).toEqual({ ok: true, atMs: null });
  });

  it("fails closed when any read errors or throws", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const recent = scripted([{ data: null, error: { message: "recent" } }]);
    expect(await lookupLatestReplyPromptAtMs(recent.db, "biz", OWNER, { countOwnerPrompts: true })).toEqual({
      ok: false
    });
    const stamped = scripted([
      { data: [], error: null },
      { data: null, error: { message: "stamped" } }
    ]);
    expect(
      await lookupLatestReplyPromptAtMs(stamped.db, "biz", OWNER, { countOwnerPrompts: false })
    ).toEqual({ ok: false });
    const owner = scripted([
      { data: [], error: null },
      { data: [], error: null },
      { data: null, error: { message: "owner" } }
    ]);
    expect(await lookupLatestReplyPromptAtMs(owner.db, "biz", OWNER, { countOwnerPrompts: true })).toEqual({
      ok: false
    });
    const waits = scripted([
      {
        data: [
          {
            id: "w",
            status: "awaiting_reply",
            updated_at: new Date(NOW).toISOString(),
            context: { waiting_reply: { from: OWNER, prompted_at: new Date(NOW).toISOString() } }
          }
        ],
        error: null
      },
      { data: [], error: null }
    ]);
    expect(
      await lookupLatestReplyPromptAtMs(waits.db, "biz", OWNER, {
        countOwnerPrompts: false,
        countWaitingReplies: false
      })
    ).toEqual({ ok: true, atMs: null });
    expect(
      await lookupLatestReplyPromptAtMs(
        { from: () => { throw new Error("down"); } },
        "biz",
        OWNER,
        { countOwnerPrompts: true }
      )
    ).toEqual({ ok: false });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe("Oct 19: lapsed warm call versus an old approval", () => {
  it("claims the warm call inside the 24 hour window and does not approve the Oct 8 gate", () => {
    const offerEnded = NOW - 13 * 60 * 60 * 1000;
    const parked = Date.parse("2026-10-08T12:00:00.000Z");
    const warm = {
      id: "warm",
      status: "queued",
      context: {
        routing: {
          warm_call: true,
          warm_call_lead: "Pagt",
          offered_log: [OWNER],
          first_to_claim: false,
          step_index: 3,
          offer_ended_at_ms: offerEnded,
          post_route_ai_at_ms: offerEnded + 60_000
        },
        vars: { lead_name: "Pagt" }
      },
      awaiting_agent_e164: null,
      current_step: 6,
      updated_at: new Date(NOW - 1000).toISOString(),
      revision: 4,
      respond_by_at: null
    };
    const claim = matchLateClaimReply({
      candidates: [warm],
      from: OWNER,
      digit: "1",
      timeframe: "",
      nowMs: NOW,
      windowMs: DAY
    });
    expect(claim.outcome).toBe("match");
    if (claim.outcome !== "match") return;
    expect(claim.match.kind).toBe("late");
    expect(claim.match.stepIndex).toBe(3);

    const approval: ApprovalSmsRun = {
      id: "gate",
      updated_at: new Date(parked).toISOString(),
      context: {
        approval: {
          prompt: "Send the contact form email?",
          prompted_at: new Date(parked).toISOString(),
          expires_at: new Date(parked + DAY).toISOString(),
          action_label: "email to Eli (contact form)"
        }
      }
    };
    const offerSent = offerEnded - 5 * 60 * 1000;
    expect(
      approvalSmsEligible({
        expiresAt: (approval.context?.approval as { expires_at: string }).expires_at,
        promptedAt: (approval.context?.approval as { prompted_at: string }).prompted_at,
        parkedAt: approval.updated_at,
        latestPromptAtMs: offerSent,
        nowMs: NOW
      })
    ).toBe(false);
    expect(pickApprovalSmsRun([approval], offerSent, NOW)).toBeNull();
    expect(warmCallClaimAck("Pagt")).toBe("Claimed Pagt, calling you shortly.");
    expect(
      claimYieldsToNewerApproval({
        offerPromptAtMs: offerSent,
        approvalPromptAtMs: approvalPromptAtMs(approval),
        missingOfferClockYields: true
      })
    ).toBe(false);
  });

  it("yields the lapsed warm call when the approval prompt is newer", () => {
    const offerSent = NOW - 13 * 60 * 60 * 1000;
    const prompted = NOW - 60 * 60 * 1000;
    const approval: ApprovalSmsRun = {
      id: "fresh",
      updated_at: new Date(prompted).toISOString(),
      context: {
        approval: {
          prompted_at: new Date(prompted).toISOString(),
          expires_at: new Date(prompted + DAY).toISOString()
        }
      }
    };
    expect(pickApprovalSmsRun([approval], offerSent, NOW)?.id).toBe("fresh");
    expect(
      claimYieldsToNewerApproval({
        offerPromptAtMs: offerSent,
        approvalPromptAtMs: approvalPromptAtMs(approval),
        missingOfferClockYields: true
      })
    ).toBe(true);
  });

  it("does not claim a warm call whose 24 hour window has closed, or one whose dial already deleted the step", () => {
    const closed = {
      id: "closed",
      status: "queued",
      context: {
        routing: {
          warm_call: true,
          offered_log: [OWNER],
          step_index: 3,
          offer_ended_at_ms: NOW - DAY - 60_000,
          post_route_ai_at_ms: NOW - DAY
        }
      },
      awaiting_agent_e164: null,
      current_step: 6,
      updated_at: new Date(NOW).toISOString(),
      revision: 1,
      respond_by_at: null
    };
    expect(
      matchLateClaimReply({
        candidates: [closed],
        from: OWNER,
        digit: "1",
        timeframe: "",
        nowMs: NOW,
        windowMs: DAY
      }).outcome
    ).toBe("none");

    const dialed = {
      ...closed,
      id: "dialed",
      context: {
        routing: {
          warm_call: true,
          offered_log: [OWNER],
          offer_ended_at_ms: NOW - 60_000
        }
      }
    };
    expect(
      matchLateClaimReply({
        candidates: [dialed],
        from: OWNER,
        digit: "1",
        timeframe: "",
        nowMs: NOW,
        windowMs: DAY
      }).outcome
    ).toBe("none");
  });
});
