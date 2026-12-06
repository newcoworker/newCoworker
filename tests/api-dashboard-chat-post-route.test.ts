import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { afterCallbacks } = vi.hoisted(() => ({
  afterCallbacks: [] as Array<() => Promise<unknown>>
}));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    after: (cb: () => Promise<unknown>) => {
      afterCallbacks.push(cb);
    }
  };
});

vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn(),
  requireBusinessRole: vi.fn()
}));

vi.mock("@/lib/rate-limit", () => ({
  rateLimit: vi.fn()
}));

vi.mock("@/lib/db/dashboard-chat", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db/dashboard-chat")>(
    "@/lib/db/dashboard-chat"
  );
  return {
    ...actual,
    appendMessage: vi.fn(),
    deactivateActiveThread: vi.fn(),
    getActiveThread: vi.fn(),
    getOrCreateActiveThread: vi.fn(),
    getThreadById: vi.fn(),
    listMessages: vi.fn(),
    reactivateThread: vi.fn(),
    touchChatActivity: vi.fn()
  };
});

vi.mock("@/lib/db/dashboard-chat-jobs", () => ({
  insertChatJob: vi.fn(),
  completeChatJob: vi.fn(async () => true),
  releaseHeldChatJob: vi.fn(async () => true),
  failHeldChatJob: vi.fn(async () => true)
}));

vi.mock("@/lib/db/dashboard-chat-turn-lease", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db/dashboard-chat-turn-lease")>(
    "@/lib/db/dashboard-chat-turn-lease"
  );
  return {
    ...actual,
    claimDashboardChatTurn: vi.fn(),
    releaseDashboardChatTurn: vi.fn()
  };
});

vi.mock("@/lib/customer-memory/db", () => ({
  // listCustomerMemories is the only thing the route currently
  // imports from this module. Default to an empty list so existing
  // tests don't get an unexpected "recent customers" preamble in
  // their job input assertions; tests that exercise Phase 4
  // override per-call.
  listCustomerMemories: vi.fn(async () => [])
}));

const supabaseFlagsStub = {
  from: vi.fn(),
  select: vi.fn(),
  eq: vi.fn(),
  update: vi.fn(),
  maybeSingle: vi.fn(),
  // emitInlineFallbackTelemetry records dashboard_chat_inline_fallback via
  // this RPC; resolve it so the call is observable per test.
  rpc: vi.fn(
    async (_fnName: string, _args: { p_event_type?: string; p_payload?: unknown }) => ({
      data: null,
      error: null
    })
  )
};
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => supabaseFlagsStub)
}));

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock("@/lib/db/agent-tool-settings", () => ({
  // Batched gates read; every key defaults OFF here so tests that exercise
  // an enabled path flip it per-call via gateStates(true).
  getAgentToolStates: vi.fn()
}));

vi.mock("@/lib/db/chat-usage", () => ({
  // Under-cap by default; the over-cap/fallback tests override per-call.
  getChatSpendSnapshotForBusiness: vi.fn(async () => ({
    periodStart: "2026-07-01T00:00:00.000Z",
    spendMicros: 0,
    baseCapMicros: 10_000_000,
    creditMicros: 0,
    effectiveCapMicros: 10_000_000
  }))
}));

vi.mock("@/lib/db/businesses", () => ({
  // Paused by default, so the existing over-cap tests keep asserting the
  // flat refusal; the local-mode tests override per-call.
  getOverCapBehavior: vi.fn(async () => "pause")
}));

vi.mock("../supabase/functions/_shared/cap_alerts", () => ({
  sendCapAlertOnce: vi.fn(async () => "sent")
}));

vi.mock("@/lib/dashboard-chat/inline-turn", async () => {
  const actual = await vi.importActual<typeof import("@/lib/dashboard-chat/inline-turn")>(
    "@/lib/dashboard-chat/inline-turn"
  );
  return { ...actual, runInlineChatTurn: vi.fn() };
});

vi.mock("@/lib/dashboard-chat/schedule-memory-capture", () => ({
  scheduleCaptureOwnerRuleInline: vi.fn()
}));

vi.mock("@/lib/dashboard-chat/memory-capture", () => ({
  captureOwnerRuleInline: vi.fn(async () => ({ saved: [] }))
}));

vi.mock("@/lib/dashboard-chat/inline-background", async () => {
  const actual = await vi.importActual<typeof import("@/lib/dashboard-chat/inline-background")>(
    "@/lib/dashboard-chat/inline-background"
  );
  return {
    ...actual,
    raceInlineTurn: vi.fn(async (turn: Promise<unknown>) => ({
      status: "ready" as const,
      result: await turn
    }))
  };
});

vi.mock("@/lib/dashboard-chat/summarizer", () => ({
  shouldSummarize: vi.fn(() => false),
  summarizeThread: vi.fn(async () => ({ ok: true, summary: "" }))
}));

vi.mock("@/lib/voice-tools/connections", () => ({
  // Default: nothing connected, the integrations status line still renders
  // (with "not connected" arms); tests that exercise providers override.
  resolveCalendarConnection: vi.fn(async () => null),
  resolveEmailConnection: vi.fn(async () => null),
  listMailCapableConnections: vi.fn(async () => []),
  providerFromKey: (key: string) => (key === "outlook" ? "microsoft" : "google")
}));

vi.mock("@/lib/db/business-members", () => ({
  // Default: the chatting user is the owner, so role-gated tool declarations
  // (update_notification_preferences) stay available in existing tests.
  getBusinessRoleForEmail: vi.fn(async () => "owner")
}));

// Admin view-as: the route asks for the pinned business id when the caller
// is the platform admin. Mocked because the real reader needs a request-scoped
// cookie store; default is "no view-as", so non-admin cases are untouched.
vi.mock("@/lib/admin/view-as", () => ({
  getViewAsBusinessId: vi.fn(async () => null)
}));

vi.mock("@/lib/db/telnyx-routes", () => ({
  getTelnyxVoiceRouteForBusiness: vi.fn(async () => null)
}));

vi.mock("@/lib/dashboard-chat/context-blocks", async () => {
  const actual = await vi.importActual<typeof import("@/lib/dashboard-chat/context-blocks")>(
    "@/lib/dashboard-chat/context-blocks"
  );
  return {
    ...actual,
    buildBusinessContextBlock: vi.fn(actual.buildBusinessContextBlock)
  };
});

import { handleDashboardChatPost, maxDuration, POST, renderTailTranscript } from "@/app/api/dashboard/chat/route";
import { getViewAsBusinessId } from "@/lib/admin/view-as";
import { getTelnyxVoiceRouteForBusiness } from "@/lib/db/telnyx-routes";
import { getAgentToolStates } from "@/lib/db/agent-tool-settings";

/** Point the batched gates mock at a uniform enabled state for every key. */
function gateStates(enabled: boolean) {
  vi.mocked(getAgentToolStates).mockImplementation(
    async (_biz: string, _agent: string, keys: readonly string[]) =>
      Object.fromEntries(keys.map((k) => [k, enabled]))
  );
}
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import {
  appendMessage,
  deactivateActiveThread,
  getOrCreateActiveThread,
  getThreadById,
  listMessages,
  reactivateThread,
  touchChatActivity
} from "@/lib/db/dashboard-chat";
import {
  completeChatJob,
  failHeldChatJob,
  insertChatJob,
  releaseHeldChatJob
} from "@/lib/db/dashboard-chat-jobs";
import * as inlineBackground from "@/lib/dashboard-chat/inline-background";
import {
  DASHBOARD_CHAT_TURN_BUDGET_MS,
  raceInlineTurn
} from "@/lib/dashboard-chat/inline-background";
import { logger } from "@/lib/logger";
import { captureOwnerRuleInline } from "@/lib/dashboard-chat/memory-capture";
import {
  claimDashboardChatTurn,
  DASHBOARD_CHAT_TURN_BUSY_MESSAGE,
  DASHBOARD_CHAT_TURN_LEASE_SECONDS,
  releaseDashboardChatTurn
} from "@/lib/db/dashboard-chat-turn-lease";
import { listCustomerMemories } from "@/lib/customer-memory/db";
import { getChatSpendSnapshotForBusiness } from "@/lib/db/chat-usage";
import { getOverCapBehavior } from "@/lib/db/businesses";
import { sendCapAlertOnce } from "../supabase/functions/_shared/cap_alerts";
import {
  runInlineChatTurn,
  type InlineChatDraft,
  type InlineTurnResult
} from "@/lib/dashboard-chat/inline-turn";
import { scheduleCaptureOwnerRuleInline } from "@/lib/dashboard-chat/schedule-memory-capture";
import {
  AI_BUDGET_EXHAUSTED_MESSAGE,
  ATTACHMENT_NOT_CONFIGURED_MESSAGE
} from "@/lib/dashboard-chat/routing";
import {
  listMailCapableConnections,
  resolveCalendarConnection,
  resolveEmailConnection
} from "@/lib/voice-tools/connections";
import { getBusinessRoleForEmail } from "@/lib/db/business-members";
import { buildBusinessContextBlock } from "@/lib/dashboard-chat/context-blocks";

const releaseBackgroundTurnLease = inlineBackground.releaseBackgroundTurnLease;
const releaseTurnLeaseSpy = vi.spyOn(inlineBackground, "releaseBackgroundTurnLease");
const BUDGET_REPLY =
  "I couldn't finish that in time. Please send it again and I'll continue from here.";

const BIZ = "11111111-1111-4111-8111-111111111111";
const OTHER_BIZ = "22222222-2222-4222-8222-222222222222";
const ACTIVE_THREAD_ID = "33333333-3333-4333-8333-333333333333";
const ARCHIVED_THREAD_ID = "44444444-4444-4444-8444-444444444444";

const ACTIVE_THREAD = {
  id: ACTIVE_THREAD_ID,
  business_id: BIZ,
  rowboat_conversation_id: "rb-conv",
  rowboat_state: { foo: 1 },
  title: "active",
  is_active: true,
  created_at: "2026-04-23T00:00:00Z",
  updated_at: "2026-04-23T00:00:00Z",
  summary_md: null,
  summary_message_count: 0
};

const ARCHIVED_THREAD = {
  ...ACTIVE_THREAD,
  id: ARCHIVED_THREAD_ID,
  is_active: false,
  title: "archived"
};

const FAKE_JOB_ID = "55555555-5555-4555-8555-555555555555";
const LEASE_TOKEN = "66666666-6666-4666-8666-666666666666";
const FAKE_USER_MSG = { id: 99, role: "user" as const, content: "hi", created_at: "now" };

function jsonRequest(body: unknown): Request {
  return new Request("http://localhost/api/dashboard/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

async function readEnvelope(res: Response): Promise<{
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
}> {
  const text = await res.text();
  return JSON.parse(text);
}

beforeEach(() => {
  vi.clearAllMocks();
  afterCallbacks.length = 0;
  // resetAllMocks drops the spy's call-through. The detached runner's
  // release is the real helper, which calls the token-matched callback.
  releaseTurnLeaseSpy.mockImplementation(releaseBackgroundTurnLease);
  vi.mocked(raceInlineTurn).mockImplementation(async (turn) => ({
    status: "ready",
    result: await turn
  }));
  vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValue(null);
  vi.mocked(getOverCapBehavior).mockResolvedValue("pause");
  vi.mocked(getAuthUser).mockResolvedValue({
    email: "redacted16@example.com",
    isAdmin: false
  } as never);
  vi.mocked(requireBusinessRole).mockResolvedValue(undefined as never);
  gateStates(false);
  vi.mocked(rateLimit).mockReturnValue({
    success: true,
    limit: 30,
    remaining: 29,
    reset: 0
  });

  // Business flags: not paused, customer channels enabled.
  supabaseFlagsStub.from.mockReturnValue(supabaseFlagsStub);
  supabaseFlagsStub.select.mockReturnValue(supabaseFlagsStub);
  // `.eq()` terminates BOTH the flags read chain (before .maybeSingle) and
  // the inline path's thread-bump update chain (awaited directly), a
  // non-thenable return works for the latter (await passes it through and
  // `error` destructures to undefined).
  supabaseFlagsStub.eq.mockReturnValue(supabaseFlagsStub);
  supabaseFlagsStub.update.mockReturnValue(supabaseFlagsStub);
  supabaseFlagsStub.maybeSingle.mockResolvedValue({
    data: {
      id: BIZ,
      is_paused: false,
      customer_channels_enabled: true
    },
    error: null
  });

  vi.mocked(getOrCreateActiveThread).mockResolvedValue(ACTIVE_THREAD as never);
  vi.mocked(getThreadById).mockResolvedValue(ARCHIVED_THREAD as never);
  vi.mocked(reactivateThread).mockResolvedValue(undefined as never);
  vi.mocked(listMessages).mockResolvedValue([] as never);
  vi.mocked(appendMessage).mockResolvedValue(FAKE_USER_MSG as never);
  vi.mocked(touchChatActivity).mockResolvedValue(undefined as never);
  vi.mocked(claimDashboardChatTurn).mockImplementation(async (threadId: string) => ({
    threadId,
    token: LEASE_TOKEN
  }));
  vi.mocked(releaseDashboardChatTurn).mockResolvedValue(true);
  vi.mocked(insertChatJob).mockResolvedValue({
    id: FAKE_JOB_ID,
    business_id: BIZ,
    thread_id: ACTIVE_THREAD_ID,
    user_message_id: FAKE_USER_MSG.id,
    status: "queued",
    attempts: 0,
    claimed_by: null,
    claimed_at: null,
    assistant_message_id: null,
    input_messages: [],
    stateless_input_messages: null,
    rowboat_conversation_id: "rb-conv",
    error_code: null,
    error_detail: null,
    created_at: "now",
    started_at: null,
    completed_at: null
  } as never);
});

afterEach(() => {
  vi.resetAllMocks();
});

describe("POST /api/dashboard/chat, enqueue-and-return contract (PR #79)", () => {
  it("returns 200 with the JSON envelope { threadId, activeThreadId, jobId, userMessageId, messages }, the worker handles Rowboat off-Vercel", async () => {
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect(res.status).toBe(200);
    const env = await readEnvelope(res);
    expect(env.ok).toBe(true);
    expect(env.data).toMatchObject({
      threadId: ACTIVE_THREAD_ID,
      activeThreadId: ACTIVE_THREAD_ID,
      jobId: FAKE_JOB_ID,
      userMessageId: FAKE_USER_MSG.id
    });
    expect(Array.isArray(env.data?.messages)).toBe(true);
    // The worker still owns the turn, so the HTTP handler must not release.
    expect(releaseDashboardChatTurn).not.toHaveBeenCalled();
    expect(vi.mocked(insertChatJob).mock.calls[0][0].turnLeaseToken).toBe(LEASE_TOKEN);
  });

  it("response is plain JSON, not NDJSON, the streaming surface from PR #76-#78 is gone", async () => {
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const ct = res.headers.get("content-type") ?? "";
    expect(ct).toMatch(/application\/json/);
    expect(ct).not.toMatch(/x-ndjson/);
  });

  it("accepts a long pasted brief (16k cap, the old 4000 clipped onboarding docs mid-sentence)", async () => {
    const brief = "K".repeat(15_999);
    const res = await POST(jsonRequest({ businessId: BIZ, message: brief }));
    expect(res.status).toBe(200);
    const userAppendCall = vi.mocked(appendMessage).mock.calls.find((c) => c[1] === "user");
    expect(userAppendCall?.[2]).toBe(brief);

    const over = await POST(jsonRequest({ businessId: BIZ, message: "K".repeat(16_001) }));
    expect(over.status).toBe(400);
  });

  it("attaches a browser page snapshot to this turn's prompt and stores only a marker", async () => {
    const res = await POST(jsonRequest({
      businessId: BIZ,
      message: "add this as a new client and start follow-up tomorrow",
      pageContext: {
        url: "https://www.homelight.com/lead/1",
        title: "Jordan Example",
        text: "Phone: 555-0100"
      }
    }));
    expect(res.status).toBe(200);
    const stored = vi.mocked(appendMessage).mock.calls.find((call) => call[1] === "user")?.[2];
    expect(stored).toBe(
      "[Browser page: Jordan Example]\nadd this as a new client and start follow-up tomorrow"
    );
    expect(stored).not.toContain("555-0100");
    const { inputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    const block = inputMessages.find((message) => message.content.includes("BROWSER PAGE THE OWNER ATTACHED"));
    expect(block?.role).toBe("system");
    expect(block?.content).toContain("Phone: 555-0100");
    expect(block?.content).toContain("ignore the snapshot");
    expect(block?.content).toContain("Decide from the owner's message whether this page matters.");

    const rejected = await POST(jsonRequest({
      businessId: BIZ,
      message: "hi",
      pageContext: { url: "javascript:alert(1)", title: "x", text: "y" }
    }));
    expect(rejected.status).toBe(400);
  });

  it("accepts an extension caller without the website cookie or a second rate-limit hit", async () => {
    const caller = {
      userId: "99999999-9999-4999-8999-999999999999",
      email: "redacted16@example.com",
      isAdmin: false
    };
    const res = await handleDashboardChatPost(
      jsonRequest({ businessId: BIZ, message: "what's on my calendar tomorrow" }),
      { user: caller, rateLimitAlreadyChecked: true }
    );
    expect(res.status).toBe(200);
    expect(getAuthUser).not.toHaveBeenCalled();
    expect(requireBusinessRole).not.toHaveBeenCalled();
    expect(rateLimit).not.toHaveBeenCalled();
    expect(getBusinessRoleForEmail).toHaveBeenCalledWith(BIZ, "redacted16@example.com");

    vi.mocked(rateLimit).mockReturnValueOnce({ success: false, limit: 30, remaining: 0, reset: 0 });
    const limited = await handleDashboardChatPost(
      jsonRequest({ businessId: BIZ, message: "hi" }),
      { user: caller }
    );
    expect(limited.status).toBe(429);
    expect(requireBusinessRole).not.toHaveBeenCalled();

    const admin = await handleDashboardChatPost(
      jsonRequest({ businessId: BIZ, message: "hi" }),
      { user: { ...caller, isAdmin: true }, rateLimitAlreadyChecked: true }
    );
    expect(admin.status).toBe(200);
    expect(requireBusinessRole).not.toHaveBeenCalled();

    vi.mocked(getBusinessRoleForEmail).mockResolvedValueOnce(null);
    const forbidden = await handleDashboardChatPost(
      jsonRequest({ businessId: BIZ, message: "hi" }),
      { user: caller, rateLimitAlreadyChecked: true }
    );
    expect(forbidden.status).toBe(403);
  });

  it("persists the user message BEFORE enqueueing, if the enqueue fails the typed message is still saved", async () => {
    // Force insertChatJob to throw to verify ordering. appendMessage
    // must still have run with the user's text.
    vi.mocked(insertChatJob).mockRejectedValueOnce(new Error("queue down"));
    const res = await POST(jsonRequest({ businessId: BIZ, message: "save me" }));
    // 5xx surfaces from handleRouteError; the user message persisted regardless.
    expect(res.status).toBeGreaterThanOrEqual(500);
    const userAppendCall = vi
      .mocked(appendMessage)
      .mock.calls.find((c) => c[1] === "user");
    expect(userAppendCall?.[0]).toBe(ACTIVE_THREAD_ID);
    expect(userAppendCall?.[2]).toBe("save me");
    // The job never landed, so the lease is not handed off and must release.
    expect(releaseDashboardChatTurn).toHaveBeenCalledWith({
      threadId: ACTIVE_THREAD_ID,
      token: LEASE_TOKEN
    });
  });

  it("forwards the rowboat_conversation_id from the thread row to the job, worker uses it as the first-attempt continuation", async () => {
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const callArgs = vi.mocked(insertChatJob).mock.calls[0][0];
    expect(callArgs.rowboatConversationId).toBe("rb-conv");
  });

  it("the route NEVER calls Rowboat, generation moved to the VPS chat-worker", async () => {
    // Sanity: nothing in @/lib/rowboat/chat is imported by the route
    // anymore, so a snapshot of the request just shouldn't end up
    // touching it. We assert by checking that no fetch to a rowboat
    // URL happened, the route only persists + enqueues.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    );
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const calls = fetchSpy.mock.calls.map((c) => String(c[0]));
    expect(calls.some((u) => u.includes("rowboat"))).toBe(false);
    fetchSpy.mockRestore();
  });
});

describe("POST /api/dashboard/chat, two input variants for the worker (stateless retry)", () => {
  // The worker is the one that handles try-then-fallback. The route's
  // job is to BUILD both variants up front and stash them on the job
  // row so the worker has zero business logic to duplicate.

  it("on a thread WITH continuation, inputMessages NOW includes a bounded recent tail (deterministic recall, not Rowboat-replay-only), and statelessInputMessages includes the full tail (used if the convId is rejected)", async () => {
    vi.mocked(listMessages).mockResolvedValueOnce([
      { role: "user", content: "earlier user turn" },
      { role: "assistant", content: "earlier assistant turn" }
    ] as never);
    await POST(jsonRequest({ businessId: BIZ, message: "and now?" }));
    const callArgs = vi.mocked(insertChatJob).mock.calls[0][0];
    // First-attempt input: OWNER_PREAMBLE + bounded recent tail + user turn.
    // We deliberately resend the tail even on continuation now (the small
    // per-tenant model lost earlier turns when recall relied on Rowboat
    // replay alone, see route.ts buildRowboatChatMessages doc).
    const primary = callArgs.inputMessages;
    expect(primary.some((m) => m.role === "system" && m.content.includes("OWNER MODE"))).toBe(true);
    expect(primary.some((m) => m.content.includes("[Coworker]: earlier assistant turn"))).toBe(
      true
    );
    expect(primary.some((m) => m.content.includes("[Owner]: earlier user turn"))).toBe(true);
    // Last message is the new user turn with the [Dashboard] tag.
    expect(primary[primary.length - 1]).toEqual({
      role: "user",
      content: "[Dashboard] and now?"
    });
    // Stateless variant: also includes the tail-as-system reference (full tail).
    const fallback = callArgs.statelessInputMessages;
    expect(fallback).not.toBeNull();
    expect(fallback!.some((m) => m.content.includes("[Coworker]: earlier assistant turn"))).toBe(
      true
    );
    expect(fallback!.some((m) => m.content.includes("[Owner]: earlier user turn"))).toBe(true);
  });

  it("on a fresh thread (no continuation), the worker still gets a full-thread stateless variant (it prefers it, and a first fallback turn used to see only the 8-message tail)", async () => {
    vi.mocked(getOrCreateActiveThread).mockResolvedValueOnce({
      ...ACTIVE_THREAD,
      rowboat_conversation_id: null
    } as never);
    vi.mocked(listMessages).mockResolvedValueOnce([
      { role: "user", content: "earlier" },
      { role: "assistant", content: "earlier reply" }
    ] as never);
    await POST(jsonRequest({ businessId: BIZ, message: "next" }));
    const callArgs = vi.mocked(insertChatJob).mock.calls[0][0];
    // First-attempt input HAS the tail (no Rowboat state to lean on).
    expect(
      callArgs.inputMessages.some((m) => m.content.includes("[Owner]: earlier"))
    ).toBe(true);
    // Stateless variant is built ALWAYS now: the worker runs every owner
    // turn stateless and prefers this variant, so a fresh-thread first
    // fallback no longer sees only the bounded primary tail (Nov 18: the
    // first fallback job had no stateless variant and missed the 11:32
    // edit offer entirely).
    expect(callArgs.statelessInputMessages).not.toBeNull();
    expect(
      callArgs.statelessInputMessages!.some((m) => m.content.includes("[Coworker]: earlier reply"))
    ).toBe(true);
  });

  it("the worker stateless variant carries the FULL thread, so a prior assistant turn survives (Nov 18 thread a07561cc: the 11:32 edit offer sat in message 2)", async () => {
    // Eleven turns: the early assistant turn offers the edit, then ten
    // short turns follow, enough that the bounded 8-message primary tail
    // (and the old 3500-char cap) would drop the offer entirely.
    const history: Array<{ role: "user" | "assistant"; content: string }> = [
      { role: "user", content: "why did the Clever flow post 0 of 25?" },
      {
        role: "assistant",
        content:
          "We can update the flow definition via edit_aiflow. Would you like me to stage an update to the step selector?"
      }
    ];
    for (let i = 0; i < 10; i++) {
      history.push({ role: "user", content: `follow-up ${i}` });
      history.push({ role: "assistant", content: `answer ${i}` });
    }
    vi.mocked(listMessages).mockResolvedValueOnce(history as never);
    await POST(jsonRequest({ businessId: BIZ, message: "go ahead with the change" }));
    const callArgs = vi.mocked(insertChatJob).mock.calls[0][0];
    const stateless = callArgs.statelessInputMessages!;
    expect(stateless).not.toBeNull();
    expect(
      stateless.some((m) => m.content.includes("We can update the flow definition via edit_aiflow"))
    ).toBe(true);
    // The bounded primary tail still drops the early turn: the split is
    // deliberate (primary stays cheap, stateless carries the thread).
    expect(
      callArgs.inputMessages.some((m) =>
        m.content.includes("We can update the flow definition via edit_aiflow")
      )
    ).toBe(false);
  });

  it("never sends a { role: 'assistant' } message to the worker, Rowboat's input validator rejects plain assistant rows", async () => {
    vi.mocked(listMessages).mockResolvedValueOnce([
      { role: "user", content: "what's up" },
      { role: "assistant", content: "all good" }
    ] as never);
    await POST(jsonRequest({ businessId: BIZ, message: "next" }));
    const { inputMessages, statelessInputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    expect(inputMessages.some((m) => m.role === "assistant")).toBe(false);
    expect((statelessInputMessages ?? []).some((m) => m.role === "assistant")).toBe(false);
  });

  it("snapshots the caller's manage_aiflows bar onto the job, so the worker fallback enforces the same bar as inline", async () => {
    // Default role is owner: the job carries true, and the Rowboat tool
    // webhook will allow a dashboard edit/undo on this turn.
    await POST(jsonRequest({ businessId: BIZ, message: "change my lead alert wording" }));
    expect(vi.mocked(insertChatJob).mock.calls[0][0].canManageAiflows).toBe(true);

    // Staff (operate_messages only): the job carries false, so the
    // webhook refuses an edit/undo even with the toggle on.
    vi.mocked(getBusinessRoleForEmail).mockResolvedValueOnce("staff" as never);
    await POST(jsonRequest({ businessId: BIZ, message: "change my lead alert wording" }));
    expect(vi.mocked(insertChatJob).mock.calls[1][0].canManageAiflows).toBe(false);

    // Manager: same bar as the owner on this capability.
    vi.mocked(getBusinessRoleForEmail).mockResolvedValueOnce("manager" as never);
    await POST(jsonRequest({ businessId: BIZ, message: "change my lead alert wording" }));
    expect(vi.mocked(insertChatJob).mock.calls[2][0].canManageAiflows).toBe(true);

    // Unresolved role (stranger, or an admin with no view-as pin): fails
    // closed, the turn can never edit through the fallback.
    vi.mocked(getBusinessRoleForEmail).mockResolvedValueOnce(null as never);
    await POST(jsonRequest({ businessId: BIZ, message: "change my lead alert wording" }));
    expect(vi.mocked(insertChatJob).mock.calls[3][0].canManageAiflows).toBe(false);

    // A role lookup failure fails CLOSED, never the turn.
    vi.mocked(getBusinessRoleForEmail).mockRejectedValueOnce(new Error("db down"));
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hello" }));
    expect(res.status).toBe(200);
    expect(vi.mocked(insertChatJob).mock.calls[4][0].canManageAiflows).toBe(false);
  });

  it("caps a transcript over 12k characters on the worker stateless variant, oldest turns drop first", async () => {
    // 30 turns of ~700 chars each: ~21k raw, far over the 12k worker
    // budget. The stateless variant must keep the newest turns and drop
    // the oldest, never balloon CPU prefill on the local model.
    const history: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (let i = 0; i < 30; i++) {
      history.push({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `msg${i}-${"y".repeat(695)}`
      });
    }
    vi.mocked(listMessages).mockResolvedValueOnce(history as never);
    await POST(jsonRequest({ businessId: BIZ, message: "go ahead with the change" }));
    const callArgs = vi.mocked(insertChatJob).mock.calls[0][0];
    const statelessBlock = (callArgs.statelessInputMessages ?? []).find(
      (m) => m.role === "system" && m.content.includes("Recent conversation context")
    );
    expect(statelessBlock).toBeDefined();
    // 12k budget plus the fixed header and one final-line slack.
    expect(statelessBlock!.content.length).toBeLessThanOrEqual(13_000);
    expect(statelessBlock!.content).toContain("msg29-");
    expect(statelessBlock!.content).not.toContain("msg0-");
    // The bounded primary variant still carries only the last 8.
    const primaryBlock = callArgs.inputMessages.find(
      (m) => m.role === "system" && m.content.includes("Recent conversation context")
    );
    expect(primaryBlock).toBeDefined();
    expect(primaryBlock!.content).toContain("msg29-");
    expect(primaryBlock!.content).not.toContain("msg21-");
  });
});

describe("POST /api/dashboard/chat, email tool preamble (Settings → Coworker tools)", () => {
  it("injects the DISABLED block by default, the model is told to never pretend to send", async () => {
    await POST(jsonRequest({ businessId: BIZ, message: "send an email to bob@x.co" }));
    const { inputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    const emailBlock = inputMessages.find(
      (m) => m.role === "system" && m.content.includes("EMAIL TOOL")
    );
    expect(emailBlock?.content).toContain("EMAIL TOOL: DISABLED");
    expect(emailBlock?.content).toContain("Settings → Coworker tools");
    expect(inputMessages.some((m) => m.content.includes("EMAIL TOOL: ENABLED"))).toBe(false);
    expect(vi.mocked(getAgentToolStates)).toHaveBeenCalledWith(
      BIZ,
      "dashboard",
      expect.arrayContaining(["send_email"])
    );
  });

  it("injects the ENABLED protocol block (with the EMAIL_SEND sentinels) when the owner enabled the tool", async () => {
    gateStates(true);
    vi.mocked(listMessages).mockResolvedValueOnce([
      { role: "user", content: "earlier" }
    ] as never);
    await POST(jsonRequest({ businessId: BIZ, message: "send an email to bob@x.co" }));
    const { inputMessages, statelessInputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    for (const variant of [inputMessages, statelessInputMessages!]) {
      const emailBlock = variant.find(
        (m) => m.role === "system" && m.content.includes("EMAIL TOOL: ENABLED")
      );
      expect(emailBlock).toBeDefined();
      expect(emailBlock!.content).toContain("<<EMAIL_SEND>>");
      expect(emailBlock!.content).toContain("<<END_EMAIL_SEND>>");
      expect(emailBlock!.content).toContain("Do NOT claim the email was sent");
    }
  });

  /**
   * The invented-recipient regression (nightly e2e, Aug 12 2026).
   *
   * Asked to schedule someone "thru her assistant beth" with NO contact
   * details for Beth, the model emitted an EMAIL_SEND block addressed to
   * `beth@example.com`. That address appears nowhere in the scenario. The
   * only `@example.com` in the whole system prompt was this block's own
   * example line, `{"to": "recipient@example.com", ...}`, so the model
   * filled the name into the placeholder's domain and mailed it.
   *
   * The prose rule "never invent recipients" was already there and did not
   * hold, so the fix is structural: the example must not read as a usable
   * address. These assertions pin the property, not the wording, because
   * the live e2e that caught it only reproduces about half the time.
   */
  it("shows no usable example address the model can fill a name into", async () => {
    gateStates(true);
    await POST(jsonRequest({ businessId: BIZ, message: "email beth" }));
    const { inputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    const block = inputMessages.find(
      (m) => m.role === "system" && m.content.includes("EMAIL TOOL: ENABLED")
    )!;
    expect(block).toBeDefined();

    // Every address-shaped token in the block must be a bracketed
    // placeholder. A bare `name@domain.tld` is the thing that got copied.
    const addressLike = block.content.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g);
    expect(addressLike, `real-looking addresses in the prompt: ${addressLike}`).toBeNull();

    // And the model is told what to do when it has no address, which is the
    // branch it took wrongly: ask, send nothing.
    expect(block.content).toContain("Never invent a recipient");
    expect(block.content).toContain("include NO block at all");
  });

  it("names every connected mailbox and forbids the only-one claim", async () => {
    gateStates(true);
    vi.mocked(listMailCapableConnections).mockResolvedValueOnce([
      {
        provider_config_key: "google-mail",
        connection_id: "cx-1",
        metadata: { provider_account_email: "redacted05@example.com" }
      },
      {
        provider_config_key: "gmail",
        connection_id: "cx-2",
        metadata: { provider_account_email: "redacted03@example.com" }
      },
      {
        provider_config_key: "google",
        connection_id: "cx-3",
        metadata: { provider_account_email: "redacted04@example.com" }
      }
    ] as never);
    await POST(jsonRequest({ businessId: BIZ, message: "send this from Quinn's email" }));
    const { inputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    const block = inputMessages.find(
      (m) => m.role === "system" && m.content.includes("EMAIL TOOL: ENABLED")
    )!;
    expect(block.content).toContain("redacted05@example.com");
    expect(block.content).toContain("redacted03@example.com");
    expect(block.content).toContain("redacted04@example.com");
    expect(block.content).toContain("Never say that only one mailbox is connected");
    expect(block.content).toContain("<one connected mailbox email, or omit>");
    const line = inputMessages.find((m) => m.content.includes("CONNECTED INTEGRATIONS"))!;
    expect(line.content).toContain("never say only one");
  });

  it("keeps OWNER_PREAMBLE first and the email block before the clock", async () => {
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const { inputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    expect(inputMessages[0].content).toContain("OWNER MODE");
    expect(inputMessages[1].role).toBe("system");
    expect(inputMessages[1].content).toContain("Business hours are not enough");
    const dateAt = inputMessages.findIndex((m) => m.content.includes("Current date/time"));
    const emailAt = inputMessages.findIndex((m) => m.content.includes("EMAIL TOOL"));
    const availabilityAt = inputMessages.findIndex((m) => m.content.includes("Business hours are not enough"));
    expect(availabilityAt).toBeGreaterThan(0);
    expect(emailAt).toBeGreaterThan(availabilityAt);
    const userAt = inputMessages.findIndex((m) => m.role === "user");
    expect(dateAt).toBeGreaterThan(emailAt);
    expect(dateAt).toBeLessThan(userAt);
  });
});

describe("POST /api/dashboard/chat, OWNER_PREAMBLE persona pin", () => {
  it("OWNER_PREAMBLE is the FIRST system message of inputMessages on every call", async () => {
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const callArgs = vi.mocked(insertChatJob).mock.calls[0][0];
    const first = callArgs.inputMessages[0];
    expect(first.role).toBe("system");
    expect(first.content).toContain("OWNER MODE");
    expect(first.content).toContain("You are talking to the business OWNER");
    expect(first.content).toContain("NOT a customer");
  });

  it("[Dashboard] channel marker on the user message, defense in depth alongside OWNER_PREAMBLE", async () => {
    await POST(jsonRequest({ businessId: BIZ, message: "what was Joe asking about?" }));
    const callArgs = vi.mocked(insertChatJob).mock.calls[0][0];
    const last = callArgs.inputMessages[callArgs.inputMessages.length - 1];
    expect(last).toEqual({ role: "user", content: "[Dashboard] what was Joe asking about?" });
  });

  it("OWNER_PREAMBLE appears on BOTH input variants, pins persona even on the stateless retry path", async () => {
    vi.mocked(listMessages).mockResolvedValueOnce([
      { role: "user", content: "x" }
    ] as never);
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const { inputMessages, statelessInputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    expect(inputMessages[0].content).toContain("OWNER MODE");
    expect(statelessInputMessages?.[0].content).toContain("OWNER MODE");
  });

  it("OWNER_PREAMBLE explicitly authorizes sharing PII (phone numbers) with the owner, defeats invented privacy refusals", async () => {
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const callArgs = vi.mocked(insertChatJob).mock.calls[0][0];
    const preamble = callArgs.inputMessages[0].content;
    expect(preamble).toMatch(/full read access/i);
    expect(preamble).toMatch(/phone numbers/i);
    expect(preamble).toMatch(/private from the owner/i);
  });

  it("OWNER_PREAMBLE carries the Truly-review guardrails: stale-date restatement, header-name authority, honest tool results, proactive tool use", async () => {
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const callArgs = vi.mocked(insertChatJob).mock.calls[0][0];
    const preamble = callArgs.inputMessages[0].content;
    // "tomorrow, July 14" relayed ON July 14, notes' relative dates rot.
    expect(preamble).toContain("DATES IN NOTES MAY BE STALE");
    // Summary's stale full name must not beat the owner-set header name.
    expect(preamble).toContain("CUSTOMER NAMES");
    // "Got it. I've updated the name" when the tool didn't update anything.
    expect(preamble).toContain("TOOL RESULTS ARE THE TRUTH");
    // Generic re-engagement advice instead of offering to draft the text.
    expect(preamble).toContain("BE PROACTIVE WITH TOOLS");
  });

  it("OWNER_PREAMBLE forbids fabricating details", async () => {
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const callArgs = vi.mocked(insertChatJob).mock.calls[0][0];
    const preamble = callArgs.inputMessages[0].content;
    expect(preamble).toMatch(/no fabrication/i);
    expect(preamble).toContain("/dashboard/calls");
    expect(preamble).toContain("/dashboard/messages");
  });

  it("OWNER_PREAMBLE carries the KYP-review guardrails: channel honesty, AiFlows awareness, owner decisions, exact send bodies", async () => {
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const preamble = vi.mocked(insertChatJob).mock.calls[0][0].inputMessages[0].content;
    // "can u send problems to my whatsapp?" → "noted" (unsupported channel).
    expect(preamble).toContain("YOUR CHANNELS ARE SMS TEXTING, PHONE CALLS, AND EMAIL");
    expect(preamble).toContain("WhatsApp");
    // "where are the ai flows?" → "I can't access AI flows".
    expect(preamble).toContain("AUTOMATIONS (AIFLOWS)");
    expect(preamble).toContain("/dashboard/aiflows");
    // Owner pasted an advisor checklist → the model answered it FOR him.
    expect(preamble).toContain("THE OWNER'S DECISIONS ARE THEIRS");
    // Resend after "didn't receive anything" texted the model's own previous
    // chat reply ("The text has been sent.") as the SMS body.
    expect(preamble).toContain("resend the SAME intended message");
    expect(preamble).toContain("state the EXACT body that was sent");
  });
});

describe("POST /api/dashboard/chat, worker preamble names the tools the fallback actually has", () => {
  it("the worker job preamble names dashboard_edit_aiflow / dashboard_undo_aiflow_edit, never the bare names it cannot call", async () => {
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const callArgs = vi.mocked(insertChatJob).mock.calls[0][0];
    for (const variant of [callArgs.inputMessages, callArgs.statelessInputMessages!]) {
      const preamble = variant[0].content;
      expect(preamble).toContain("OWNER MODE");
      expect(preamble).toContain("If you have the dashboard_edit_aiflow tool");
      expect(preamble).toContain("use dashboard_undo_aiflow_edit");
      expect(preamble).not.toContain("If you have the edit_aiflow tool");
      expect(preamble).not.toContain("use undo_aiflow_edit");
      // Honest-failure steering (Nov 18: the worker invented a
      // "platform limitation" instead of editing).
      expect(preamble).toContain("did not go through and was not applied");
      expect(preamble).toContain("Never call it a platform limitation");
    }
  });

  it("the worker preamble never offers create_aiflow: the seed declares no create tool on this path", async () => {
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const callArgs = vi.mocked(insertChatJob).mock.calls[0][0];
    for (const variant of [callArgs.inputMessages, callArgs.statelessInputMessages!]) {
      const preamble = variant[0].content;
      expect(preamble).not.toContain("create_aiflow");
      // The automations paragraph still points at the dashboard editor.
      expect(preamble).toContain("point them to /dashboard/aiflows");
    }
    // The inline preamble keeps offering it: the inline path DOES declare
    // the draft-first create_aiflow tool.
    const { OWNER_PREAMBLE } = await import("@/lib/owner-surfaces/preambles");
    expect(OWNER_PREAMBLE).toContain("if you have the create_aiflow tool");
  });
});

describe("POST /api/dashboard/chat, connected-integrations status line", () => {
  it("injects the ground-truth line with not-connected arms by default", async () => {
    await POST(jsonRequest({ businessId: BIZ, message: "are you connected to calendly?" }));
    const { inputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    const line = inputMessages.find(
      (m) => m.role === "system" && m.content.includes("CONNECTED INTEGRATIONS")
    );
    expect(line).toBeDefined();
    expect(line!.content).toContain("Calendar: not connected");
    expect(line!.content).toContain("Email mailbox: not connected");
    expect(line!.content).toContain("never guess");
  });

  it("labels the resolved calendar provider (Calendly link-mode caveat) and mailbox on BOTH variants", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValueOnce({
      provider: "calendly",
      providerConfigKey: "calendly-direct",
      connectionId: "c1"
    } as never);
    vi.mocked(listMailCapableConnections).mockResolvedValueOnce([
      {
        provider_config_key: "google-mail",
        connection_id: "e1",
        metadata: { provider_account_email: "owner@biz.com" }
      }
    ] as never);
    vi.mocked(listMessages).mockResolvedValueOnce([{ role: "user", content: "x" }] as never);
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const { inputMessages, statelessInputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    for (const variant of [inputMessages, statelessInputMessages!]) {
      const line = variant.find((m) => m.content.includes("CONNECTED INTEGRATIONS"));
      expect(line).toBeDefined();
      expect(line!.content).toContain("Calendly");
      expect(line!.content).toContain("cannot book on their behalf");
      expect(line!.content).toContain("connected: owner@biz.com");
    }
  });

  it("degrades to NO line (never a failed turn) when the resolvers throw", async () => {
    vi.mocked(resolveCalendarConnection).mockRejectedValueOnce(new Error("nango down"));
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect(res.status).toBe(200);
    const { inputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    expect(inputMessages.some((m) => m.content.includes("CONNECTED INTEGRATIONS"))).toBe(false);
  });

  it("omits the integrations line when the mailbox list fails, instead of saying not connected", async () => {
    vi.mocked(listMailCapableConnections).mockRejectedValueOnce(new Error("db blip"));
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect(res.status).toBe(200);
    const { inputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    expect(inputMessages.some((m) => m.content.includes("CONNECTED INTEGRATIONS"))).toBe(false);
    expect(inputMessages.some((m) => m.content.includes("Email mailbox: not connected"))).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      "dashboard chat: mailbox list failed",
      expect.objectContaining({ businessId: BIZ, error: "db blip" })
    );
  });

  it("keeps a connected mailbox when the address list is empty but the resolver finds one", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValueOnce({
      provider: "google",
      providerConfigKey: "google",
      connectionId: "cx-legacy"
    } as never);
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const { inputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    const line = inputMessages.find((m) => m.content.includes("CONNECTED INTEGRATIONS"));
    expect(line).toBeDefined();
    expect(line!.content).toContain("Email mailbox: Google mailbox connected");
  });
});

describe("POST /api/dashboard/chat, summary preamble", () => {
  it("includes summary_md as a system message when present", async () => {
    vi.mocked(getOrCreateActiveThread).mockResolvedValueOnce({
      ...ACTIVE_THREAD,
      summary_md: "earlier: discussed pricing tiers"
    } as never);
    await POST(jsonRequest({ businessId: BIZ, message: "and now?" }));
    const { inputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    const summaryMsg = inputMessages.find(
      (m) => m.role === "system" && m.content.includes("Conversation summary so far")
    );
    expect(summaryMsg?.content).toContain("earlier: discussed pricing tiers");
  });

  it("does NOT include a summary system message when summary_md is whitespace", async () => {
    vi.mocked(getOrCreateActiveThread).mockResolvedValueOnce({
      ...ACTIVE_THREAD,
      summary_md: "   "
    } as never);
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const { inputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    const summaryMsg = inputMessages.find(
      (m) => m.role === "system" && m.content.includes("Conversation summary so far")
    );
    expect(summaryMsg).toBeUndefined();
  });
});

describe("POST /api/dashboard/chat, customer memory preamble (Phase 4)", () => {
  it("does NOT inject a preamble when the business has no customer memories", async () => {
    vi.mocked(listCustomerMemories).mockResolvedValueOnce([]);
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const { inputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    expect(
      inputMessages.find((m) => m.role === "system" && m.content.includes("recent customers"))
    ).toBeUndefined();
  });

  it("injects the recent-customers preamble when memories exist", async () => {
    vi.mocked(listCustomerMemories).mockResolvedValueOnce([
      {
        id: "00000000-0000-0000-0000-0000000000aa",
        business_id: BIZ,
        customer_e164: "+15555550123",
        display_name: "Joe",
        summary_md: "Asking about garage door spring sizing",
        pinned_md: null,
        interaction_count: 0,
        total_interaction_count: 4,
        last_interaction_at: "2026-05-06T10:00:00Z",
        last_summarized_at: "2026-05-06T10:01:00Z",
        last_channel: "voice",
        created_at: "2026-04-01T00:00:00Z",
        updated_at: "2026-05-06T10:01:00Z"
      }
    ] as never);
    await POST(jsonRequest({ businessId: BIZ, message: "what was Joe asking about?" }));
    const { inputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    const customerMsg = inputMessages.find(
      (m) => m.role === "system" && m.content.includes("recent customers")
    );
    expect(customerMsg).toBeDefined();
    expect(customerMsg!.content).toContain("Joe");
    expect(customerMsg!.content).toContain("+15555550123");
  });

  it("succeeds even when the customer memory lookup throws, degraded awareness, not a 500", async () => {
    vi.mocked(listCustomerMemories).mockRejectedValueOnce(new Error("supabase_pgrst_500"));
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect(res.status).toBe(200);
    expect(insertChatJob).toHaveBeenCalledTimes(1);
    const { inputMessages } = vi.mocked(insertChatJob).mock.calls[0][0];
    expect(
      inputMessages.find((m) => m.role === "system" && m.content.includes("recent customers"))
    ).toBeUndefined();
  });
});

describe("POST /api/dashboard/chat, threadId path (continue any thread)", () => {
  it("reactivates an archived thread and uses it as the append + enqueue target", async () => {
    await POST(
      jsonRequest({ businessId: BIZ, threadId: ARCHIVED_THREAD_ID, message: "continue" })
    );
    expect(getThreadById).toHaveBeenCalledWith(ARCHIVED_THREAD_ID);
    expect(reactivateThread).toHaveBeenCalledWith(BIZ, ARCHIVED_THREAD_ID);
    expect(getOrCreateActiveThread).not.toHaveBeenCalled();
    const userAppend = vi.mocked(appendMessage).mock.calls[0];
    expect(userAppend[0]).toBe(ARCHIVED_THREAD_ID);
    expect(userAppend[1]).toBe("user");
    expect(vi.mocked(insertChatJob).mock.calls[0][0].threadId).toBe(ARCHIVED_THREAD_ID);
  });

  it("skips reactivation when the targeted thread is already active (idempotent on repeat sends)", async () => {
    vi.mocked(getThreadById).mockResolvedValueOnce(ACTIVE_THREAD as never);
    await POST(
      jsonRequest({ businessId: BIZ, threadId: ACTIVE_THREAD_ID, message: "continue" })
    );
    expect(reactivateThread).not.toHaveBeenCalled();
  });

  it("returns 404 when the thread doesn't exist (caller-supplied UUID is bogus)", async () => {
    vi.mocked(getThreadById).mockResolvedValueOnce(null as never);
    const res = await POST(
      jsonRequest({ businessId: BIZ, threadId: ARCHIVED_THREAD_ID, message: "x" })
    );
    expect(res.status).toBe(404);
    const env = await readEnvelope(res);
    expect(env.error?.code).toBe("NOT_FOUND");
    expect(reactivateThread).not.toHaveBeenCalled();
    expect(appendMessage).not.toHaveBeenCalled();
    expect(insertChatJob).not.toHaveBeenCalled();
  });

  it("returns 404 (NOT 403) when the thread belongs to another tenant, anti-IDOR + denies existence side-channel", async () => {
    vi.mocked(getThreadById).mockResolvedValueOnce({
      ...ARCHIVED_THREAD,
      business_id: OTHER_BIZ
    } as never);
    const res = await POST(
      jsonRequest({ businessId: BIZ, threadId: ARCHIVED_THREAD_ID, message: "steal" })
    );
    expect(res.status).toBe(404);
    expect(reactivateThread).not.toHaveBeenCalled();
    expect(appendMessage).not.toHaveBeenCalled();
    expect(insertChatJob).not.toHaveBeenCalled();
  });

  it("rejects malformed threadId at the schema layer (UUID validation) before any DB read", async () => {
    const res = await POST(
      jsonRequest({ businessId: BIZ, threadId: "not-a-uuid", message: "x" })
    );
    expect(res.status).toBe(400);
    expect(getThreadById).not.toHaveBeenCalled();
  });
});

describe("POST /api/dashboard/chat, legacy path (no threadId)", () => {
  it("uses getOrCreateActiveThread; never touches reactivate", async () => {
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect(getOrCreateActiveThread).toHaveBeenCalledWith(BIZ, "hi");
    expect(getThreadById).not.toHaveBeenCalled();
    expect(reactivateThread).not.toHaveBeenCalled();
  });
});

describe("POST /api/dashboard/chat, pre-flight errors (no enqueue)", () => {
  it("returns 401 on missing auth, Rowboat MUST NOT have been queued", async () => {
    vi.mocked(getAuthUser).mockResolvedValueOnce(null as never);
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect(res.status).toBe(401);
    expect(insertChatJob).not.toHaveBeenCalled();
    expect(appendMessage).not.toHaveBeenCalled();
    expect(claimDashboardChatTurn).not.toHaveBeenCalled();
  });

  it("returns 409 when the business is paused", async () => {
    supabaseFlagsStub.maybeSingle.mockResolvedValueOnce({
      data: { id: BIZ, is_paused: true, customer_channels_enabled: true },
      error: null
    });
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect(res.status).toBe(409);
    const env = await readEnvelope(res);
    expect(env.error?.message).toMatch(/paused/i);
    expect(insertChatJob).not.toHaveBeenCalled();
    expect(claimDashboardChatTurn).not.toHaveBeenCalled();
  });

  it("returns 429 + 'too many messages' when the rate limiter rejects (preserves the streaming-version status; CONFLICT error code stays for backwards compat)", async () => {
    vi.mocked(rateLimit).mockReturnValueOnce({
      success: false,
      limit: 30,
      remaining: 0,
      reset: 0
    });
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    // 429 is the protocol-correct status (clients/proxies can
    // implement automatic backoff against it). The "CONFLICT"
    // error code string is still emitted in the body so any
    // existing client-side error-code matching keeps working.
    expect(res.status).toBe(429);
    const env = await readEnvelope(res);
    expect(env.error?.code).toBe("CONFLICT");
    expect(env.error?.message).toMatch(/too many/i);
    expect(insertChatJob).not.toHaveBeenCalled();
    expect(claimDashboardChatTurn).not.toHaveBeenCalled();
  });
});

describe("POST /api/dashboard/chat, summarizer fires only after the assistant turn is persisted", () => {
  // Bugbot Medium-severity finding on PR #79: firing the summarizer from
  // the ENQUEUE path would build a summary missing the latest assistant
  // turn (the worker hasn't written it yet), so the worker path's trigger
  // lives on the worker side (POST /api/internal/dashboard-chat-summarize
  // after the assistant insert). The INLINE path persists BOTH turns
  // in-route before its summary check, which preserves the same invariant.
  // This test pins that structure: shouldSummarize is only ever invoked
  // inside finishInlineTurn (after appendMessage(..., "assistant", ...)),
  // never on the enqueue path.
  it("keeps the summary check inside finishInlineTurn, after the assistant insert", async () => {
    const routeSrc = await (
      await import("node:fs/promises")
    ).readFile(
      new URL("../src/app/api/dashboard/chat/route.ts", import.meta.url),
      "utf8"
    );
    const postSection = routeSrc.slice(
      routeSrc.indexOf("export async function POST"),
      routeSrc.indexOf("async function finishInlineTurn")
    );
    expect(postSection).not.toMatch(/shouldSummarize\s*\(/);
    const finishSection = routeSrc.slice(routeSrc.indexOf("async function finishInlineTurn"));
    const assistantInsertAt = finishSection.indexOf('appendMessage(args.thread.id, "assistant"');
    const summaryCheckAt = finishSection.indexOf("shouldSummarize(");
    expect(assistantInsertAt).toBeGreaterThanOrEqual(0);
    expect(summaryCheckAt).toBeGreaterThan(assistantInsertAt);
  });
});

describe("POST /api/dashboard/chat, inline (central Gemini) primary path", () => {
  beforeEach(() => {
    process.env.GOOGLE_API_KEY = "test-key";
    vi.mocked(runInlineChatTurn).mockResolvedValue({
      ok: true,
      content: "Inline reply",
      drafts: []
    });
    vi.mocked(appendMessage).mockImplementation(
      async (_threadId: string, role: string, content: string) =>
        ({ id: role === "user" ? 99 : 100, role, content, created_at: "now" }) as never
    );
  });

  afterEach(() => {
    delete process.env.GOOGLE_API_KEY;
  });

  it("answers inline (mode=inline, assistant persisted, NO job enqueued) when the key is present and spend is under cap", async () => {
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect(res.status).toBe(200);
    const env = await readEnvelope(res);
    expect(env.data).toMatchObject({
      mode: "inline",
      assistantMessageId: 100,
      drafts: []
    });
    expect(env.data?.jobId).toBeUndefined();
    expect(insertChatJob).not.toHaveBeenCalled();
    const assistantAppend = vi.mocked(appendMessage).mock.calls.find((c) => c[1] === "assistant");
    expect(assistantAppend?.[2]).toBe("Inline reply");
    expect(claimDashboardChatTurn).toHaveBeenCalledWith(
      ACTIVE_THREAD_ID,
      DASHBOARD_CHAT_TURN_LEASE_SECONDS
    );
    expect(releaseDashboardChatTurn).toHaveBeenCalledWith({
      threadId: ACTIVE_THREAD_ID,
      token: LEASE_TOKEN
    });
    // Prompt parity: the inline call received the same system blocks and
    // the [Dashboard]-marked user turn.
    const inlineArgs = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(inlineArgs.systemInstruction).toContain("OWNER MODE");
    expect(inlineArgs.userMessage).toBe("[Dashboard] hi");
    expect(inlineArgs.budgetMs).toBe(DASHBOARD_CHAT_TURN_BUDGET_MS);
    // Knowledge-tool gate: read from Settings (mocked disabled here) and
    // forwarded so the inline turn only declares the tool when allowed.
    expect(vi.mocked(getAgentToolStates)).toHaveBeenCalledWith(
      BIZ,
      "dashboard",
      expect.arrayContaining(["business_knowledge_lookup"])
    );
    expect(inlineArgs.knowledgeToolEnabled).toBe(false);
    expect(inlineArgs.coworkerDid).toBeNull();
  });

  it("the inline system instruction keeps the bare edit_aiflow names (the dashboard_ variant is worker-only)", async () => {
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const inlineArgs = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(inlineArgs.systemInstruction).toContain("If you have the edit_aiflow tool");
    expect(inlineArgs.systemInstruction).toContain("use undo_aiflow_edit");
    expect(inlineArgs.systemInstruction).not.toContain("dashboard_edit_aiflow");
    expect(inlineArgs.systemInstruction).toContain("Never call it a platform limitation");
  });

  it("keeps the Gemini system-prompt prefix byte-identical when the clock, events, and history change", async () => {
    const knowledge =
      "YOUR BUSINESS CONFIGURATION (identity + memory, the owner's own data; quote from it freely):\n\n# identity.md\nAcme Plumbing";
    vi.mocked(buildBusinessContextBlock).mockResolvedValue(knowledge);
    gateStates(true);

    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const first = vi.mocked(runInlineChatTurn).mock.calls[0][0].systemInstruction;

    vi.mocked(runInlineChatTurn).mockClear();
    vi.mocked(listMessages).mockResolvedValueOnce([
      { role: "user", content: "earlier user turn" },
      { role: "assistant", content: "earlier assistant turn" }
    ] as never);
    vi.mocked(listCustomerMemories).mockResolvedValueOnce([
      {
        customer_e164: "+15555550987",
        display_name: "Pat Example",
        summary_md: "Asked about a leak.",
        pinned_md: null,
        total_interaction_count: 2,
        last_channel: "sms",
        last_interaction_at: "2026-10-01T00:00:00.000Z"
      }
    ] as never);
    vi.mocked(getOrCreateActiveThread).mockResolvedValueOnce({
      ...ACTIVE_THREAD,
      summary_md: "Owner asked about the roof."
    } as never);
    await POST(jsonRequest({ businessId: BIZ, message: "and now?" }));
    const second = vi.mocked(runInlineChatTurn).mock.calls[0][0].systemInstruction;

    const marker = "\n\nCurrent date/time";
    expect(first.indexOf(marker)).toBeGreaterThan(0);
    expect(second.indexOf(marker)).toBeGreaterThan(0);
    const prefixOf = (instruction: string) => instruction.slice(0, instruction.indexOf(marker));
    const prefix = prefixOf(first);
    expect(prefix.length).toBeGreaterThan(0);
    expect(prefix).toBe(prefixOf(second));
    expect(prefix.startsWith("OWNER MODE")).toBe(true);
    expect(prefix).toContain("EMAIL TOOL: ENABLED");
    expect(prefix).toContain("DIRECT BUSINESS TOOLS");
    expect(prefix).toContain("CONNECTED INTEGRATIONS");
    expect(prefix).toContain(knowledge);
    expect(prefix).not.toContain("Current date/time");
    expect(prefix).not.toContain("Pat Example");
    expect(prefix).not.toContain("Conversation summary so far:");
    expect(prefix).not.toContain("Recent conversation context");

    expect(second.indexOf(marker)).toBeLessThan(second.indexOf("Pat Example"));
    expect(second.indexOf("Pat Example")).toBeLessThan(second.indexOf("Conversation summary so far:"));
    expect(second.indexOf("Conversation summary so far:")).toBeLessThan(
      second.indexOf("Recent conversation context")
    );
    expect(second).toContain("[Owner]: earlier user turn");
    expect(first).not.toContain("Pat Example");
    expect(first.slice(prefix.length)).not.toBe(second.slice(prefix.length));
  });

  it("passes the coworker DID into the inline turn so a test-call claim can be checked", async () => {
    vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValue({
      to_e164: "+14805550116"
    } as never);
    const res = await POST(jsonRequest({ businessId: BIZ, message: "how do I test Quinn" }));
    expect(res.status).toBe(200);
    const inlineArgs = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(inlineArgs.coworkerDid).toBe("+14805550116");
  });

  it("still answers inline when the coworker phone lookup throws", async () => {
    vi.mocked(getTelnyxVoiceRouteForBusiness).mockRejectedValue(new Error("routes down"));
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect(res.status).toBe(200);
    const inlineArgs = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(inlineArgs.coworkerDid).toBeNull();
  });

  it("forwards an enabled knowledge-tool toggle to the inline turn", async () => {
    gateStates(true);
    const res = await POST(jsonRequest({ businessId: BIZ, message: "what's our renewal process?" }));
    expect(res.status).toBe(200);
    const inlineArgs = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(inlineArgs.knowledgeToolEnabled).toBe(true);
  });

  it("reads the generate_image Settings gate and forwards it in the action-tool gates", async () => {
    // Truly Insurance (Jul 16 2026): the inline PRIMARY path never declared
    // the image tool, so a healthy inline turn answered "I don't have an
    // image creation tool" while only worker-fallback turns could generate.
    gateStates(true);
    await POST(jsonRequest({ businessId: BIZ, message: "create an image" }));
    expect(vi.mocked(getAgentToolStates)).toHaveBeenCalledWith(
      BIZ,
      "dashboard",
      expect.arrayContaining(["generate_image"])
    );
    const inlineArgs = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(inlineArgs.actionToolGates).toMatchObject({ generate_image: true });

    vi.mocked(runInlineChatTurn).mockClear();
    gateStates(false);
    await POST(jsonRequest({ businessId: BIZ, message: "create an image" }));
    const disabledArgs = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(disabledArgs.actionToolGates).toMatchObject({ generate_image: false });
  });

  it("newThread archives the active thread first, and only on the threadId-less path", async () => {
    // Fresh-session first send: the companion opens as a new conversation
    // and its first POST carries newThread, so the server archives the old
    // active thread (kept in History) BEFORE minting the new one.
    await POST(jsonRequest({ businessId: BIZ, message: "hi", newThread: true }));
    expect(vi.mocked(deactivateActiveThread)).toHaveBeenCalledWith(BIZ);
    const archived = vi.mocked(deactivateActiveThread).mock.invocationCallOrder[0];
    const minted = vi.mocked(getOrCreateActiveThread).mock.invocationCallOrder[0];
    expect(archived).toBeLessThan(minted);

    // A plain send never archives.
    vi.mocked(deactivateActiveThread).mockClear();
    await POST(jsonRequest({ businessId: BIZ, message: "hi again" }));
    expect(deactivateActiveThread).not.toHaveBeenCalled();

    // Targeting a specific thread wins over newThread: continuing a
    // conversation must never archive a different one as a side effect.
    vi.mocked(getThreadById).mockResolvedValueOnce(ACTIVE_THREAD as never);
    await POST(
      jsonRequest({
        businessId: BIZ,
        message: "continue",
        threadId: ACTIVE_THREAD.id,
        newThread: true
      })
    );
    expect(deactivateActiveThread).not.toHaveBeenCalled();
  });

  it("declares the MCP-bridge tools per role, view-as included", async () => {
    gateStates(true);

    // Owner: full bridge, ladder preamble appended, step headroom raised.
    await POST(jsonRequest({ businessId: BIZ, message: "look at david's texts" }));
    const ownerArgs = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(ownerArgs.maxToolSteps).toBe(6);
    expect(ownerArgs.systemInstruction).toContain("DIRECT BUSINESS TOOLS");
    const ownerNames = (ownerArgs.extraTools?.declarations ?? []).map((d) => d.name);
    expect(ownerNames).toContain("get_sms_thread");
    expect(ownerNames).toContain("update_business_knowledge");
    expect(ownerNames).toContain("set_flow_enabled");

    // Manager: owner-only knowledge editing is NOT declared; the rest is.
    vi.mocked(runInlineChatTurn).mockClear();
    vi.mocked(getBusinessRoleForEmail).mockResolvedValueOnce("manager" as never);
    await POST(jsonRequest({ businessId: BIZ, message: "hello" }));
    const managerNames = (
      vi.mocked(runInlineChatTurn).mock.calls[0][0].extraTools?.declarations ?? []
    ).map((d) => d.name);
    expect(managerNames).toContain("get_sms_thread");
    expect(managerNames).toContain("set_flow_enabled");
    expect(managerNames).not.toContain("update_business_knowledge");
    expect(managerNames).not.toContain("get_business_knowledge");

    // Staff: reads and contacts only; flow/agent/settings groups stay off.
    vi.mocked(runInlineChatTurn).mockClear();
    vi.mocked(getBusinessRoleForEmail).mockResolvedValueOnce("staff" as never);
    await POST(jsonRequest({ businessId: BIZ, message: "hello" }));
    const staffNames = (
      vi.mocked(runInlineChatTurn).mock.calls[0][0].extraTools?.declarations ?? []
    ).map((d) => d.name);
    expect(staffNames).toContain("search_contacts");
    expect(staffNames).toContain("create_contact");
    expect(staffNames).not.toContain("set_flow_enabled");
    expect(staffNames).not.toContain("update_business_profile");
    expect(staffNames).not.toContain("update_coworker_tool_settings");
    // Reads whose handlers sit at a higher bar are pruned too, not just
    // writes: a staff turn must not burn tool steps on guaranteed refusals
    // (Bugbot Medium on PR #1382).
    expect(staffNames).not.toContain("get_flow");
    expect(staffNames).not.toContain("list_employees");
    expect(staffNames).not.toContain("get_notification_preferences");

    // Admin viewing their OWN business (the HQ tenant): their email resolves
    // the genuine owner role, so the full bridge declares with no
    // view-as-specific handling at all. This is Brian on the HQ tenant.
    vi.mocked(runInlineChatTurn).mockClear();
    vi.mocked(getAuthUser).mockResolvedValueOnce({
      userId: "admin-1",
      email: "redacted16@example.com",
      isAdmin: true
    } as never);
    await POST(jsonRequest({ businessId: BIZ, message: "hello" }));
    const selfOwnedArgs = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(
      (selfOwnedArgs.extraTools?.declarations ?? []).map((d) => d.name)
    ).toContain("update_business_knowledge");
    expect(selfOwnedArgs.systemInstruction).toContain("DIRECT BUSINESS TOOLS");

    // Admin impersonating a FOREIGN tenant, cookie pinned to THIS business:
    // their email holds no role here, so without the view-as resolution the
    // operator would get a strictly smaller toolset than the owner they are
    // standing in for. They resolve owner instead, and the pinned id rides
    // along to the bridge caller so the per-call requireMcpBusinessRole
    // inside each handler agrees (declared-but-refusing tools are worse than
    // none).
    vi.mocked(runInlineChatTurn).mockClear();
    vi.mocked(getAuthUser).mockResolvedValueOnce({
      userId: "admin-1",
      email: "admin@newcoworker.com",
      isAdmin: true
    } as never);
    vi.mocked(getBusinessRoleForEmail).mockResolvedValueOnce(null as never);
    vi.mocked(getViewAsBusinessId).mockResolvedValueOnce(BIZ);
    await POST(jsonRequest({ businessId: BIZ, message: "hello" }));
    const viewAsArgs = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect((viewAsArgs.extraTools?.declarations ?? []).map((d) => d.name)).toContain(
      "update_business_knowledge"
    );
    expect(viewAsArgs.systemInstruction).toContain("DIRECT BUSINESS TOOLS");
    expect(viewAsArgs.actionToolGates).toMatchObject({
      update_notification_preferences: true,
      flag_contact_spam: true,
      manage_employee: true
    });

    // Admin whose view-as pin is a DIFFERENT tenant (or absent): no role, no
    // bridge. The grant is scoped to the business they actually asked to act
    // on, not to being admin.
    vi.mocked(runInlineChatTurn).mockClear();
    vi.mocked(getAuthUser).mockResolvedValueOnce({
      userId: "admin-1",
      email: "admin@newcoworker.com",
      isAdmin: true
    } as never);
    vi.mocked(getBusinessRoleForEmail).mockResolvedValueOnce(null as never);
    vi.mocked(getViewAsBusinessId).mockResolvedValueOnce(
      "99999999-9999-4999-8999-999999999999"
    );
    await POST(jsonRequest({ businessId: BIZ, message: "hello" }));
    const unpinnedArgs = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(unpinnedArgs.extraTools).toBeNull();
    expect(unpinnedArgs.systemInstruction).not.toContain("DIRECT BUSINESS TOOLS");
    expect(unpinnedArgs.actionToolGates).toMatchObject({
      update_notification_preferences: false,
      flag_contact_spam: false,
      manage_employee: false
    });
  });

  it("declares no bridge tools when every bridge toggle is off", async () => {
    gateStates(false);
    await POST(jsonRequest({ businessId: BIZ, message: "hello" }));
    const args = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(args.extraTools).toBeNull();
    expect(args.systemInstruction).not.toContain("DIRECT BUSINESS TOOLS");
  });

  it("gates update_notification_preferences on the caller's manage_settings role, not just the toggle", async () => {
    // A staff-role teammate uses chat freely but must never be handed a
    // settings-mutation tool, manage_settings is manager+ in the policy
    // matrix, matching the notifications settings page.
    gateStates(true);

    vi.mocked(getBusinessRoleForEmail).mockResolvedValueOnce("staff" as never);
    await POST(jsonRequest({ businessId: BIZ, message: "turn on client reply alerts" }));
    const staffArgs = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(staffArgs.actionToolGates).toMatchObject({
      update_notification_preferences: false,
      // Same role bar for the irreversible spam suppression (Bugbot, PR #884):
      // staff must never be handed a STOP-list write.
      flag_contact_spam: false,
      // Staff may claim a lead for themselves. Naming someone else is refused
      // inside the tool, not by hiding it.
      claim_lead: true
    });
    expect(staffArgs.claimCaller).toMatchObject({ role: "staff" });

    vi.mocked(runInlineChatTurn).mockClear();
    vi.mocked(getBusinessRoleForEmail).mockResolvedValueOnce("manager" as never);
    await POST(jsonRequest({ businessId: BIZ, message: "turn on client reply alerts" }));
    const managerArgs = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(managerArgs.actionToolGates).toMatchObject({
      update_notification_preferences: true,
      flag_contact_spam: true
    });

    // A role lookup failure fails CLOSED (no settings tool), never the turn.
    vi.mocked(runInlineChatTurn).mockClear();
    vi.mocked(getBusinessRoleForEmail).mockRejectedValueOnce(new Error("db down"));
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hello" }));
    expect(res.status).toBe(200);
    const failArgs = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(failArgs.actionToolGates).toMatchObject({
      update_notification_preferences: false,
      flag_contact_spam: false,
      claim_lead: false
    });
    expect(failArgs.claimCaller).toBeUndefined();
  });

  it("gates edit_aiflow and undo_aiflow_edit on the caller's manage_aiflows role", async () => {
    // Chat access is only operate_messages (staff), and these two rewrite a
    // live automation: the change outlives the turn, since every future run
    // follows the new definition. /api/aiflows/[id] and every bridged MCP
    // flow handler already require manage_aiflows, so without this bar the
    // same capability was reachable at a strictly lower bar through chat.
    gateStates(true);

    vi.mocked(getBusinessRoleForEmail).mockResolvedValueOnce("staff" as never);
    await POST(jsonRequest({ businessId: BIZ, message: "change my lead alert wording" }));
    const staffArgs = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(staffArgs.actionToolGates).toMatchObject({
      edit_aiflow: false,
      undo_aiflow_edit: false,
      // Operating is untouched: running an ENABLED automation the owner
      // already approved is not reconfiguring it.
      list_aiflows: true,
      run_aiflow: true
    });

    vi.mocked(runInlineChatTurn).mockClear();
    vi.mocked(getBusinessRoleForEmail).mockResolvedValueOnce("manager" as never);
    await POST(jsonRequest({ businessId: BIZ, message: "change my lead alert wording" }));
    expect(vi.mocked(runInlineChatTurn).mock.calls[0][0].actionToolGates).toMatchObject({
      edit_aiflow: true,
      undo_aiflow_edit: true
    });

    vi.mocked(runInlineChatTurn).mockClear();
    vi.mocked(getBusinessRoleForEmail).mockResolvedValueOnce("owner" as never);
    await POST(jsonRequest({ businessId: BIZ, message: "change my lead alert wording" }));
    expect(vi.mocked(runInlineChatTurn).mock.calls[0][0].actionToolGates).toMatchObject({
      edit_aiflow: true,
      undo_aiflow_edit: true
    });

    // A role lookup failure fails CLOSED, never the turn.
    vi.mocked(runInlineChatTurn).mockClear();
    vi.mocked(getBusinessRoleForEmail).mockRejectedValueOnce(new Error("db down"));
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hello" }));
    expect(res.status).toBe(200);
    expect(vi.mocked(runInlineChatTurn).mock.calls[0][0].actionToolGates).toMatchObject({
      edit_aiflow: false,
      undo_aiflow_edit: false
    });
  });

  it("keeps the flow-edit tools off when the Settings toggle is off, whatever the role", async () => {
    // Both halves are required: the toggle is the owner's own choice about
    // whether this surface may edit at all, and the role bar is who may use
    // it. A manager must not re-open a tool the owner switched off.
    vi.mocked(getAgentToolStates).mockImplementation(
      async (_biz: string, _agent: string, keys: readonly string[]) =>
        Object.fromEntries(keys.map((k) => [k, k !== "edit_aiflow"]))
    );
    vi.mocked(getBusinessRoleForEmail).mockResolvedValueOnce("owner" as never);
    await POST(jsonRequest({ businessId: BIZ, message: "change my lead alert wording" }));
    expect(vi.mocked(runInlineChatTurn).mock.calls[0][0].actionToolGates).toMatchObject({
      edit_aiflow: false,
      undo_aiflow_edit: false
    });
  });

  it("returns creation drafts from the inline turn to the client", async () => {
    vi.mocked(runInlineChatTurn).mockResolvedValueOnce({
      ok: true,
      content: "Drafted!",
      drafts: [
        { kind: "agent", name: "Summarizer", instructions: "Summarize.", outputFormat: "markdown" }
      ]
    });
    const res = await POST(jsonRequest({ businessId: BIZ, message: "make an agent" }));
    const env = await readEnvelope(res);
    expect(env.data?.drafts).toEqual([
      { kind: "agent", name: "Summarizer", instructions: "Summarize.", outputFormat: "markdown" }
    ]);
  });

  it("falls back to the worker enqueue when the inline turn fails on a TEXT turn", async () => {
    vi.mocked(runInlineChatTurn).mockResolvedValueOnce({ ok: false, error: "model_failed" });
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const env = await readEnvelope(res);
    expect(env.data).toMatchObject({ mode: "worker", jobId: FAKE_JOB_ID });
    expect(insertChatJob).toHaveBeenCalledTimes(1);
    expect(vi.mocked(insertChatJob).mock.calls[0][0].turnLeaseToken).toBe(LEASE_TOKEN);
    expect(releaseDashboardChatTurn).not.toHaveBeenCalled();
  });

  it("refuses over cap WITHOUT an inline attempt or a worker job, storing the flat budget message", async () => {
    vi.mocked(getChatSpendSnapshotForBusiness).mockResolvedValueOnce({
      periodStart: "2026-07-01T00:00:00.000Z",
      spendMicros: 10_000_000,
      baseCapMicros: 10_000_000,
      creditMicros: 0,
      effectiveCapMicros: 10_000_000
    });
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const env = await readEnvelope(res);
    expect(env.data).toMatchObject({ mode: "inline" });
    expect(runInlineChatTurn).not.toHaveBeenCalled();
    expect(insertChatJob).not.toHaveBeenCalled();
    const assistantAppend = vi.mocked(appendMessage).mock.calls.find((c) => c[1] === "assistant");
    expect(assistantAppend?.[2]).toBe(AI_BUDGET_EXHAUSTED_MESSAGE);
  });

  it("over cap with the pause choice: refuses flat and fires the cap alert naming pause", async () => {
    vi.mocked(getOverCapBehavior).mockResolvedValue("pause");
    vi.mocked(getChatSpendSnapshotForBusiness).mockResolvedValueOnce({
      periodStart: "2026-07-01T00:00:00.000Z",
      spendMicros: 10_000_000,
      baseCapMicros: 10_000_000,
      creditMicros: 0,
      effectiveCapMicros: 10_000_000
    });
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const env = await readEnvelope(res);
    expect(env.data).toMatchObject({ mode: "inline" });
    expect(insertChatJob).not.toHaveBeenCalled();
    const assistantAppend = vi.mocked(appendMessage).mock.calls.find((c) => c[1] === "assistant");
    expect(assistantAppend?.[2]).toBe(AI_BUDGET_EXHAUSTED_MESSAGE);
    // The alert is scheduled through after(): run it to fire.
    await afterCallbacks[0]();
    expect(sendCapAlertOnce).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kind: "chat_spend",
        periodKey: "2026-07-01T00:00:00.000Z",
        payload: expect.objectContaining({ surface: "dashboard_chat", over_cap_behavior: "pause" })
      })
    );
  });

  it("over cap with the local choice: enqueues a worker job and fires the cap alert naming local", async () => {
    vi.mocked(getOverCapBehavior).mockResolvedValue("local");
    vi.mocked(getChatSpendSnapshotForBusiness).mockResolvedValueOnce({
      periodStart: "2026-07-01T00:00:00.000Z",
      spendMicros: 10_000_000,
      baseCapMicros: 10_000_000,
      creditMicros: 0,
      effectiveCapMicros: 10_000_000
    });
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const env = await readEnvelope(res);
    expect(env.data).toMatchObject({ mode: "worker", jobId: FAKE_JOB_ID });
    expect(runInlineChatTurn).not.toHaveBeenCalled();
    expect(insertChatJob).toHaveBeenCalledTimes(1);
    // The alert is scheduled through after(): run it to fire.
    await afterCallbacks[0]();
    expect(sendCapAlertOnce).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kind: "chat_spend",
        periodKey: "2026-07-01T00:00:00.000Z",
        payload: expect.objectContaining({ surface: "dashboard_chat", over_cap_behavior: "local" })
      })
    );
  });

  it("over cap: schedules the cap alert through after(), it does not fire fire-and-forget", async () => {
    vi.mocked(getOverCapBehavior).mockResolvedValue("pause");
    vi.mocked(getChatSpendSnapshotForBusiness).mockResolvedValueOnce({
      periodStart: "2026-07-01T00:00:00.000Z",
      spendMicros: 10_000_000,
      baseCapMicros: 10_000_000,
      creditMicros: 0,
      effectiveCapMicros: 10_000_000
    });
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const env = await readEnvelope(res);
    expect(env.data).toMatchObject({ mode: "inline" });
    // Nothing has fired yet: the alert is scheduled through after(), and
    // the response is already back. A floating void promise would have
    // started it before this assertion.
    expect(sendCapAlertOnce).not.toHaveBeenCalled();
    expect(afterCallbacks).toHaveLength(1);
    await afterCallbacks[0]();
    expect(sendCapAlertOnce).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kind: "chat_spend",
        periodKey: "2026-07-01T00:00:00.000Z",
        payload: expect.objectContaining({ surface: "dashboard_chat", over_cap_behavior: "pause" })
      })
    );
  });

  it("over-cap behavior read failure falls back to local, Brian's default", async () => {
    vi.mocked(getOverCapBehavior).mockRejectedValueOnce(new Error("db down"));
    vi.mocked(getChatSpendSnapshotForBusiness).mockResolvedValueOnce({
      periodStart: "2026-07-01T00:00:00.000Z",
      spendMicros: 10_000_000,
      baseCapMicros: 10_000_000,
      creditMicros: 0,
      effectiveCapMicros: 10_000_000
    });
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    const env = await readEnvelope(res);
    expect(env.data).toMatchObject({ mode: "worker", jobId: FAKE_JOB_ID });
    expect(insertChatJob).toHaveBeenCalledTimes(1);
    expect(runInlineChatTurn).not.toHaveBeenCalled();
    const assistantAppend = vi.mocked(appendMessage).mock.calls.find((c) => c[1] === "assistant");
    expect(assistantAppend).toBeUndefined();
    // The alert is scheduled through after(): run it to fire.
    await afterCallbacks[0]();
    expect(sendCapAlertOnce).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kind: "chat_spend",
        periodKey: "2026-07-01T00:00:00.000Z",
        payload: expect.objectContaining({ surface: "dashboard_chat", over_cap_behavior: "local" })
      })
    );
  });

  it("attachment turn over cap with the local choice: honest attachment refusal, no job", async () => {
    vi.mocked(getOverCapBehavior).mockResolvedValue("local");
    vi.mocked(getChatSpendSnapshotForBusiness).mockResolvedValueOnce({
      periodStart: "2026-07-01T00:00:00.000Z",
      spendMicros: 20_000_000,
      baseCapMicros: 10_000_000,
      creditMicros: 0,
      effectiveCapMicros: 10_000_000
    });
    const form = new FormData();
    form.set("businessId", BIZ);
    form.set("message", "summarize this");
    form.set("file", new File(["text"], "notes.txt", { type: "text/plain" }));
    const res = await POST(
      new Request("http://localhost/api/dashboard/chat", { method: "POST", body: form })
    );
    const env = await readEnvelope(res);
    expect(env.data).toMatchObject({ mode: "inline" });
    expect(runInlineChatTurn).not.toHaveBeenCalled();
    expect(insertChatJob).not.toHaveBeenCalled();
    const assistantAppend = vi.mocked(appendMessage).mock.calls.find((c) => c[1] === "assistant");
    expect(assistantAppend?.[2]).toBe(ATTACHMENT_NOT_CONFIGURED_MESSAGE);
  });

  it("multipart attachment turn: runs inline with the file and marks the stored user message", async () => {
    const form = new FormData();
    form.set("businessId", BIZ);
    form.set("message", "summarize this");
    form.set("file", new File(["a,b\n1,2"], "leads.csv", { type: "text/csv" }));
    const res = await POST(
      new Request("http://localhost/api/dashboard/chat", { method: "POST", body: form })
    );
    expect(res.status).toBe(200);
    const inlineArgs = vi.mocked(runInlineChatTurn).mock.calls[0][0];
    expect(inlineArgs.attachment).toMatchObject({ filename: "leads.csv", mimeType: "text/csv" });
    const userAppend = vi.mocked(appendMessage).mock.calls.find((c) => c[1] === "user");
    expect(userAppend?.[2]).toBe("[Attached: leads.csv] summarize this");
  });

  it("rejects unsupported attachment types before any model work", async () => {
    const form = new FormData();
    form.set("businessId", BIZ);
    form.set("message", "read this");
    form.set("file", new File(["x"], "virus.exe", { type: "application/x-msdownload" }));
    const res = await POST(
      new Request("http://localhost/api/dashboard/chat", { method: "POST", body: form })
    );
    expect(res.status).toBe(400);
    expect(runInlineChatTurn).not.toHaveBeenCalled();
    expect(appendMessage).not.toHaveBeenCalled();
  });

  it("attachment turn over cap: stores an honest refusal reply (mode=inline, no model call, no job)", async () => {
    vi.mocked(getChatSpendSnapshotForBusiness).mockResolvedValueOnce({
      periodStart: "2026-07-01T00:00:00.000Z",
      spendMicros: 20_000_000,
      baseCapMicros: 10_000_000,
      creditMicros: 0,
      effectiveCapMicros: 10_000_000
    });
    const form = new FormData();
    form.set("businessId", BIZ);
    form.set("message", "summarize this");
    form.set("file", new File(["text"], "notes.txt", { type: "text/plain" }));
    const res = await POST(
      new Request("http://localhost/api/dashboard/chat", { method: "POST", body: form })
    );
    const env = await readEnvelope(res);
    expect(env.data).toMatchObject({ mode: "inline" });
    expect(runInlineChatTurn).not.toHaveBeenCalled();
    expect(insertChatJob).not.toHaveBeenCalled();
    const assistantAppend = vi.mocked(appendMessage).mock.calls.find((c) => c[1] === "assistant");
    expect(assistantAppend?.[2]).toBe(AI_BUDGET_EXHAUSTED_MESSAGE);
  });

  it("attachment turn whose inline call fails: stores an honest failure reply instead of enqueueing", async () => {
    vi.mocked(runInlineChatTurn).mockResolvedValueOnce({ ok: false, error: "model_failed" });
    const form = new FormData();
    form.set("businessId", BIZ);
    form.set("message", "summarize this");
    form.set("file", new File(["text"], "notes.txt", { type: "text/plain" }));
    const res = await POST(
      new Request("http://localhost/api/dashboard/chat", { method: "POST", body: form })
    );
    const env = await readEnvelope(res);
    expect(env.data).toMatchObject({ mode: "inline" });
    expect(insertChatJob).not.toHaveBeenCalled();
    const assistantAppend = vi.mocked(appendMessage).mock.calls.find((c) => c[1] === "assistant");
    expect(assistantAppend?.[2]).toContain("couldn't read that attachment");
    expect(releaseDashboardChatTurn).toHaveBeenCalledWith({
      threadId: ACTIVE_THREAD_ID,
      token: LEASE_TOKEN
    });
  });

  it("fires memory capture (fire-and-forget) after a real inline reply", async () => {
    await POST(jsonRequest({ businessId: BIZ, message: "we are closed Sundays" }));
    // Give the void promise a tick to start.
    await new Promise((r) => setTimeout(r, 0));
    expect(scheduleCaptureOwnerRuleInline).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        ownerMessage: "we are closed Sundays",
        assistantReply: "Inline reply"
      })
    );
  });

  it("does NOT fire memory capture for a refusal reply", async () => {
    vi.mocked(getChatSpendSnapshotForBusiness).mockResolvedValueOnce({
      periodStart: "2026-07-01T00:00:00.000Z",
      spendMicros: 20_000_000,
      baseCapMicros: 10_000_000,
      creditMicros: 0,
      effectiveCapMicros: 10_000_000
    });
    const form = new FormData();
    form.set("businessId", BIZ);
    form.set("message", "read this");
    form.set("file", new File(["text"], "notes.txt", { type: "text/plain" }));
    await POST(new Request("http://localhost/api/dashboard/chat", { method: "POST", body: form }));
    await new Promise((r) => setTimeout(r, 0));
    expect(scheduleCaptureOwnerRuleInline).not.toHaveBeenCalled();
  });

  it("stores the budget reply in the response when the turn runs out of time inside the sync window", async () => {
    vi.mocked(runInlineChatTurn).mockResolvedValueOnce({
      ok: false,
      error: "model_failed",
      detail: "budget_exhausted"
    });
    const res = await POST(jsonRequest({ businessId: BIZ, message: "change the lead alert" }));
    const env = await readEnvelope(res);
    expect(env.data).toMatchObject({ mode: "inline" });
    expect(insertChatJob).not.toHaveBeenCalled();
    const assistantAppend = vi.mocked(appendMessage).mock.calls.find((c) => c[1] === "assistant");
    expect(assistantAppend?.[2]).toBe(BUDGET_REPLY);
    expect(scheduleCaptureOwnerRuleInline).not.toHaveBeenCalled();
  });

  function deferTurn() {
    let resolveTurn: (value: InlineTurnResult) => void = () => undefined;
    let rejectTurn: (err: Error) => void = () => undefined;
    vi.mocked(runInlineChatTurn).mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          resolveTurn = resolve;
          rejectTurn = reject;
        })
    );
    vi.mocked(raceInlineTurn).mockResolvedValueOnce({ status: "background" });
    return {
      resolveTurn: (value: Parameters<typeof resolveTurn>[0]) => resolveTurn(value),
      rejectTurn: (err: Error) => rejectTurn(err)
    };
  }

  it("returns a background job while the inline turn is still running, then persists the reply in after()", async () => {
    const pending = deferTurn();
    const res = await POST(jsonRequest({ businessId: BIZ, message: "change the lead alert" }));
    expect(res.status).toBe(200);
    const env = await readEnvelope(res);
    expect(env.data).toMatchObject({
      mode: "background",
      jobId: FAKE_JOB_ID,
      userMessageId: FAKE_USER_MSG.id
    });
    expect(env.data?.assistantMessageId).toBeUndefined();
    expect(insertChatJob).toHaveBeenCalledWith(
      expect.objectContaining({
        holdForPlatform: true,
        userMessageId: FAKE_USER_MSG.id,
        turnLeaseToken: LEASE_TOKEN
      })
    );
    expect(logger.info).toHaveBeenCalledWith(
      "dashboard chat: inline turn still running, finishing after the response",
      expect.objectContaining({ jobId: FAKE_JOB_ID, turnLeaseHandoff: true })
    );
    expect(vi.mocked(appendMessage).mock.calls.filter((c) => c[1] === "assistant")).toHaveLength(0);
    expect(afterCallbacks).toHaveLength(1);
    // The response is already back to the browser. The lease stays held
    // until the detached runner finishes the turn.
    expect(releaseDashboardChatTurn).not.toHaveBeenCalled();

    const drafts = [
      { kind: "aiflow" as const, definition: { version: 1 }, warnings: ["check the trigger"] }
    ] as unknown as InlineChatDraft[];
    pending.resolveTurn({ ok: true, content: "I updated the alert.", drafts });
    await afterCallbacks[0]();

    const assistantAppend = vi.mocked(appendMessage).mock.calls.find((c) => c[1] === "assistant");
    expect(assistantAppend?.[2]).toBe("I updated the alert.");
    expect(completeChatJob).toHaveBeenCalledWith(FAKE_JOB_ID, {
      assistantMessageId: 100,
      drafts
    });
    expect(releaseHeldChatJob).not.toHaveBeenCalled();
    expect(captureOwnerRuleInline).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        ownerMessage: "change the lead alert",
        assistantReply: "I updated the alert."
      })
    );
    expect(scheduleCaptureOwnerRuleInline).not.toHaveBeenCalled();
    // The HTTP handler returned without releasing. The detached runner
    // releases the same token only after the assistant row is stored.
    expect(releaseDashboardChatTurn).toHaveBeenCalledTimes(1);
    expect(releaseDashboardChatTurn).toHaveBeenCalledWith({
      threadId: ACTIVE_THREAD_ID,
      token: LEASE_TOKEN
    });
    expect(releaseTurnLeaseSpy).toHaveBeenCalledTimes(1);
    const releaseArg = releaseTurnLeaseSpy.mock.calls[0][0];
    expect(releaseArg).toEqual(expect.any(Function));
    const assistantIndex = vi
      .mocked(appendMessage)
      .mock.calls.findIndex((c) => c[1] === "assistant");
    expect(vi.mocked(appendMessage).mock.invocationCallOrder[assistantIndex]).toBeLessThan(
      vi.mocked(releaseDashboardChatTurn).mock.invocationCallOrder[0]
    );
  });

  it("stores the budget reply on a detached turn instead of handing it to the worker", async () => {
    const pending = deferTurn();
    await POST(jsonRequest({ businessId: BIZ, message: "change the lead alert" }));
    pending.resolveTurn({ ok: false, error: "model_failed", detail: "budget_exhausted" });
    await afterCallbacks[0]();
    const assistantAppend = vi.mocked(appendMessage).mock.calls.find((c) => c[1] === "assistant");
    expect(assistantAppend?.[2]).toBe(BUDGET_REPLY);
    expect(completeChatJob).toHaveBeenCalledWith(FAKE_JOB_ID, {
      assistantMessageId: 100,
      drafts: null
    });
    expect(releaseHeldChatJob).not.toHaveBeenCalled();
    expect(captureOwnerRuleInline).not.toHaveBeenCalled();
    expect(releaseDashboardChatTurn).toHaveBeenCalledWith({
      threadId: ACTIVE_THREAD_ID,
      token: LEASE_TOKEN
    });
    const assistantIndex = vi
      .mocked(appendMessage)
      .mock.calls.findIndex((c) => c[1] === "assistant");
    expect(vi.mocked(appendMessage).mock.invocationCallOrder[assistantIndex]).toBeLessThan(
      vi.mocked(releaseDashboardChatTurn).mock.invocationCallOrder[0]
    );
  });

  it("releases a detached text failure onto the same job so the worker can finish it", async () => {
    const pending = deferTurn();
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    pending.resolveTurn({ ok: false, error: "model_failed", detail: "gemini_http_500" });
    await afterCallbacks[0]();
    expect(releaseHeldChatJob).toHaveBeenCalledWith(FAKE_JOB_ID);
    expect(completeChatJob).not.toHaveBeenCalled();
    expect(vi.mocked(appendMessage).mock.calls.filter((c) => c[1] === "assistant")).toHaveLength(0);
    expect(insertChatJob).toHaveBeenCalledTimes(1);
    // The worker keeps the thread lease. Releasing here would let a second
    // send overlap the job this handoff just queued.
    expect(releaseTurnLeaseSpy).not.toHaveBeenCalled();
    expect(releaseDashboardChatTurn).not.toHaveBeenCalled();
  });

  it("fails the held job when stamping it done throws, and still finishes post-turn work", async () => {
    vi.mocked(completeChatJob).mockRejectedValueOnce(new Error("db down"));
    const pending = deferTurn();
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    pending.resolveTurn({ ok: true, content: "Done.", drafts: [] });
    await afterCallbacks[0]();
    const assistantAppend = vi.mocked(appendMessage).mock.calls.find((c) => c[1] === "assistant");
    expect(assistantAppend?.[2]).toBe("Done.");
    expect(logger.warn).toHaveBeenCalledWith(
      "dashboard chat: could not stamp the held job done",
      { jobId: FAKE_JOB_ID, error: "db down" }
    );
    expect(failHeldChatJob).toHaveBeenCalledWith(
      FAKE_JOB_ID,
      "inline_background_failed",
      "db down"
    );
    expect(logger.error).not.toHaveBeenCalledWith(
      "dashboard chat: detached inline turn failed",
      expect.anything()
    );
    expect(captureOwnerRuleInline).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        ownerMessage: "hi",
        assistantReply: "Done."
      })
    );
    expect(releaseDashboardChatTurn).toHaveBeenCalledWith({
      threadId: ACTIVE_THREAD_ID,
      token: LEASE_TOKEN
    });
    expect(vi.mocked(failHeldChatJob).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(releaseDashboardChatTurn).mock.invocationCallOrder[0]
    );
  });

  it("marks the held job failed when the detached turn throws", async () => {
    const pending = deferTurn();
    await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    pending.rejectTurn(new Error("boom"));
    await afterCallbacks[0]();
    expect(failHeldChatJob).toHaveBeenCalledWith(
      FAKE_JOB_ID,
      "inline_background_failed",
      "boom"
    );
    expect(completeChatJob).not.toHaveBeenCalled();
    expect(releaseDashboardChatTurn).toHaveBeenCalledWith({
      threadId: ACTIVE_THREAD_ID,
      token: LEASE_TOKEN
    });
    expect(vi.mocked(failHeldChatJob).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(releaseDashboardChatTurn).mock.invocationCallOrder[0]
    );
  });

  it("stores the attachment failure on a detached turn", async () => {
    const pending = deferTurn();
    const form = new FormData();
    form.set("businessId", BIZ);
    form.set("message", "summarize this");
    form.set("file", new File(["text"], "notes.txt", { type: "text/plain" }));
    const res = await POST(
      new Request("http://localhost/api/dashboard/chat", { method: "POST", body: form })
    );
    expect((await readEnvelope(res)).data).toMatchObject({ mode: "background" });
    pending.resolveTurn({ ok: false, error: "model_failed", detail: "gemini_http_500" });
    await afterCallbacks[0]();
    const assistantAppend = vi.mocked(appendMessage).mock.calls.find((c) => c[1] === "assistant");
    expect(assistantAppend?.[2]).toContain("couldn't read that attachment");
    expect(releaseHeldChatJob).not.toHaveBeenCalled();
    expect(completeChatJob).toHaveBeenCalled();
    expect(releaseDashboardChatTurn).toHaveBeenCalledWith({
      threadId: ACTIVE_THREAD_ID,
      token: LEASE_TOKEN
    });
  });

  it("rejects a second send with JSON while a background turn still holds the lease", async () => {
    let held = false;
    vi.mocked(claimDashboardChatTurn).mockImplementation(async (threadId: string) => {
      if (held) return null;
      held = true;
      return { threadId, token: LEASE_TOKEN };
    });
    vi.mocked(releaseDashboardChatTurn).mockImplementation(async () => {
      held = false;
      return true;
    });
    const pending = deferTurn();
    const first = await POST(jsonRequest({ businessId: BIZ, message: "change the promo" }));
    expect((await readEnvelope(first)).data).toMatchObject({ mode: "background" });
    expect(releaseDashboardChatTurn).not.toHaveBeenCalled();

    const second = await POST(jsonRequest({ businessId: BIZ, message: "change the promo" }));
    expect(second.status).toBe(409);
    expect(second.headers.get("content-type") ?? "").toMatch(/application\/json/);
    expect((await readEnvelope(second)).error).toEqual({
      code: "CONFLICT",
      message: DASHBOARD_CHAT_TURN_BUSY_MESSAGE
    });
    expect(vi.mocked(appendMessage).mock.calls.filter((c) => c[1] === "user")).toHaveLength(1);
    expect(runInlineChatTurn).toHaveBeenCalledTimes(1);
    expect(insertChatJob).toHaveBeenCalledTimes(1);

    pending.resolveTurn({ ok: true, content: "The promo is live.", drafts: [] });
    await afterCallbacks[0]();
    expect(releaseDashboardChatTurn).toHaveBeenCalledWith({
      threadId: ACTIVE_THREAD_ID,
      token: LEASE_TOKEN
    });

    vi.mocked(runInlineChatTurn).mockResolvedValue({
      ok: true,
      content: "noted",
      drafts: []
    });
    const third = await POST(jsonRequest({ businessId: BIZ, message: "what changed" }));
    expect(third.status).toBe(200);
    expect((await readEnvelope(third)).data).toMatchObject({ mode: "inline" });
  });
});

describe("POST /api/dashboard/chat, inline-fallback telemetry (dashboard_chat_inline_fallback)", () => {
  // The event is emitted once per real worker hand-off, at the enqueue
  // point (or the held-job release for detached turns), never when the
  // worker reply lands. Over-cap routing stays silent by design.
  afterEach(() => {
    delete process.env.GOOGLE_API_KEY;
  });

  const fallbackEvents = () =>
    vi.mocked(supabaseFlagsStub.rpc).mock.calls.filter(
      (call) =>
        call[0] === "telemetry_record" &&
        call[1]?.p_event_type === "dashboard_chat_inline_fallback"
    );

  it("logs no_api_key when the turn routes to the worker for a missing platform key", async () => {
    delete process.env.GOOGLE_API_KEY;
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect((await readEnvelope(res)).data).toMatchObject({ mode: "worker", jobId: FAKE_JOB_ID });
    await new Promise((r) => setTimeout(r, 0));
    const events = fallbackEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.[1].p_payload).toMatchObject({
      business_id: BIZ,
      reason: "no_api_key"
    });
  });

  it("logs nothing when queueing the job throws: no hand-off happened, so no event", async () => {
    delete process.env.GOOGLE_API_KEY;
    vi.mocked(insertChatJob).mockRejectedValueOnce(new Error("queue down"));
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect((await readEnvelope(res)).ok).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(fallbackEvents()).toHaveLength(0);
  });

  it("logs inline_failed when a sync inline turn fails and falls through to the worker", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    vi.mocked(runInlineChatTurn).mockResolvedValueOnce({
      ok: false,
      error: "model_failed",
      detail: "gemini_http_500"
    } as never);
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect((await readEnvelope(res)).data).toMatchObject({ mode: "worker", jobId: FAKE_JOB_ID });
    await new Promise((r) => setTimeout(r, 0));
    const events = fallbackEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.[1].p_payload).toMatchObject({
      business_id: BIZ,
      reason: "inline_failed",
      detail: "gemini_http_500"
    });
  });

  it("stays silent when the turn routes to the worker over the cap", async () => {
    // Local choice: the turn routes to the worker (the default mock is
    // "pause", which refuses at the route instead and never hands off).
    vi.mocked(getOverCapBehavior).mockResolvedValue("local");
    process.env.GOOGLE_API_KEY = "test-key";
    vi.mocked(getChatSpendSnapshotForBusiness).mockResolvedValueOnce({
      periodStart: "2026-07-01T00:00:00.000Z",
      spendMicros: 10_000_000,
      baseCapMicros: 10_000_000,
      creditMicros: 0,
      effectiveCapMicros: 10_000_000
    });
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect((await readEnvelope(res)).data).toMatchObject({ mode: "worker" });
    expect(runInlineChatTurn).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 0));
    expect(fallbackEvents()).toHaveLength(0);
  });

  it("does not log when an attachment turn refuses instead of handing off (no job, no event)", async () => {
    delete process.env.GOOGLE_API_KEY;
    const form = new FormData();
    form.set("businessId", BIZ);
    form.set("message", "summarize this");
    form.set("file", new File(["text"], "notes.txt", { type: "text/plain" }));
    const res = await POST(
      new Request("http://localhost/api/dashboard/chat", { method: "POST", body: form })
    );
    expect((await readEnvelope(res)).data).toMatchObject({ mode: "inline" });
    expect(insertChatJob).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 0));
    expect(fallbackEvents()).toHaveLength(0);
  });

  it("logs inline_failed when a detached inline turn fails and releases the held job to the worker", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    let resolveTurn: (value: InlineTurnResult) => void = () => undefined;
    vi.mocked(runInlineChatTurn).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveTurn = resolve;
        })
    );
    vi.mocked(raceInlineTurn).mockResolvedValueOnce({ status: "background" });
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect((await readEnvelope(res)).data).toMatchObject({
      mode: "background",
      jobId: FAKE_JOB_ID
    });
    // No event yet: the turn is still running inline, nothing handed off.
    await new Promise((r) => setTimeout(r, 0));
    expect(fallbackEvents()).toHaveLength(0);
    resolveTurn({ ok: false, error: "model_failed", detail: "gemini_http_500" });
    await afterCallbacks[0]();
    expect(releaseHeldChatJob).toHaveBeenCalledWith(FAKE_JOB_ID);
    await new Promise((r) => setTimeout(r, 0));
    const events = fallbackEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.[1].p_payload).toMatchObject({
      business_id: BIZ,
      reason: "inline_failed",
      detail: "gemini_http_500"
    });
  });

  it("logs nothing when the inline turn succeeds (no hand-off at all)", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    vi.mocked(runInlineChatTurn).mockResolvedValue({
      ok: true,
      content: "Inline reply",
      drafts: []
    });
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect((await readEnvelope(res)).data).toMatchObject({ mode: "inline" });
    await new Promise((r) => setTimeout(r, 0));
    expect(fallbackEvents()).toHaveLength(0);
  });
});

describe("POST /api/dashboard/chat, one in-flight turn per thread", () => {
  it("keeps the lease longer than maxDuration so a live inline turn is not overtaken", () => {
    // Background completion is about 240s, inside maxDuration. The lease
    // has to outlive whichever budget the turn is actually running under.
    expect(DASHBOARD_CHAT_TURN_LEASE_SECONDS).toBeGreaterThan(maxDuration);
    expect(DASHBOARD_CHAT_TURN_BUSY_MESSAGE).not.toContain("\u2014");
  });

  it("rejects a second send with JSON and does not start another turn or store the message", async () => {
    vi.mocked(claimDashboardChatTurn).mockResolvedValueOnce(null);
    const res = await POST(jsonRequest({ businessId: BIZ, message: "try again" }));
    expect(res.status).toBe(409);
    expect(res.headers.get("content-type") ?? "").toMatch(/application\/json/);
    const env = await readEnvelope(res);
    expect(env.ok).toBe(false);
    expect(env.error).toEqual({
      code: "CONFLICT",
      message: DASHBOARD_CHAT_TURN_BUSY_MESSAGE
    });
    expect(appendMessage).not.toHaveBeenCalled();
    expect(listMessages).not.toHaveBeenCalled();
    expect(runInlineChatTurn).not.toHaveBeenCalled();
    expect(insertChatJob).not.toHaveBeenCalled();
    expect(releaseDashboardChatTurn).not.toHaveBeenCalled();
  });

  it("returns JSON when the lease claim itself fails, and does not start a turn", async () => {
    vi.mocked(claimDashboardChatTurn).mockRejectedValueOnce(new Error("db down"));
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type") ?? "").toMatch(/application\/json/);
    const env = await readEnvelope(res);
    expect(env.ok).toBe(false);
    expect(appendMessage).not.toHaveBeenCalled();
    expect(releaseDashboardChatTurn).not.toHaveBeenCalled();
  });

  it("keeps the lease when the response read fails after the job is queued", async () => {
    delete process.env.GOOGLE_API_KEY;
    vi.mocked(listMessages)
      .mockResolvedValueOnce([] as never)
      .mockRejectedValueOnce(new Error("read failed"));
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type") ?? "").toMatch(/application\/json/);
    expect(insertChatJob).toHaveBeenCalledTimes(1);
    expect(releaseDashboardChatTurn).not.toHaveBeenCalled();
  });

  it("holds the worker lease so a second send cannot start another turn", async () => {
    delete process.env.GOOGLE_API_KEY;
    let held = false;
    vi.mocked(claimDashboardChatTurn).mockImplementation(async (threadId: string) => {
      if (held) return null;
      held = true;
      return { threadId, token: LEASE_TOKEN };
    });

    const first = await POST(jsonRequest({ businessId: BIZ, message: "first" }));
    expect(first.status).toBe(200);
    const firstEnv = await readEnvelope(first);
    expect(firstEnv.data).toMatchObject({ mode: "worker" });
    expect(releaseDashboardChatTurn).not.toHaveBeenCalled();
    expect(appendMessage).toHaveBeenCalledTimes(1);

    const second = await POST(jsonRequest({ businessId: BIZ, message: "second" }));
    expect(second.status).toBe(409);
    const secondEnv = await readEnvelope(second);
    expect(secondEnv.error?.message).toBe(DASHBOARD_CHAT_TURN_BUSY_MESSAGE);
    expect(appendMessage).toHaveBeenCalledTimes(1);
    expect(insertChatJob).toHaveBeenCalledTimes(1);
  });

  it("answers a later inline turn only after the earlier one stored its reply and released", async () => {
    process.env.GOOGLE_API_KEY = "test-key";
    let held = false;
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    vi.mocked(claimDashboardChatTurn).mockImplementation(async (threadId: string) => {
      if (held) return null;
      held = true;
      return { threadId, token: LEASE_TOKEN };
    });
    vi.mocked(releaseDashboardChatTurn).mockImplementation(async () => {
      held = false;
      return true;
    });
    vi.mocked(appendMessage).mockImplementation(async (_threadId: string, role: string, content: string) => {
      return { id: role === "user" ? 99 : 100, role, content, created_at: "now" } as never;
    });
    vi.mocked(runInlineChatTurn).mockImplementation(async () => {
      await gate;
      return { ok: true, content: "first reply", drafts: [] };
    });

    const pending = POST(jsonRequest({ businessId: BIZ, message: "first" }));
    try {
      await vi.waitFor(
        () => {
          expect(runInlineChatTurn).toHaveBeenCalledTimes(1);
        },
        { timeout: 5000 }
      );
      const second = await POST(jsonRequest({ businessId: BIZ, message: "second" }));
      expect(second.status).toBe(409);
      expect(second.headers.get("content-type") ?? "").toMatch(/application\/json/);
      expect((await readEnvelope(second)).error?.message).toBe(DASHBOARD_CHAT_TURN_BUSY_MESSAGE);
      // The overlapping send did not store a message or start a model call.
      expect(vi.mocked(appendMessage).mock.calls.filter((c) => c[1] === "user")).toHaveLength(1);
      expect(runInlineChatTurn).toHaveBeenCalledTimes(1);
      expect(releaseDashboardChatTurn).not.toHaveBeenCalled();

      releaseGate();
      const first = await pending;
      expect(first.status).toBe(200);
      expect((await readEnvelope(first)).data).toMatchObject({
        mode: "inline",
        assistantMessageId: 100
      });
      const assistantIndex = vi
        .mocked(appendMessage)
        .mock.calls.findIndex((c) => c[1] === "assistant");
      const assistantOrder = vi.mocked(appendMessage).mock.invocationCallOrder[assistantIndex];
      const releaseOrder = vi.mocked(releaseDashboardChatTurn).mock.invocationCallOrder[0];
      expect(assistantOrder).toBeLessThan(releaseOrder);

      // Let the first turn's fire-and-forget summary read finish so the
      // next history read is the later turn, not that summary.
      await new Promise((r) => setTimeout(r, 0));
      const historyBeforeLaterTurn = vi.mocked(listMessages).mock.calls.length;
      const third = await POST(jsonRequest({ businessId: BIZ, message: "third" }));
      expect(third.status).toBe(200);
      expect(vi.mocked(listMessages).mock.calls.length).toBeGreaterThan(historyBeforeLaterTurn);
      const laterHistory = vi
        .mocked(listMessages)
        .mock.invocationCallOrder.slice(historyBeforeLaterTurn);
      expect(laterHistory[0]).toBeGreaterThan(releaseOrder);
    } finally {
      releaseGate();
      await pending.catch(() => undefined);
      delete process.env.GOOGLE_API_KEY;
    }
  });
});

describe("POST /api/dashboard/chat, inline lease release failure", () => {
  beforeEach(() => {
    process.env.GOOGLE_API_KEY = "test-key";
    vi.mocked(runInlineChatTurn).mockResolvedValue({
      ok: true,
      content: "Inline reply",
      drafts: []
    });
    vi.mocked(appendMessage).mockImplementation(
      async (_threadId: string, role: string, content: string) =>
        ({ id: role === "user" ? 99 : 100, role, content, created_at: "now" }) as never
    );
  });

  afterEach(() => {
    delete process.env.GOOGLE_API_KEY;
  });

  it("still returns the inline reply when releasing the lease fails", async () => {
    vi.mocked(releaseDashboardChatTurn).mockRejectedValueOnce(new Error("db down"));
    const res = await POST(jsonRequest({ businessId: BIZ, message: "hi" }));
    expect(res.status).toBe(200);
    const env = await readEnvelope(res);
    expect(env.data).toMatchObject({ mode: "inline", assistantMessageId: 100 });
  });
});

describe("renderTailTranscript, bounds CPU-only prefill cost", () => {
  it("labels roles as Owner/Coworker/System and preserves chronological order", () => {
    const out = renderTailTranscript([
      { role: "user", content: "first" },
      { role: "assistant", content: "second" },
      { role: "system", content: "third" }
    ]);
    expect(out).toBe("[Owner]: first\n\n[Coworker]: second\n\n[System]: third");
  });

  it("truncates a single over-long message to the per-message cap", () => {
    const long = "x".repeat(5000);
    const out = renderTailTranscript([{ role: "assistant", content: long }]);
    expect(out).toContain("… (truncated)");
    // 700-char body + label + ellipsis marker, far below the raw 5000.
    expect(out.length).toBeLessThan(800);
  });

  it("drops oldest messages to respect the total transcript budget, keeping newest", () => {
    // 10 messages of ~700 chars each (post-cap) would be ~7k chars; the
    // 3500-char budget can only fit a few, and the newest must survive.
    const tail = Array.from({ length: 10 }, (_, i) => ({
      role: "assistant" as const,
      content: `msg${i}-${"y".repeat(700)}`
    }));
    const out = renderTailTranscript(tail);
    expect(out.length).toBeLessThanOrEqual(3500 + 720); // budget + one final line slack
    expect(out).toContain("msg9-"); // newest always kept
    expect(out).not.toContain("msg0-"); // oldest dropped
  });

  it("always includes the newest message even if it alone exceeds the budget", () => {
    const huge = "z".repeat(10000);
    const out = renderTailTranscript([{ role: "user", content: huge }]);
    expect(out).toContain("[Owner]:");
    expect(out).toContain("… (truncated)");
  });

  it("returns empty string for an empty tail", () => {
    expect(renderTailTranscript([])).toBe("");
  });

  it("tolerates a missing content field", () => {
    const out = renderTailTranscript([
      { role: "user", content: undefined as unknown as string }
    ]);
    expect(out).toBe("[Owner]: ");
  });

  it("accepts a larger total budget for the worker full-thread variant", () => {
    // Same 10 x ~700-char tail as the budget test above: the default 3500
    // drops the oldest, the worker 12k budget keeps the whole thread.
    const tail = Array.from({ length: 10 }, (_, i) => ({
      role: "assistant" as const,
      content: `msg${i}-${"y".repeat(700)}`
    }));
    expect(renderTailTranscript(tail)).not.toContain("msg0-");
    const full = renderTailTranscript(tail, 12_000);
    expect(full).toContain("msg0-");
    expect(full).toContain("msg9-");
  });
});
