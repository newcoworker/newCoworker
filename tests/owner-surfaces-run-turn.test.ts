import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The shared owner-surface turn runner.
 *
 * The channel suites (messenger-staff-turn, slack-worker) already drive this
 * end to end and own the "does the owner stop being pitched" assertions.
 * What lives HERE is the contract those two share and neither can assert
 * alone: that the verdict a caller gets back is honest about whether it can
 * be retried, that the surface's own configuration is what gets applied, and
 * that a caller which already read the business row is not made to pay for a
 * second read of it.
 */

vi.mock("@/lib/owner-surfaces/staff-mode", () => ({ staffModeEnabled: vi.fn() }));
vi.mock("@/lib/owner-surfaces/context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/owner-surfaces/context")>()),
  loadOwnerSurfaceContext: vi.fn()
}));
vi.mock("@/lib/dashboard-chat/inline-turn", () => ({ runInlineChatTurn: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { runInlineChatTurn } from "@/lib/dashboard-chat/inline-turn";
import { logger } from "@/lib/logger";
import {
  OWNER_SMS_EMPTY_RETRY_MIN_MS,
  OWNER_SMS_TURN_BUDGET_MS
} from "@/lib/owner-sms/budget";
import { loadOwnerSurfaceContext, type OwnerSurfaceContext } from "@/lib/owner-surfaces/context";
import { staffModeEnabled } from "@/lib/owner-surfaces/staff-mode";
import {
  runOwnerSurfaceTurn,
  type OwnerSurfaceTurnArgs
} from "@/lib/owner-surfaces/run-turn";

const BIZ = "00000000-0000-0000-0000-0000000000aa";

function context(overrides: Partial<OwnerSurfaceContext> = {}): OwnerSurfaceContext {
  return {
    timezone: null,
    tier: "standard" as OwnerSurfaceContext["tier"],
    ownerEmail: "owner@x.co",
    knowledgeToolEnabled: true,
    emailToolEnabled: true,
    mailFromAddresses: [],
    toolStates: {
      send_sms: true,
      send_whatsapp: true,
      schedule_text: true,
      calendar_find_slots: true,
      calendar_search_events: true,
      calendar_book_appointment: true,
      calendar_reschedule_appointment: true,
      calendar_cancel_appointment: true,
      calendar_join_waitlist: true,
      run_aiflow: true,
      edit_aiflow: true,
      update_notification_preferences: true,
      flag_contact_spam: true,
      set_contact_reply_mode: true,
      manage_employee: true,
      custom_table_read: true,
      custom_table_write: true,
      custom_table_manage: true,
      update_business_knowledge: true
    },
    whatsappConnected: true,
    integrationsLine: null,
    bookingLinkLine: null,
    businessContextBlock: null,
    bridgeExtraTools: null,
    overCap: false,
    ...overrides
  };
}

function args(overrides: Partial<OwnerSurfaceTurnArgs> = {}): OwnerSurfaceTurnArgs {
  return {
    businessId: BIZ,
    surfaceKey: "slack",
    speaker: { kind: "owner", name: "Amy", readFailed: false },
    speakerRef: "Amy",
    history: [{ role: "user", content: "how many leads today?" }],
    speakerLabel: "Amy",
    userLabel: "Slack from owner Amy",
    ...overrides
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(staffModeEnabled).mockResolvedValue(true);
  vi.mocked(loadOwnerSurfaceContext).mockResolvedValue(context());
  vi.mocked(runInlineChatTurn).mockResolvedValue({ ok: true, content: "Four.", drafts: [] });
});

describe("the verdict is honest about retrying", () => {
  it("marks a model failure retryable, so the queue tries again", async () => {
    vi.mocked(runInlineChatTurn).mockResolvedValue({
      ok: false,
      error: "model_failed",
      detail: "upstream 503"
    });
    const out = await runOwnerSurfaceTurn(args());
    expect(out).toEqual({
      kind: "failed",
      detail: "upstream 503",
      code: "model_failed"
    });
    // No `terminal`, so the caller's retry ladder owns it.
    expect(out).not.toHaveProperty("terminal", true);
  });

  it("carries the engine's own error code when it gave no detail", async () => {
    // detail is the free text a human reads; code is what lands in the job
    // row. An engine that reports one without the other must not lose the
    // one it did report.
    vi.mocked(runInlineChatTurn).mockResolvedValue({ ok: false, error: "empty" });
    const out = await runOwnerSurfaceTurn(args());
    expect(out).toEqual({ kind: "failed", detail: "empty", code: "empty" });
    // Slack and the other non-SMS surfaces do not retry a blank answer.
    expect(runInlineChatTurn).toHaveBeenCalledTimes(1);
  });

  it("marks nothing-to-answer TERMINAL, so it cannot burn three attempts", async () => {
    const out = await runOwnerSurfaceTurn(
      args({ history: [{ role: "assistant", content: "already answered" }] })
    );
    expect(out).toEqual({
      kind: "failed",
      detail: "no_input",
      code: "no_input",
      terminal: true
    });
    expect(runInlineChatTurn).not.toHaveBeenCalled();
  });

  it("treats an empty history as nothing to answer rather than crashing", async () => {
    const out = await runOwnerSurfaceTurn(args({ history: [] }));
    expect(out).toMatchObject({ kind: "failed", code: "no_input", terminal: true });
  });

  it("keeps over-cap out of the failure taxonomy entirely", async () => {
    // Its own case on purpose: Slack owes the speaker a line here and
    // WhatsApp owes them silence, and a caller cannot tell those apart from
    // a generic `failed`.
    vi.mocked(loadOwnerSurfaceContext).mockResolvedValue(context({ overCap: true }));
    expect(await runOwnerSurfaceTurn(args())).toEqual({ kind: "over_cap" });
    expect(runInlineChatTurn).not.toHaveBeenCalled();
  });
});

describe("staff mode is asked first, and asked about the right surface", () => {
  it("returns silent before spending a single context read", async () => {
    vi.mocked(staffModeEnabled).mockResolvedValue(false);
    const out = await runOwnerSurfaceTurn(args());
    expect(out).toEqual({ kind: "silent", reason: "staff_mode_off" });
    // The point of asking first: a switched-off surface costs nothing.
    expect(loadOwnerSurfaceContext).not.toHaveBeenCalled();
    expect(runInlineChatTurn).not.toHaveBeenCalled();
  });

  it.each(["sms", "slack", "whatsapp"] as const)(
    "asks about %s when that is the surface running",
    async (surfaceKey) => {
      await runOwnerSurfaceTurn(args({ surfaceKey }));
      expect(staffModeEnabled).toHaveBeenCalledWith(BIZ, surfaceKey);
    }
  );

  // Item B: staff replies off must not silence a direct owner/team question
  // about a lead or handoff over SMS. Claim replies, Stop, and chatter stay
  // silent exactly as before, and other surfaces keep their own gate.
  it("still answers a direct lead question over SMS when staff replies are off", async () => {
    vi.mocked(staffModeEnabled).mockResolvedValue(false);
    const out = await runOwnerSurfaceTurn(
      args({
        surfaceKey: "sms",
        history: [{ role: "user", content: "Which teammate did you connect the lead to?" }]
      })
    );
    expect(out).toMatchObject({ kind: "reply" });
    expect(runInlineChatTurn).toHaveBeenCalled();
  });

  it.each(["1, Gabrielle", "2", "STOP", "Thanks, sounds good"])(
    "stays silent over SMS for %s when staff replies are off",
    async (content) => {
      vi.mocked(staffModeEnabled).mockResolvedValue(false);
      const out = await runOwnerSurfaceTurn(
        args({ surfaceKey: "sms", history: [{ role: "user", content }] })
      );
      expect(out).toEqual({ kind: "silent", reason: "staff_mode_off" });
      expect(runInlineChatTurn).not.toHaveBeenCalled();
    }
  );

  it("keeps the staff gate on other surfaces even for a lead question", async () => {
    vi.mocked(staffModeEnabled).mockResolvedValue(false);
    const out = await runOwnerSurfaceTurn(
      args({
        surfaceKey: "slack",
        history: [{ role: "user", content: "Which teammate did you connect the lead to?" }]
      })
    );
    expect(out).toEqual({ kind: "silent", reason: "staff_mode_off" });
  });
});

describe("the surface's own configuration is what gets applied", () => {
  it("clips to the surface limit and keeps the pre-clip answer alongside", async () => {
    // SMS and Slack both fulfil EMAIL_SEND blocks before clipping, because
    // clipping first can cut a block into an unparseable fragment that then
    // reaches the owner verbatim.
    vi.mocked(runInlineChatTurn).mockResolvedValue({
      ok: true,
      content: "y".repeat(5000),
      drafts: []
    });
    const out = await runOwnerSurfaceTurn(args({ surfaceKey: "sms" }));
    expect(out).toMatchObject({ kind: "reply" });
    if (out.kind !== "reply") throw new Error("expected a reply");
    expect(out.reply.length).toBe(1200);
    expect(out.unclipped.length).toBe(5000);
  });

  it("stamps the surface's flow-edit provenance and budget", async () => {
    await runOwnerSurfaceTurn(args({ surfaceKey: "whatsapp" }));
    const turn = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(turn.flowEditSource).toBe("ai_edit_whatsapp");
    expect(turn.flowEditSurfaceKind).toBe("text");
    expect(turn.calendarSearchAudience).toBe("owner");
    expect(turn.includeCreationTools).toBe(false);
    expect(turn.budgetMs).toBe(60_000);
  });

  it("limits calendar search when the speaker is not the owner", async () => {
    await runOwnerSurfaceTurn(
      args({ speaker: { kind: "teammate", name: "Sam", readFailed: false } })
    );
    expect(vi.mocked(runInlineChatTurn).mock.calls[0][0].calendarSearchAudience).toBe("customer");
  });

  it("builds claimCaller from the verified speaker", async () => {
    await runOwnerSurfaceTurn(
      args({ speaker: { kind: "customer", name: "Pat", readFailed: false } })
    );
    expect(vi.mocked(runInlineChatTurn).mock.calls[0][0].claimCaller).toBeUndefined();

    vi.mocked(loadOwnerSurfaceContext).mockResolvedValue(context({ ownerEmail: null }));
    await runOwnerSurfaceTurn(args());
    expect(vi.mocked(runInlineChatTurn).mock.calls[1][0].claimCaller).toMatchObject({
      role: "owner",
      email: null,
      phoneE164: null
    });

    vi.mocked(loadOwnerSurfaceContext).mockResolvedValue(context());
    await runOwnerSurfaceTurn(
      args({
        speaker: { kind: "teammate", name: "Sam", readFailed: false },
        speakerRef: "sam@x.co"
      })
    );
    expect(vi.mocked(runInlineChatTurn).mock.calls[2][0].claimCaller).toMatchObject({
      role: null,
      email: "sam@x.co",
      phoneE164: null,
      name: "Sam"
    });
  });

  it("passes earlier messages as claim context and leaves out the one being answered", async () => {
    await runOwnerSurfaceTurn(
      args({
        history: [
          { role: "user", content: 'New text reply from Elfy Potter: "Today if possible"' },
          { role: "assistant", content: "Got it." },
          { role: "user", content: "Jason's got this one" }
        ]
      })
    );
    expect(vi.mocked(runInlineChatTurn).mock.calls[0][0].claimPriorTexts).toEqual([
      'New text reply from Elfy Potter: "Today if possible"',
      "Got it."
    ]);
  });

  it("files flow edits against the speaker's channel identity", async () => {
    await runOwnerSurfaceTurn(args({ speakerRef: "+15145550118" }));
    expect(vi.mocked(runInlineChatTurn).mock.calls[0][0].flowEditActor).toBe("+15145550118");
  });

  it("signals the start of the turn only when a model call is really coming", async () => {
    // The callback is where Slack opens its stream and its "thinking"
    // indicator, both of which are visible in the workspace. Firing it for a
    // verdict that produces no reply is how a switched-off surface ends up
    // announcing itself.
    const onTurnStart = vi.fn();

    vi.mocked(staffModeEnabled).mockResolvedValue(false);
    await runOwnerSurfaceTurn(args({ onTurnStart }));
    expect(onTurnStart, "staff mode off").not.toHaveBeenCalled();

    vi.mocked(staffModeEnabled).mockResolvedValue(true);
    await runOwnerSurfaceTurn(
      args({ onTurnStart, history: [{ role: "assistant", content: "closed" }] })
    );
    expect(onTurnStart, "nothing to answer").not.toHaveBeenCalled();

    vi.mocked(loadOwnerSurfaceContext).mockResolvedValue(context({ overCap: true }));
    await runOwnerSurfaceTurn(args({ onTurnStart }));
    expect(onTurnStart, "over the cap").not.toHaveBeenCalled();

    vi.mocked(loadOwnerSurfaceContext).mockRejectedValue(new Error("settings unreadable"));
    await runOwnerSurfaceTurn(args({ onTurnStart }));
    expect(onTurnStart, "context unreadable").not.toHaveBeenCalled();

    vi.mocked(loadOwnerSurfaceContext).mockResolvedValue(context());
    await runOwnerSurfaceTurn(args({ onTurnStart }));
    expect(onTurnStart).toHaveBeenCalledTimes(1);
  });

  it("awaits the start signal before calling the model", async () => {
    // Slack's stream handle is assigned in that callback, and a delta that
    // arrived before the assignment would be dropped on the floor.
    const order: string[] = [];
    vi.mocked(runInlineChatTurn).mockImplementation(async () => {
      order.push("model");
      return { ok: true, content: "Four.", drafts: [] };
    });
    await runOwnerSurfaceTurn(
      args({
        onTurnStart: async () => {
          await Promise.resolve();
          order.push("start");
        }
      })
    );
    expect(order).toEqual(["start", "model"]);
  });

  it("passes a streaming callback through untouched for the surfaces that have one", async () => {
    const onTextDelta = vi.fn();
    await runOwnerSurfaceTurn(args({ onTextDelta }));
    vi.mocked(runInlineChatTurn).mock.calls[0][0].onTextDelta?.("partial");
    expect(onTextDelta).toHaveBeenCalledWith("partial");
  });
});

describe("owner SMS empty replies", () => {
  it("uses the long SMS budget when the caller does not override it", async () => {
    await runOwnerSurfaceTurn(args({ surfaceKey: "sms" }));
    expect(vi.mocked(runInlineChatTurn).mock.calls[0][0].budgetMs).toBe(OWNER_SMS_TURN_BUDGET_MS);
  });

  it("passes an explicit budget through when the empty retry is off", async () => {
    await runOwnerSurfaceTurn(args({ surfaceKey: "whatsapp", budgetMs: 12_000 }));
    expect(vi.mocked(runInlineChatTurn).mock.calls[0][0].budgetMs).toBe(12_000);
  });

  it("retries one empty engine reply when asked, and keeps the second answer", async () => {
    vi.mocked(runInlineChatTurn)
      .mockResolvedValueOnce({ ok: false, error: "empty" })
      .mockResolvedValueOnce({ ok: true, content: "Done.", drafts: [] });
    const out = await runOwnerSurfaceTurn(args({ surfaceKey: "sms", retryEmptyOnce: true }));
    expect(runInlineChatTurn).toHaveBeenCalledTimes(2);
    expect(out).toMatchObject({ kind: "reply", reply: "Done." });
    expect(logger.info).toHaveBeenCalledWith(
      "owner surface turn: empty reply, retrying once",
      expect.objectContaining({ businessId: BIZ, surface: "sms" })
    );
  });

  it("still fails when the retry is empty too", async () => {
    vi.mocked(runInlineChatTurn).mockResolvedValue({ ok: false, error: "empty" });
    const out = await runOwnerSurfaceTurn(args({ surfaceKey: "sms", retryEmptyOnce: true }));
    expect(runInlineChatTurn).toHaveBeenCalledTimes(2);
    expect(out).toEqual({ kind: "failed", detail: "empty", code: "empty" });
  });

  it("does not retry a model failure", async () => {
    vi.mocked(runInlineChatTurn).mockResolvedValue({
      ok: false,
      error: "model_failed",
      detail: "upstream 503"
    });
    const out = await runOwnerSurfaceTurn(args({ surfaceKey: "sms", retryEmptyOnce: true }));
    expect(runInlineChatTurn).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ kind: "failed", code: "model_failed" });
  });

  it("retries a blank ok reply the same way as an empty error", async () => {
    vi.mocked(runInlineChatTurn)
      .mockResolvedValueOnce({ ok: true, content: "   ", drafts: [] })
      .mockResolvedValueOnce({ ok: true, content: "Hours are 9 to 5.", drafts: [] });
    const out = await runOwnerSurfaceTurn(args({ surfaceKey: "sms", retryEmptyOnce: true }));
    expect(runInlineChatTurn).toHaveBeenCalledTimes(2);
    expect(out).toMatchObject({ kind: "reply", reply: "Hours are 9 to 5." });
  });

  it("does not retry when the reply already has text", async () => {
    const out = await runOwnerSurfaceTurn(args({ surfaceKey: "sms", retryEmptyOnce: true }));
    expect(runInlineChatTurn).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ kind: "reply", reply: "Four." });
  });

  it("skips the retry when less than 10s of budget remains", async () => {
    let t = 1_000;
    vi.mocked(runInlineChatTurn).mockImplementation(async () => {
      t = 1_000 + OWNER_SMS_TURN_BUDGET_MS - OWNER_SMS_EMPTY_RETRY_MIN_MS + 1;
      return { ok: false, error: "empty" };
    });
    const out = await runOwnerSurfaceTurn(args({ surfaceKey: "sms", retryEmptyOnce: true }), {
      now: () => t
    });
    expect(runInlineChatTurn).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ kind: "failed", detail: "empty", code: "empty" });
  });
});

describe("what the model is shown", () => {
  it("answers the last message and replays only what came before it", async () => {
    await runOwnerSurfaceTurn(
      args({
        history: [
          { role: "user", content: "first question" },
          { role: "assistant", content: "first answer" },
          { role: "user", content: "second question" }
        ]
      })
    );
    const turn = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(turn.userMessage).toBe("[Slack from owner Amy] second question");
    expect(turn.systemInstruction).toContain("[Amy]: first question");
    expect(turn.systemInstruction).toContain("[Coworker]: first answer");
    // Showing the answered message twice teaches the model it was asked twice.
    expect(turn.systemInstruction).not.toContain("second question");
  });

  it("truncates a replayed line rather than letting one message eat the window", async () => {
    await runOwnerSurfaceTurn(
      args({
        history: [
          { role: "user", content: "z".repeat(2000) },
          { role: "user", content: "and now?" }
        ]
      })
    );
    const sys = vi.mocked(runInlineChatTurn).mock.calls[0][0].systemInstruction;
    expect(sys).toContain(`[Amy]: ${"z".repeat(500)}`);
    expect(sys).not.toContain("z".repeat(501));
  });
});

describe("context loading", () => {
  it("hands over a business row the caller already read, instead of re-reading it", async () => {
    // Slack reads `businesses` for the owner's UI locale before the turn
    // starts. Without this the context load would read the same row again
    // on every single message.
    const businessMeta = { timezone: "America/Toronto", tier: "enterprise" as const, ownerEmail: "amy@x.co" };
    await runOwnerSurfaceTurn(args({ businessMeta, bridgeUserId: "slack:U123" }));
    const opts = vi.mocked(loadOwnerSurfaceContext).mock.calls[0][4];
    expect(opts).toEqual({ bridgeUserId: "slack:U123", meta: businessMeta });
  });

  it("reports an unreadable context instead of answering without it", async () => {
    vi.mocked(loadOwnerSurfaceContext).mockRejectedValue(new Error("settings unreadable"));
    expect(await runOwnerSurfaceTurn(args())).toEqual({
      kind: "failed",
      detail: "settings unreadable",
      code: "context_load_failed"
    });
  });

  it("survives a rejection that is not an Error", async () => {
    vi.mocked(loadOwnerSurfaceContext).mockRejectedValue("connection reset");
    expect(await runOwnerSurfaceTurn(args())).toEqual({
      kind: "failed",
      detail: "connection reset",
      code: "context_load_failed"
    });
  });
});

describe("the speaker's resolved zone is the turn's clock", () => {
  it("writes the operator date line on the resolved zone, not the business zone", async () => {
    // Owner roster zone America/Phoenix, business zone America/New_York.
    // The mock stands in for the real context load, whose override the
    // context suite pins: the clock it returns is the resolved zone when
    // the runner hands one over, else the business zone.
    vi.mocked(loadOwnerSurfaceContext).mockImplementation(
      async (_businessId, _surface, _speaker, _deps, opts) =>
        context({ timezone: opts?.knownZone ?? "America/New_York" })
    );
    await runOwnerSurfaceTurn(args({ knownZone: "America/Phoenix" }));
    const systemInstruction = vi.mocked(runInlineChatTurn).mock.calls[0][0].systemInstruction;
    expect(systemInstruction).toContain("timezone: America/Phoenix");
    expect(systemInstruction).not.toContain("timezone: America/New_York");
  });

  it("hands the resolved zone to the context load", async () => {
    await runOwnerSurfaceTurn(args({ knownZone: "America/Phoenix" }));
    const opts = vi.mocked(loadOwnerSurfaceContext).mock.calls[0][4];
    expect(opts).toMatchObject({ knownZone: "America/Phoenix" });
  });

  it("falls back to the business zone when no zone was resolved", async () => {
    vi.mocked(loadOwnerSurfaceContext).mockImplementation(
      async (_businessId, _surface, _speaker, _deps, opts) =>
        context({ timezone: opts?.knownZone ?? "America/New_York" })
    );
    await runOwnerSurfaceTurn(args());
    const systemInstruction = vi.mocked(runInlineChatTurn).mock.calls[0][0].systemInstruction;
    expect(systemInstruction).toContain("timezone: America/New_York");
    expect(systemInstruction).not.toContain("timezone: America/Phoenix");
  });
});
