/**
 * Tests for the Messenger reply worker loop (src/lib/messenger/worker.ts):
 * claim/drain batching, the 24h-window gate, display-name backfill,
 * send-then-commit ordering, transient requeue vs terminal error, and the
 * never-throw contract.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MetaApiError } from "@/lib/meta/client";

vi.mock("@/lib/meta/token-health", () => ({
  reportMetaCallFailure: vi.fn(async () => false),
  clearMetaTokenInvalid: vi.fn(async () => undefined)
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import {
  MESSENGER_WORKER_BATCH_LIMIT,
  MESSENGER_WORKER_ID,
  processMessengerJobs,
  type MessengerWorkerDeps
} from "@/lib/messenger/worker";
import type {
  MessengerConversationRow,
  MessengerJobRow,
  MessengerMessageRow
} from "@/lib/messenger/db";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CONV_ID = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-07-15T20:05:00Z");

const CONVERSATION: MessengerConversationRow = {
  id: CONV_ID,
  business_id: BIZ,
  page_id: "p1",
  platform: "messenger",
  psid: "psid-1",
  display_name: "Jane",
  contact_phone: null,
  status: "active",
  last_user_message_at: "2026-07-15T20:00:00Z",
  created_at: "2026-07-15T19:00:00Z",
  updated_at: "2026-07-15T20:00:00Z"
};

function job(overrides: Partial<MessengerJobRow> = {}): MessengerJobRow {
  return {
    id: "job-1",
    business_id: BIZ,
    conversation_id: CONV_ID,
    user_message_id: 7,
    status: "processing",
    attempts: 1,
    claimed_by: MESSENGER_WORKER_ID,
    claimed_at: "2026-07-15T20:05:00Z",
    started_at: "2026-07-15T20:05:00Z",
    completed_at: null,
    assistant_message_id: null,
    error_code: null,
    error_detail: null,
    created_at: "2026-07-15T20:04:00Z",
    ...overrides
  };
}

const HISTORY: MessengerMessageRow[] = [
  {
    id: 7,
    conversation_id: CONV_ID,
    business_id: BIZ,
    role: "user",
    content: "Hi!",
    mid: "m-7",
    created_at: "2026-07-15T20:00:00Z"
  },
  {
    id: 9,
    conversation_id: CONV_ID,
    business_id: BIZ,
    role: "user",
    content: "Anyone there?",
    mid: "m-9",
    created_at: "2026-07-15T20:01:00Z"
  }
];

const CONNECTION = {
  business_id: BIZ,
  page_id: "p1",
  pageToken: "page-tok"
} as never;

function makeDeps(
  overrides: Partial<MessengerWorkerDeps> = {}
): Required<Omit<MessengerWorkerDeps, "now">> & { now: () => Date } {
  return {
    reclaimStale: vi.fn(async () => 0),
    // These conversations are all customers; the staff path has its own
    // suite (messenger-staff-turn.test.ts).
    runStaffTurn: vi.fn(async () => ({ kind: "customer" as const })),
    claimJob: vi.fn().mockResolvedValueOnce(job()).mockResolvedValue(null),
    getConversation: vi.fn(async () => CONVERSATION),
    listMessages: vi.fn(async () => HISTORY),
    resolveSendAccount: vi.fn(async () => ({ token: "page-tok" })),
    fetchTier: vi.fn(async () => "standard" as const),
    fetchProfileName: vi.fn(async () => ({ name: "Jane Profile" })),
    updateContact: vi.fn(async () => undefined),
    runTurn: vi.fn(async () => ({
      reply: "Happy to help!",
      refusedOverCap: false,
      suppressedOverCap: false,
      toolRounds: 0
    })),
    send: vi.fn(async () => ({ messageId: "mid-out" })),
    complete: vi.fn(async () => 11),
    fail: vi.fn(async () => undefined),
    requeue: vi.fn(async () => undefined),
    now: () => NOW,
    ...overrides
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("processMessengerJobs", () => {
  it("claims, runs the turn, sends, and commits with the history max id", async () => {
    const deps = makeDeps();
    const summary = await processMessengerJobs({}, deps);
    expect(summary).toEqual({ requeued: 0, claimed: 1, replied: 1, failed: 0 });

    expect(deps.claimJob).toHaveBeenCalledWith(MESSENGER_WORKER_ID);
    expect(deps.runTurn).toHaveBeenCalledWith({
      businessId: BIZ,
      conversation: CONVERSATION,
      history: HISTORY,
      tier: "standard"
    });
    expect(deps.send).toHaveBeenCalledWith(
      "messenger",
      "p1",
      "page-tok",
      "psid-1",
      "Happy to help!"
    );
    // Send happens BEFORE commit; commit covers the newest history row (9).
    expect(vi.mocked(deps.send).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(deps.complete).mock.invocationCallOrder[0]
    );
    expect(deps.complete).toHaveBeenCalledWith("job-1", "Happy to help!", 9);
    // Known display name → no profile lookup.
    expect(deps.fetchProfileName).not.toHaveBeenCalled();
  });

  it("routes whatsapp conversations through the platform branch (no profile lookup)", async () => {
    const deps = makeDeps({
      getConversation: vi.fn(async () => ({
        ...CONVERSATION,
        platform: "whatsapp" as const,
        page_id: "pn-9",
        psid: "15551234567",
        display_name: null
      })),
      resolveSendAccount: vi.fn(async () => ({ token: "biz-tok" }))
    });
    const summary = await processMessengerJobs({}, deps);
    expect(summary.replied).toBe(1);
    expect(deps.resolveSendAccount).toHaveBeenCalledWith("whatsapp", "pn-9");
    // WhatsApp display names arrive with the webhook, never a Graph lookup.
    expect(deps.fetchProfileName).not.toHaveBeenCalled();
    expect(deps.send).toHaveBeenCalledWith(
      "whatsapp",
      "pn-9",
      "biz-tok",
      "15551234567",
      "Happy to help!"
    );
  });

  it("drains until the claim returns null, bounded by the batch limit", async () => {
    const jobs = Array.from({ length: MESSENGER_WORKER_BATCH_LIMIT + 2 }, (_, i) =>
      job({ id: `job-${i}` })
    );
    const claimJob = vi.fn(async () => jobs.shift() ?? null);
    const deps = makeDeps({ claimJob });
    const summary = await processMessengerJobs({}, deps);
    expect(summary.claimed).toBe(MESSENGER_WORKER_BATCH_LIMIT);
    expect(claimJob).toHaveBeenCalledTimes(MESSENGER_WORKER_BATCH_LIMIT);
  });

  it("backfills the display name (and tolerates the merge failing)", async () => {
    const deps = makeDeps({
      getConversation: vi.fn(async () => ({ ...CONVERSATION, display_name: null }))
    });
    await processMessengerJobs({}, deps);
    expect(deps.fetchProfileName).toHaveBeenCalledWith("page-tok", "psid-1", "messenger");
    expect(deps.updateContact).toHaveBeenCalledWith(CONV_ID, { name: "Jane Profile" });
    const turnArg = vi.mocked(deps.runTurn).mock.calls[0][0];
    expect(turnArg.conversation.display_name).toBe("Jane Profile");

    // Merge failure: the turn still runs with the original row.
    const deps2 = makeDeps({
      getConversation: vi.fn(async () => ({ ...CONVERSATION, display_name: null })),
      updateContact: vi.fn(async () => {
        throw new Error("merge fail");
      })
    });
    const summary2 = await processMessengerJobs({}, deps2);
    expect(summary2.replied).toBe(1);
    expect(vi.mocked(deps2.runTurn).mock.calls[0][0].conversation.display_name).toBeNull();

    // No profile name found: no merge attempted.
    const deps3 = makeDeps({
      getConversation: vi.fn(async () => ({ ...CONVERSATION, display_name: null })),
      fetchProfileName: vi.fn(async () => ({ name: null }))
    });
    await processMessengerJobs({}, deps3);
    expect(deps3.updateContact).not.toHaveBeenCalled();
  });

  it("sends the handoff line in local mode when the engine refuses over cap without suppressing", async () => {
    const deps = makeDeps({
      runTurn: vi.fn(async () => ({
        reply: "Let me have someone get back to you.",
        refusedOverCap: true,
        suppressedOverCap: false,
        toolRounds: 0
      }))
    });
    const summary = await processMessengerJobs({}, deps);
    expect(summary).toEqual({ requeued: 0, claimed: 1, replied: 1, failed: 0 });
    expect(deps.send).toHaveBeenCalledWith(
      "messenger",
      "p1",
      "page-tok",
      "psid-1",
      "Let me have someone get back to you."
    );
    expect(deps.complete).toHaveBeenCalledWith(
      "job-1",
      "Let me have someone get back to you.",
      9
    );
    expect(deps.fail).not.toHaveBeenCalled();
  });

  it("sends nothing in pause mode when the engine suppresses the over-cap turn", async () => {
    const deps = makeDeps({
      runTurn: vi.fn(async () => ({
        reply: "",
        refusedOverCap: true,
        suppressedOverCap: true,
        suppressReason: "pause" as const,
        toolRounds: 0
      }))
    });
    const summary = await processMessengerJobs({}, deps);
    expect(summary).toEqual({ requeued: 0, claimed: 1, replied: 0, failed: 1 });
    expect(deps.send).not.toHaveBeenCalled();
    expect(deps.complete).not.toHaveBeenCalled();
    expect(deps.fail).toHaveBeenCalledWith(
      "job-1",
      "suppressed_over_ai_budget_paused",
      "over_cap_behavior_pause",
      "2026-07-15T20:05:00Z"
    );
  });

  it("sends nothing and records the local reason when the engine suppresses after the handoff already went out", async () => {
    const deps = makeDeps({
      runTurn: vi.fn(async () => ({
        reply: "",
        refusedOverCap: true,
        suppressedOverCap: true,
        suppressReason: "local_handoff_sent" as const,
        toolRounds: 0
      }))
    });
    const summary = await processMessengerJobs({}, deps);
    expect(summary).toEqual({ requeued: 0, claimed: 1, replied: 0, failed: 1 });
    expect(deps.send).not.toHaveBeenCalled();
    expect(deps.complete).not.toHaveBeenCalled();
    expect(deps.fail).toHaveBeenCalledWith(
      "job-1",
      "suppressed_over_ai_budget_local_handoff_sent",
      "over_cap_behavior_local_handoff_sent",
      "2026-07-15T20:05:00Z"
    );
  });

  it("defaults to the pause reason when the engine suppresses without naming a reason", async () => {
    const deps = makeDeps({
      runTurn: vi.fn(async () => ({
        reply: "",
        refusedOverCap: true,
        suppressedOverCap: true,
        toolRounds: 0
      }))
    });
    const summary = await processMessengerJobs({}, deps);
    expect(summary).toEqual({ requeued: 0, claimed: 1, replied: 0, failed: 1 });
    expect(deps.send).not.toHaveBeenCalled();
    expect(deps.complete).not.toHaveBeenCalled();
    expect(deps.fail).toHaveBeenCalledWith(
      "job-1",
      "suppressed_over_ai_budget_paused",
      "over_cap_behavior_pause",
      "2026-07-15T20:05:00Z"
    );
  });

  it("does not generate or send a reply when Messenger auto-reply is off", async () => {
    const deps = makeDeps({
      resolveSendAccount: vi.fn(async () => ({ token: "page-tok", dmAutoReplyEnabled: false }))
    });
    expect(await processMessengerJobs({}, deps)).toMatchObject({ failed: 1, replied: 0 });
    expect(deps.fail).toHaveBeenCalledWith(
      "job-1",
      "dm_auto_reply_off",
      "meta_dm_auto_reply_disabled",
      "2026-07-15T20:05:00Z"
    );
    expect(deps.runTurn).not.toHaveBeenCalled();
    expect(deps.runStaffTurn).not.toHaveBeenCalled();
    expect(deps.send).not.toHaveBeenCalled();
    expect(deps.fetchProfileName).not.toHaveBeenCalled();
  });

  it("does not reply to an Instagram DM when auto-reply is off", async () => {
    const deps = makeDeps({
      getConversation: vi.fn(async () => ({ ...CONVERSATION, platform: "instagram" as const })),
      resolveSendAccount: vi.fn(async () => ({ token: "page-tok", dmAutoReplyEnabled: false }))
    });
    await processMessengerJobs({}, deps);
    expect(deps.runTurn).not.toHaveBeenCalled();
    expect(deps.send).not.toHaveBeenCalled();
    expect(deps.fail).toHaveBeenCalledWith(
      "job-1",
      "dm_auto_reply_off",
      "meta_dm_auto_reply_disabled",
      "2026-07-15T20:05:00Z"
    );
  });

  it("still replies on WhatsApp when a Meta auto-reply flag is false", async () => {
    const deps = makeDeps({
      getConversation: vi.fn(async () => ({ ...CONVERSATION, platform: "whatsapp" as const })),
      resolveSendAccount: vi.fn(async () => ({ token: "wa-tok", dmAutoReplyEnabled: false }))
    });
    expect(await processMessengerJobs({}, deps)).toMatchObject({ replied: 1, failed: 0 });
    expect(deps.runTurn).toHaveBeenCalled();
    expect(deps.send).toHaveBeenCalled();
    expect(deps.fail).not.toHaveBeenCalled();
  });

  it("fails terminal with tier_blocked on Starter (no Gemini, no send)", async () => {
    const starter = makeDeps({ fetchTier: vi.fn(async () => "starter" as const) });
    expect(await processMessengerJobs({}, starter)).toMatchObject({ failed: 1, replied: 0 });
    expect(starter.fail).toHaveBeenCalledWith(
      "job-1",
      "tier_blocked",
      "messenger_ai_requires_standard",
      "2026-07-15T20:05:00Z"
    );
    expect(starter.runTurn).not.toHaveBeenCalled();
    expect(starter.send).not.toHaveBeenCalled();
  });

  it("errors terminal conditions: missing conversation, closed window, no connection", async () => {
    const missing = makeDeps({ getConversation: vi.fn(async () => null) });
    expect(await processMessengerJobs({}, missing)).toMatchObject({ failed: 1, replied: 0 });
    expect(missing.fail).toHaveBeenCalledWith(
      "job-1",
      "conversation_missing",
      CONV_ID,
      "2026-07-15T20:05:00Z"
    );

    const stale = makeDeps({
      getConversation: vi.fn(async () => ({
        ...CONVERSATION,
        last_user_message_at: "2026-07-10T00:00:00Z"
      }))
    });
    await processMessengerJobs({}, stale);
    expect(stale.fail).toHaveBeenCalledWith(
      "job-1",
      "window_expired",
      "2026-07-10T00:00:00Z",
      "2026-07-15T20:05:00Z"
    );
    expect(stale.send).not.toHaveBeenCalled();

    const disconnected = makeDeps({ resolveSendAccount: vi.fn(async () => null) });
    await processMessengerJobs({}, disconnected);
    expect(disconnected.fail).toHaveBeenCalledWith(
      "job-1",
      "not_connected",
      "p1",
      "2026-07-15T20:05:00Z"
    );
  });

  it("requeues transient turn/send failures while attempts remain; errors at the cap", async () => {
    const deps = makeDeps({
      runTurn: vi.fn(async () => {
        throw new Error("gemini 500");
      })
    });
    const summary = await processMessengerJobs({}, deps);
    expect(summary).toMatchObject({ failed: 1, replied: 0 });
    expect(deps.requeue).toHaveBeenCalledWith("job-1", "2026-07-15T20:05:00Z");
    expect(deps.fail).not.toHaveBeenCalled();

    // Final attempt: sticks as an error.
    const final = makeDeps({
      claimJob: vi.fn().mockResolvedValueOnce(job({ attempts: 3 })).mockResolvedValue(null),
      send: vi.fn(async () => {
        throw "send string failure";
      })
    });
    await processMessengerJobs({}, final);
    expect(final.fail).toHaveBeenCalledWith(
      "job-1",
      "turn_failed",
      "send string failure",
      "2026-07-15T20:05:00Z"
    );

    // Requeue itself failing is logged, not thrown.
    const requeueBroken = makeDeps({
      runTurn: vi.fn(async () => {
        throw new Error("gemini 500");
      }),
      requeue: vi.fn(async () => {
        throw new Error("requeue fail");
      })
    });
    await expect(processMessengerJobs({}, requeueBroken)).resolves.toBeTruthy();
  });

  it("flips the job to a terminal error when the commit fails AFTER the send", async () => {
    // The reply already reached the lead, leaving the job 'processing'
    // would let the stale reclaim retry the turn and double-send.
    const deps = makeDeps({
      complete: vi.fn(async () => {
        throw new Error("commit fail");
      })
    });
    const summary = await processMessengerJobs({}, deps);
    expect(summary).toMatchObject({ claimed: 1, replied: 0, failed: 1 });
    expect(deps.fail).toHaveBeenCalledWith(
      "job-1",
      "commit_failed_after_send",
      "commit fail",
      "2026-07-15T20:05:00Z"
    );
    expect(deps.requeue).not.toHaveBeenCalled();

    // Non-Error commit failures flip the same way.
    const stringy = makeDeps({
      complete: vi.fn(async () => {
        throw "commit string fail";
      })
    });
    await processMessengerJobs({}, stringy);
    expect(stringy.fail).toHaveBeenCalledWith(
      "job-1",
      "commit_failed_after_send",
      "commit string fail",
      "2026-07-15T20:05:00Z"
    );
  });

  it("fails no-input and no-key turns terminally instead of burning retries", async () => {
    const noInput = makeDeps({
      runTurn: vi.fn(async () => {
        throw new Error("messenger_engine_no_input");
      })
    });
    const summary = await processMessengerJobs({}, noInput);
    expect(summary).toMatchObject({ failed: 1, replied: 0 });
    expect(noInput.fail).toHaveBeenCalledWith(
      "job-1",
      "no_input",
      "messenger_engine_no_input",
      "2026-07-15T20:05:00Z"
    );
    expect(noInput.requeue).not.toHaveBeenCalled();
    expect(noInput.send).not.toHaveBeenCalled();

    const noKey = makeDeps({
      runTurn: vi.fn(async () => {
        throw new Error("messenger_engine_no_key");
      })
    });
    await processMessengerJobs({}, noKey);
    expect(noKey.fail).toHaveBeenCalledWith(
      "job-1",
      "no_api_key",
      "messenger_engine_no_key",
      "2026-07-15T20:05:00Z"
    );
    expect(noKey.requeue).not.toHaveBeenCalled();
  });

  it("tolerates a failing error-flip and a failing stale reclaim", async () => {
    const deps = makeDeps({
      reclaimStale: vi.fn(async () => {
        throw new Error("reclaim down");
      }),
      getConversation: vi.fn(async () => null),
      fail: vi.fn(async () => {
        throw "flip string failure";
      })
    });
    const summary = await processMessengerJobs({}, deps);
    expect(summary.failed).toBe(1);

    // Non-Error reclaim failures too.
    const deps2 = makeDeps({
      reclaimStale: vi.fn(async () => {
        throw "reclaim string failure";
      })
    });
    expect((await processMessengerJobs({}, deps2)).replied).toBe(1);
  });

  it("stops the batch when the claim itself fails, and honors a custom limit", async () => {
    const deps = makeDeps({
      claimJob: vi.fn(async () => {
        throw new Error("claim down");
      })
    });
    const summary = await processMessengerJobs({}, deps);
    expect(summary).toEqual({ requeued: 0, claimed: 0, replied: 0, failed: 0 });

    const limited = makeDeps({
      claimJob: vi.fn(async () => job())
    });
    const summary2 = await processMessengerJobs({ limit: 2 }, limited);
    expect(summary2.claimed).toBe(2);
  });

  it("logs non-Error throw shapes in every degradation path", async () => {
    // Display-name merge failing with a string.
    const merge = makeDeps({
      getConversation: vi.fn(async () => ({ ...CONVERSATION, display_name: null })),
      updateContact: vi.fn(async () => {
        throw "merge string failure";
      })
    });
    expect((await processMessengerJobs({}, merge)).replied).toBe(1);

    // Requeue failing with a string.
    const requeue = makeDeps({
      runTurn: vi.fn(async () => {
        throw new Error("gemini 500");
      }),
      requeue: vi.fn(async () => {
        throw "requeue string failure";
      })
    });
    expect((await processMessengerJobs({}, requeue)).failed).toBe(1);

    // Error-flip failing with an Error on a terminal condition.
    const flip = makeDeps({
      getConversation: vi.fn(async () => null),
      fail: vi.fn(async () => {
        throw new Error("flip fail");
      })
    });
    expect((await processMessengerJobs({}, flip)).failed).toBe(1);

    // Claim failing with a non-Error stops the batch safely.
    const claim = makeDeps({
      claimJob: vi.fn(async () => {
        throw "claim string failure";
      })
    });
    expect((await processMessengerJobs({}, claim)).claimed).toBe(0);
  });

  it("uses now() when the claimed job carries no claimed_at, and reports requeued count", async () => {
    const deps = makeDeps({
      reclaimStale: vi.fn(async () => 4),
      claimJob: vi
        .fn()
        .mockResolvedValueOnce(job({ claimed_at: null }))
        .mockResolvedValue(null),
      getConversation: vi.fn(async () => null)
    });
    const summary = await processMessengerJobs({}, deps);
    expect(summary.requeued).toBe(4);
    expect(deps.fail).toHaveBeenCalledWith(
      "job-1",
      "conversation_missing",
      CONV_ID,
      NOW.toISOString()
    );
  });
});

describe("a dead Meta token during a send", () => {
  /** A 190 exactly as graphRequest throws it. */
  const deadToken = () => new MetaApiError("request_failed", "Session has expired", 400, 190);

  it("is TERMINAL for EVERY job in the outage, not just the first", async () => {
    // The bug this pins: the terminal test used to be reportMetaCallFailure's
    // return value, which means "I was the first to notice". Every job after
    // the first therefore fell through to the normal three-attempt requeue
    // and dead-lettered as turn_failed.
    const { reportMetaCallFailure } = await import("@/lib/meta/token-health");

    for (const firstNotice of [true, false]) {
      vi.mocked(reportMetaCallFailure).mockClear();
      vi.mocked(reportMetaCallFailure).mockResolvedValue(firstNotice);
      const deps = makeDeps({
        claimJob: vi.fn().mockResolvedValueOnce(job({ attempts: 0 })).mockResolvedValue(null),
        send: vi.fn(async () => {
          throw deadToken();
        })
      });
      await processMessengerJobs({}, deps);

      expect(deps.fail).toHaveBeenCalledWith(
        "job-1",
        "meta_token_expired",
        expect.any(String),
        expect.any(String)
      );
      expect(deps.requeue).not.toHaveBeenCalled();
    }
  });

  it("passes the matched row's id when reporting a dead token", async () => {
    // The worker resolves the send account from the conversation's Page,
    // so it knows exactly which row died: flag that row, not the
    // business's first one.
    const { reportMetaCallFailure } = await import("@/lib/meta/token-health");
    vi.mocked(reportMetaCallFailure).mockClear();
    const deps = makeDeps({
      claimJob: vi.fn().mockResolvedValueOnce(job({ attempts: 0 })).mockResolvedValue(null),
      resolveSendAccount: vi.fn(async () => ({
        token: "page-tok",
        connectionId: "mc-9"
      })),
      send: vi.fn(async () => {
        throw deadToken();
      })
    });
    await processMessengerJobs({}, deps);
    expect(vi.mocked(reportMetaCallFailure)).toHaveBeenCalledWith(
      BIZ,
      expect.any(Error),
      { surface: "messenger_send", connectionId: "mc-9" }
    );
  });

  it("does NOT flag the Facebook connection when WHATSAPP's credential dies", async () => {
    // WhatsApp also goes through graphRequest and can throw a 190, but that
    // is the WhatsApp credential in whatsapp_connections. Flagging
    // meta_connections would tell the owner their Facebook connection died.
    const { reportMetaCallFailure } = await import("@/lib/meta/token-health");
    vi.mocked(reportMetaCallFailure).mockClear();

    const deps = makeDeps({
      claimJob: vi.fn().mockResolvedValueOnce(job({ attempts: 0 })).mockResolvedValue(null),
      getConversation: vi.fn(async () => ({ ...CONVERSATION, platform: "whatsapp" as const })),
      send: vi.fn(async () => {
        throw deadToken();
      })
    });
    await processMessengerJobs({}, deps);

    expect(vi.mocked(reportMetaCallFailure)).not.toHaveBeenCalled();
    expect(deps.fail).not.toHaveBeenCalledWith(
      "job-1",
      "meta_token_expired",
      expect.any(String),
      expect.any(String)
    );
  });

  it("leaves ordinary failures on the normal retry ladder", async () => {
    const deps = makeDeps({
      claimJob: vi.fn().mockResolvedValueOnce(job({ attempts: 0 })).mockResolvedValue(null),
      send: vi.fn(async () => {
        throw new MetaApiError("request_failed", "rate limited", 400, 4);
      })
    });
    await processMessengerJobs({}, deps);
    expect(deps.requeue).toHaveBeenCalled();
    expect(deps.fail).not.toHaveBeenCalled();
  });
});

describe("staff on WhatsApp", () => {
  it("sends the staff reply and never runs the customer engine", async () => {
    const deps = makeDeps({
      runStaffTurn: vi.fn(async () => ({ kind: "reply" as const, reply: "Two bookings today." }))
    });
    const summary = await processMessengerJobs({}, deps);

    expect(deps.runTurn).not.toHaveBeenCalled();
    expect(deps.send).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      "Two bookings today."
    );
    expect(deps.complete).toHaveBeenCalledWith("job-1", "Two bookings today.", expect.any(Number));
    expect(summary.replied).toBe(1);
  });

  it("stays silent when the owner turned staff mode off, and does NOT fall through", async () => {
    // Falling through to the customer engine would pitch the owner, which is
    // the bug this whole path exists to remove.
    const deps = makeDeps({
      runStaffTurn: vi.fn(async () => ({ kind: "silent" as const, reason: "staff_mode_off" }))
    });
    await processMessengerJobs({}, deps);

    expect(deps.runTurn).not.toHaveBeenCalled();
    expect(deps.send).not.toHaveBeenCalled();
    expect(deps.fail).toHaveBeenCalledWith(
      "job-1",
      "staff_mode_off",
      "staff_mode_off",
      expect.any(String)
    );
  });

  it("retries a failed staff turn instead of answering as a customer", async () => {
    const deps = makeDeps({
      claimJob: vi.fn().mockResolvedValueOnce(job({ attempts: 0 })).mockResolvedValue(null),
      runStaffTurn: vi.fn(async () => ({
        kind: "failed" as const,
        detail: "model_failed",
        code: "model_failed"
      }))
    });
    await processMessengerJobs({}, deps);

    expect(deps.runTurn).not.toHaveBeenCalled();
    expect(deps.send).not.toHaveBeenCalled();
    expect(deps.requeue).toHaveBeenCalled();
  });

  it("does not burn retries on a terminal staff outcome", async () => {
    // "Nothing to answer" and "over the cap" cannot change on a retry, so
    // requeueing them three times just dead-letters the job under a
    // misleading turn_failed.
    const deps = makeDeps({
      claimJob: vi.fn().mockResolvedValueOnce(job({ attempts: 0 })).mockResolvedValue(null),
      runStaffTurn: vi.fn(async () => ({
        kind: "failed" as const,
        detail: "no_input",
        code: "no_input",
        terminal: true
      }))
    });
    await processMessengerJobs({}, deps);

    expect(deps.requeue).not.toHaveBeenCalled();
    expect(deps.fail).toHaveBeenCalledWith("job-1", "no_input", "no_input", expect.any(String));
  });

  it("still runs the customer engine for an ordinary sender", async () => {
    const deps = makeDeps();
    await processMessengerJobs({}, deps);
    expect(deps.runTurn).toHaveBeenCalled();
    expect(deps.send).toHaveBeenCalled();
  });
});
