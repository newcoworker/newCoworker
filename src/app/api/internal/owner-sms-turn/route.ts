/**
 * Owner-operator turn over SMS, the dashboard-chat inline engine, reached
 * from the SMS pipeline.
 *
 * When the business OWNER texts their own business line, the SMS worker
 * historically ran the turn on the Rowboat staff persona, whose tool
 * surface deliberately excludes send_sms (customers must never trigger
 * arbitrary outbound texts), so "can you text Uday a confirmation?" could
 * only escalate via notify_team… straight back to the owner who asked (KYP
 * Ads, Jul 16). The Rowboat tool webhook carries no sender context, so
 * owner-only tools CANNOT be gated safely on that path.
 *
 * This route is the safe path: the platform executes the turn itself
 * (runInlineChatTurn, the same engine, prompt blocks, Settings gates, and
 * action tools as dashboard chat, including send_sms, calendar lifecycle,
 * and list/run AiFlows), with the owner's identity established server-side
 * by the caller (telnyx-sms-inbound already classifies staff_kind="owner"
 * from the owner's known number before the job is queued).
 *
 * A turn that is still running at OWNER_SMS_INLINE_SYNC_MS returns
 * `{ ok: true, accepted: true }` and finishes in `after()`. The reply is
 * cached on the job so the worker's existing send path delivers it. The
 * worker's 75s abort stays a backstop: raising it would blow the 150s Edge
 * ceiling when a failure still falls through to Rowboat.
 *
 * Auth: platform-internal, the SMS worker presents the gateway bearer;
 * verified per-business exactly like the other worker→app calls
 * (gatewayBusinessGuard). POST { businessId, ownerE164, ownerName?, text, jobId }
 * → { ok, reply } | { ok: true, accepted: true } | { ok: false, detail }.
 * ok:false means the worker falls back to the Rowboat staff path, so a
 * platform hiccup never silences the owner.
 */

import { z } from "zod";
import { after, NextResponse } from "next/server";
import { gatewayBusinessGuard } from "@/lib/voice-tools/common";
import { fulfillOwnerEmailBlocks } from "@/lib/dashboard-chat/email-blocks";
import { raceInlineTurn } from "@/lib/dashboard-chat/inline-background";
import { captureOwnerRuleInline } from "@/lib/dashboard-chat/memory-capture";
import { scheduleCaptureOwnerRuleInline } from "@/lib/dashboard-chat/schedule-memory-capture";
import { listMessagesForCustomer } from "@/lib/db/sms-history";
import { logger } from "@/lib/logger";
import {
  OWNER_SMS_FUNCTION_MAX_MS,
  OWNER_SMS_INLINE_SYNC_MS,
  OWNER_SMS_TURN_BUDGET_MS
} from "@/lib/owner-sms/budget";
import { applyDetachedOwnerSmsTurn, type OwnerSmsTurnResult } from "@/lib/owner-sms/settle";
import {
  runOwnerSurfaceTurn,
  type OwnerSurfaceTurnMessage
} from "@/lib/owner-surfaces/run-turn";
import { SMS_SURFACE_BLOCK, ownerTurnSurface } from "@/lib/owner-surfaces/turn-surfaces";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  deferredOwnerAskBlock,
  OWNER_OPERATOR_FALLBACK_MARKER,
  OWNER_OPERATOR_INFLIGHT_MARKER,
  OWNER_OPERATOR_OVER_CAP_MARKER,
  OWNER_SMS_DEFERRED_ASK_LIMIT,
  recordDeferredOwnerAsk
} from "../../../../../supabase/functions/_shared/owner_sms_fallback";
import {
  guardOwnerAlertReply,
  prepareOwnerAlertTurn
} from "../../../../../supabase/functions/_shared/owner_alert_preferences";

export const dynamic = "force-dynamic";
// Next reads this export statically, so it has to be a number literal.
// The model budget stops at 240s. 300s is the function ceiling around it,
// including context load and the cache write after the model returns.
// OWNER_SMS_FUNCTION_MAX_MS / 1000 is that same 300. The check below fails
// the build if the two numbers drift.
export const maxDuration = 300;
if (OWNER_SMS_FUNCTION_MAX_MS / 1000 !== maxDuration) {
  throw new Error("owner SMS maxDuration does not match OWNER_SMS_FUNCTION_MAX_MS");
}

const bodySchema = z.object({
  businessId: z.string().uuid(),
  ownerE164: z.string().min(5).max(32),
  ownerName: z.string().max(200).nullish(),
  text: z.string().trim().min(1).max(4000),
  jobId: z.string().uuid(),
  // The texter's already-resolved zone, sent by the SMS worker (the
  // owner's roster zone when they are on ai_flow_team_members, else the
  // business zone). Absent on older callers, which keep the business
  // zone exactly as before.
  knownZone: z.string().max(100).nullish()
});

type OwnerSmsTurnBody = z.infer<typeof bodySchema>;
type ServiceDb = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Recent owner-thread messages replayed for continuity. */
const OWNER_SMS_TAIL_MESSAGES = 12;

/** Prompt block, budget, gates channel: all of it lives in the registry now. */
const SURFACE = ownerTurnSurface("sms");

// Re-exported for the live-AI e2e suites (kyp-owner-sms-operator,
// beth-delegation, owner-ask-needs-flow-change), which replay the EXACT
// production string and import it from this route.
export { SMS_SURFACE_BLOCK };

type JobPatch = {
  status?: string;
  last_error?: string | null;
  processing_started_at?: string | null;
  rowboat_reply_cached?: string | null;
  customer_e164?: string;
};

async function updateProcessingJob(
  db: ServiceDb,
  jobId: string,
  patch: JobPatch
): Promise<boolean> {
  const { data, error } = await db
    .from("sms_inbound_jobs")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", jobId)
    .eq("status", "processing")
    .select("id");
  if (error) {
    logger.warn("owner-sms-turn: job update failed", { jobId, error: error.message });
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}

async function loadOpenDeferredAsks(
  businessId: string,
  ownerE164: string
): Promise<{ id: string; ask_text: string }[]> {
  try {
    const db = await createSupabaseServiceClient();
    const { data, error } = await db
      .from("owner_sms_deferred_asks")
      .select("id, ask_text")
      .eq("business_id", businessId)
      .eq("owner_e164", ownerE164)
      .is("consumed_at", null)
      .order("created_at", { ascending: true })
      .limit(OWNER_SMS_DEFERRED_ASK_LIMIT);
    if (error) {
      logger.warn("owner-sms-turn: deferred ask read failed", {
        businessId,
        error: error.message
      });
      return [];
    }
    return (data ?? []) as { id: string; ask_text: string }[];
  } catch (err) {
    logger.warn("owner-sms-turn: deferred ask read failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return [];
  }
}

async function consumeDeferredAsks(db: ServiceDb, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const { error } = await db
    .from("owner_sms_deferred_asks")
    .update({ consumed_at: new Date().toISOString() })
    .in("id", [...ids])
    .is("consumed_at", null);
  if (error) {
    logger.warn("owner-sms-turn: deferred ask consume failed", { error: error.message });
  }
}

async function loadOwnerHistory(body: OwnerSmsTurnBody): Promise<OwnerSurfaceTurnMessage[]> {
  const history: OwnerSurfaceTurnMessage[] = [];
  try {
    const messages = await listMessagesForCustomer(body.businessId, body.ownerE164, {
      limit: OWNER_SMS_TAIL_MESSAGES
    });
    // The in-flight inbound job is usually already stored, so the current
    // message would otherwise appear twice (transcript + user turn).
    // Drop trailing inbound copies of it.
    const tail = messages.slice(-OWNER_SMS_TAIL_MESSAGES);
    while (
      tail.length > 0 &&
      tail[tail.length - 1].direction === "inbound" &&
      tail[tail.length - 1].content.trim() === body.text.trim()
    ) {
      tail.pop();
    }
    for (const message of tail) {
      history.push({
        role: message.direction === "inbound" ? "user" : "assistant",
        content: message.content
      });
    }
  } catch (err) {
    logger.warn("owner-sms-turn: transcript read failed", {
      businessId: body.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
  history.push({ role: "user", content: body.text });
  return history;
}

/**
 * History, open asks, and the model call. One promise so a slow transcript
 * read counts against the sync window, not against time after it.
 */
async function runAcceptedOwnerSmsTurn(body: OwnerSmsTurnBody): Promise<OwnerSmsTurnResult> {
  try {
    const history = await loadOwnerHistory(body);
    const open = await loadOpenDeferredAsks(body.businessId, body.ownerE164);
    const included = open
      .filter((row) => row.ask_text.trim().length > 0)
      .slice(0, OWNER_SMS_DEFERRED_ASK_LIMIT);
    const block = deferredOwnerAskBlock(included.map((row) => row.ask_text));
    if (block) {
      const last = history[history.length - 1];
      history[history.length - 1] = {
        role: "user",
        content: `${last.content}\n\n${block}`
      };
    }
    let alertApplicable = false;
    let alertSaved = false;
    try {
      const prefDb = await createSupabaseServiceClient();
      const alertPref = await prepareOwnerAlertTurn({
        businessId: body.businessId,
        message: body.text,
        deferredAsks: included,
        source: "sms",
        db: prefDb as never
      });
      alertApplicable = alertPref.applicable;
      alertSaved = alertPref.saved;
      if (alertPref.prompt) {
        const last = history[history.length - 1];
        history[history.length - 1] = {
          role: "user",
          content: `${last.content}\n\n${alertPref.prompt}`
        };
      }
    } catch (err) {
      logger.warn("owner-sms-turn: standing alert preference skipped", {
        businessId: body.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
    const outcome = await runOwnerSurfaceTurn({
      businessId: body.businessId,
      surfaceKey: "sms",
      // This route is only ever called after telnyx-sms-inbound has
      // classified the sender as the owner from their known number, so the
      // speaker is established server-side before we get here.
      speaker: { kind: "owner", name: body.ownerName ?? null, readFailed: false },
      speakerRef: body.ownerE164,
      history,
      speakerLabel: "Owner",
      userLabel: "SMS from owner",
      // Kept verbatim rather than taking the runner's generic
      // `sms-owner-operator` default: this string is what the MCP bridge
      // files against every tool call made by text, and renaming it would
      // silently split the audit trail at the deploy.
      bridgeUserId: "owner-sms-operator",
      budgetMs: OWNER_SMS_TURN_BUDGET_MS,
      retryEmptyOnce: true,
      // The worker's resolved clock for this texter, so the engine that
      // writes the reply and the guard that checks it use the same zone.
      knownZone: body.knownZone ?? null
    });
    return {
      outcome,
      askText: body.text,
      deferredAskIds: block ? included.map((row) => row.id) : [],
      alertApplicable,
      alertSaved
    };
  } catch (err) {
    logger.error("owner-sms-turn: unexpected error", {
      businessId: body.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return {
      outcome: { kind: "failed", detail: "internal_error", code: "internal_error" },
      askText: body.text,
      deferredAskIds: []
    };
  }
}

async function prepareOwnerSmsReply(
  businessId: string,
  unclipped: string,
  alert: { applicable: boolean; saved: boolean } = { applicable: false, saved: false }
): Promise<{ sms: string; full: string }> {
  // Fulfil EMAIL_SEND blocks BEFORE the SMS clip: the raw JSON must never
  // reach the owner's phone, and a clip applied first could truncate a
  // block into an unparseable fragment that then leaks verbatim.
  const emailOutcome = await fulfillOwnerEmailBlocks({
    businessId,
    content: guardOwnerAlertReply(unclipped, alert),
    source: "sms_assistant"
  });
  return {
    full: emailOutcome.content,
    sms: emailOutcome.content.slice(0, SURFACE.replyMaxChars)
  };
}

function detachedDeps(db: ServiceDb, body: OwnerSmsTurnBody) {
  return {
    requeueReply: async (reply: string, askIds: readonly string[]) => {
      const wrote = await updateProcessingJob(db, body.jobId, {
        rowboat_reply_cached: reply,
        customer_e164: body.ownerE164,
        status: "pending",
        processing_started_at: null,
        last_error: null
      });
      if (!wrote) return false;
      await consumeDeferredAsks(db, askIds);
      return true;
    },
    requeueFallback: async (askText: string) => {
      const wrote = await updateProcessingJob(db, body.jobId, {
        status: "pending",
        processing_started_at: null,
        last_error: OWNER_OPERATOR_FALLBACK_MARKER,
        rowboat_reply_cached: null
      });
      if (!wrote) return false;
      const queued = await recordDeferredOwnerAsk(
        {
          businessId: body.businessId,
          jobId: body.jobId,
          ownerE164: body.ownerE164,
          askText
        },
        {
          insertAsk: async (row) => {
            const { error } = await db.from("owner_sms_deferred_asks").insert(row);
            return { error: error ? { code: error.code, message: error.message } : null };
          },
          insertAlert: async (alert) => {
            const { error } = await db.from("notifications").insert({
              id: crypto.randomUUID(),
              business_id: body.businessId,
              delivery_channel: "dashboard",
              status: "sent",
              kind: alert.kind,
              summary: alert.summary,
              payload: { ...alert.payload, jobId: body.jobId }
            });
            return { error: error ? { code: error.code, message: error.message } : null };
          }
        }
      );
      if (queued === "failed") {
        logger.error("owner-sms-turn: deferred ask was not stored", { jobId: body.jobId });
      }
      return true;
    },
    requeueOverCap: () =>
      updateProcessingJob(db, body.jobId, {
        status: "pending",
        processing_started_at: null,
        last_error: OWNER_OPERATOR_OVER_CAP_MARKER,
        rowboat_reply_cached: null
      }),
    // A direct update, not complete_sms_inbound_job: that RPC rewrites any
    // status and returns void, so a job the worker already finished would
    // be clobbered and we could not tell.
    completeSilent: () =>
      updateProcessingJob(db, body.jobId, {
        status: "done",
        last_error: "staff_mode_off"
      })
  };
}

async function finishDetachedOwnerSmsTurn(
  body: OwnerSmsTurnBody,
  turnPromise: Promise<OwnerSmsTurnResult>
): Promise<void> {
  try {
    const turn = await turnPromise;
    const db = await createSupabaseServiceClient();
    const deps = detachedDeps(db, body);
    if (turn.outcome.kind === "reply") {
      try {
        const prepared = await prepareOwnerSmsReply(body.businessId, turn.outcome.unclipped, {
          applicable: turn.alertApplicable === true,
          saved: turn.alertSaved === true
        });
        // Already inside after(). A nested after() is not reliable, so the
        // capture runs here. It never throws.
        await captureOwnerRuleInline({
          businessId: body.businessId,
          ownerMessage: body.text,
          assistantReply: prepared.full
        });
        const settled = await applyDetachedOwnerSmsTurn(
          {
            ...turn,
            outcome: { kind: "reply", reply: prepared.sms, unclipped: prepared.full }
          },
          deps
        );
        if (settled === "lost") {
          logger.warn("owner-sms-turn: detached reply lost the job", { jobId: body.jobId });
        }
        return;
      } catch (err) {
        logger.error("owner-sms-turn: reply handoff failed", {
          jobId: body.jobId,
          error: err instanceof Error ? err.message : String(err)
        });
        await applyDetachedOwnerSmsTurn(
          {
            outcome: { kind: "failed", detail: "reply_handoff", code: "reply_handoff" },
            askText: body.text,
            deferredAskIds: []
          },
          deps
        );
        return;
      }
    }
    const settled = await applyDetachedOwnerSmsTurn(turn, deps);
    if (settled === "lost") {
      logger.warn("owner-sms-turn: detached turn lost the job", {
        jobId: body.jobId,
        kind: turn.outcome.kind
      });
    }
  } catch (err) {
    logger.error("owner-sms-turn: detached turn failed", {
      jobId: body.jobId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

async function respondReady(
  body: OwnerSmsTurnBody,
  turn: OwnerSmsTurnResult
): Promise<NextResponse> {
  const outcome = turn.outcome;
  if (outcome.kind === "over_cap") {
    // Same fuse posture as the dashboard route: over the shared AI cap
    // this surface refuses (ok:false), and the SMS worker's Rowboat
    // fallback owns the local-model degrade. Not queued.
    return NextResponse.json({ ok: false, detail: "over_cap" });
  }
  if (outcome.kind === "silent") {
    // Unreachable in production, and worth a loud line if it ever fires.
    // telnyx-sms-inbound reads the same coworker_staff_mode row BEFORE
    // queueing and persists a suppressed `done` job when staff replies
    // are off, so this job is never claimed in the first place. Reaching
    // here means the Deno gate and this one disagree, which is a wiring
    // bug rather than a runtime condition.
    logger.error("owner-sms-turn: staff mode off reached the turn route", {
      businessId: body.businessId
    });
    return NextResponse.json({ ok: false, detail: outcome.reason });
  }
  if (outcome.kind === "failed") {
    // The worker queues the text and answers with the honest persona.
    return NextResponse.json({ ok: false, detail: outcome.detail });
  }
  const prepared = await prepareOwnerSmsReply(body.businessId, outcome.unclipped, {
    applicable: turn.alertApplicable === true,
    saved: turn.alertSaved === true
  });
  scheduleCaptureOwnerRuleInline({
    businessId: body.businessId,
    ownerMessage: body.text,
    assistantReply: prepared.full
  });
  const db = await createSupabaseServiceClient();
  await consumeDeferredAsks(db, turn.deferredAskIds);
  return NextResponse.json({ ok: true, reply: prepared.sms });
}

export async function POST(request: Request) {
  let body: OwnerSmsTurnBody;
  try {
    body = bodySchema.parse(await request.json());
  } catch {
    return NextResponse.json({ ok: false, detail: "invalid_body" }, { status: 400 });
  }

  const guard = await gatewayBusinessGuard(request, body.businessId);
  if (guard) return guard;

  const turnPromise = runAcceptedOwnerSmsTurn(body);
  let raced: Awaited<ReturnType<typeof raceInlineTurn<OwnerSmsTurnResult>>>;
  try {
    raced = await raceInlineTurn(turnPromise, OWNER_SMS_INLINE_SYNC_MS);
  } catch (err) {
    logger.error("owner-sms-turn: unexpected error", {
      businessId: body.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return NextResponse.json({ ok: false, detail: "internal_error" }, { status: 500 });
  }

  if (raced.status === "background") {
    try {
      const db = await createSupabaseServiceClient();
      const marked = await updateProcessingJob(db, body.jobId, {
        last_error: OWNER_OPERATOR_INFLIGHT_MARKER
      });
      if (!marked) {
        logger.warn("owner-sms-turn: inflight mark missed", {
          jobId: body.jobId,
          businessId: body.businessId
        });
      }
    } catch (err) {
      logger.warn("owner-sms-turn: inflight mark missed", {
        jobId: body.jobId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
    after(() => finishDetachedOwnerSmsTurn(body, turnPromise));
    return NextResponse.json({ ok: true, accepted: true });
  }

  try {
    return await respondReady(body, raced.result);
  } catch (err) {
    logger.error("owner-sms-turn: unexpected error", {
      businessId: body.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return NextResponse.json({ ok: false, detail: "internal_error" }, { status: 500 });
  }
}
