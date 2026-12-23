/**
 * Owner chat endpoint for /dashboard/chat, central-Gemini PRIMARY, VPS
 * chat-worker FALLBACK.
 *
 * POST   Resolve the turn's route (src/lib/dashboard-chat/routing.ts):
 *          - INLINE (primary): call central Gemini directly (function
 *            calling: create_aiflow / create_agent draft tools; native PDF
 *            attachment understanding), persist BOTH turns, and return the
 *            assistant reply in the response body. No VPS dependency.
 *          - WORKER (fallback): budget-exhausted turns (the worker owns the
 *            local-model degrade), a missing platform API key, or an inline
 *            failure: ENQUEUE a job exactly as before (PR #79 pipeline):
 *            the per-tenant VPS chat-worker (vps/chat-worker/) writes the
 *            assistant message back to dashboard_chat_messages and the
 *            browser sees it via Supabase Realtime / job polling.
 *          - REFUSE: attachment turns that can't run inline (attachments
 *            need the cloud model) get an honest stored reply.
 * GET    Hydrate the active thread + flag state for the client.
 * DELETE End the active thread so the next POST starts fresh.
 *
 * Auth: getAuthUser + requireBusinessRole(businessId, "operate_messages"). Kill switch (is_paused)
 * soft-blocks POST with a 409 so the UI can show a Resume CTA; Safe Mode
 * is deliberately NOT gated (the whole point is the owner stays online
 * while customer channels forward to their cell).
 *
 * Why we offload to a VPS worker instead of streaming on Vercel:
 * Vercel's Hobby plan caps a single function at maxDuration=300s and
 * Pro at 800s. Our local Rowboat sometimes takes 60-120s on the first
 * cold-tenant turn (vault load + Ollama page-in) and another 5-30s for
 * subsequent turns. ANY disconnect inside that window (Cloudflare
 * Tunnel hiccup, browser tab backgrounded, function eviction) meant
 * the assistant reply was generated on the VPS but never persisted,
 * because the route only wrote the message after the stream closed
 * cleanly. Three post-mortems (#76, #77, #78) couldn't close the
 * dropping-messages bug without a different architecture.
 *
 * Reliability contract (proven on srv1632631.hstgr.cloud before this
 * PR shipped, see PR #79):
 *   1. POST writes the user message + queues a job, both in <2s. The
 *      Vercel function returns immediately and is gone.
 *   2. The chat-worker (one per VPS) claims the job atomically via
 *      claim_chat_job() (FOR UPDATE SKIP LOCKED).
 *   3. Worker calls Rowboat in NON-streaming mode and waits for the
 *      full reply (4-30s typical, with up to 4 min of tolerance).
 *   4. Worker INSERTs the assistant message THEN marks the job done.
 *      A crash between those two writes leaves the job 'processing'
 *      with a stale claimed_at; reclaim_stale_chat_jobs() flips it
 *      back to 'queued' on the next sweep, so a restarted worker
 *      re-picks it up. The assistant message is never lost.
 *   5. Browser subscribes to dashboard_chat_messages Realtime keyed
 *      to thread_id and renders the reply the moment it lands.
 *
 * One in-flight assistant turn per thread. POST claims
 * dashboard_chat_turn_leases before it reads history or runs the model.
 * A second send while that lease is held is a JSON 409 and is not stored,
 * so it cannot start another turn. Inline work releases the lease after
 * the assistant reply is stored. A worker job (or any background runner
 * that sets the handoff flag) keeps the lease until the work ends: the
 * job-finish trigger releases it when the job reaches done or error, and
 * claim_chat_job extends it on every claim. If the holder crashes, the
 * lease expires on its own and the thread accepts a new turn.
 *
 * Wire shape (POST response body, single JSON envelope):
 *   {
 *     "ok": true,
 *     "data": {
 *       "threadId": "uuid",
 *       "activeThreadId": "uuid",
 *       "jobId": "uuid",
 *       "userMessageId": 123,
 *       "messages": [{ id, role, content, createdAt }, ...]
 *     }
 *   }
 *
 * The client uses `messages` to render the user's typed message
 * immediately (echo) and `jobId` as a polling-fallback key when
 * Realtime can't deliver the assistant message INSERT.
 */

import { bookingLinkPromptLine } from "@/lib/booking-page/prompt-line";
import { after } from "next/server";
import { z } from "zod";
import { getAuthUser, requireBusinessRole, type AuthUser } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { notificationsWebhookBearer } from "@/lib/notifications/webhook-bearer";
import { rateLimit } from "@/lib/rate-limit";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { loadRecentLeadFactsBlock } from "@/lib/owner-alerts/lead-facts";
import {
  guardOwnerAlertReply,
  prepareOwnerAlertTurn
} from "../../../../../supabase/functions/_shared/owner_alert_preferences";
import {
  appendMessage,
  deactivateActiveThread,
  getActiveThread,
  getOrCreateActiveThread,
  getThreadById,
  listMessages,
  reactivateThread,
  serializeChatMessages,
  touchChatActivity,
  type DashboardChatThreadRow
} from "@/lib/db/dashboard-chat";
import {
  completeChatJob,
  failHeldChatJob,
  getInFlightChatJobForThread,
  insertChatJob,
  releaseHeldChatJob,
  type DashboardChatJobInputMessage
} from "@/lib/db/dashboard-chat-jobs";
import {
  claimDashboardChatTurn,
  DASHBOARD_CHAT_TURN_BUSY_MESSAGE,
  DASHBOARD_CHAT_TURN_LEASE_SECONDS,
  releaseDashboardChatTurn,
  type DashboardChatTurnLease
} from "@/lib/db/dashboard-chat-turn-lease";
// NOTE: summarizer triggers used to live here. They moved to the
// VPS chat-worker post-PR-#79 (which calls
// /api/internal/dashboard-chat/maybe-summarize after persisting the
// assistant message) so the summary build sees BOTH the user turn
// AND the assistant turn. Firing from the route would summarize a
// thread whose latest assistant turn hadn't been written yet,
// Bugbot Medium-severity finding on PR #79.
import { listCustomerMemories } from "@/lib/customer-memory/db";
import {
  buildDashboardCustomerPreamble,
  DASHBOARD_PREAMBLE_MAX_CUSTOMERS
} from "@/lib/customer-memory/dashboard-preamble";
import { getAgentToolStates } from "@/lib/db/agent-tool-settings";
import { getPublicWhatsAppConnection } from "@/lib/db/whatsapp-connections";
import { getChatSpendSnapshotForBusiness } from "@/lib/db/chat-usage";
import { getOverCapBehavior } from "@/lib/db/businesses";
import { sendCapAlertOnce } from "../../../../../supabase/functions/_shared/cap_alerts";
import type { PlanTier } from "@/lib/plans/tier";
import { resolveChatTurnRoute } from "@/lib/dashboard-chat/routing";
import type { OverCapBehavior } from "@/lib/dashboard-chat/local-gate";
import {
  runInlineChatTurn,
  type InlineChatDraft,
  type InlineTurnAttachment,
  type InlineTurnResult
} from "@/lib/dashboard-chat/inline-turn";
import {
  DASHBOARD_CHAT_INLINE_SYNC_MS,
  DASHBOARD_CHAT_TURN_BUDGET_MS,
  raceInlineTurn,
  releaseBackgroundTurnLease,
  settlementForInlineResult,
  type InlineSettlement
} from "@/lib/dashboard-chat/inline-background";
import {
  EMAIL_SEND_OPEN as EMAIL_BLOCK_OPEN,
  EMAIL_SEND_CLOSE as EMAIL_BLOCK_CLOSE,
  fulfillOwnerEmailBlocks
} from "@/lib/dashboard-chat/email-blocks";
import { captureOwnerRuleInline } from "@/lib/dashboard-chat/memory-capture";
import { scheduleCaptureOwnerRuleInline } from "@/lib/dashboard-chat/schedule-memory-capture";
import {
  buildMcpBridgeExtraTools,
  mcpBridgeDeclaresMarketingManageTools,
  mcpBridgeDeclaresMarketingTools,
  mcpBridgeDeclaresMeetingTools,
  mcpBridgeToolsPreamble
} from "@/lib/dashboard-chat/mcp-bridge";
import { DASHBOARD_CHAT_RATE } from "@/lib/dashboard-chat/rate";
import {
  assembleDashboardChatSystemInstruction,
  dashboardChatDynamicBlocks,
  dashboardChatStaticBlocks,
  type DashboardChatSystemParts
} from "@/lib/dashboard-chat/system-prompt";
import { assertCanOperateMessages } from "@/lib/extension/access";
import {
  browserPageMarker,
  formatPageContextBlock,
  isHttpPageUrl,
  pageContextSchema
} from "@/lib/extension/page-context";
import {
  buildBusinessContextBlock,
  buildIntegrationsStatusLine
} from "@/lib/dashboard-chat/context-blocks";
import { getTelnyxVoiceRouteForBusiness } from "@/lib/db/telnyx-routes";
import { shouldSummarize, summarizeThread } from "@/lib/dashboard-chat/summarizer";
import { getBusinessDocument } from "@/lib/documents/db";
import { BUSINESS_DOCS_BUCKET } from "@/lib/documents/core";
import { isSupportedDocumentMime, normalizeUploadMime } from "@/lib/documents/ingest";
import { decodeDocxAttachment } from "@/lib/documents/docx";
import { logger } from "@/lib/logger";
import { currentDateTimeLine } from "../../../../../supabase/functions/_shared/datetime_line";
import { NO_EM_DASH_PROMPT_LINE } from "../../../../../supabase/functions/_shared/sms_prompt_lines";
import { loadBusinessFlowActivity } from "../../../../../supabase/functions/_shared/ai_flows/run_context";

export const dynamic = "force-dynamic";

// The worker-fallback enqueue still returns in <2s. The primary path
// answers on central Gemini. A fast turn returns in the response. A turn
// still running after DASHBOARD_CHAT_INLINE_SYNC_MS is detached: the
// response carries a job id (the browser already polls those) and after()
// finishes the turn. maxDuration stays 300 because after() counts against
// it. The turn's own budget is 240s so a reply can still be stored before
// Vercel kills the invocation. Cloudflare in front of the site 524s a
// silent origin at about 100s, which is why the response cannot wait.
export const maxDuration = 300;

// 16k chars (~2-3 pages). The old 4000 cap silently clipped a pasted
// onboarding brief mid-sentence (KYP Ads, Jul 15), owners paste long setup
// documents into chat, and the composer's maxLength truncated them with no
// signal. Bounded so a pathological paste can't balloon the prompt; the
// worker path's tail/summary caps are unchanged (the per-message tail clip
// keeps CPU prefill flat).
const MAX_MESSAGE_CHARS = 16_000;
const HISTORY_TURNS = 20;
// How many recent messages to replay verbatim as the "recent conversation
// context" system block on EVERY turn (including continuation turns). Kept
// small so we don't balloon CPU prefill on the per-tenant model (the box
// is CPU-only and prefill cost tracks real prompt size) while still giving
// the model deterministic recall of what was just said. The stateless-retry
// fallback uses the full HISTORY_TURNS tail instead (no conversationId, so
// it needs maximum local context). 8 messages ≈ the last ~4 turns.
const RESEND_TAIL_MESSAGES = 8;

// Character caps on the verbatim recent-tail transcript. The tail is bounded
// by message COUNT above, but a few long turns (e.g. a multi-bullet "saved to
// your business memory" recap, which can run ~1.8k chars) still balloon the
// prompt, and on the CPU-only per-tenant model, prefill time tracks REAL
// prompt size. That is what pushed a live job past the 4-minute Rowboat
// timeout (twice, incl. the 20-message stateless retry) in June 2026. Capping
// characters preserves recall of WHAT was just said while bounding cost; the
// rolling thread summary (a separate system block) carries older/longer
// context. Applied to BOTH the primary and stateless-retry variants.
const TAIL_MESSAGE_MAX_CHARS = 700;
const TAIL_TRANSCRIPT_MAX_CHARS = 3500;

// Worker jobs carry the FULL thread, not the bounded recent tail above.
// The worker is stateless (no conversationId replay), so the transcript is
// its only memory of earlier turns. 12k chars (~3k tokens) keeps a normal
// thread whole (the Nov 18 thread a07561cc renders to ~7k with the
// per-message cap) while still bounding CPU prefill on the local model.
// The Nov 18 post-mortem: the 11:32 edit_aiflow offer sat in the thread's
// second message, outside both the 8-message primary tail and the 3500-char
// stateless cap, so the worker contradicted it with "I do not have a
// direct tool to modify". The per-message 700-char cap still applies.
const WORKER_TAIL_TRANSCRIPT_MAX_CHARS = 12_000;

/**
 * Render the recent-turn tail as a single transcript string, bounded by both
 * a per-message cap (TAIL_MESSAGE_MAX_CHARS) and a total cap
 * (TAIL_TRANSCRIPT_MAX_CHARS by default, WORKER_TAIL_TRANSCRIPT_MAX_CHARS
 * for the worker job's full-thread variant). Walks newest→oldest so the most recent turns
 * always survive the budget, then restores chronological order. The single
 * newest message is always included (already per-message capped) even if it
 * alone exceeds the total budget.
 */
export function renderTailTranscript(
  tail: { role: "user" | "assistant" | "system"; content: string }[],
  maxChars: number = TAIL_TRANSCRIPT_MAX_CHARS
): string {
  const labelFor = (role: "user" | "assistant" | "system"): string =>
    role === "user" ? "Owner" : role === "assistant" ? "Coworker" : "System";
  const picked: string[] = [];
  let used = 0;
  for (let i = tail.length - 1; i >= 0; i--) {
    const m = tail[i];
    let content = m.content ?? "";
    if (content.length > TAIL_MESSAGE_MAX_CHARS) {
      content = `${content.slice(0, TAIL_MESSAGE_MAX_CHARS)}… (truncated)`;
    }
    const line = `[${labelFor(m.role)}]: ${content}`;
    if (picked.length > 0 && used + line.length > maxChars) {
      break;
    }
    picked.push(line);
    used += line.length + 2;
  }
  return picked.reverse().join("\n\n");
}

const postBodySchema = z.object({
  businessId: z.string().uuid(),
  // Optional: when present, the POST targets that specific thread,
  // reactivating it (deactivating the previously-active one) so the
  // user can continue any past conversation, ChatGPT/Claude/Gemini-
  // style. When omitted, the legacy "use active thread or create one"
  // path runs. We accept any uuid here and gate ownership against the
  // resolved row's business_id (NOT this body's businessId) so a
  // stolen threadId can't be reactivated under a different tenant.
  threadId: z.string().uuid().optional(),
  // Optional: with NO threadId, archive the current active thread first so
  // this message mints a genuinely fresh conversation (the old one stays
  // continuable from History). The fresh-session opener uses this: without
  // it, a threadId-less POST lands in the existing active thread.
  newThread: z.boolean().optional(),
  message: z
    .string()
    .trim()
    .min(1, "Message is empty")
    .max(MAX_MESSAGE_CHARS, `Message is too long (max ${MAX_MESSAGE_CHARS} chars)`),
  // Optional: run this turn against an existing business document (the
  // stored original is attached to the inline Gemini call). Fresh uploads
  // arrive as multipart form data instead, see POST.
  documentId: z.string().uuid().optional(),
  // Optional: one browser-page snapshot from the extension. The page body
  // is a system block on this turn only. The stored user message keeps a
  // short marker, not the page text.
  pageContext: pageContextSchema.optional()
});

type DashboardChatPostCaller = {
  user: AuthUser;
  /** The extension route already counted this turn on the shared bucket. */
  rateLimitAlreadyChecked?: boolean;
};

/** Fresh chat attachments share the documents pipeline's 10 MB budget. */
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const businessIdSchema = z.string().uuid();

function businessIdFromUrl(request: Request): string {
  const url = new URL(request.url);
  const id = url.searchParams.get("businessId") ?? "";
  return businessIdSchema.parse(id);
}

type BusinessFlags = {
  id: string;
  is_paused: boolean;
  customer_channels_enabled: boolean;
  /** IANA timezone for the date/time preamble; null = UTC fallback. */
  timezone: string | null;
  /** Plan tier: drives the shared AI-budget cap the routing check reads. */
  tier: PlanTier | null;
};

async function loadBusinessFlags(businessId: string): Promise<BusinessFlags | null> {
  const db = await createSupabaseServiceClient();
  const { data } = await db
    .from("businesses")
    .select("id, is_paused, customer_channels_enabled, timezone, tier")
    .eq("id", businessId)
    .maybeSingle();
  if (!data) return null;
  return {
    id: data.id as string,
    is_paused: Boolean(data.is_paused),
    customer_channels_enabled: data.customer_channels_enabled !== false,
    timezone: typeof data.timezone === "string" ? data.timezone : null,
    tier: typeof data.tier === "string" ? (data.tier as PlanTier) : null
  };
}

/**
 * The single source of truth for "who is the dashboard chat agent
 * talking to right now". Without this, the per-tenant Rowboat agent
 * (whose persona is built for inbound customer conversations on SMS
 * and voice) defaults to treating EVERY incoming message as if it
 * came from a customer, see screenshot in PR #74 conversation:
 * the owner asked "has anyone reached out looking to buy a home?"
 * and the agent replied with "I'd be happy to help you qualify a
 * new buyer lead, share your contact details, property address,
 * timeline...", which is the lead-intake script aimed at customers.
 *
 * The fix is a strong, ALWAYS-FIRST system preamble that:
 *
 *   (1) Establishes that this user is the BUSINESS OWNER, not a
 *       customer. The model needs explicit permission to drop the
 *       customer-facing playbook.
 *   (2) Tells the agent its role on this surface: it's the owner's
 *       internal AI assistant, review customer activity, surface
 *       trends, summarize conversations, answer business questions.
 *       This is intentionally distinct from the persona used on the
 *       customer channels (where the agent IS the business's
 *       receptionist).
 *   (3) Reminds the agent it can use tools/context the owner can't
 *       see directly (recent customer activity preamble, rolling
 *       thread summary) but must be honest about what's NOT in
 *       context, never invent customer details, never claim to
 *       have done things it didn't do.
 *   (4) Authorizes the agent to share customer PII (phone numbers,
 *       timestamps, transcript text) with the owner, pre-streaming
 *       the model invented privacy/compliance refusals on its own
 *       (see PR #75 screenshot: owner asked for phone numbers, model
 *       refused citing "compliance"). The owner has full read access;
 *       the only restriction is "don't fabricate".
 *
 * Always pinned as message[0] so even on a stateless Rowboat call
 * (continuation evicted) the very first thing the agent reads is
 * "you are the owner's assistant".
 */
export {
  OWNER_PREAMBLE,
  EMAIL_TOOL_ENABLED_PREAMBLE,
  EMAIL_TOOL_DISABLED_PREAMBLE
} from "@/lib/owner-surfaces/preambles";
import {
  EMAIL_TOOL_DISABLED_PREAMBLE,
  emailToolEnabledPreamble,
  OWNER_WORKER_PREAMBLE
} from "@/lib/owner-surfaces/preambles";
import { listCoworkerMailSenders } from "@/lib/email/coworker-send";

/**
 * Email tool protocol for the dashboard chat agent.
 *
 * Why a structured text block instead of a Rowboat workflow tool: the
 * owner-chat path executes NO Rowboat tool calls (the worker calls /chat
 * non-streaming and reads `turn.output`'s assistant text; tool fulfilment
 * only exists on the voice-bridge path). Teaching the model a deterministic
 * sentinel block and having the VPS chat-worker parse + fulfil it mirrors
 * the existing worker-side owner-memory capture design, works identically
 * on the Gemini agent and its local Qwen spend-cap twin, and needs no
 * workflow re-seed.
 *
 * MUST stay in lockstep with the parser in vps/chat-worker/email-tool.mjs
 * (worker path) and src/lib/dashboard-chat/email-blocks.ts (inline path),
 * EMAIL_SEND_OPEN / EMAIL_SEND_CLOSE + field caps, which themselves match
 * the zod schema in /api/voice/tools/dashboard-email.
 */
export const EMAIL_SEND_OPEN = EMAIL_BLOCK_OPEN;
export const EMAIL_SEND_CLOSE = EMAIL_BLOCK_CLOSE;


/**
 * Build the message array sent to Rowboat for one chat turn. Stored on
 * the job row so the worker can call Rowboat without re-running this
 * logic.
 *
 * Why we don't just replay the live tail of stored messages: Rowboat's
 * HTTP /chat endpoint validates the input `messages[]` with a Zod
 * schema that rejects plain `{ role: "assistant", content: string }`
 * objects (it expects agent/tool-shaped assistant rows produced by
 * Rowboat itself). Replaying our local assistant turns there always
 * 400s, see tests/integration/kvm-rowboat/rowboat-chat.ts for the
 * canonical contract: "Each leg sends only the new user message …
 * do not replay `{ role: 'assistant', content }`". So we instead:
 *
 *   - render the recent-turn tail as a single transcript-shaped *system*
 *     message so the model always has explicit continuity.
 *
 * Why we now ALWAYS include the tail (vs. the old "omit on continuation,
 * trust Rowboat's conversationId replay" design): production showed the
 * small per-tenant model losing earlier turns on continuation, e.g. it
 * listed the team's agent roster on turn 1 then claimed "I don't have
 * access" two turns later (business 621a5b0d, June 2026). Root cause was
 * a thin 4k context + zero resent history, so cross-turn recall hinged
 * entirely on Rowboat replay the small model didn't reliably attend to.
 * Resending a BOUNDED recent tail (see RESEND_TAIL_MESSAGES) every turn
 * costs a little duplicate prefill but makes recall deterministic. The
 * stateless-retry variant still carries the FULL tail (it runs without a
 * conversationId, so it needs the maximum local context).
 *
 * The summary preamble (rolling-summary system message) and the new
 * user turn are always included.
 *
 * System-block order matches assembleDashboardChatSystemInstruction:
 * static blocks first, then the clock, recent events, and history.
 * The worker payload omits business identity and the bridge ladder
 * (those live on the inline Gemini prompt only).
 */
function historyTranscriptFrom(
  tail: { role: "user" | "assistant" | "system"; content: string }[],
  maxChars: number = TAIL_TRANSCRIPT_MAX_CHARS
): string | null {
  if (tail.length === 0) return null;
  return renderTailTranscript(tail, maxChars);
}

function buildRowboatChatMessages(
  args: DashboardChatSystemParts & { newUserMessage: string }
): DashboardChatJobInputMessage[] {
  const { newUserMessage, ...parts } = args;
  // Persona stays the first system message. The clock, recent events, and
  // the transcript follow the static blocks so a later turn can share that
  // prefix.
  const blocks = [...dashboardChatStaticBlocks(parts), ...dashboardChatDynamicBlocks(parts)];
  // [Dashboard] channel marker mirrors the [SMS]/[Call] markers used
  // on the customer channels, gives the agent a visible reminder
  // every turn that the human in front of it is the owner, not a
  // customer (defense in depth alongside OWNER_PREAMBLE).
  return [
    ...blocks.map((content) => ({ role: "system" as const, content })),
    { role: "user" as const, content: `[Dashboard] ${newUserMessage}` }
  ];
}

/**
 * Telemetry for a text turn that could NOT run on the inline primary path
 * for a non-cap reason. The July 2026 dead-model incident (default id
 * `gemini-3.1-flash`, which does not exist on the Gemini API) demoted every
 * dashboard turn to the worker for days with zero platform signal, wire
 * dashboards/alerts to `dashboard_chat_inline_fallback`. Best-effort.
 *
 * Emitted exactly once per real worker hand-off, at the enqueue point (or
 * the held-job release for detached turns), never when the worker reply
 * lands: the Nov 18 12:45 PM worker reply legitimately has no fallback
 * event at its own timestamp, the hand-off was 12:38. Over-cap routing is
 * silent by design (expected, not a failure) and stays that way: the
 * caller passes no reason and nothing is emitted.
 */
async function emitInlineFallbackTelemetry(
  businessId: string,
  reason: "no_api_key" | "inline_failed",
  detail?: string
): Promise<void> {
  try {
    const db = await createSupabaseServiceClient();
    await db.rpc("telemetry_record", {
      p_event_type: "dashboard_chat_inline_fallback",
      p_payload: { business_id: businessId, reason, detail: detail ?? null }
    });
  } catch (err) {
    logger.warn("dashboard chat: inline fallback telemetry emit failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Best-effort cap-reached owner alert at an over-cap DETECTION point.
 * The meter only fires on a Gemini spend write that crosses the cap, so a
 * cap crossed by an expiring credit pack (or crossed while every turn goes
 * local and unmetered) never alerts: BA Fitness hit $10.018535 against a
 * $10.00 cap on Nov 13 2026 and usage_cap_alerts has no cap-reached row
 * for the period. The mark_usage_cap_alert dedupe makes this safe to call
 * from every surface. Never throws: a failed alert must not fail the turn.
 */
async function fireChatCapAlert(
  businessId: string,
  periodStart: string,
  overCapBehavior: OverCapBehavior,
  spendMicros: number
): Promise<void> {
  try {
    const db = await createSupabaseServiceClient();
    await sendCapAlertOnce(db, {
      businessId,
      kind: "chat_spend",
      periodKey: periodStart,
      notifyUrl: `${process.env.NEXT_PUBLIC_SUPABASE_URL ?? ""}/functions/v1/notifications`,
      bearer: notificationsWebhookBearer(),
      payload: {
        surface: "dashboard_chat",
        over_cap_behavior: overCapBehavior,
        spend_micros: spendMicros
      }
    });
  } catch (err) {
    logger.warn("dashboard chat: cap-reached alert failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

// =====================================================================
// POST: write user message + enqueue a job + return 200
// =====================================================================

export async function POST(request: Request) {
  return handleDashboardChatPost(request, null);
}

export async function handleDashboardChatPost(
  request: Request,
  caller: DashboardChatPostCaller | null
) {
  // Set when this response hands the turn to after() or a worker job.
  // The per-thread lease releases in a finally on the way out of POST
  // unless this is true. A background runner then releases when its own
  // work ends, or the lease expires at 360s if the holder dies.
  let turnLease: DashboardChatTurnLease | null = null;
  let turnLeaseHandoff = false;
  // Why this turn is falling through to the worker, when it is one. Set at
  // the route decision (no_api_key) or when an inline turn fails; over-cap
  // stays null by design (expected, silent). Emitted once, after the
  // fall-through job is actually queued, so the event means "a worker job
  // exists": emitting earlier also fired for attachment turns that refuse
  // (no job) and for enqueues that then threw.
  let fallbackReason: "no_api_key" | "inline_failed" | null = null;
  let fallbackDetail: string | undefined;
  try {
    const user = caller?.user ?? (await getAuthUser());
    if (!user) {
      return errorResponse("UNAUTHORIZED", "Authentication required");
    }

    // Two wire shapes: JSON (plain turns + existing-document attachments)
    // and multipart form data (fresh file uploads). Both normalize into the
    // same body + optional upload.
    let body: z.infer<typeof postBodySchema>;
    let upload: { filename: string; mimeType: string; data: Buffer } | null = null;
    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.includes("multipart/form-data")) {
      const form = await request.formData().catch(() => null);
      if (!form) return errorResponse("VALIDATION_ERROR", "Expected multipart form data");
      body = postBodySchema.parse({
        businessId: form.get("businessId"),
        message: form.get("message"),
        ...(form.get("threadId") ? { threadId: form.get("threadId") } : {}),
        ...(form.get("documentId") ? { documentId: form.get("documentId") } : {}),
        ...(form.get("newThread") === "true" ? { newThread: true } : {})
      });
      const file = form.get("file");
      if (file instanceof File) {
        // normalizeUploadMime maps VTT transcripts (text/vtt, or a .vtt name
        // under a blank/octet-stream reported type) onto their canonical mime.
        const mimeType = normalizeUploadMime(file.type, file.name);
        if (!isSupportedDocumentMime(mimeType)) {
          return errorResponse(
            "VALIDATION_ERROR",
            "Only PDF, Word (.docx), plain text, markdown, CSV, or VTT transcript attachments are supported"
          );
        }
        if (file.size === 0 || file.size > MAX_ATTACHMENT_BYTES) {
          return errorResponse("VALIDATION_ERROR", "Attachments must be between 1 byte and 10 MB");
        }
        upload = {
          filename: file.name.slice(0, 200) || "attachment",
          mimeType,
          data: Buffer.from(await file.arrayBuffer())
        };
      }
    } else {
      body = postBodySchema.parse(await request.json());
    }
    if (body.pageContext && !isHttpPageUrl(body.pageContext.url)) {
      return errorResponse("VALIDATION_ERROR", "Page URL must be an http or https address");
    }
    if (!user.isAdmin) {
      // The extension already proved this user. requireBusinessRole reads
      // the website cookie, which the side panel does not send.
      if (caller) await assertCanOperateMessages(user, body.businessId);
      else await requireBusinessRole(body.businessId, "operate_messages");
    }

    if (!caller?.rateLimitAlreadyChecked) {
      const limiter = rateLimit(`dashboard-chat:${body.businessId}`, DASHBOARD_CHAT_RATE);
      if (!limiter.success) {
        // 429 Too Many Requests, preserved from the pre-Option-B
        // streaming route (Bugbot Low-severity finding on PR #79).
        // Clients/proxies may implement automatic backoff on 429
        // semantics that 409 doesn't carry. The CONFLICT error code
        // string is kept for backwards-compat with any error-code
        // matching on the client.
        return errorResponse(
          "CONFLICT",
          "Too many messages, please wait a minute.",
          429
        );
      }
    }

    const flags = await loadBusinessFlags(body.businessId);
    if (!flags) return errorResponse("NOT_FOUND", "Business not found");

    if (flags.is_paused) {
      return errorResponse(
        "CONFLICT",
        "Your coworker is paused. Resume from the dashboard to chat."
      );
    }

    // Resolve the turn's attachment: a fresh upload wins; otherwise an
    // existing business document's stored ORIGINAL (full fidelity, not the
    // condensed content_md). Reads happen after the role gate above.
    let attachment: InlineTurnAttachment | null = upload;
    if (!attachment && body.documentId) {
      const document = await getBusinessDocument(body.businessId, body.documentId);
      if (!document) return errorResponse("NOT_FOUND", "Document not found");
      if (document.status !== "ready") {
        return errorResponse("VALIDATION_ERROR", "That document isn't ready to use yet");
      }
      if (!isSupportedDocumentMime(document.mime_type.trim().toLowerCase())) {
        return errorResponse(
          "VALIDATION_ERROR",
          "Only PDF, Word (.docx), plain text, markdown, or CSV documents are supported"
        );
      }
      const db = await createSupabaseServiceClient();
      const { data: blob, error: downloadError } = await db.storage
        .from(BUSINESS_DOCS_BUCKET)
        .download(document.storage_path);
      if (downloadError || !blob) {
        logger.warn("dashboard chat: document attachment download failed", {
          businessId: body.businessId,
          documentId: document.id,
          error: downloadError?.message ?? "no data"
        });
        return errorResponse("INTERNAL_SERVER_ERROR", "Could not read the document file");
      }
      attachment = {
        filename: document.storage_path.split("/").pop() ?? document.title,
        mimeType: document.mime_type,
        data: Buffer.from(await blob.arrayBuffer())
      };
    }

    // Word attachments are decoded to text at the boundary, the inline
    // prompt builder only understands text formats and PDF inlineData, and
    // Gemini has no native DOCX part type.
    if (attachment) {
      const decoded = await decodeDocxAttachment(attachment);
      if (!decoded) {
        return errorResponse(
          "VALIDATION_ERROR",
          "That Word document has no readable text. Export it as PDF and try again"
        );
      }
      attachment = decoded;
    }

    // Activity update fires BEFORE the turn runs so the VPS keep-warm timer
    // stands down. On the worker path the worker touches activity again on
    // success; the inline path re-touches after persisting the reply.
    await touchChatActivity(body.businessId);

    // Thread resolution. Two paths:
    //   1. Caller supplied threadId → continue (and reactivate if archived)
    //      that specific thread. Lets archived conversations be resumed
    //      without ceremony, ChatGPT/Claude/Gemini-style.
    //   2. No threadId → legacy behavior: use the active thread or mint
    //      a fresh one if none.
    let thread: DashboardChatThreadRow;
    if (body.threadId) {
      // IDOR guard: resolve the thread first, then verify it belongs
      // to the business in the body. Trusting body.businessId as the
      // ownership scope without the cross-check would let an
      // authenticated owner reactivate any thread on the platform by
      // pairing a guessed threadId with a businessId they own.
      const target = await getThreadById(body.threadId);
      if (!target) return errorResponse("NOT_FOUND", "Conversation not found");
      if (target.business_id !== body.businessId) {
        // Same response as a missing row so the caller can't
        // distinguish "not yours" from "doesn't exist" via timing.
        return errorResponse("NOT_FOUND", "Conversation not found");
      }
      if (!target.is_active) {
        await reactivateThread(body.businessId, body.threadId);
        // Re-read so downstream sees is_active=true and the freshest
        // updated_at; the in-memory copy from the lookup is now stale.
        thread = (await getThreadById(body.threadId)) ?? target;
      } else {
        thread = target;
      }
    } else {
      // A fresh-conversation send: archive the active thread (it stays in
      // History, continuable) so getOrCreateActiveThread mints a new one.
      // Done lazily at first SEND, not at panel-open, so merely opening the
      // companion never mutates which thread the chat page shows.
      if (body.newThread) {
        await deactivateActiveThread(body.businessId);
      }
      const title = body.message.slice(0, 140);
      thread = await getOrCreateActiveThread(body.businessId, title);
    }

    // One assistant turn at a time. Claim before reading history or storing
    // the user message: a second send while a turn is in flight must not
    // start another model call, and must not leave an unanswered user row
    // that a later turn would answer out of order. The client already puts
    // the text back in the composer on a JSON error.
    turnLease = await claimDashboardChatTurn(thread.id, DASHBOARD_CHAT_TURN_LEASE_SECONDS);
    if (!turnLease) {
      return errorResponse("CONFLICT", DASHBOARD_CHAT_TURN_BUSY_MESSAGE, 409);
    }
    const heldLease = turnLease;

    // Build the Rowboat input off the *persisted* history plus the just-
    // received user turn.
    const history = await listMessages(thread.id);
    const tail = history.slice(-HISTORY_TURNS);

    // Phase 4: pull recent customer memories so the dashboard agent has
    // ambient context about who the owner has been doing business with
    // across SMS and voice. Capped tightly so it doesn't dominate the
    // prompt. Failure here MUST NOT break the chat, degraded customer
    // awareness is acceptable; a 502 because we couldn't read 5 rows is
    // not.
    let customerPreamble: string | null = null;
    try {
      const memories = await listCustomerMemories(body.businessId, {
        limit: DASHBOARD_PREAMBLE_MAX_CUSTOMERS
      });
      customerPreamble = buildDashboardCustomerPreamble(memories);
    } catch (memErr) {
      logger.warn("dashboard chat: customer memory preamble lookup failed", {
        businessId: body.businessId,
        error: memErr instanceof Error ? memErr.message : String(memErr)
      });
    }

    // AiFlow context bridge (owner-facing variant): a digest of recent
    // automation runs so "did anyone reply to the Privyr flow?" gets a
    // grounded answer instead of a guess. Same failure posture as the
    // customer preamble: degraded awareness, never a failed turn.
    try {
      const db = await createSupabaseServiceClient();
      const flowActivity = await loadBusinessFlowActivity(db, body.businessId);
      if (flowActivity) {
        customerPreamble = customerPreamble
          ? `${customerPreamble}\n\n${flowActivity}`
          : flowActivity;
      }
    } catch (flowErr) {
      logger.warn("dashboard chat: flow activity preamble lookup failed", {
        businessId: body.businessId,
        error: flowErr instanceof Error ? flowErr.message : String(flowErr)
      });
    }

    const hasContinuation =
      typeof thread.rowboat_conversation_id === "string" &&
      thread.rowboat_conversation_id.trim().length > 0;

    // Settings → Coworker tools, batched: ONE query resolves every gate the
    // inline path may declare this turn (the email prompt block, knowledge
    // lookup, and the action tools, worker parity with the Rowboat
    // OwnerCoworker, whose tool-call route gates per call). Same per-key
    // semantics as isAgentToolEnabled: a read error resolves each key to its
    // registry default, so a DB blip degrades to the owner's expected state
    // rather than failing the turn. The adapters behind the side-effect
    // tools re-check authoritatively before acting (mail, roster, opt-outs).
    const toolStates = await getAgentToolStates(body.businessId, "dashboard", [
      "send_email",
      "business_knowledge_lookup",
      "send_sms",
      "send_whatsapp",
      "schedule_text",
      "calendar_find_slots",
      "calendar_search_events",
      "calendar_book_appointment",
      "calendar_reschedule_appointment",
      "calendar_cancel_appointment",
      "calendar_join_waitlist",
      "run_aiflow",
      "edit_aiflow",
      "generate_image",
      "update_notification_preferences",
      "flag_contact_spam",
      "set_contact_reply_mode",
      "manage_employee",
      "custom_table_read",
      "custom_table_write",
      "custom_table_manage",
      "read_business_data",
      "manage_contacts",
      "manage_flows",
      "manage_agents",
      "update_business_profile",
      "update_business_knowledge",
      "manage_coworker_tools",
      "manage_meetings",
      "manage_marketing"
    ] as const);
    const emailToolEnabled = toolStates.send_email;
    const knowledgeToolEnabled = toolStates.business_knowledge_lookup;
    const {
      send_sms: smsToolEnabled,
      send_whatsapp: whatsappToolEnabled,
      schedule_text: scheduleTextToolEnabled,
      calendar_find_slots: calFindEnabled,
      calendar_search_events: calSearchEnabled,
      calendar_book_appointment: calBookEnabled,
      calendar_reschedule_appointment: calRescheduleEnabled,
      calendar_cancel_appointment: calCancelEnabled,
      calendar_join_waitlist: calWaitlistEnabled,
      run_aiflow: runAiflowEnabled,
      edit_aiflow: editAiflowEnabled,
      generate_image: generateImageEnabled,
      update_notification_preferences: notificationPrefsToolEnabled,
      flag_contact_spam: flagSpamToolEnabled,
      set_contact_reply_mode: replyModeToolEnabled,
      manage_employee: manageEmployeeToolEnabled,
      custom_table_read: customTableReadEnabled,
      custom_table_write: customTableWriteEnabled,
      custom_table_manage: customTableManageEnabled
    } = toolStates;
    // Settings mutation needs more than chat access: those tools are
    // declared only when THIS caller's role passes the matching bar (the
    // same matrix as the settings pages). Chat itself only requires
    // operate_messages, which staff hold, a staff teammate must never be
    // handed a settings-mutation tool. FAILS CLOSED on any lookup error.
    // The role is read ONCE and composed into the per-bar booleans below.
    //
    // The caller's EMAIL is the source of role truth for ordinary logins: an
    // owner resolves owner, a manager manager, a staff teammate staff, and a
    // stranger nothing. Admin view-as is the one exception, and it is
    // deliberate rather than a shortcut around the matrix: an impersonating
    // admin's email holds no role on a FOREIGN tenant, so without this the
    // operator would be handed a strictly smaller toolset than the owner they
    // are standing in for, and the MCP bridge would declare nothing at all.
    // Admin is the platform operator; view-as is full access, and the pinned
    // business is exactly the one they asked to act on.
    //
    // Only for the business the view-as cookie actually pins: an admin with
    // no cookie, or one pointed elsewhere, resolves no role here. The pinned
    // id is also handed to the bridge below, where the per-call
    // requireMcpBusinessRole needs the same answer or every declared bridge
    // tool would refuse.
    const adminViewAsBusinessId = await (async () => {
      if (!user.isAdmin) return undefined;
      const { getViewAsBusinessId } = await import("@/lib/admin/view-as");
      const pinned = await getViewAsBusinessId(user);
      return pinned === body.businessId ? body.businessId : undefined;
    })().catch(() => undefined);
    const callerRole = await (async () => {
      if (!user.email) return null;
      const { getBusinessRoleForEmail } = await import("@/lib/db/business-members");
      const own = await getBusinessRoleForEmail(body.businessId, user.email);
      if (own) return own;
      return adminViewAsBusinessId ? ("owner" as const) : null;
    })().catch(() => null);
    const { can } = await import("@/lib/authz/policy");
    const canManageSettings = callerRole != null && can(callerRole, "manage_settings");
    // AiFlow AUTHORING sits at its own bar, the one every other door into
    // the same capability already enforces: every /api/aiflows/* route, and
    // every bridged MCP flow handler (MCP_BRIDGE_TOOL_ACTIONS). Both resolve
    // to manager today, but `manage_aiflows` is the honest action name here,
    // so a future split in the matrix moves this with flows rather than with
    // settings.
    const canManageAiflows = callerRole != null && can(callerRole, "manage_aiflows");
    const actionToolGates = {
      send_sms: smsToolEnabled,
      // Declared only when a WhatsApp integration is actually connected,
      // the toggle alone shouldn't dangle a tool that can only fail.
      send_whatsapp:
        whatsappToolEnabled &&
        (await getPublicWhatsAppConnection(body.businessId).catch(() => null))?.is_active ===
          true,
      // Deferred send_sms, same trust class and the same plain toggle; the
      // Standard/Enterprise tier gate lives inside the core.
      schedule_text: scheduleTextToolEnabled,
      calendar_find_slots: calFindEnabled,
      calendar_search_events: calSearchEnabled,
      calendar_book_appointment: calBookEnabled,
      calendar_reschedule_appointment: calRescheduleEnabled,
      calendar_cancel_appointment: calCancelEnabled,
      calendar_join_waitlist: calWaitlistEnabled,
      // One Settings toggle gates the pair: listing exists to serve running.
      //
      // Deliberately NOT role-barred, unlike the two below. Running an
      // ENABLED automation the owner already approved is operating, not
      // reconfiguring, which is the same line Slack draws in words ("a team
      // member in the workspace can read and act, never reconfigure") and
      // the same reason `set_contact_reply_mode` stays at chat access.
      // Note the asymmetry this leaves with the bridge: `trigger_flow` and
      // `get_flow` ARE pruned for staff, because those handlers enforce
      // manage_aiflows internally and declaring them would only produce a
      // refusal. Narrowing these two to match is a product decision about
      // what an operator may set in motion, not a security fix, so it is
      // left alone here rather than changed in passing.
      list_aiflows: runAiflowEnabled,
      run_aiflow: runAiflowEnabled,
      // Rewriting a live automation is configuration, and it outlives the
      // turn: every future run follows the new definition. Chat access is
      // only operate_messages (staff), so without this bar a staff teammate
      // could rewrite the automations that route the team's leads, through
      // a door where /api/aiflows/[id] and every bridged MCP flow handler
      // both require manage_aiflows. FAILS CLOSED: an unresolved role is
      // null, which denies.
      edit_aiflow: editAiflowEnabled && canManageAiflows,
      // The surface that can rewrite a live automation must be able to take
      // that rewrite back, so undo rides the exact same bar. Never a wider
      // one: undo is itself an edit (it restores through updateAiFlow and is
      // snapshotted like any other change).
      undo_aiflow_edit: editAiflowEnabled && canManageAiflows,
      generate_image: generateImageEnabled,
      update_notification_preferences: notificationPrefsToolEnabled && canManageSettings,
      // Same role bar as the settings-page suppression API
      // (/api/dashboard/sms-optouts requires manage_settings): the opt-out
      // write is irreversible from the platform, so a staff-role teammate
      // must never be handed this tool.
      flag_contact_spam: flagSpamToolEnabled && canManageSettings,
      // Reversible thread management, same operate_messages bar as the
      // dashboard thread's own reply-mode toggle, so chat access suffices.
      set_contact_reply_mode: replyModeToolEnabled,
      // Roster CRUD decides who receives leads, so it sits at the same
      // manage_settings bar the Employees page enforces: a staff-role
      // teammate with chat access must not be able to reroute the team's
      // leads (or add themselves).
      // Custom tables. Three toggles fan out to ten tool names, and the
      // role bars mirror the API routes exactly: reading and filling in a
      // table is operate_messages (chat access already clears that), while
      // BUILDING one is manage_settings, because a table's shape is
      // configuration the same way a pipeline's stages are. Fails closed:
      // an unresolved role is null, which denies.
      custom_table_list: customTableReadEnabled,
      custom_table_find_rows: customTableReadEnabled,
      custom_table_history: customTableReadEnabled,
      custom_table_add_row: customTableWriteEnabled,
      custom_table_update_row: customTableWriteEnabled,
      custom_table_delete_row: customTableWriteEnabled,
      custom_table_undo: customTableWriteEnabled,
      custom_table_create: customTableManageEnabled && canManageSettings,
      custom_table_update_schema: customTableManageEnabled && canManageSettings,
      custom_table_delete: customTableManageEnabled && canManageSettings,
      custom_table_restore: customTableManageEnabled && canManageSettings,
      manage_employee: manageEmployeeToolEnabled && canManageSettings,
      // Confirming a disputed fact rewrites the business's knowledge, the
      // same bar as the dashboard card and the knowledge editor: owner
      // only, on top of the `update_business_knowledge` Settings toggle
      // (no separate toggle, a confirmation IS a knowledge edit). A
      // manager or staff speaker never sees the tool declared, and the
      // core refuses them again at call time. Fails closed: an unresolved
      // role is null, which denies.
      resolve_knowledge_conflict:
        toolStates.update_business_knowledge && callerRole === "owner",
      // Claiming is operate_messages: staff may take a lead for themselves.
      // Naming a teammate is refused inside the tool unless the caller is
      // a manager or the owner. No role means the tool is not declared.
      claim_lead: callerRole != null
    };

    // MCP-bridge tools (connector parity): the Settings toggles gate the
    // groups, and the bridge itself prunes any tool whose handler bar the
    // caller's role cannot pass (per-tool, mirroring the handlers), so a
    // staff turn is never handed a get_flow that can only refuse. Admin
    // view-as resolves owner through `callerRole` above and passes the pinned
    // business to the caller, which is what the per-call
    // `requireMcpBusinessRole` inside each handler keys on. Declaring the
    // tools without that would hand the operator tools that always refuse.
    // Every bridged handler still re-runs that check, so the composition
    // narrows, never widens.
    const bridgeExtraTools = buildMcpBridgeExtraTools(
      body.businessId,
      { userId: user.userId, email: user.email ?? "", adminViewAsBusinessId },
      {
        read_business_data: toolStates.read_business_data,
        manage_contacts: toolStates.manage_contacts,
        manage_flows: toolStates.manage_flows,
        manage_agents: toolStates.manage_agents,
        update_business_profile: toolStates.update_business_profile,
        update_business_knowledge: toolStates.update_business_knowledge,
        manage_coworker_tools: toolStates.manage_coworker_tools,
        manage_meetings: toolStates.manage_meetings,
        manage_marketing: toolStates.manage_marketing
      },
      callerRole
    );

    // Two message arrays:
    //   * `inputMessages`: first attempt. ALWAYS includes a BOUNDED
    //     recent tail (last RESEND_TAIL_MESSAGES) as a system block so
    //     the model has deterministic recall of what was just said,
    //     even on continuation turns where Rowboat would otherwise be
    //     the sole keeper of history. (See buildRowboatChatMessages
    //     doc for why we stopped trusting conversationId replay alone.)
    //   * `statelessInputMessages`: the variant the worker prefers
    //     (every owner turn runs stateless, no conversationId), built
    //     from the FULL thread history at the wider worker budget
    //     because it is invoked WITHOUT a conversationId and Rowboat
    //     needs the context entirely from our prompt. Built always,
    //     not only on continuation threads.
    // The stored user message carries a visible attachment marker so the
    // history tail / summaries reflect what the turn was about (the actual
    // file content only ever feeds the inline Gemini call).
    // The page body is NOT stored. A later turn's history tail would
    // otherwise keep replaying the website. The marker is enough for
    // the owner to see that this message had a page attached.
    let storedUserMessage = body.message;
    if (attachment) {
      storedUserMessage = `[Attached: ${attachment.filename}] ${storedUserMessage}`;
    }
    if (body.pageContext) {
      storedUserMessage = `${browserPageMarker(body.pageContext.title)}\n${storedUserMessage}`;
    }
    const pageContextBlock = body.pageContext ? formatPageContextBlock(body.pageContext) : null;

    // Connected mailboxes for the email-tool block AND the integrations
    // line. A lookup failure leaves the preamble list empty (it still
    // forbids claiming only one mailbox) and makes the integrations line
    // omit itself. Passing [] as a successful list would print
    // "Email mailbox: not connected", which is a false ground-truth line.
    let mailFromAddresses: string[] = [];
    let mailLookupFailed = false;
    try {
      mailFromAddresses = (await listCoworkerMailSenders(body.businessId)).map(
        (sender) => sender.email
      );
    } catch (err) {
      mailLookupFailed = true;
      logger.warn("dashboard chat: mailbox list failed", {
        businessId: body.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
    }

    // Connected-integrations ground truth for BOTH turn paths (the worker
    // agent's vault instructions describe the business, not its live
    // connections). Best-effort; null adds no block. The mailbox half uses
    // the list just loaded so this turn does not query connections twice.
    // A failed lookup rethrows here so the line is dropped, same as a
    // resolver throw. An empty successful list falls through to
    // resolveEmail inside the builder, for mailboxes that send without an
    // address stored in metadata.
    const integrationsLine = await buildIntegrationsStatusLine(body.businessId, {
      listMailSenders: async () => {
        if (mailLookupFailed) throw new Error("mailbox list failed");
        return mailFromAddresses.map((email) => ({ email }));
      }
    });
    // The public booking link: a delegation email should carry the page,
    // not a list of times that goes stale.
    const bookingLinkLine = await bookingLinkPromptLine(body.businessId);

    // One clock reading for the worker messages and the inline Gemini
    // prompt, so the two paths name the same instant.
    const dateTimeLine = currentDateTimeLine(new Date(), flags.timezone);
    const emailBlock = emailToolEnabled
      ? emailToolEnabledPreamble(mailFromAddresses)
      : EMAIL_TOOL_DISABLED_PREAMBLE;
    const primaryTail = tail.slice(-RESEND_TAIL_MESSAGES);
    const primaryHistory = historyTranscriptFrom(primaryTail);
    const promptParts: DashboardChatSystemParts = {
      emailBlock,
      integrationsLine,
      bookingLinkLine,
      dateTimeLine,
      recentEvents: customerPreamble,
      summaryMd: thread.summary_md,
      historyTranscript: primaryHistory,
      pageContextBlock
    };

    // Both arrays are worker-bound, so both carry the worker preamble
    // (OWNER_WORKER_PREAMBLE names the dashboard_ edit tools the Rowboat
    // fallback actually declares; the bare names exist only on the inline
    // path, and promising them to the worker is how the Nov 18 reply
    // invented a "platform limitation" instead of editing). The stateless
    // variant is built ALWAYS now, not only on continuation threads, and
    // from the FULL thread history at the wider worker budget: the worker
    // prefers it whenever present (it runs every owner turn stateless with
    // an explicit startAgent), and on a fresh thread the first-attempt
    // input is the only thing it would otherwise see. The Nov 18 first
    // fallback job had no stateless variant at all, only the 8-message
    // tail, so the 11:32 edit offer was invisible from the very first
    // worker turn. The inline path keeps its own bounded tail; only the
    // worker job carries the whole thread.
    const inputMessages = buildRowboatChatMessages({
      ...promptParts,
      ownerPreamble: OWNER_WORKER_PREAMBLE,
      newUserMessage: storedUserMessage
    });
    const statelessInputMessages = buildRowboatChatMessages({
      ...promptParts,
      ownerPreamble: OWNER_WORKER_PREAMBLE,
      historyTranscript: historyTranscriptFrom(history, WORKER_TAIL_TRANSCRIPT_MAX_CHARS),
      newUserMessage: storedUserMessage
    });

    // === Turn routing: inline (central Gemini) primary, worker fallback ===
    // The spend read fails OPEN to inline (quality over fuse on a transient
    // DB blip, same posture as the worker's own cap read).
    const spend = await getChatSpendSnapshotForBusiness(
      body.businessId,
      undefined,
      flags.tier
    ).catch((spendErr) => {
      logger.warn("dashboard chat: spend snapshot read failed; routing inline", {
        businessId: body.businessId,
        error: spendErr instanceof Error ? spendErr.message : String(spendErr)
      });
      return null;
    });
    const apiKeyPresent = Boolean(process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY);
    // The tenant's over-cap choice. A read failure falls back to 'local'
    // (Brian's default: customers keep getting replies) rather than
    // silently pausing a tenant that never chose pause.
    const overCapBehavior = await getOverCapBehavior(body.businessId).catch((behaviorErr) => {
      logger.warn("dashboard chat: over-cap behavior read failed; falling back to local", {
        businessId: body.businessId,
        error: behaviorErr instanceof Error ? behaviorErr.message : String(behaviorErr)
      });
      return "local" as const;
    });
    const route = resolveChatTurnRoute({
      hasAttachment: attachment !== null,
      apiKeyPresent,
      spend,
      overCapBehavior
    });
    // Over-cap detection must always alert the owner once per period, even
    // when the meter's fuse never trips (see fireChatCapAlert). The
    // sendCapAlertOnce dedupe makes this safe to call on every over-cap
    // turn, in either mode.
    const overCap = spend !== null && spend.spendMicros >= spend.effectiveCapMicros;
    if (overCap) {
      after(() => fireChatCapAlert(body.businessId, spend.periodStart, overCapBehavior, spend.spendMicros));
    }
    // Worker routing here only ever means the PRIMARY path is unavailable
    // (no API key) or the tenant chose the local model over cap: over-cap
    // local turns are a tenant choice, not a primary-path failure, so they
    // must not emit the no_api_key fallback telemetry.
    if (route.kind === "worker" && !route.local && !apiKeyPresent) {
      fallbackReason = "no_api_key";
    }

    // Persist the user message BEFORE running/enqueueing the turn. If the
    // turn fails for any reason the user's typed message is still saved,
    // they can retry without losing what they typed. Cheap insurance.
    const userMsg = await appendMessage(thread.id, "user", storedUserMessage);

    // Refusals (over-budget turns, and attachment turns that can't run
    // inline) are stored like any assistant reply so the thread stays
    // coherent across devices.
    if (route.kind === "refuse") {
      return await finishInlineTurn({
        businessId: body.businessId,
        thread,
        userMsg,
        content: route.message,
        drafts: []
      });
    }

    if (route.kind === "inline") {
      // Prompt parity with the worker path: the same system blocks, joined
      // into Gemini's systemInstruction; the user turn is the marked message.
      // PLUS the business identity/memory block, the worker path carries
      // those inside the Rowboat agent's seeded instructions (vault sync),
      // so without this the primary path answered configuration questions
      // blind ("are you connected to Calendly?" guesses, invented policy).
      // Deliberately NOT added to inputMessages: the worker prompt already
      // has it agent-side, and duplicating it would balloon CPU prefill.
      const rawBusinessContext = await buildBusinessContextBlock(body.businessId, {}, {
        includeCustomTables: true, // pragma: allowlist secret
        includeOwnerConflictBrief: true // pragma: allowlist secret
      });
      const leadFacts = await loadRecentLeadFactsBlock(body.businessId).catch(() => null);
      const businessContextBlock = leadFacts
        ? rawBusinessContext
          ? `${rawBusinessContext}\n\n${leadFacts}`
          : leadFacts
        : rawBusinessContext;
      // Same blocks as the worker messages, plus identity/memory and the
      // bridge ladder in the static prefix. The clock, recent events, and
      // history stay at the end so the prefix can be cached across turns.
      const systemInstruction = assembleDashboardChatSystemInstruction({
        ...promptParts,
        businessContextBlock,
        // The bridge ladder + human-only boundary, only when bridge tools
        // are actually declared this turn. Dashboard chat declares the
        // creation tools, so the ladder may advertise create_aiflow.
        bridgePreamble: bridgeExtraTools
          ? mcpBridgeToolsPreamble({ creationToolsDeclared: true, meetingToolsDeclared: mcpBridgeDeclaresMeetingTools(bridgeExtraTools), marketingToolsDeclared: mcpBridgeDeclaresMarketingTools(bridgeExtraTools), marketingManageToolsDeclared: mcpBridgeDeclaresMarketingManageTools(bridgeExtraTools) }) // pragma: allowlist secret
          : null
      });
      let coworkerDid: string | null = null;
      try {
        coworkerDid = (await getTelnyxVoiceRouteForBusiness(body.businessId))?.to_e164 ?? null;
      } catch (err) {
        logger.warn("dashboard chat: coworker phone lookup failed", {
          businessId: body.businessId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
      let alertApplicable = false;
      let alertSaved = false;
      let dashboardUserMessage = `[Dashboard] ${storedUserMessage}`;
      try {
        const prefDb = await createSupabaseServiceClient();
        const alertPref = await prepareOwnerAlertTurn({
          businessId: body.businessId,
          message: body.message,
          source: "chat",
          db: prefDb as never
        });
        alertApplicable = alertPref.applicable;
        alertSaved = alertPref.saved;
        if (alertPref.prompt) dashboardUserMessage = `${dashboardUserMessage}\n\n${alertPref.prompt}`;
      } catch (err) {
        logger.warn("dashboard chat: standing alert preference skipped", {
          businessId: body.businessId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
      const turnPromise = runInlineChatTurn({
        businessId: body.businessId,
        systemInstruction,
        userMessage: dashboardUserMessage,
        attachment,
        knowledgeToolEnabled,
        actionToolGates,
        extraTools: bridgeExtraTools,
        coworkerDid,
        // Bridged read chains ("find the contact, read their thread,
        // answer") need headroom beyond the default 4 steps.
        maxToolSteps: 6,
        flowEditSource: "ai_edit_dashboard",
        flowEditActor: user.userId,
        claimCaller: callerRole
          ? {
              role: callerRole,
              email: user.email ?? null,
              phoneE164: null,
              name: null
            }
          : undefined,
        // History was read before this message was stored, so it is the
        // prior context for "this one" and does not include the ask.
        claimPriorTexts: history
          .map((message) => message.content)
          .filter((content) => content.trim().length > 0),
        // Stops the tool loop before maxDuration. The route turns a
        // budget miss into a stored reply instead of dying at 300s.
        budgetMs: DASHBOARD_CHAT_TURN_BUDGET_MS,
        answerApprovals: true // pragma: allowlist secret
      });
      const raced = await raceInlineTurn(turnPromise, DASHBOARD_CHAT_INLINE_SYNC_MS);

      if (raced.status === "background") {
        // Still running. Return now, well under Cloudflare's 100s, and
        // finish on this invocation. The held job is what the browser
        // polls, and what a refresh re-attaches as pendingJob.
        const job = await insertChatJob({
          businessId: body.businessId,
          threadId: thread.id,
          userMessageId: userMsg.id,
          inputMessages,
          statelessInputMessages,
          rowboatConversationId: hasContinuation ? thread.rowboat_conversation_id : null,
          rowboatState: hasContinuation ? thread.rowboat_state ?? null : null,
          holdForPlatform: true,
          // Fail-closed role snapshot for the worker fallback: if this
          // held job is later released to the VPS worker, the Rowboat
          // tool webhook re-checks this bit before allowing a dashboard
          // edit/undo (PR #2302 rework round 1). The bit is the inline
          // path's own manage_aiflows bar, computed from callerRole
          // above, so a staff-initiated turn can never edit through the
          // fallback what inline would refuse.
          canManageAiflows,
          // A later worker handoff keeps this token. The finish trigger
          // releases it when that job reaches done or error. Success, a
          // budget miss, and a thrown turn release from the detached runner.
          turnLeaseToken: heldLease.token
        });
        // The HTTP finally must not drop the thread lease: this turn is
        // still running. The detached runner releases it when the reply is
        // stored, the 240s budget misses, or the turn throws.
        turnLeaseHandoff = true;
        logger.info("dashboard chat: inline turn still running, finishing after the response", {
          businessId: body.businessId,
          threadId: thread.id,
          jobId: job.id,
          turnLeaseHandoff
        });
        after(() =>
          finishDetachedInlineTurn(turnPromise, {
            businessId: body.businessId,
            thread,
            userMsg,
            ownerMessage: body.message,
            hasAttachment: attachment !== null,
            jobId: job.id,
            releaseTurnLease: () => releaseDashboardChatTurn(heldLease),
            alertApplicable,
            alertSaved
          })
        );
        const updated = await listMessages(thread.id);
        return successResponse({
          threadId: thread.id,
          activeThreadId: thread.id,
          mode: "background",
          jobId: job.id,
          userMessageId: userMsg.id,
          messages: serializeChatMessages(updated)
        });
      }

      const outcome = await prepareInlineSettlement(
        raced.result,
        attachment !== null,
        body.businessId
      );
      if (outcome.kind === "reply") {
        return await finishInlineTurn({
          businessId: body.businessId,
          thread,
          userMsg,
          content: guardOwnerAlertReply(outcome.content, {
            applicable: alertApplicable,
            saved: alertSaved
          }),
          drafts: outcome.drafts,
          ownerMessageForCapture: outcome.captureMemory ? body.message : undefined
        });
      }

      // Text failure inside the sync window: the worker enqueue below
      // owns the reply. Attachment and budget misses never reach here.
      logger.warn("dashboard chat: inline turn failed", {
        businessId: body.businessId,
        threadId: thread.id,
        error: raced.result.ok ? undefined : raced.result.error,
        detail: raced.result.ok ? undefined : raced.result.detail
      });
      // A dying primary path must be LOUD: the July 2026 dead-model id
      // (gemini-3.1-flash) demoted every text turn to the worker for weeks
      // with zero signal. Recorded here, emitted after the fall-through
      // enqueue below, so the event fires only for turns that actually
      // reach the worker (attachment turns store an inline failure reply
      // instead, they never demote). Best-effort.
      fallbackReason = "inline_failed";
      fallbackDetail = raced.result.ok
        ? undefined
        : (raced.result.detail ?? raced.result.error);
    }

    // === Worker fallback: enqueue exactly as the pre-inline pipeline ===
    // Both convId and state are gated on hasContinuation rather than
    // blanket forwarded: if the stored convId is "" or whitespace,
    // hasContinuation is already false. Forwarding "" anyway would have
    // the worker call Rowboat with an invalid empty conversationId and
    // fail permanently. (statelessInputMessages is always built now, the
    // worker prefers it; only the convId/state forwarding is gated.)
    // NOTE: the worker still re-checks the spend cap at claim time from
    // live period spend (vps/chat-worker/worker.mjs) and applies the
    // tenant's over_cap_behavior there: local turns run the local model
    // behind the gate and filter, paused turns refuse with the same flat
    // message. That is the backstop for jobs queued before the fuse
    // tripped (an inline failure demotes here after the route already
    // passed it): the route refuses fresh over-cap turns only when the
    // tenant chose pause, the worker handles stale ones per the choice.
    const job = await insertChatJob({
      businessId: body.businessId,
      threadId: thread.id,
      userMessageId: userMsg.id,
      inputMessages,
      statelessInputMessages,
      rowboatConversationId: hasContinuation
        ? thread.rowboat_conversation_id
        : null,
      rowboatState: hasContinuation ? thread.rowboat_state ?? null : null,
      // Same fail-closed role snapshot as the held-job enqueue above:
      // the Rowboat tool webhook re-checks this bit before allowing a
      // dashboard edit/undo on this turn.
      canManageAiflows,
      // The worker still owns this turn after the HTTP response. The
      // job-finish trigger releases the lease when status becomes done or
      // error. The finally below must not release, or a second send could
      // overlap this job.
      turnLeaseToken: heldLease.token
    });
    turnLeaseHandoff = true;

    // The job exists now, so the hand-off is real: log it, unless this
    // was the expected over-cap route (fallbackReason stays null there).
    // Every non-cap worker hand-off lands here, which is what makes a
    // hand-off never invisible.
    if (fallbackReason) {
      void emitInlineFallbackTelemetry(body.businessId, fallbackReason, fallbackDetail);
    }

    // The summarizer runs on the worker side (after the assistant
    // message is persisted). We still need the post-user-message thread
    // state for the response body so the client can render the user's
    // echo + the existing history without an extra GET.
    const updated = await listMessages(thread.id);

    return successResponse({
      threadId: thread.id,
      activeThreadId: thread.id,
      mode: "worker",
      jobId: job.id,
      userMessageId: userMsg.id,
      messages: serializeChatMessages(updated)
    });
  } catch (err) {
    return handleRouteError(err);
  } finally {
    // Inline, refusal, and thrown turns release here, after the assistant
    // reply (when there is one) has been stored. Handoff leaves the lease
    // with the job or the background runner. A failed release only means
    // the next send waits out the expiry; it must not turn a finished
    // reply into a 500.
    if (turnLease && !turnLeaseHandoff) {
      const held = turnLease;
      await releaseDashboardChatTurn(held).catch((releaseErr: unknown) => {
        logger.warn("dashboard chat: turn lease release failed", {
          threadId: held.threadId,
          error: releaseErr instanceof Error ? releaseErr.message : String(releaseErr)
        });
      });
    }
  }
}

/**
 * Email fulfilment (inline success only) plus the shared settlement.
 * A budget miss and an attachment failure become stored replies. Any
 * other text failure is handed to the worker.
 */
async function prepareInlineSettlement(
  inline: InlineTurnResult,
  hasAttachment: boolean,
  businessId: string
): Promise<InlineSettlement> {
  if (!inline.ok) return settlementForInlineResult(inline, hasAttachment);
  // Fulfil any EMAIL_SEND blocks platform-side (same protocol the
  // worker fulfils via the gateway adapter): the send re-checks the
  // Settings toggle authoritatively, and the stored reply is the
  // cleaned text plus honest per-email outcomes.
  const emailOutcome = await fulfillOwnerEmailBlocks({
    businessId,
    content: inline.content,
    source: "dashboard_chat"
  });
  return settlementForInlineResult(
    { ok: true, content: emailOutcome.content, drafts: inline.drafts },
    hasAttachment
  );
}

/**
 * The inline turn outlived the sync window. Persist whatever it settles
 * to, on the job the browser is already polling. A text failure is
 * released back to `queued` so the VPS worker finishes THAT job (no
 * second row). That handoff keeps the thread lease on the job. Every
 * other ending releases it. A thrown turn marks the job error so the
 * poll stops.
 */
async function finishDetachedInlineTurn(
  turnPromise: Promise<InlineTurnResult>,
  ctx: {
    businessId: string;
    thread: DashboardChatThreadRow;
    userMsg: { id: number };
    ownerMessage: string;
    hasAttachment: boolean;
    jobId: string;
    /** Token-matched release. Null only when this request holds no lease. */
    releaseTurnLease: (() => Promise<boolean>) | null;
    /** This turn asked for a standing lead-alert preference. */
    alertApplicable?: boolean;
    /** Standing lead-alert preference saved before the model replied. */
    alertSaved?: boolean;
  }
): Promise<void> {
  let assistantWritten = false;
  // Worker handoff keeps the lease. The job-finish trigger releases it
  // when that job reaches done or error, and claim_chat_job extends it.
  let keepTurnLease = false;
  try {
    const inline = await turnPromise;
    const outcome = await prepareInlineSettlement(inline, ctx.hasAttachment, ctx.businessId);
    if (outcome.kind === "worker") {
      keepTurnLease = true;
      logger.warn("dashboard chat: inline turn failed", {
        businessId: ctx.businessId,
        threadId: ctx.thread.id,
        error: inline.ok ? undefined : inline.error,
        detail: inline.ok ? undefined : inline.detail
      });
      const released = await releaseHeldChatJob(ctx.jobId);
      if (!released) {
        logger.warn("dashboard chat: could not hand the held job to the worker", {
          jobId: ctx.jobId
        });
      } else {
        // The held job is now the worker's, so the hand-off is real: log
        // it. (Emitting before the release would also fire when the
        // release fails and no hand-off happens.)
        void emitInlineFallbackTelemetry(
          ctx.businessId,
          "inline_failed",
          inline.ok ? undefined : (inline.detail ?? inline.error)
        );
      }
      return;
    }
    await finishInlineTurn({
      businessId: ctx.businessId,
      thread: ctx.thread,
      userMsg: ctx.userMsg,
      content: guardOwnerAlertReply(outcome.content, {
        applicable: ctx.alertApplicable === true,
        saved: ctx.alertSaved === true
      }),
      drafts: outcome.drafts,
      ownerMessageForCapture: outcome.captureMemory ? ctx.ownerMessage : undefined,
      awaitPostTasks: true,
      onAssistantWritten: async (assistantMessageId) => {
        // The assistant row is already stored. A stamp failure must not
        // abort the thread bump, summary, or memory capture, and it must
        // not leave the job `processing`: the stale reclaim would hand the
        // same turn to the worker, which would answer again.
        try {
          const stamped = await completeChatJob(ctx.jobId, {
            assistantMessageId,
            drafts: outcome.drafts.length > 0 ? outcome.drafts : null
          });
          if (!stamped) {
            logger.warn("dashboard chat: held job was no longer ours when the reply was ready", {
              jobId: ctx.jobId
            });
          }
        } catch (stampErr) {
          const detail = stampErr instanceof Error ? stampErr.message : String(stampErr);
          logger.warn("dashboard chat: could not stamp the held job done", {
            jobId: ctx.jobId,
            error: detail
          });
          await failHeldChatJob(ctx.jobId, "inline_background_failed", detail).catch((failErr) => {
            logger.warn("dashboard chat: could not mark the held job failed", {
              jobId: ctx.jobId,
              error: failErr instanceof Error ? failErr.message : String(failErr)
            });
          });
        }
        assistantWritten = true;
      }
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    logger.error("dashboard chat: detached inline turn failed", {
      businessId: ctx.businessId,
      jobId: ctx.jobId,
      error: detail
    });
    if (!assistantWritten) {
      await failHeldChatJob(ctx.jobId, "inline_background_failed", detail).catch((failErr) => {
        logger.warn("dashboard chat: could not mark the held job failed", {
          jobId: ctx.jobId,
          error: failErr instanceof Error ? failErr.message : String(failErr)
        });
      });
    }
  } finally {
    if (!keepTurnLease) {
      await releaseBackgroundTurnLease(ctx.releaseTurnLease);
    }
  }
}

/**
 * Persist an inline turn's assistant reply and run the post-turn tasks the
 * worker path performs after its own insert: thread bump, keep-warm touch,
 * rolling-summary check, and (for real model replies) owner-rule memory
 * capture. Returns the POST response. `awaitPostTasks` is for the detached
 * path: that work runs inside `after()`, so a floating promise would be
 * frozen when the callback returns. The in-request path keeps the old
 * fire-and-forget shape (memory capture goes through `after()` itself).
 */
async function finishInlineTurn(args: {
  businessId: string;
  thread: DashboardChatThreadRow;
  userMsg: { id: number };
  content: string;
  drafts: InlineChatDraft[];
  /** The owner's raw message, presence enables memory capture. */
  ownerMessageForCapture?: string;
  /** Detached turns await summary and capture. The in-request path does not. */
  awaitPostTasks?: boolean;
  /** Fires once the assistant row exists, before the slower post tasks. */
  onAssistantWritten?: (assistantMessageId: number) => Promise<void>;
}): Promise<Response> {
  const assistantMsg = await appendMessage(args.thread.id, "assistant", args.content);
  if (args.onAssistantWritten) await args.onAssistantWritten(assistantMsg.id);

  const db = await createSupabaseServiceClient();
  const { error: threadErr } = await db
    .from("dashboard_chat_threads")
    .update({ updated_at: new Date().toISOString() })
    .eq("id", args.thread.id);
  if (threadErr) {
    logger.warn("dashboard chat: thread bump failed", {
      threadId: args.thread.id,
      error: threadErr.message
    });
  }
  // Keep-warm touch at the END of the turn too (worker parity, the enqueue
  // path touches at claim AND completion).
  await touchChatActivity(args.businessId).catch(() => undefined);

  // Rolling-summary check: both turns are persisted, so this sees the
  // complete exchange (the exact ordering the PR #79 worker handoff was
  // built to preserve). Self-healing, a dropped check just runs on the
  // next turn. The in-request path leaves it floating. The detached path
  // awaits it, because after() freezes leftover promises when it returns.
  const summaryTask = (async () => {
    try {
      const freshThread = await getThreadById(args.thread.id);
      if (!freshThread) return;
      const msgs = await listMessages(args.thread.id);
      if (!shouldSummarize(freshThread, msgs.length)) return;
      await summarizeThread(args.businessId, args.thread.id, {
        getThreadById: async () => freshThread,
        listMessages: async () => msgs
      });
    } catch (sumErr) {
      logger.warn("dashboard chat: inline summary check failed", {
        threadId: args.thread.id,
        error: sumErr instanceof Error ? sumErr.message : String(sumErr)
      });
    }
  })();
  if (args.awaitPostTasks) await summaryTask;

  // Owner-rule capture (silent, best-effort, worker parity; see
  // src/lib/dashboard-chat/memory-capture.ts). The in-request path defers
  // via after() so the capture (and the graph ingest it chains into)
  // reliably completes on Vercel. The detached path is already inside
  // after(), and a nested after() throws once the response has flushed,
  // so it awaits the capture directly.
  if (args.ownerMessageForCapture) {
    const captureArgs = {
      businessId: args.businessId,
      ownerMessage: args.ownerMessageForCapture,
      assistantReply: args.content
    };
    if (args.awaitPostTasks) {
      await captureOwnerRuleInline(captureArgs);
    } else {
      scheduleCaptureOwnerRuleInline(captureArgs);
    }
  }

  const updated = await listMessages(args.thread.id);
  return successResponse({
    threadId: args.thread.id,
    activeThreadId: args.thread.id,
    mode: "inline",
    userMessageId: args.userMsg.id,
    assistantMessageId: assistantMsg.id,
    drafts: args.drafts,
    messages: serializeChatMessages(updated)
  });
}

// =====================================================================
// GET / DELETE: unchanged JSON envelope shape
// =====================================================================

export async function loadDashboardChatView(businessId: string) {
  const flags = await loadBusinessFlags(businessId);
  if (!flags) return null;
  const thread = await getActiveThread(businessId);
  const messages = thread ? await listMessages(thread.id) : [];
  // Re-attach the "thinking…" indicator after a refresh / navigation:
  // if the worker is still chewing on the active thread's latest turn,
  // surface the live job id so the client can resume watching it
  // (Realtime + poll) instead of the indicator vanishing on reload.
  const pendingJob = thread ? await getInFlightChatJobForThread(thread.id) : null;
  return {
    threadId: thread?.id ?? null,
    messages: serializeChatMessages(messages),
    isPaused: flags.is_paused,
    customerChannelsEnabled: flags.customer_channels_enabled,
    pendingJob: pendingJob ? { id: pendingJob.id, threadId: pendingJob.thread_id } : null
  };
}

export async function GET(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    const businessId = businessIdFromUrl(request);
    if (!user.isAdmin) await requireBusinessRole(businessId, "operate_messages");

    const view = await loadDashboardChatView(businessId);
    if (!view) return errorResponse("NOT_FOUND", "Business not found");
    return successResponse(view);
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function DELETE(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    const businessId = businessIdFromUrl(request);
    if (!user.isAdmin) await requireBusinessRole(businessId, "operate_messages");

    await deactivateActiveThread(businessId);
    return successResponse({ ok: true });
  } catch (err) {
    return handleRouteError(err);
  }
}
