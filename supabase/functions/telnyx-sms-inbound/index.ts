/**
 * Telnyx Messaging inbound → verify, at-least-once webhook handling, INSERT sms_inbound_jobs (§10).
 * STOP/HELP keywords: auto-reply when TELNYX_API_KEY + messaging env are set (carrier compliance).
 */
import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.45.0";
import { header, verifyTelnyxWebhook } from "../_shared/telnyx_webhook.ts";
import {
  telnyxInboundImages,
  telnyxMessagingParticipants,
  telnyxMessagingPhoneString
} from "../_shared/telnyx_messaging_payload.ts";
import {
  e164LookupValues,
  normalizeE164
} from "../_shared/normalize_e164.ts";
import {
  claimBlockedByOwner,
  claimGateSkipsRun,
  flowDealsInLeadPhone,
  ownerConflictReplyText,
  ownershipLeadPhone
} from "../_shared/ai_flows/claim_owner_gate.ts";
import { isE164, normalizeNanpToE164 } from "../_shared/ai_flows/engine.ts";
import { telemetryRecord } from "../_shared/telemetry.ts";
import {
  applyDoNotContact,
  ensureStopIsDoNotContact,
  matchesExplicitStopRequest,
  resolveInboundIntent
} from "../_shared/do_not_contact.ts";
import { postOwnerManualCorrection } from "../_shared/owner_manual_context.ts";
import {
  applyAssignmentRunBookkeeping,
  assignmentLeadPhones,
  handleOwnerAssignment,
  mergeAssignmentRunRows,
  type AssignmentMember,
  type AssignmentRun
} from "../_shared/owner_assignment.ts";
import {
  edgeIsVpsReadMode,
  edgeReadMovedRows
} from "../_shared/residency.ts";
import {
  SCREENSHOT_REGISTRY_VAR,
  selectScreenshotPaths
} from "../_shared/ai_flows/screenshot_guard.ts";
import { isRecipientOptedOut } from "../_shared/ai_flows/compliance.ts";
import {
  inboundSmsBody,
  isHelpKeyword,
  isRcsInboundPayload,
  isSpanishComplianceKeyword,
  isStartKeyword,
  isStopKeyword,
  rcsInboundAgentId,
  telnyxSendSms
} from "../_shared/telnyx_sms_compliance.ts";
import {
  readTelnyxWebhookRateLimits,
  telnyxWebhookClientIp,
  telnyxWebhookRateAllow
} from "../_shared/telnyx_edge_guard.ts";
// Operational sends (acks, compliance replies, owner forwards) are METERED
// against the tenant's monthly pool like all traffic (Jul 14 2026 policy)
// but never refused, see _shared/sms_operational_meter.ts.
import {
  sendOperationalSms,
  sendQuotaReservedSms
} from "../_shared/sms_operational_meter.ts";
import { smsTextUnits } from "../_shared/sms_text_units.ts";
import {
  internationalGatewayFrom,
  resolveGatewayInboundBusiness
} from "../_shared/sms_international_gateway.ts";
import {
  smsDestinationCountry,
  smsDestinationMultiplier
} from "../_shared/sms_destination_rates.ts";
import { evaluateCustomerChannelGate } from "../_shared/customer_channel_gate.ts";
import { isStaffLeadHandoffQuestion } from "../_shared/staff_lead_question.ts";
import {
  evaluateSmsTrigger,
  flowTriggers,
  isExecutableDefinition
} from "../_shared/ai_flows/engine.ts";
import { buildCorrelationMessages } from "../_shared/ai_flows/correlation_window.ts";
import { resolveFromMatchesRefValues } from "../_shared/ai_flows/contact_ref.ts";
import {
  isPlausibleNamedOfferReply,
  looksLikeTimeframe,
  normalizeOfferReply,
  parseClaimWithTimeframe,
  parseNameThenDigitOfferReply,
  resolveNameFirstOfferReply,
  resolvedNameFirstMatch
} from "../_shared/ai_flows/claim_timeframe.ts";
import {
  ambiguousClaimText,
  ambiguousPassText,
  answerWordAskBackText,
  askBackLabels,
  bareDigitAmbiguityText,
  claimAckText,
  collapseOfferCandidates,
  isOfferAnswerText,
  leadLabelFromVars,
  leadPhoneFromVars,
  matchNamedOfferReply,
  offerReplyKind,
  unmatchedClaimText,
  unmatchedPassText,
  type OfferCandidate,
  type OfferReplyKind
} from "../_shared/ai_flows/offer_identity.ts";
import { ownerDirectAlreadyStoppedText } from "../_shared/ai_flows/owner_direct.ts";
import {
  followUpAckText,
  followUpAmbiguityText,
  followUpNoLeadText,
  followUpCandidatesFrom,
  followUpPendingText,
  followUpRunAmbiguityText,
  followUpRunCandidatesFrom,
  planFollowUpForRun,
  followUpSavedIdentityFrom,
  followUpStaffBlockedText,
  followUpStartInstantIso,
  finishedFollowUpSinceIso,
  fullerLeadName,
  matchFollowUpRun,
  matchFollowUpSavedIdentity,
  matchFollowUpTarget,
  parseFollowUpReply,
  withPendingFollowUp,
  type FollowUpReply,
  type FollowUpRunRow,
  type FollowUpContactRow
} from "../_shared/ai_flows/follow_up_reply.ts";
import {
  fetchFollowUpStopContacts,
  followUpStopTruncatedText,
  handleFollowUpStopReply,
  parseFollowUpStopReply,
  type FollowUpStopCandidate
} from "../_shared/ai_flows/follow_up_stop_reply.ts";
import { flowIsLeadFollowUp } from "../_shared/ai_flows/customer_called.ts";
import {
  contactAliasOrFilter,
  emailContactKey,
  emailIlikePattern,
  isFilterSafeEmail
} from "../_shared/contact_key.ts";
import {
  isBusinessOwnerPhone,
  loadStaffMatcher,
  offerReplyStaffKind,
  ownerAlertNumbers,
  type StaffMatcher
} from "../_shared/ai_flows/staff_numbers.ts";
import { ownerKnowledgeConflictPreemptsDigit } from "../_shared/knowledge_conflict_reply.ts";
import {
  applyPastedContactIdentity,
  saveLeadOnFirstSight
} from "../_shared/ai_flows/lead_contact_sight.ts";
import { followUpStampThenTag } from "../_shared/ai_flows/follow_up_contact_stamp.ts";
import {
  enqueueContactEventRuns,
  holdQueuedContactRunsUntil
} from "../_shared/ai_flows/contact_events.ts";
import { applyGoalEvent } from "../_shared/ai_flows/goal_events.ts";
import { resumeAwaitingReplyRun } from "../_shared/ai_flows/wait_reply_resume.ts";
import { resumeStaffParkedWait } from "../_shared/ai_flows/staff_wait_answer.ts";
import { persistOwnerFallbackDigitAck } from "../_shared/ai_flows/owner_fallback_ack.ts";
import { applyLifecycleStage } from "../_shared/pipelines/lifecycle.ts";
import { pauseRunsOnResponse, stopRunsOnResponse } from "../_shared/ai_flows/response_stop.ts";
import {
  DUPLICATE_DELIVERY_WINDOW_MS,
  inboundAlreadyAnswered,
  normalizeSmsFingerprint
} from "../_shared/sms_auto_responder.ts";
import { reentryBlocked } from "../_shared/ai_flows/reentry.ts";
import { findActiveRunWithTriggerUrl } from "../_shared/ai_flows/trigger_url_dedupe.ts";
import { kickAiFlowWorker, wantsImmediateStart } from "../_shared/ai_flows/worker_kick.ts";
import { parseRouting, type OfferRouting } from "../_shared/ai_flows/routing.ts";
import { withResumeMarkerVar } from "../_shared/ai_flows/branching.ts";
import {
  matchInboundLateClaim,
  type LateClaimCandidate
} from "../_shared/ai_flows/late_claim.ts";
import {
  EXPIRED_CLAIM_WINDOW_MS,
  applyWarmCallRestart,
  armExpiredWarmCallPrompt,
  expiredClaimUnmatchedText,
  expiredOfferClosedNotice,
  expiredWarmCallNotice,
  findArmedWarmCallRestart,
  isWarmCallRestartCommand,
  matchExpiredClaimReply,
  type ExpiredClaimRun
} from "../_shared/ai_flows/expired_claim.ts";
import {
  OFFER_REPLY_DECISION,
  staleOfferDecision,
  type OfferReplyDecision
} from "../_shared/ai_flows/telemetry_decisions.ts";
import {
  classifyStaleOfferReply,
  staleOfferAckText,
  type StaleOfferCandidate
} from "../_shared/ai_flows/stale_offer.ts";
import {
  parseStoredRedraftStepIndex,
  approvalModifyForReply
} from "../_shared/ai_flows/approval_options.ts";
import {
  ambiguousOffersYieldToApproval,
  approvalDecisionAck,
  approvalPromptAtMs,
  approvalSmsEligible,
  claimYieldsToNewerApproval,
  lookupLatestReplyPromptAtMs,
  offerReplyPromptAtMs,
  pickApprovalSmsRun,
  timeOf,
  warmCallClaimAck,
  APPROVAL_SMS_TTL_MS
} from "../_shared/ai_flows/reply_binding.ts";
import {
  delegatedTaskStatus,
  flowRunStatusForDecision,
  TODO_FILE_FAILED_NOTE,
  approvalWhenTasksUnknown,
  looksLikeApprovalCommand,
  parseApprovalCommand,
  openApprovalGates,
  resolveOwnerApprovalReply,
  sortApprovalsNewestFirst,
  taskTableMissing,
  type OpenApproval
} from "../_shared/ai_flows/owner_approval_reply.ts";
import type {
  AiFlowDefinition,
  CorrelationMessage
} from "../_shared/ai_flows/types.ts";
import {
  OWNER_REPLY_PROMPT_SCAN,
  buildOwnerReplyAck,
  chooseOwnerReplyTarget,
  isPromptFresh,
  isRelayableOwnerReply
} from "../_shared/contact_reply_mode.ts";
import {
  claimUnownedLeadAlert,
  findLiveUnownedAlertsFor,
  retireLiveUnownedAlertsForLead,
  type UnownedAlertCandidate
} from "../_shared/unowned_lead_alerts.ts";
import {
  claimBookingOffer,
  findLiveBookingClaimsFor,
  type BookingClaimCandidate
} from "../_shared/booking_claims.ts";

/**
 * Marks an ALERT inside the shared name-matching candidate list. The matcher
 * treats the id as opaque, so a prefix is all that is needed to route the
 * winner back to the right claim path.
 */
const ALERT_CANDIDATE_PREFIX = "alert:";
/** Same trick for broadcast-booking claims (the third "1" class). */
const BOOKING_CANDIDATE_PREFIX = "booking:";

/** How a booking offer reads in ask-backs and acks. */
function bookingClaimLabel(b: BookingClaimCandidate): string {
  const who = b.attendeeName || b.summary || "appointment";
  return `booking: ${who}${b.startLocal ? `, ${b.startLocal}` : ""}`;
}

const MAX_BODY = 256 * 1024;

/** A matched AiFlow plus the trigger-extracted vars for the enqueued run. */
type MatchedAiFlow = {
  id: string;
  def: AiFlowDefinition;
  url: string | null;
  windowText: string;
  /** The alert that started this run, not older alerts still in the window. */
  messageText: string;
};

type AiFlowEval = { suppress: boolean; matched: MatchedAiFlow[] };

/**
 * Evaluate enabled AiFlow triggers for a business against the inbound message
 * plus a correlation window of the sender's recent messages (so a "text then
 * link" two-SMS lead still matches). Pure matching is delegated to the tested
 * engine; this only does the DB reads. NEVER throws, the caller treats any
 * failure as "no flows matched" so the inbound SMS path is never broken.
 */
async function evaluateAiFlows(
  supabase: SupabaseClient<any, any, any>,
  businessId: string,
  current: { from: string; text: string; nowMs: number }
): Promise<AiFlowEval> {
  const { data: flowRows, error: flowErr } = await supabase
    .from("ai_flows")
    .select("id, definition")
    .eq("business_id", businessId)
    .eq("enabled", true)
    .is("deleted_at", null);
  if (flowErr) {
    console.error("ai_flows load", flowErr);
    return { suppress: false, matched: [] };
  }
  const flows = (flowRows ?? []) as Array<{ id: string; definition: unknown }>;
  if (flows.length === 0) return { suppress: false, matched: [] };

  // Widest correlation window any flow asks for (default 10), so a single jobs
  // read serves them all; each flow still filters to its own window in-engine.
  let maxWindow = 10;
  for (const f of flows) {
    const d = f.definition as {
      trigger?: { correlationWindowMinutes?: number };
      triggers?: Array<{ correlationWindowMinutes?: number }>;
    };
    for (const t of [d?.trigger, ...(d?.triggers ?? [])]) {
      const cw = t?.correlationWindowMinutes;
      if (typeof cw === "number" && cw > maxWindow) maxWindow = cw;
    }
  }

  const messages: CorrelationMessage[] = [];
  // Bound the read by the widest window any flow asks for (the cutoff was
  // computed but previously unused), and raise the row cap so a single sender's
  // earlier "text then link" message isn't pushed out of the slice by other
  // senders' traffic before we filter to this sender below.
  const cutoffIso = new Date(current.nowMs - maxWindow * 60_000).toISOString();
  const { data: recentRows } = await supabase
    .from("sms_inbound_jobs")
    .select("payload, created_at")
    .eq("business_id", businessId)
    .gte("created_at", cutoffIso)
    .order("created_at", { ascending: false })
    .limit(200);
  const recent = (recentRows ?? []) as Array<{
    payload: Record<string, unknown>;
    created_at: string;
  }>;
  // Oldest-first so the engine's windowText reads in chronological order.
  for (const row of [...recent].reverse()) {
    const env = row.payload as { data?: { payload?: Record<string, unknown> } };
    const p = env?.data?.payload ?? {};
    const rFrom = normalizeE164(telnyxMessagingPhoneString(p, "from"));
    if (rFrom !== current.from) continue;
    const atMs = Date.parse(row.created_at);
    messages.push({
      text: inboundSmsBody(p),
      from: rFrom,
      atMs: Number.isFinite(atMs) ? atMs : current.nowMs
    });
  }
  // Fold the current inbound into the loaded rows. The webhook persists the job BEFORE evaluation so a sibling
  // "text then link" webhook 35ms later can see it. When the just-persisted row already carries the current
  // text, buildCorrelationMessages stamps that row at the evaluation instant instead of appending a second
  // copy: its created_at trails nowMs by the persist-then-eval gap, and a 0-minute correlation window would
  // otherwise drop it and evaluate an empty window (Clever Cue Text, 122 missed LIVE TRANSFER texts). The
  // stamp never double-counts: the text appears once, last, exactly as an append would place it.
  const correlated = buildCorrelationMessages({
    messages,
    current: { text: current.text, from: current.from },
    nowMs: current.nowMs
  });

  const matched: MatchedAiFlow[] = [];
  for (const f of flows) {
    if (!isExecutableDefinition(f.definition)) continue;
    const def = f.definition;
    // Only SMS triggers react to an inbound text; the flow's other triggers
    // (manual / schedule / email / webhook) are started elsewhere (Run-now
    // route, worker cron sweep, mailbox poller, public flow-events API).
    // OR semantics across the set: the first matching SMS trigger wins.
    for (const trigger of flowTriggers(def)) {
      if (trigger.channel !== "sms") continue;
      // Pre-resolve any from_matches saved-contact refs to live identity values
      // for the pure evaluator. A resolution failure fails CLOSED for this flow
      // only (no entry ⇒ the ref condition can't match), never breaks the
      // inbound path or the other flows.
      let refValues: Map<string, string[]> | undefined;
      try {
        refValues = await resolveFromMatchesRefValues(supabase, businessId, trigger.conditions);
      } catch (e) {
        console.error("ai_flows from_matches ref resolution", e);
        refValues = undefined;
      }
      const res = evaluateSmsTrigger(trigger, { messages: correlated, nowMs: current.nowMs }, refValues);
      if (res.matched) {
        matched.push({
          id: f.id,
          def,
          url: res.url,
          windowText: res.windowText,
          messageText: res.messageText
        });
        break;
      }
    }
  }
  const suppress = matched.some((m) => m.def.options?.suppressDefaultReply === true);
  return { suppress, matched };
}

/**
 * Evaluate AiFlow triggers and enqueue one ai_flow_run per matched flow.
 * The inbound job is already persisted (status pending or Safe Mode done) so a
 * sibling "text then link" webhook can correlate against this row. suppress_reply
 * is stamped after this returns, once we know a suppressing flow actually queued.
 * Fully failure-isolated: never throws, so the inbound SMS path is never broken.
 * Called from BOTH the normal enqueue path and the Safe-Mode forward path, so a
 * lead automation still starts even when the customer reply is handled manually.
 */
/** E.164-normalized, de-duped thread roster (sender + every `to`) for group replies. */
function normalizedParticipants(payload: Record<string, unknown>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of telnyxMessagingParticipants(payload)) {
    const n = normalizeE164(raw);
    if (!n || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

async function evaluateAndEnqueueAiFlows(
  supabase: SupabaseClient<any, any, any>,
  businessId: string,
  ctx: {
    from: string | null;
    to: string;
    eventId: string;
    bodyText: string;
    /** Every E.164 number in the thread (sender + all `to`), for group replies. */
    participants: string[];
    /**
     * First image attachment on an inbound MMS (host pre-pinned to
     * *.telnyx.com). Exposed to flows as {{trigger.image}} so a
     * generate_image step can edit the photo the texter sent.
     */
    image?: { url: string; contentType: string };
  }
): Promise<{ suppressingRunQueued: boolean; suppressingRunIds: string[] }> {
  let evalRes: AiFlowEval = { suppress: false, matched: [] };
  try {
    evalRes = await evaluateAiFlows(supabase, businessId, {
      from: ctx.from ?? "",
      text: ctx.bodyText,
      nowMs: Date.now()
    });
  } catch (e) {
    console.error("ai_flow trigger eval", e);
    return { suppressingRunQueued: false, suppressingRunIds: [] };
  }
  if (evalRes.matched.length === 0) return { suppressingRunQueued: false, suppressingRunIds: [] };

  // A matched flow may run long after Telnyx's media CDN link expires
  // (deferred quiet-hours/timeWindow runs), and suppressed-reply flows never
  // pass through the worker's capture path, so make {{trigger.image}}
  // DURABLE now: store the photo in generated-images and reference the
  // bucket path. Only costs a download when an MMS actually matched a flow.
  // Best-effort: on a store failure fall back to the raw Telnyx URL, which
  // still works for promptly-running flows.
  let triggerImage = "";
  if (ctx.image) {
    triggerImage = ctx.image.url;
    try {
      // No redirects: only the pinned Telnyx host may serve the bytes, a
      // 3xx bouncing elsewhere is a refusal, not a hop (SSRF).
      const res = await fetch(ctx.image.url, { redirect: "manual" });
      if (res.ok) {
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length > 0 && bytes.length <= 10 * 1024 * 1024) {
          const ext =
            ctx.image.contentType === "image/png"
              ? "png"
              : ctx.image.contentType === "image/webp"
                ? "webp"
                : "jpg";
          const path = `${businessId}/${crypto.randomUUID()}.${ext}`;
          const { error: upErr } = await supabase.storage
            .from("generated-images")
            .upload(path, new Blob([bytes], { type: ctx.image.contentType }), {
              contentType: ctx.image.contentType
            });
          if (!upErr) triggerImage = path;
          else console.warn("trigger image store failed", upErr.message);
        }
      }
    } catch (e) {
      console.warn("trigger image capture failed", e instanceof Error ? e.message : e);
    }
  }

  let suppressingRunQueued = false;
  // Runs that own the turn, recorded on the job so the backstop sweep can
  // check whether the owner actually replied or alerted the team.
  const suppressingRunIds: string[] = [];
  // Definitions we actually queued a run for, so the kick below is decided on
  // what will really execute rather than on everything that matched.
  const queuedDefs: Array<{ options?: { startImmediately?: boolean } | null }> = [];
  try {
    for (const m of evalRes.matched) {
      // Re-entry gate: a flow with allowReentry=false never re-enrolls a
      // sender who already has a (non-test) run. Suppression is NOT granted
      // by a blocked enqueue, no run was queued to own the reply.
      if (await reentryBlocked(supabase, businessId, m.id, m.def, ctx.from ?? "")) continue;
      // Same portal URL already running: the "too late" SMS still matches
      // has_url plus the earlier alert in the window. Key off m.url, which is
      // the newest URL in the window. Do not start a second run.
      // 23505 on insert is the atomic close of the 35ms sibling race
      // (unique index on the live trigger URL).
      const activeRun = await findActiveRunWithTriggerUrl(supabase, {
        businessId,
        flowId: m.id,
        url: m.url
      });
      if (activeRun) {
        // The already-running referral owns this turn. A suppressing flow
        // keeps the coworker quiet and records that run as the owner, so
        // the backstop can verify it replied or routed the lead.
        queuedDefs.push(m.def);
        if (m.def.options?.suppressDefaultReply === true) {
          suppressingRunQueued = true;
          if (!suppressingRunIds.includes(activeRun.id)) {
            suppressingRunIds.push(activeRun.id);
          }
        }
        continue;
      }
      const { data: insertedRun, error: runErr } = await supabase.from("ai_flow_runs").insert({
        flow_id: m.id,
        business_id: businessId,
        status: "queued",
        context: {
          trigger: {
            url: m.url,
            windowText: m.windowText,
            messageText: m.messageText,
            from: ctx.from ?? "",
            to: ctx.to,
            // The full thread roster (sender + every `to`). More than two
            // numbers means a group MMS, a send_sms { replyToGroup } step
            // posts back to everyone except our own DID.
            participants: ctx.participants,
            group: ctx.participants.length > 2,
            event_id: ctx.eventId,
            // Photo the texter attached ("" when none): a durable
            // generated-images path (or the raw Telnyx URL when the store
            // failed), consumable by generate_image's inputImageTemplate.
            image: triggerImage
          }
        },
        current_step: 0,
        dedupe_key: ctx.eventId
      }).select("id").single();
      // 23505 = a prior webhook already queued THIS referral (same event id
      // or the live-URL unique index: the sibling of THIS referral, not a
      // later lead). That still counts as queued: the run exists and owns
      // the reply. A later lead with a different newest window URL is a
      // different key and inserts cleanly.
      const queued = !runErr || (runErr as { code?: string }).code === "23505";
      if (runErr && (runErr as { code?: string }).code !== "23505") {
        console.error("ai_flow_runs insert", runErr);
      }
      if (queued) queuedDefs.push(m.def);
      if (queued && m.def.options?.suppressDefaultReply === true) {
        suppressingRunQueued = true;
        let queuedRunId =
          typeof (insertedRun as { id?: unknown } | null)?.id === "string"
            ? (insertedRun as { id: string }).id
            : null;
        if (!queuedRunId) {
          // Duplicate insert (23505): resolve the run that already owns
          // this referral, by dedupe key first, then by the live trigger
          // URL the unique index collided on. A lookup miss still
          // suppresses; the job records an empty owner list and the
          // backstop alerts if no reply or team alert is found.
          const { data: dupRun } = await supabase
            .from("ai_flow_runs")
            .select("id")
            .eq("flow_id", m.id)
            .eq("dedupe_key", ctx.eventId)
            .limit(1)
            .maybeSingle();
          queuedRunId =
            typeof (dupRun as { id?: unknown } | null)?.id === "string"
              ? (dupRun as { id: string }).id
              : null;
          if (!queuedRunId) {
            const urlRun = await findActiveRunWithTriggerUrl(supabase, {
              businessId,
              flowId: m.id,
              url: m.url
            });
            queuedRunId = urlRun?.id ?? null;
          }
        }
        if (queuedRunId && !suppressingRunIds.includes(queuedRunId)) {
          suppressingRunIds.push(queuedRunId);
        }
      }
    }
    await telemetryRecord(supabase, "ai_flow_runs_enqueued", {
      business_id: businessId,
      event_id: ctx.eventId,
      count: evalRes.matched.length,
      suppressed_reply: suppressingRunQueued,
      suppressing_run_ids: suppressingRunIds
    });
  } catch (e) {
    console.error("ai_flow_runs enqueue", e);
  }
  // Start it now rather than at the next tick, for a flow whose lead source
  // withdraws the lead while we wait. One kick per webhook however many runs
  // were queued: the worker claims a batch. Best-effort by contract, and never
  // allowed to affect the reply to Telnyx.
  if (wantsImmediateStart(queuedDefs)) {
    const kicked = await kickAiFlowWorker({
      supabaseUrl: Deno.env.get("SUPABASE_URL") ?? "",
      cronSecret: Deno.env.get("INTERNAL_CRON_SECRET") ?? ""
    });
    await telemetryRecord(supabase, "ai_flow_worker_kicked", {
      business_id: businessId,
      event_id: ctx.eventId,
      accepted: kicked
    });
  }
  return { suppressingRunQueued, suppressingRunIds };
}

/**
 * How long after a lead was last offered/handed back a teammate may still
 * late-claim it with "1". Bounds a stray reply from reviving an ancient lead.
 */
const LATE_CLAIM_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Persist a teammate/owner offer reply (claim "1", pass "2", unclaim "86",
 * "<n>, <eta>", or an owner approval digit) to `sms_inbound_jobs` so it appears
 * in the dashboard Texts thread alongside the offer that prompted it.
 *
 * These replies are intercepted BEFORE the normal inbound path and resume an
 * AiFlow run directly (they must never be treated as customer messages), so
 * without this they never reach the SMS log and the thread shows only the
 * outbound offer. We store a terminal row (`status:'done'`, `suppress_reply`) so
 * the worker never re-processes it, with the confirmation we sent as the durable
 * `assistant_reply_text`, that renders BOTH the teammate's reply and our ack in
 * one conversational unit. Best-effort and idempotent on `telnyx_event_id`
 * (23505 = a Telnyx redelivery already logged it); a failure here never blocks
 * the offer resume that already happened.
 */
async function persistOfferReplyJob(args: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  businessId: string;
  eventId: string;
  envelope: unknown;
  from: string;
  staffKind: "owner" | "team";
  staffName?: string | null;
  /** The confirmation text we actually sent back, or null when none was sent. */
  ackSent: string | null;
}): Promise<void> {
  let staffKind = args.staffKind;
  if (staffKind !== "owner") {
    try {
      const ownerCheck = await isBusinessOwnerPhone(args.supabase, args.businessId, args.from);
      staffKind = offerReplyStaffKind(args.staffKind, ownerCheck.owner && !ownerCheck.readFailed);
    } catch (e) {
      console.error("offer reply owner check", e);
    }
  }
  const ack = args.ackSent && args.ackSent.trim() ? args.ackSent : null;
  // Derive the channel from the stored envelope (rather than threading it
  // through every call site) so staff RCS replies get the right badge in the
  // Texts thread instead of the column default of sms.
  const envPayload =
    ((args.envelope as { data?: { payload?: Record<string, unknown> } })?.data?.payload ??
      {}) as Record<string, unknown>;
  const { error } = await args.supabase.from("sms_inbound_jobs").insert({
    business_id: args.businessId,
    telnyx_event_id: args.eventId,
    payload: args.envelope as Record<string, unknown>,
    status: "done",
    suppress_reply: true,
    reply_decision_final_at: new Date().toISOString(),
    customer_e164: args.from,
    staff_kind: staffKind,
    staff_name: args.staffName?.trim() || null,
    assistant_reply_text: ack,
    outbound_idempotency_key: crypto.randomUUID(),
    channel: isRcsInboundPayload(envPayload) ? "rcs" : "sms"
  });
  if (error && (error as { code?: string }).code !== "23505") {
    console.error("offer reply persist", error);
  }
}

/** The run-row shape the live 1/2 reply paths read and gate their writes on. */
type LiveOfferRun = {
  id: string;
  context: Record<string, unknown> | null;
  revision: number;
  updated_at: string;
};

/**
 * The sender's most recent LIVE offer run, across BOTH offer shapes:
 * single-offer runs match on routing.offered == sender, and BROADCAST runs
 * (route_to_team agentNames, routing.offered stays unset while the offer is
 * live) match when routing.offered_all contains the sender. Spans
 * awaiting_agent AND queued statuses for the same sweep-race reason the
 * bare-digit path documents. When both shapes match, the newest run wins,
 * a human's digit answers their newest offer.
 */
async function findLiveOfferRunFor(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  businessId: string,
  from: string
): Promise<{ run: LiveOfferRun; broadcast: boolean } | null> {
  const baseQuery = () =>
    supabase
      .from("ai_flow_runs")
      .select("id, context, revision, updated_at")
      .eq("business_id", businessId)
      .in("status", ["awaiting_agent", "queued"])
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();
  const [singleRes, broadcastRes] = await Promise.all([
    baseQuery().eq("context->routing->>offered", from),
    baseQuery().filter("context->routing->offered_all", "cs", JSON.stringify([from]))
  ]);
  const single = (singleRes.data as LiveOfferRun | null) ?? null;
  const broadcast = (broadcastRes.data as LiveOfferRun | null) ?? null;
  if (single && broadcast) {
    return Date.parse(single.updated_at) >= Date.parse(broadcast.updated_at)
      ? { run: single, broadcast: false }
      : { run: broadcast, broadcast: true };
  }
  if (single) return { run: single, broadcast: false };
  if (broadcast) return { run: broadcast, broadcast: true };
  return null;
}

/**
 * EVERY live offer out to this sender, newest first, with the lead each one is
 * about. `findLiveOfferRunFor` answers "which run does a digit resolve to";
 * this answers "how many could it have meant", which is what makes a bare "1"
 * safe to question and a "1, <name>" possible to match.
 *
 * Bounded at 10: a teammate juggling more than ten simultaneous leads has a
 * routing problem no reply syntax fixes, and the ask-back text has to stay
 * inside a readable SMS.
 */
const MAX_LIVE_OFFER_CANDIDATES = 10;

async function findLiveOfferRunsFor(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  businessId: string,
  from: string
): Promise<Array<{ run: LiveOfferRun; broadcast: boolean; candidate: OfferCandidate }>> {
  const baseQuery = () =>
    supabase
      .from("ai_flow_runs")
      .select("id, context, revision, updated_at")
      .eq("business_id", businessId)
      .in("status", ["awaiting_agent", "queued"])
      .order("updated_at", { ascending: false })
      .limit(MAX_LIVE_OFFER_CANDIDATES);
  const [singleRes, broadcastRes] = await Promise.all([
    baseQuery().eq("context->routing->>offered", from),
    baseQuery().filter("context->routing->offered_all", "cs", JSON.stringify([from]))
  ]);
  const seen = new Set<string>();
  const out: Array<{ run: LiveOfferRun; broadcast: boolean; candidate: OfferCandidate }> = [];
  const collect = (rows: LiveOfferRun[] | null, broadcast: boolean) => {
    for (const run of rows ?? []) {
      // A run in the claim-consumed window matches BOTH shapes; keep the
      // single-offer reading, which is the one the reply paths act on.
      if (seen.has(run.id)) continue;
      seen.add(run.id);
      const vars = (run.context?.vars ?? {}) as Record<string, unknown>;
      out.push({
        run,
        broadcast,
        candidate: {
          runId: run.id,
          leadLabel: leadLabelFromVars(vars),
          leadPhone: leadPhoneFromVars(vars),
          // What this parked step asks, stamped by the worker: a spoke
          // check's ask-backs use spoke wording, never claim wording.
          spokeCheck: parseRouting(run.context?.routing).spoke_check === true
        }
      });
    }
  };
  collect(singleRes.data as LiveOfferRun[] | null, false);
  collect(broadcastRes.data as LiveOfferRun[] | null, true);
  out.sort((a, b) => Date.parse(b.run.updated_at) - Date.parse(a.run.updated_at));
  return out.slice(0, MAX_LIVE_OFFER_CANDIDATES);
}

/**
 * Consume a reply we deliberately refused to act on because it could have
 * meant more than one lead, texting back the question. Nothing is claimed and
 * every offer stays live, so the teammate can answer at their own pace and
 * the deadlines keep running exactly as they were.
 */
async function consumeAmbiguousOfferReply(args: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  businessId: string;
  from: string;
  ackTo: string;
  eventId: string;
  envelope: unknown;
  telnyxApiKey: string;
  messagingProfileId: string;
  smsFromE164: string;
  text: string;
  /** Telemetry decision; defaults to the ambiguous-reply one. */
  decision?: OfferReplyDecision;
  /** Idempotency-key suffix, so two ask-back kinds never dedupe together. */
  keySuffix?: string;
}): Promise<Response> {
  const { supabase, businessId, from, ackTo, eventId, envelope, telnyxApiKey, smsFromE164 } = args;
  let ackSent: string | null = null;
  const { data: bizRow } = await supabase
    .from("business_telnyx_settings")
    .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
    .eq("business_id", businessId)
    .maybeSingle();
  const biz = bizRow as
    | { telnyx_messaging_profile_id?: string | null; telnyx_sms_from_e164?: string | null }
    | null;
  const ackProfile =
    (biz?.telnyx_messaging_profile_id && biz.telnyx_messaging_profile_id.trim()) ||
    args.messagingProfileId;
  const ackFrom =
    (biz?.telnyx_sms_from_e164 && biz.telnyx_sms_from_e164.trim()) || ackTo || smsFromE164;
  if (telnyxApiKey && ackProfile && from) {
    const send = await sendQuotaReservedSms(supabase, businessId, {
      apiKey: telnyxApiKey,
      messagingProfileId: ackProfile,
      fromE164: ackFrom,
      toE164: from,
      text: args.text,
      idempotencyKey: `${eventId}:${args.keySuffix ?? "offer-reply-ambiguous"}`
    }, { surface: "offer_reply_ack" });
    if (!send.ok) console.error("ambiguous offer reply ack", send.status, send.body.slice(0, 300));
    else ackSent = args.text;
  }
  await persistOfferReplyJob({
    supabase,
    businessId,
    eventId,
    envelope,
    from,
    staffKind: "team",
    ackSent
  });
  await telemetryRecord(supabase, "ai_flow_agent_offer_reply", {
    business_id: businessId,
    event_id: eventId,
    decision: args.decision ?? OFFER_REPLY_DECISION.claim_ambiguous
  });
  return new Response(JSON.stringify({ ok: true, agent_offer: "ambiguous" }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}

/**
 * A bare "1" answering an unowned-lead ALERT rather than an offer.
 *
 * Alerts have no parked run, so none of the offer machinery applies: this
 * claims the alert row itself, stamps the lead's contact to the claimer, and
 * tells the other teammates who were texted so two people do not call the
 * same lead. See `_shared/unowned_lead_alerts.ts` for why the record exists.
 */
async function consumeAlertClaim(args: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  businessId: string;
  from: string;
  ackTo: string;
  eventId: string;
  envelope: unknown;
  telnyxApiKey: string;
  messagingProfileId: string;
  smsFromE164: string;
  candidate: UnownedAlertCandidate;
}): Promise<Response> {
  const { supabase, businessId, from, ackTo, eventId, envelope, telnyxApiKey, smsFromE164 } = args;
  const nowIso = new Date().toISOString();

  // Who is claiming. A number not on the roster can still hold the alert row
  // (the recipients list is what authorizes the reply), so a missing member
  // only means no ownership stamp, never a refused claim.
  const { data: memberRow } = await supabase
    .from("ai_flow_team_members")
    .select("id, name")
    .eq("business_id", businessId)
    .eq("phone_e164", from)
    .maybeSingle();
  const member = (memberRow as { id?: string; name?: string | null } | null) ?? null;

  const outcome = await claimUnownedLeadAlert(supabase, {
    businessId,
    alertId: args.candidate.alertId,
    memberId: member?.id ?? null,
    claimedByE164: from,
    nowIso
  });

  const label = args.candidate.leadLabel || args.candidate.leadE164;
  let text: string;
  const others: string[] = [];
  if (outcome.ok) {
    // Retire every OTHER live alert about the same lead, to the same claimer.
    // Alerts about one lead can pile up (a second reply days later raises a
    // new one), and leaving the siblings claimable would let a second
    // teammate claim one and also be told the lead is theirs.
    await retireLiveUnownedAlertsForLead(supabase, {
      businessId,
      leadE164: outcome.leadE164,
      claimedByE164: from,
      memberId: member?.id ?? null,
      nowIso
    });

    // Ownership so LATER alerts about this lead reach the claimer instead of
    // the business owner. Compare-and-swap on `owner_employee_id is null`:
    // a claim never steals a lead somebody already owns.
    // Tri-state on purpose. "Nobody else owns it" and "I could not find out"
    // must not collapse into the same cheerful answer.
    let ownedByOther: string | null = null;
    let ownerUnknown = false;
    if (member?.id) {
      const { error: ownErr } = await supabase
        .from("contacts")
        .update({ owner_employee_id: member.id, updated_at: nowIso })
        .eq("business_id", businessId)
        .or(`customer_e164.eq.${outcome.leadE164},alias_e164s.cs.{${outcome.leadE164}}`)
        .is("owner_employee_id", null);
      if (ownErr) console.error("alert claim ownership stamp", ownErr);
      // The compare-and-swap is a silent no-op when somebody already owns the
      // contact, and telling the claimer "you've got it" on top of that is
      // how two people end up believing the same thing. Read who actually
      // owns it now and say so.
      // Two plain reads rather than an embedded join: the join syntax needs
      // the FK constraint's exact name, and getting it wrong fails the query
      // silently, which here would mean falsely telling the claimer the lead
      // is theirs. The wrong direction to fail in.
      const { data: ownerRow, error: ownerErr } = await supabase
        .from("contacts")
        .select("owner_employee_id")
        .eq("business_id", businessId)
        .or(`customer_e164.eq.${outcome.leadE164},alias_e164s.cs.{${outcome.leadE164}}`)
        .maybeSingle();
      // Fail SAFE. A read error, or the alias disjunction matching more than
      // one contact (maybeSingle treats that as an error), leaves `data` null,
      // and reading that as "nobody owns it" is exactly the false "you've got
      // it" this block exists to prevent.
      if (ownerErr) {
        console.error("alert claim owner read", ownerErr);
        ownerUnknown = true;
      }
      const ownerId = (ownerRow as { owner_employee_id?: string | null } | null)?.owner_employee_id;
      if (!ownerErr && ownerId && ownerId !== member.id) {
        const { data: ownerMember } = await supabase
          .from("ai_flow_team_members")
          .select("name")
          .eq("id", ownerId)
          .maybeSingle();
        ownedByOther =
          ((ownerMember as { name?: string | null } | null)?.name ?? "").trim() || "a teammate";
      }
    }
    text = ownedByOther
      ? `${label} (${outcome.leadE164}) is already owned by ${ownedByOther}, so nothing changed. Check with them before reaching out.`
      : ownerUnknown
        ? `You've taken ${label} (${outcome.leadE164}), but I could not confirm who owns the lead. Please check the dashboard before reaching out.`
        : `You've got ${label} (${outcome.leadE164}). Please reach out to them now.`;
    const { data: alertRow } = await supabase
      .from("unowned_lead_alerts")
      .select("recipients")
      .eq("id", args.candidate.alertId)
      .maybeSingle();
    // Only stand the others down when this really did become the claimer's
    // lead; if it was already owned, nobody's state changed.
    // Silence for the others only when this really did become the claimer's
    // lead. Uncertain is not a reason to tell four people to stand down.
    if (!ownedByOther && !ownerUnknown) {
      for (const r of ((alertRow as { recipients?: string[] | null } | null)?.recipients ?? [])) {
        if (r && r !== from) others.push(r);
      }
    }
  } else if (outcome.reason === "already_claimed") {
    text = `A teammate already took ${label}, you're all set, no action needed.`;
  } else {
    text = `That lead is no longer available to claim. Nothing has changed.`;
  }

  const { data: bizRow } = await supabase
    .from("business_telnyx_settings")
    .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
    .eq("business_id", businessId)
    .maybeSingle();
  const biz = bizRow as
    | { telnyx_messaging_profile_id?: string | null; telnyx_sms_from_e164?: string | null }
    | null;
  const ackProfile =
    (biz?.telnyx_messaging_profile_id && biz.telnyx_messaging_profile_id.trim()) ||
    args.messagingProfileId;
  const ackFrom =
    (biz?.telnyx_sms_from_e164 && biz.telnyx_sms_from_e164.trim()) || ackTo || smsFromE164;
  let ackSent: string | null = null;
  if (telnyxApiKey && ackProfile && from) {
    const send = await sendQuotaReservedSms(supabase, businessId, {
      apiKey: telnyxApiKey,
      messagingProfileId: ackProfile,
      fromE164: ackFrom,
      toE164: from,
      text,
      idempotencyKey: `${eventId}:alert-claim`
    }, { surface: "alert_claim_ack" });
    if (!send.ok) console.error("alert claim ack", send.status, send.body.slice(0, 300));
    else ackSent = text;
    // Stand-down for everyone else who was texted. Per recipient, so one
    // failed send cannot suppress the rest.
    for (const other of others) {
      const standDown = `${label} was just claimed by a teammate, you're all set, no action needed.`;
      const s2 = await sendQuotaReservedSms(supabase, businessId, {
        apiKey: telnyxApiKey,
        messagingProfileId: ackProfile,
        fromE164: ackFrom,
        toE164: other,
        text: standDown,
        idempotencyKey: `${eventId}:alert-claim-standdown:${other}`
      }, { surface: "alert_claim_standdown" });
      if (!s2.ok) console.error("alert claim stand-down", other, s2.status);
    }
  }

  await persistOfferReplyJob({
    supabase,
    businessId,
    eventId,
    envelope,
    from,
    staffKind: "team",
    ackSent
  });
  await telemetryRecord(supabase, "unowned_lead_alert_claim", {
    business_id: businessId,
    event_id: eventId,
    alert_id: args.candidate.alertId,
    claimed: outcome.ok,
    ...(outcome.ok ? {} : { reason: outcome.reason })
  });
  return new Response(
    JSON.stringify({ ok: true, alert_claim: outcome.ok ? "claimed" : outcome.reason }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

/**
 * A teammate's "1" answering a broadcast BOOKING invite: claim the offer
 * row (the race arbiter), stamp the booking's assignee, ack the winner,
 * and stand the other invitees down. Sibling of consumeAlertClaim; the
 * booking variant has no contact-ownership stamp (a booking assignee is
 * not a lead owner) and no sibling-alert retire (one offer row per
 * booking by construction).
 */
async function consumeBookingClaim(args: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  businessId: string;
  from: string;
  ackTo: string;
  eventId: string;
  envelope: unknown;
  telnyxApiKey: string;
  messagingProfileId: string;
  smsFromE164: string;
  candidate: BookingClaimCandidate;
}): Promise<Response> {
  const { supabase, businessId, from, ackTo, eventId, envelope, telnyxApiKey, smsFromE164 } = args;
  const nowIso = new Date().toISOString();

  // Who is claiming. The recipients list authorizes the reply; a missing
  // roster row only means no assignee stamp, never a refused claim.
  const { data: memberRow } = await supabase
    .from("ai_flow_team_members")
    .select("id, name")
    .eq("business_id", businessId)
    .eq("phone_e164", from)
    .maybeSingle();
  const member = (memberRow as { id?: string; name?: string | null } | null) ?? null;

  const outcome = await claimBookingOffer(supabase, {
    businessId,
    offerId: args.candidate.offerId,
    memberId: member?.id ?? null,
    claimedByE164: from,
    nowIso
  });

  const label = args.candidate.attendeeName || args.candidate.summary || "the booking";
  const when = args.candidate.startLocal ? `, ${args.candidate.startLocal}` : "";
  let text: string;
  const others: string[] = [];
  if (outcome.ok) {
    text = member?.id
      ? `You've got the booking: ${label}${when}. It's on your plate now.`
      : `You've got the booking: ${label}${when}. You are not on the roster, so it stays unassigned in the dashboard.`;
    for (const r of outcome.recipients) {
      if (r && r !== from) others.push(r);
    }
  } else if (outcome.reason === "already_claimed") {
    text = `A teammate already took that booking (${label}${when}), you're all set, no action needed.`;
  } else {
    text = `That booking is no longer open to claim. Nothing has changed.`;
  }

  const { data: bizRow } = await supabase
    .from("business_telnyx_settings")
    .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
    .eq("business_id", businessId)
    .maybeSingle();
  const biz = bizRow as
    | { telnyx_messaging_profile_id?: string | null; telnyx_sms_from_e164?: string | null }
    | null;
  const ackProfile =
    (biz?.telnyx_messaging_profile_id && biz.telnyx_messaging_profile_id.trim()) ||
    args.messagingProfileId;
  const ackFrom =
    (biz?.telnyx_sms_from_e164 && biz.telnyx_sms_from_e164.trim()) || ackTo || smsFromE164;
  let ackSent: string | null = null;
  if (telnyxApiKey && ackProfile && from) {
    const send = await sendQuotaReservedSms(supabase, businessId, {
      apiKey: telnyxApiKey,
      messagingProfileId: ackProfile,
      fromE164: ackFrom,
      toE164: from,
      text,
      idempotencyKey: `${eventId}:booking-claim`
    }, { surface: "booking_claim_ack" });
    if (!send.ok) console.error("booking claim ack", send.status, send.body.slice(0, 300));
    else ackSent = text;
    // Stand-down per recipient, so one failed send cannot suppress the rest.
    for (const other of others) {
      const standDown = `The booking (${label}${when}) was just claimed by a teammate, you're all set, no action needed.`;
      const s2 = await sendQuotaReservedSms(supabase, businessId, {
        apiKey: telnyxApiKey,
        messagingProfileId: ackProfile,
        fromE164: ackFrom,
        toE164: other,
        text: standDown,
        idempotencyKey: `${eventId}:booking-claim-standdown:${other}`
      }, { surface: "booking_claim_standdown" });
      if (!s2.ok) console.error("booking claim stand-down", other, s2.status);
    }
  }

  await persistOfferReplyJob({
    supabase,
    businessId,
    eventId,
    envelope,
    from,
    staffKind: "team",
    ackSent
  });
  await telemetryRecord(supabase, "booking_claim_offer_claim", {
    business_id: businessId,
    event_id: eventId,
    offer_id: args.candidate.offerId,
    claimed: outcome.ok,
    ...(outcome.ok ? {} : { reason: outcome.reason })
  });
  return new Response(
    JSON.stringify({ ok: true, booking_claim: outcome.ok ? "claimed" : outcome.reason }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

/**
 * Broadcast raced-claim guard: on a broadcast run, another offeree's claim may
 * already be in flight (the webhook stamped them into routing.offered /
 * last_event='claim') or finalized (claimed_by) while this sender's reply was
 * in transit. Their digit lost the race and must not overwrite the winner.
 */
function broadcastClaimConflict(routing: OfferRouting, from: string): boolean {
  if (routing.claimed_by && routing.claimed_by !== from) return true;
  if (routing.last_event === "claim" && routing.reply_from !== from) return true;
  if (routing.offered && routing.offered !== from) return true;
  return false;
}

type LiveClaimArgs = {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  businessId: string;
  from: string;
  /** DID the inbound arrived on, safest ack sender fallback. */
  ackTo: string;
  eventId: string;
  /** Full Telnyx webhook envelope, persisted so the reply shows in Texts. */
  envelope: unknown;
  telnyxApiKey: string;
  messagingProfileId: string;
  smsFromE164: string;
  /** The leading reply digit ("1" in "1, 20 min", "2" in "2, out of town"). */
  digit: string;
  /**
   * The comma'd free text (already parsed/trimmed): the stated ETA for a
   * claim, or the pass reason for tryAgentPassWithReason.
   */
  timeframe: string;
  /**
   * The run this reply resolved to when the sender NAMED a lead ("1, Daniel").
   * Set by the caller after matching the comma'd text against the sender's own
   * live offers; absent means "use the newest", the historical behavior.
   */
  resolvedOffer?: { run: LiveOfferRun; broadcast: boolean };
  /**
   * Lead name to confirm back. Set only when the claim was disambiguated, so
   * the sender learns WHICH lead they got. Left unset on an ordinary
   * single-offer claim, which needs no recap.
   */
  ackLeadLabel?: string;
  /** What the acked reply meant: a spoke yes acks differently from a claim. */
  ackKind?: OfferReplyKind;
  /**
   * Pass reason to stamp, when it differs from the comma'd text: a named
   * pass ("2, Jane") carries the lead's name in the timeframe slot, and
   * the name is not a reason.
   */
  passReason?: string;
  /**
   * Reversed "<name>, <digit>" replies: candidate ids the whole-word live
   * match identified. The pass path may only pass one of these runs, never
   * the sender's newest live offer when that is a different lead.
   */
  matchedRunIds?: string[] | null;
};

/**
 * Handle a teammate's "claim WITH a timeframe" reply to a LIVE offer,
 * "1, <eta>" (e.g. "1, 20 min"). Resolves the teammate's currently offered run
 * and finalizes it as a claim with the ETA stamped on routing.claim_timeframe
 * (the worker appends it to the owner's claim notice + the outcome). Returns a
 * Response when consumed, or null when it should fall through to the normal
 * path, either this sender has no live offer, OR the leading digit isn't "1"
 * (the only claim digit). A "2, can't take it" (2 = PASS) therefore never gets
 * mis-recorded as a claim; tryAgentPassWithReason consumes it instead.
 */
async function tryAgentClaimWithTimeframe(args: LiveClaimArgs): Promise<Response | null> {
  const { supabase, businessId, from, eventId, envelope, digit, timeframe } = args;

  const found = args.resolvedOffer ?? (await findLiveOfferRunFor(supabase, businessId, from));
  if (!found) return null;
  const offer = found.run;

  const prevRouting = parseRouting(offer.context?.routing);
  // Only "1" claims. Any other comma'd digit (e.g. "2, can't take it" = pass)
  // falls through so it's never mis-recorded as a claim.
  if (digit !== "1") return null;
  // Ownership gate: a contact that already belongs to another ACTIVE
  // teammate is theirs; refuse with the courteous no instead of splitting
  // one person across two owners (Austin Happ, 2026-08-08).
  {
    const blocked = await contactOwnerBlocking(supabase, businessId, offer.context, from, offer.id);
    if (blocked) return await consumeOwnerBlockedClaim({ ...args, runId: offer.id, ...blocked });
  }
  // Broadcast: a competing offeree's claim already in flight wins; this "1"
  // gets the raced correction so the sender learns they lost.
  if (found.broadcast && broadcastClaimConflict(prevRouting, from)) {
    return await consumeRacedOfferReply({
      ...args,
      telemetryDecision: OFFER_REPLY_DECISION.claim_timeframe_raced
    });
  }
  prevRouting.last_event = "claim";
  prevRouting.reply_from = from;
  prevRouting.claim_timeframe = timeframe;
  // Named reply ("1, <name>") vs a bare answer: the name only picks which
  // lead, it never changes what the reply means (see spoke_check.ts).
  if (args.resolvedOffer) prevRouting.claim_named = true;
  else delete prevRouting.claim_named;
  // Broadcast: stamp the claimer into routing.offered/offered_name so the
  // worker's shared claim finalization sees them exactly like a single-offer
  // claim (offered_all stays intact, the worker reads the LOSING offerees
  // off it to text them a courtesy notice).
  if (found.broadcast) {
    prevRouting.offered = from;
    prevRouting.offered_name = prevRouting.offered_names?.[from] ?? "";
  }
  // A pass_reason stamped by an earlier "2, <reason>" (not yet consumed by the
  // worker) belongs to THAT reply, never let it ride along with this claim.
  delete prevRouting.pass_reason;
  const nextContext = { ...(offer.context ?? {}), routing: prevRouting };
  // Optimistic concurrency: gate on the revision we read (trigger-bumped on
  // every update) so a concurrent first-to-claim yank (or worker mutation)
  // can never be overwritten by this stale routing snapshot.
  const { data: resumed, error: resumeErr } = await supabase
    .from("ai_flow_runs")
    .update({
      status: "queued",
      awaiting_agent_e164: null,
      respond_by_at: null,
      context: nextContext,
      updated_at: new Date().toISOString()
    })
    .eq("id", offer.id)
    .eq("revision", offer.revision)
    .in("status", ["awaiting_agent", "queued"])
    .select("id");
  if (resumeErr) {
    console.error("ai_flow_runs claim+timeframe resume", resumeErr);
    return new Response(JSON.stringify({ ok: false, error: "agent_resume_failed" }), {
      status: 503,
      headers: { "Content-Type": "application/json" }
    });
  }
  if (!resumed || (resumed as unknown[]).length === 0) {
    return await consumeRacedOfferReply({
      ...args,
      telemetryDecision: OFFER_REPLY_DECISION.claim_timeframe_raced
    });
  }
  // Collapse keeps the offer when the same phone also has a live alert.
  // Retire those alerts or a second teammate can still claim one.
  {
    const leadPhone = leadPhoneFromVars(
      (offer.context?.vars ?? {}) as Record<string, unknown>
    );
    if (leadPhone) {
      const { data: claimerRow } = await supabase
        .from("ai_flow_team_members")
        .select("id")
        .eq("business_id", businessId)
        .eq("phone_e164", from)
        .maybeSingle();
      await retireLiveUnownedAlertsForLead(supabase, {
        businessId,
        leadE164: leadPhone,
        claimedByE164: from,
        memberId: (claimerRow as { id?: string } | null)?.id ?? null,
        nowIso: new Date().toISOString()
      });
    }
  }
  // Ordinarily no acknowledgement is texted back: the offer SMS already
  // carried the lead details, so "you've claimed this lead..." only promised a
  // recap that never came. The exception is a claim that had to be
  // disambiguated, the sender picked from several leads by name, and a
  // partial match they cannot see resolve is a guess unless we confirm which
  // one they got. The reply is logged either way so it shows in Texts.
  let ackSent: string | null = null;
  if (args.ackLeadLabel) {
    const { data: bizRow } = await supabase
      .from("business_telnyx_settings")
      .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
      .eq("business_id", businessId)
      .maybeSingle();
    const biz = bizRow as
      | { telnyx_messaging_profile_id?: string | null; telnyx_sms_from_e164?: string | null }
      | null;
    const ackProfile =
      (biz?.telnyx_messaging_profile_id && biz.telnyx_messaging_profile_id.trim()) ||
      args.messagingProfileId;
    const ackFrom =
      (biz?.telnyx_sms_from_e164 && biz.telnyx_sms_from_e164.trim()) ||
      args.ackTo ||
      args.smsFromE164;
    if (args.telnyxApiKey && ackProfile && from) {
      const text = claimAckText(args.ackLeadLabel, args.ackKind);
      const send = await sendQuotaReservedSms(supabase, businessId, {
        apiKey: args.telnyxApiKey,
        messagingProfileId: ackProfile,
        fromE164: ackFrom,
        toE164: from,
        text,
        idempotencyKey: `${eventId}:offer-claim-named`
      }, { surface: "offer_claim_ack" });
      if (!send.ok) console.error("named claim ack", send.status, send.body.slice(0, 300));
      else ackSent = text;
    }
  }
  await persistOfferReplyJob({
    supabase,
    businessId,
    eventId,
    envelope,
    from,
    staffKind: "team",
    ackSent
  });
  await telemetryRecord(supabase, "ai_flow_agent_offer_reply", {
    business_id: businessId,
    run_id: offer.id,
    event_id: eventId,
    decision: OFFER_REPLY_DECISION.claim_timeframe
  });
  return new Response(JSON.stringify({ ok: true, agent_offer: "claimed" }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}

/**
 * Handle a teammate's "pass WITH a reason" reply to a LIVE offer, "2, <reason>"
 * (e.g. "2, out of town"). Only digit "2" is a pass. Resolves the teammate's
 * currently offered run and resumes it as a reject with routing.pass_reason
 * stamped, the worker records the reason in actions_taken and appends it to
 * the owner-fallback notice, so the owner learns WHY the lead bounced. Returns
 * a Response when consumed, or null when this sender has no live offer (or the
 * digit isn't a pass) so the caller falls through.
 */
async function tryAgentPassWithReason(args: LiveClaimArgs): Promise<Response | null> {
  const { supabase, businessId, from, eventId, envelope, digit, timeframe } = args;
  if (digit !== "2") return null;

  // A reversed reply named its lead: pass only a run the whole-word match
  // identified (newest among those), never a different newest live offer.
  const found =
    args.resolvedOffer ??
    (args.matchedRunIds
      ? (await findLiveOfferRunsFor(supabase, businessId, from)).find((o) =>
          args.matchedRunIds?.includes(o.run.id)
        ) ?? null
      : await findLiveOfferRunFor(supabase, businessId, from));
  if (!found) return null;
  const offer = found.run;

  const prevRouting = parseRouting(offer.context?.routing);
  // Broadcast: someone else's claim already in flight, this pass changes
  // nothing (the sender didn't want the lead and it's taken). Log and stop.
  if (found.broadcast && broadcastClaimConflict(prevRouting, from)) {
    return await consumeRacedOfferReply({
      ...args,
      telemetryDecision: OFFER_REPLY_DECISION.reject_raced,
      textBack: false
    });
  }
  prevRouting.last_event = "reject";
  prevRouting.reply_from = from;
  prevRouting.pass_reason = args.passReason ?? timeframe;
  // Broadcast run (offered_all present, regardless of which lookup shape
  // matched): retire just this passer; the offer stays live for the rest
  // (the worker re-parks with the remaining shared deadline, or falls back
  // to the owner when this was the last offeree). A passer who had a still-
  // pending claim (offered stamped to them) is retracting it, clear the
  // pointer so their pass never blocks a competing offeree's "1" and they
  // can't re-claim the lead they just passed on.
  if ((prevRouting.offered_all ?? []).length > 0) {
    prevRouting.offered_all = (prevRouting.offered_all ?? []).filter((p) => p !== from);
    if (prevRouting.offered === from) {
      delete prevRouting.offered;
      delete prevRouting.offered_name;
    }
  }
  const nextContext = { ...(offer.context ?? {}), routing: prevRouting };
  // Same optimistic revision gate as the claim paths: if a first-to-claim
  // yank (or the worker) touched the run first, this stale snapshot must not
  // overwrite it.
  const { data: resumed, error: resumeErr } = await supabase
    .from("ai_flow_runs")
    .update({
      status: "queued",
      awaiting_agent_e164: null,
      respond_by_at: null,
      context: nextContext,
      updated_at: new Date().toISOString()
    })
    .eq("id", offer.id)
    .eq("revision", offer.revision)
    .in("status", ["awaiting_agent", "queued"])
    .select("id");
  if (resumeErr) {
    console.error("ai_flow_runs pass+reason resume", resumeErr);
    return new Response(JSON.stringify({ ok: false, error: "agent_resume_failed" }), {
      status: 503,
      headers: { "Content-Type": "application/json" }
    });
  }
  if (!resumed || (resumed as unknown[]).length === 0) {
    // A raced pass needs no correction text, the sender didn't want the lead
    // and someone/something else already moved it. Log it and stop.
    return await consumeRacedOfferReply({
      ...args,
      telemetryDecision: OFFER_REPLY_DECISION.reject_raced,
      textBack: false
    });
  }
  // No pass acknowledgement is texted back (mirrors the bare "2" path); the
  // reply is still logged so it shows in the dashboard Texts thread.
  await persistOfferReplyJob({
    supabase,
    businessId,
    eventId,
    envelope,
    from,
    staffKind: "team",
    ackSent: null
  });
  await telemetryRecord(supabase, "ai_flow_agent_offer_reply", {
    business_id: businessId,
    run_id: offer.id,
    event_id: eventId,
    decision: OFFER_REPLY_DECISION.reject_reason
  });
  return new Response(JSON.stringify({ ok: true, agent_offer: "rejected" }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}

/**
 * Is this claim blocked because the lead's CONTACT already belongs to a
 * different ACTIVE teammate? Returns the owner's display name and the lead
 * label for the refusal text, or null when the claim may proceed. Fails
 * OPEN (null) on any read error: a broken lookup must never strand a live
 * offer unclaimable.
 *
 * Why (Austin Happ, 2026-08-08): the same person arrived as two leads two
 * seconds apart; Dave claimed the seller half in 53 seconds and Gabrielle
 * claimed the buyer half 28 minutes later, splitting one contact across
 * two teammates. Ownership is written at first claim
 * (assignContactOwnerOnClaim, which never steals), so the contact row is
 * the authority this gate reads.
 */
/**
 * Does the flow behind this run deal in lead phone numbers? The worker asks
 * its in-memory definition (scope.dealsInLeadPhone); the webhook has only a
 * run id, so it reads the same fact from the flow row.
 *
 * Fails CLOSED to `false`, which is not a hole: the caller ORs this with the
 * runtime key check, so a failed read degrades to the older, narrower Danfar
 * behavior rather than to no protection at all.
 */
async function runFlowDealsInLeadPhone(
  supabase: SupabaseClient,
  runId: string
): Promise<boolean> {
  try {
    const { data: runRow } = await supabase
      .from("ai_flow_runs")
      .select("flow_id")
      .eq("id", runId)
      .maybeSingle();
    const flowId = (runRow as { flow_id?: string } | null)?.flow_id;
    if (!flowId) return false;
    const { data: flowRow } = await supabase
      .from("ai_flows")
      .select("definition")
      .eq("id", flowId)
      .maybeSingle();
    return flowDealsInLeadPhone((flowRow as { definition?: unknown } | null)?.definition);
  } catch (e) {
    console.error("runFlowDealsInLeadPhone", e);
    return false;
  }
}

async function contactOwnerBlocking(
  supabase: SupabaseClient,
  businessId: string,
  runContext: Record<string, unknown> | null | undefined,
  from: string,
  runId: string
): Promise<{ ownerName: string; leadLabel: string } | null> {
  try {
    // Owner-direct parks are acknowledgements, never claims. Skip the gate
    // so the owner's "1" reaches ownerDirectResume instead of being refused
    // because a teammate claimed the same contact through a different door
    // (Amy Laidlaw, Robert Braid, 2026-09-02).
    const routing = parseRouting(
      (runContext as { routing?: unknown } | null | undefined)?.routing
    );
    if (claimGateSkipsRun(routing)) return null;
    const vars = ((runContext as { vars?: Record<string, unknown> } | null)?.vars ?? {}) as Record<
      string,
      unknown
    >;
    const trigger = ((runContext as { trigger?: Record<string, unknown> } | null)?.trigger ??
      {}) as Record<string, unknown>;
    // EXACTLY the worker's ownershipContactPhone resolution: when the flow
    // deals in lead phone numbers, ownership binds ONLY to an extracted
    // value; anything else means the lead's number is unknown, never that
    // the sender is the lead (Danfar, 2026-08-10: HomeLight withholds the
    // number pre-claim and the sender is HomeLight's own alert line). Rule
    // shared via ownershipLeadPhone.
    //
    // The definition is the authority, not the variable bag, because a claim
    // can land while the run is still parked at a route_to_team that ran
    // BEFORE the extracting step: on HomeLight that is steps 5 and 6, so the
    // key is absent and the bag looks like a customer-texts-in flow's. That
    // is how a claim stamped a teammate onto HomeLight's alert-line contact
    // and every later referral skipped the race (Amy C., 2026-08-14).
    const hasKey = Object.prototype.hasOwnProperty.call(vars, "lead_phone");
    const rawLead = typeof vars.lead_phone === "string" ? vars.lead_phone.trim() : "";
    const fromVars = rawLead ? (isE164(rawLead) ? rawLead : normalizeNanpToE164(rawLead)) : null;
    const rawTrigger = typeof trigger.from === "string" ? trigger.from.trim() : "";
    const leadPhone = ownershipLeadPhone(
      (await runFlowDealsInLeadPhone(supabase, runId)) || hasKey,
      fromVars,
      rawTrigger && isE164(rawTrigger) ? rawTrigger : null
    );
    if (!leadPhone || leadPhone === from) return null;
    const { data: contact } = await supabase
      .from("contacts")
      .select("owner_employee_id")
      .eq("business_id", businessId)
      .or(`customer_e164.eq.${leadPhone},alias_e164s.cs.{${leadPhone}}`)
      .maybeSingle();
    const ownerId = (contact as { owner_employee_id?: string | null } | null)?.owner_employee_id;
    if (!ownerId) return null;
    const { data: member } = await supabase
      .from("ai_flow_team_members")
      .select("name, phone_e164, active")
      .eq("business_id", businessId)
      .eq("id", ownerId)
      .maybeSingle();
    const m = member as { name?: string | null; phone_e164?: string | null; active?: boolean } | null;
    const owner = m
      ? { phone: m.phone_e164?.trim() ?? "", name: m.name ?? "", active: m.active === true }
      : null;
    if (!claimBlockedByOwner(owner, from)) return null;
    const leadLabel =
      typeof vars.lead_name === "string" && vars.lead_name.trim() ? vars.lead_name.trim() : "";
    return { ownerName: owner!.name || "another teammate", leadLabel };
  } catch (e) {
    console.error("contactOwnerBlocking", e);
    return null;
  }
}

/**
 * Consume a claim refused by the contact-ownership gate: text the refusal
 * (naming the owner), log the reply to the Texts thread, record telemetry,
 * and return 200 so the message never falls through to customer chat. The
 * run itself is untouched: its offer stays live for the owner (or times out
 * to the normal fallback), and the worker's owned-contact short-circuit
 * assigns it to the owner on its next entry.
 */
async function consumeOwnerBlockedClaim(
  args: LiveClaimArgs & { runId: string; ownerName: string; leadLabel: string }
): Promise<Response> {
  const {
    supabase,
    businessId,
    from,
    ackTo,
    eventId,
    envelope,
    telnyxApiKey,
    messagingProfileId,
    smsFromE164,
    runId,
    ownerName,
    leadLabel
  } = args;
  let ackSent: string | null = null;
  const { data: bizRow } = await supabase
    .from("business_telnyx_settings")
    .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
    .eq("business_id", businessId)
    .maybeSingle();
  const biz = bizRow as
    | { telnyx_messaging_profile_id?: string | null; telnyx_sms_from_e164?: string | null }
    | null;
  const ackProfile =
    (biz?.telnyx_messaging_profile_id && biz.telnyx_messaging_profile_id.trim()) ||
    messagingProfileId;
  const ackFrom =
    (biz?.telnyx_sms_from_e164 && biz.telnyx_sms_from_e164.trim()) || ackTo || smsFromE164;
  if (telnyxApiKey && ackProfile && from) {
    const text = ownerConflictReplyText(ownerName, leadLabel);
    const send = await sendQuotaReservedSms(supabase, businessId, {
      apiKey: telnyxApiKey,
      messagingProfileId: ackProfile,
      fromE164: ackFrom,
      toE164: from,
      text,
      idempotencyKey: `${eventId}:owner-conflict`
    }, { surface: "owner_conflict_reply" });
    if (!send.ok) console.error("owner-conflict claim reply", send.status, send.body.slice(0, 300));
    else ackSent = text;
  }
  await persistOfferReplyJob({
    supabase,
    businessId,
    eventId,
    envelope,
    from,
    staffKind: "team",
    ackSent
  });
  await telemetryRecord(supabase, "ai_flow_agent_offer_reply", {
    business_id: businessId,
    run_id: runId,
    event_id: eventId,
    decision: OFFER_REPLY_DECISION.claim_owner_conflict
  });
  return new Response(JSON.stringify({ ok: true, agent_offer: "owner_conflict" }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}

/**
 * Consume a teammate offer reply that LOST an optimistic-concurrency race,
 * the run was mutated (e.g. a first-to-claim yank, a concurrent reply, or the
 * escalation sweep) between our read and our gated write. A raced CLAIM texts
 * the sender a correction (they believe they got the lead and must hear
 * otherwise); a raced PASS is just logged (textBack: false). Always returns a
 * 200 Response, the message was a staff reply either way, never customer chat.
 */
async function consumeRacedOfferReply(
  args: LiveClaimArgs & { telemetryDecision: OfferReplyDecision; textBack?: boolean }
): Promise<Response> {
  const {
    supabase,
    businessId,
    from,
    ackTo,
    eventId,
    envelope,
    telnyxApiKey,
    messagingProfileId,
    smsFromE164,
    telemetryDecision,
    textBack = true
  } = args;
  let ackSent: string | null = null;
  if (textBack) {
    const { data: bizRow } = await supabase
      .from("business_telnyx_settings")
      .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
      .eq("business_id", businessId)
      .maybeSingle();
    const biz = bizRow as
      | { telnyx_messaging_profile_id?: string | null; telnyx_sms_from_e164?: string | null }
      | null;
    const ackProfile =
      (biz?.telnyx_messaging_profile_id && biz.telnyx_messaging_profile_id.trim()) ||
      messagingProfileId;
    const ackFrom =
      (biz?.telnyx_sms_from_e164 && biz.telnyx_sms_from_e164.trim()) || ackTo || smsFromE164;
    if (telnyxApiKey && ackProfile && from) {
      const text = "Thanks, looks like this lead's already been handled.";
      const send = await sendQuotaReservedSms(supabase, businessId, {
        apiKey: telnyxApiKey,
        messagingProfileId: ackProfile,
        fromE164: ackFrom,
        toE164: from,
        text,
        idempotencyKey: `${eventId}:offer-reply-raced`
      }, { surface: "offer_reply_ack" });
      if (!send.ok) console.error("raced offer reply ack", send.status, send.body.slice(0, 300));
      else ackSent = text;
    }
  }
  await persistOfferReplyJob({
    supabase,
    businessId,
    eventId,
    envelope,
    from,
    staffKind: "team",
    ackSent
  });
  await telemetryRecord(supabase, "ai_flow_agent_offer_reply", {
    business_id: businessId,
    event_id: eventId,
    decision: telemetryDecision
  });
  return new Response(JSON.stringify({ ok: true, agent_offer: "raced" }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}

type LateClaimArgs = {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  businessId: string;
  from: string;
  /** DID the inbound arrived on, safest ack/notify sender fallback. */
  ackTo: string;
  eventId: string;
  /** Full Telnyx webhook envelope, persisted so the reply shows in Texts. */
  envelope: unknown;
  telnyxApiKey: string;
  messagingProfileId: string;
  smsFromE164: string;
  /**
   * The leading reply digit, "1" in "1" / "1, 20 min". "1" is the universal
   * claim digit and the only one that late-claims; any other digit never
   * matches, so a comma'd reply meant for something else never re-opens a run.
   */
  digit: string;
  /** Optional ETA the teammate stated ("1, 2 hours" → "2 hours"); "" when none. */
  timeframe?: string;
  /**
   * When this is a number, a matched offer yields (returns null) unless its
   * offer text is strictly newer than this prompt. A bare digit passes the
   * eligible approval's prompt time so an older claim, mine re-ack, or
   * owner-direct ack does not swallow a fresher approval. Named comma
   * claims omit it: the sender named the lead.
   */
  yieldToPromptAtMs?: number | null;
  /**
   * Reversed "<name>, <digit>" replies: candidate ids the whole-word live
   * match identified. Late/expired matching is constrained to these ids
   * and must never rematch the typed name (punctuation flattening could
   * claim a different lead if the matched run vanished between reads).
   */
  matchedRunIds?: string[] | null;
  /**
   * The live strict matcher already judged this named reply against the
   * sender's live offers and it matched none. The late matcher may
   * still resolve a different lapsed lead by name (strictly, for spoke
   * checks), but must decline otherwise so the comma branch's
   * ask-again text, in pass or spoke wording, owns the reply.
   */
  liveNamedNoMatch?: boolean;
  /** Wording kind for the live named no-match ask-again text. */
  namedNoMatchKind?: OfferReplyKind;
};

/**
 * Handle a teammate's retroactive (late) claim, a "1" / "1, <eta>" reply after
 * the offer window lapsed, and the FIRST-TO-CLAIM yank: a bare "1" from a
 * teammate the lead was offered earlier takes over an offer currently live
 * with someone else (on by default; a flow opts out with firstToClaim:false).
 * The yank is bare-"1" only, "1, <eta>" from outside the sender's own window
 * never preempts the active countdown, because stating an ETA means "not right
 * now". Returns a Response when the message was consumed (claimed or
 * already-yours), or null when no eligible offer exists so the caller can fall
 * through to the normal inbound path.
 *
 * Re-opens the most recent route_to_team run this teammate was offered (live or
 * already handed back to the owner) within LATE_CLAIM_WINDOW_MS, rewinds it to
 * the route step (routing.step_index, stamped by the worker on park), and
 * marks routing.late_claim so the worker's claim path notifies the owner and
 * then finalizes WITHOUT replaying later steps. (A yank leaves late_claim
 * unset, post-route steps haven't run, so the flow continues normally.)
 */
async function tryLateClaim(args: LateClaimArgs): Promise<Response | null> {
  const {
    supabase,
    businessId,
    from,
    ackTo,
    eventId,
    envelope,
    telnyxApiKey,
    messagingProfileId,
    smsFromE164,
    digit,
    timeframe
  } = args;
  // An answer word ("1, yes") is not an ETA and names nobody: treat it
  // like a bare "1" so it can never be stamped as the contact ETA on a
  // late claim (Bugbot, PR #2599 round 5).
  const claimTimeframe = isOfferAnswerText(timeframe ?? "")
    ? ""
    : (timeframe ?? "").trim();

  // Sender resolution mirrors the 1/2 ack path: per-tenant settings win, then
  // the DID the message arrived on, then the global from.
  const { data: bizRow } = await supabase
    .from("business_telnyx_settings")
    .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
    .eq("business_id", businessId)
    .maybeSingle();
  const biz = bizRow as
    | { telnyx_messaging_profile_id?: string | null; telnyx_sms_from_e164?: string | null }
    | null;
  const ackProfile =
    (biz?.telnyx_messaging_profile_id && biz.telnyx_messaging_profile_id.trim()) || messagingProfileId;
  const ackFrom = (biz?.telnyx_sms_from_e164 && biz.telnyx_sms_from_e164.trim()) || ackTo || smsFromE164;
  const canAck = Boolean(telnyxApiKey && ackProfile && from);
  // Send the confirmation AND log the teammate's reply (+ our ack) to the Texts
  // thread. Each consumed late-claim return calls this exactly once, so one row
  // is persisted per event; the no-match path returns without calling it (and
  // falls through to the normal inbound path, which logs its own row).
  const ack = async (text: string, keySuffix: string): Promise<void> => {
    let ackSent: string | null = null;
    if (canAck) {
      const send = await sendQuotaReservedSms(supabase, businessId, {
        apiKey: telnyxApiKey,
        messagingProfileId: ackProfile,
        fromE164: ackFrom,
        toE164: from,
        text,
        idempotencyKey: `${eventId}:${keySuffix}`
      }, { surface: "late_claim_ack" });
      if (!send.ok) console.error("late-claim ack reply", send.status, send.body.slice(0, 300));
      else ackSent = text;
    }
    await persistOfferReplyJob({
      supabase,
      businessId,
      eventId,
      envelope,
      from,
      staffKind: "team",
      ackSent
    });
  };
  // Log the teammate's reply to the Texts thread WITHOUT texting any
  // confirmation back. Used for successful/idempotent claims: the offer SMS
  // already carried the lead details, so a "you've got this lead" ack only
  // promised a recap that never came. `ack` (which DOES text) is still used for
  // negative outcomes like losing the claim race.
  const logReply = (): Promise<void> =>
    persistOfferReplyJob({
      supabase,
      businessId,
      eventId,
      envelope,
      from,
      staffKind: "team",
      ackSent: null
    });

  // Recent route_to_team runs for this business (route steps stamp
  // context.routing). updated_at order is only a fetch order: the matcher
  // measures the late-claim window from the offer end, not from this column,
  // and a weekly ladder touch must not hide a grace offer or revive a closed
  // one. 100 rows leaves room for those touches. Filter to context.routing
  // IS NOT NULL so unrelated runs don't consume the cap.
  // Include awaiting_approval: after the owner fallback the worker can advance
  // past route_to_team and park a LATER step on an approval gate. That run is
  // hard-closed for late claim, but it still has to be visible so a named
  // reply can be told the lead moved on instead of claiming a different one.
  // respond_by_at is the single-offer deadline column, used as the clock only
  // while the run is still parked on the route step.
  const { data: rows } = await supabase
    .from("ai_flow_runs")
    .select(
      "id, status, context, awaiting_agent_e164, current_step, updated_at, revision, respond_by_at"
    )
    .eq("business_id", businessId)
    .in("status", ["done", "awaiting_agent", "queued", "awaiting_approval"])
    .not("context->routing", "is", null)
    .order("updated_at", { ascending: false })
    .limit(100);
  const candidates = (rows as LateClaimCandidate[] | null) ?? [];

  // Name resolution, bucket precedence (live → late → yank → mine) and the
  // other-surface guard live in the unit-tested matcher. Both call sites of
  // this function (comma'd "1, <text>" and a bare digit) share it, so a lone
  // grace lead cannot be confirmed while an alert, a booking invite, or a
  // live offer outside this scan is still pending. A failed surface read
  // counts as pending.
  const resolved = await matchInboundLateClaim({
    supabase,
    businessId,
    candidates,
    from,
    digit,
    timeframe: claimTimeframe,
    nowMs: Date.now(),
    windowMs: LATE_CLAIM_WINDOW_MS,
    matchedRunIds: args.matchedRunIds,
    liveNamedNoMatch: args.liveNamedNoMatch
  });
  // The typed name fits two of the sender's lapsed leads. Ask rather than
  // guess, exactly as the live path does: handing the wrong lead to the wrong
  // agent is the failure this whole mechanism exists to prevent.
  // A bare "1" yields when every one of those offer texts is older than or
  // equal to the eligible approval. A named claim does not carry the clock
  // fields, so it still asks.
  if (resolved.outcome === "ambiguous") {
    if (
      typeof args.yieldToPromptAtMs === "number" &&
      typeof resolved.unknownOfferClock === "boolean" &&
      ambiguousOffersYieldToApproval({
        offerPromptAtMs: resolved.offerPromptAtMs ?? [],
        unknownOfferClock: resolved.unknownOfferClock,
        approvalPromptAtMs: args.yieldToPromptAtMs
      })
    ) {
      return null;
    }
    return await consumeAmbiguousOfferReply({
      supabase,
      businessId,
      from,
      ackTo,
      eventId,
      envelope,
      telnyxApiKey,
      messagingProfileId,
      smsFromE164,
      text: ambiguousClaimText(resolved.labels)
    });
  }
  // Named a lead that is not among the claimable ones. A warm call past
  // the 24h window is not in this scan, so look there before saying the
  // name is unknown: another recent lead would otherwise swallow
  // "1, Fred Stewart". If that search declines, say what they can still
  // take. Never fall through after that: downstream would stamp the name
  // as an ETA and claim their most-recently-touched lead.
  if (resolved.outcome === "unmatched") {
    const expiredHandled = await tryExpiredClaim({
      supabase,
      businessId,
      from,
      ackTo,
      eventId,
      envelope,
      telnyxApiKey,
      messagingProfileId,
      smsFromE164,
      digit,
      timeframe: claimTimeframe,
      matchedRunIds: args.matchedRunIds
    });
    if (expiredHandled) return expiredHandled;
    return await consumeAmbiguousOfferReply({
      supabase,
      businessId,
      from,
      ackTo,
      eventId,
      envelope,
      telnyxApiKey,
      messagingProfileId,
      smsFromE164,
      // A named pass that found its lead already claimed answers in
      // pass wording, still naming who took it.
      text:
        digit === "2"
          ? unmatchedPassText(
              resolved.query,
              resolved.labels,
              args.namedNoMatchKind ?? "mixed",
              resolved.claimedElsewhere
            )
          : unmatchedClaimText(
              resolved.query,
              resolved.labels,
              resolved.claimedElsewhere,
              args.namedNoMatchKind ?? "claim"
            ),
      decision: OFFER_REPLY_DECISION.claim_name_unmatched,
      keySuffix: "offer-reply-unmatched"
    });
  }
  if (resolved.outcome !== "match") return null;
  const matched = resolved.match;
  const match = matched.row;
  const isLate = matched.kind === "late";
  const isYank = matched.kind === "yank";
  const matchStepIndex = matched.stepIndex;
  // The comma'd text named this lead, so it is NOT an ETA. Leaving it in the
  // timeframe slot texts the owner "ETA to contact lead: Aurora Anthony" and
  // zeroes claimed_agent_eta_minutes, which also disables the first-to-claim
  // yank. Mirrors `effectiveTimeframe = ""` on the live path.
  const effectiveTimeframe = matched.namedLabel ? "" : claimTimeframe;

  // A bare "1" can also be the owner's approval digit. The claim wins only
  // when its offer text is strictly newer than that prompt. This runs
  // before the mine and owner-direct acks, and before any reopen.
  if (typeof args.yieldToPromptAtMs === "number") {
    const offerRouting = parseRouting(match.context?.routing);
    if (
      claimYieldsToNewerApproval({
        offerPromptAtMs: offerReplyPromptAtMs({
          lastOfferSmsAtMs: offerRouting.last_offer_sms_at_ms,
          updatedAt: match.updated_at,
          kind: matched.kind
        }),
        approvalPromptAtMs: args.yieldToPromptAtMs,
        missingOfferClockYields: true
      })
    ) {
      return null;
    }
  }

  if (matched.kind === "mine") {
    // Re-ack a duplicate claim so the sender gets positive feedback (this path
    // now also consumes a repeat bare "1", which the stale-offer ack used to
    // answer). Idempotent, nothing is re-opened.
    await ack(
      "You've already got this lead, it's yours. Reply 86 if you need to release it.",
      "late-claim-mine"
    );
    await telemetryRecord(supabase, "ai_flow_agent_offer_reply", {
      business_id: businessId,
      run_id: match.id,
      event_id: eventId,
      decision: OFFER_REPLY_DECISION.late_claim_repeat
    });
    return new Response(JSON.stringify({ ok: true, agent_offer: "already_claimed" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }

  if (matched.kind === "owner_ack") {
    const vars = ((match.context as { vars?: Record<string, unknown> } | null)?.vars ??
      {}) as Record<string, unknown>;
    await ack(ownerDirectAlreadyStoppedText(leadLabelFromVars(vars)), "owner-direct-ack");
    await telemetryRecord(supabase, "ai_flow_agent_offer_reply", {
      business_id: businessId,
      run_id: match.id,
      event_id: eventId,
      decision: OFFER_REPLY_DECISION.owner_direct_ack
    });
    return new Response(JSON.stringify({ ok: true, agent_offer: "owner_direct_ack" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }

  // Resolve the teammate's roster name so the owner's claimed-notify reads
  // "<name> claimed …" (offered_name was cleared on the owner fallback).
  const { data: memberRow } = await supabase
    .from("ai_flow_team_members")
    .select("id, name")
    .eq("business_id", businessId)
    .eq("phone_e164", from)
    .maybeSingle();
  const memberName = (memberRow as { id?: string; name?: string } | null)?.name ?? "";
  const memberId = (memberRow as { id?: string; name?: string } | null)?.id ?? null;

  // Ownership gate: late and yank claims are still claims; a contact owned
  // by another active teammate is refused the same way a live claim is.
  {
    const blocked = await contactOwnerBlocking(supabase, businessId, match.context, from, match.id);
    if (blocked) {
      await ack(ownerConflictReplyText(blocked.ownerName, blocked.leadLabel), "owner-conflict");
      await telemetryRecord(supabase, "ai_flow_agent_offer_reply", {
        business_id: businessId,
        run_id: match.id,
        event_id: eventId,
        decision: OFFER_REPLY_DECISION.claim_owner_conflict
      });
      return new Response(JSON.stringify({ ok: true, agent_offer: "owner_conflict" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
  }

  const routing = parseRouting(match.context!.routing);
  // First-to-claim yank: retire the teammate whose live window we're taking
  // over into `tried`, they stay recognized by the stale-offer classifier
  // ("<name> picked it up") and are never re-offered this lead.
  if (isYank) {
    const prevOffered = routing.offered ?? "";
    const tried = routing.tried ?? [];
    if (prevOffered && !tried.includes(prevOffered)) tried.push(prevOffered);
    routing.tried = tried;
  }
  routing.last_event = "claim";
  routing.reply_from = from;
  routing.offered = from;
  // Same named-vs-bare distinction as the live path (see spoke_check.ts).
  if (matched.namedLabel) routing.claim_named = true;
  else delete routing.claim_named;
  if (memberName) routing.offered_name = memberName;
  // ETA the teammate stated ("1, 2 hours") → the worker appends it to the owner's
  // claim notice. Cleared when none so a re-claim never carries a stale ETA.
  if (effectiveTimeframe) routing.claim_timeframe = effectiveTimeframe;
  else delete routing.claim_timeframe;
  // Same for a pass_reason from an earlier "2, <reason>": it belongs to that
  // reply, never to this late claim.
  delete routing.pass_reason;
  // late_claim flags a run whose post-route steps ALREADY ran (see matcher):
  // the worker re-runs just the route claim/notify and then ends, so
  // email/browse/notify aren't replayed. A still-live offer is left unflagged
  // and continues the flow exactly like an on-time "1" claim.
  if (isLate) routing.late_claim = true;
  const stepIndex = matchStepIndex;
  // The rewind moves current_step outside the worker's loop: restore the
  // resume marker to the route step (edit-proof relocation), or drop a stale
  // one on legacy runs that predate route_step_id.
  const nextContext = withResumeMarkerVar(
    { ...(match.context ?? {}), routing },
    routing.route_step_id ?? null
  );

  // Optimistic concurrency: gate the reopen on the revision we read (a DB
  // trigger bumps it on EVERY update). Two teammates can both reply before
  // claimed_by is set; the FIRST write wins (it bumps revision, so the second
  // matches no row) instead of both overwriting routing and both being told
  // they got the lead. .select() lets us see whether we won.
  const { data: reopened, error: reopenErr } = await supabase
    .from("ai_flow_runs")
    .update({
      status: "queued",
      current_step: stepIndex,
      awaiting_agent_e164: null,
      respond_by_at: null,
      claimed_at: null,
      // Clear any stale quiet-hours deferral from an earlier park; otherwise
      // claim_ai_flow_runs would skip this run until that future time and the
      // claim/owner-notify would lag behind the teammate's immediate ack.
      earliest_claim_at: null,
      context: nextContext,
      updated_at: new Date().toISOString()
    })
    .eq("id", match.id)
    .eq("revision", match.revision)
    .in("status", ["done", "awaiting_agent", "queued", "awaiting_approval"])
    .select("id");
  if (reopenErr) {
    console.error("ai_flow_runs late-claim reopen", reopenErr);
    return new Response(JSON.stringify({ ok: false, error: "late_claim_failed" }), {
      status: 503,
      headers: { "Content-Type": "application/json" }
    });
  }
  if (!reopened || (reopened as unknown[]).length === 0) {
    // Lost the race, a concurrent "86" or the worker mutated the row first.
    // Consume the message (it's still a teammate reply, never a customer text)
    // but don't claim a second time.
    await ack("Thanks, looks like this lead's already been handled.", "late-claim-race");
    await telemetryRecord(supabase, "ai_flow_agent_offer_reply", {
      business_id: businessId,
      run_id: match.id,
      event_id: eventId,
      decision: OFFER_REPLY_DECISION.late_claim_raced
    });
    return new Response(JSON.stringify({ ok: true, agent_offer: "late_claim_raced" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }

  {
    const leadPhone = leadPhoneFromVars(
      (match.context?.vars ?? {}) as Record<string, unknown>
    );
    if (leadPhone) {
      await retireLiveUnownedAlertsForLead(supabase, {
        businessId,
        leadE164: leadPhone,
        claimedByE164: from,
        memberId,
        nowIso: new Date().toISOString()
      });
    }
  }

  // A warm call names the lead and says the call is starting. A named team
  // claim confirms which lead was taken. Everything else stays silent
  // (`logReply`): the offer SMS already carried the lead details. Exactly
  // one of these persists the reply job.
  if (routing.warm_call === true) {
    const vars = ((match.context as { vars?: Record<string, unknown> } | null)?.vars ??
      {}) as Record<string, unknown>;
    const named = typeof routing.warm_call_lead === "string" ? routing.warm_call_lead : "";
    await ack(warmCallClaimAck(named.trim() || leadLabelFromVars(vars)), "warm-call-claim");
  } else if (resolved.ackLabel) await ack(claimAckText(resolved.ackLabel), "late-claim-named");
  else await logReply();
  await telemetryRecord(supabase, "ai_flow_agent_offer_reply", {
    business_id: businessId,
    run_id: match.id,
    event_id: eventId,
    decision: isLate
      ? OFFER_REPLY_DECISION.late_claim
      : isYank
        ? OFFER_REPLY_DECISION.first_to_claim
        : OFFER_REPLY_DECISION.late_option_live
  });
  return new Response(JSON.stringify({ ok: true, agent_offer: "late_claimed" }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}

/**
 * Statuses an expired-claim scan and its compare-and-swap may touch.
 * awaiting_call is left out so a live call is never rewound.
 */
const EXPIRED_CLAIM_RUN_STATUSES = [
  "done",
  "awaiting_agent",
  "queued",
  "awaiting_approval",
  "awaiting_reply"
];

/**
 * Recent routed runs for the expired-claim search and the CALL restart.
 * A query error fails open (null): the caller must not invent a match.
 */
async function loadRecentRoutedRuns(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  businessId: string,
  nowMs: number
): Promise<ExpiredClaimRun[] | null> {
  const sinceIso = new Date(nowMs - EXPIRED_CLAIM_WINDOW_MS).toISOString();
  const { data, error } = await supabase
    .from("ai_flow_runs")
    .select("id, context, awaiting_agent_e164, updated_at, revision")
    .eq("business_id", businessId)
    .in("status", EXPIRED_CLAIM_RUN_STATUSES)
    .not("context->routing", "is", null)
    .gte("updated_at", sinceIso)
    .order("updated_at", { ascending: false })
    .limit(100);
  if (error) {
    console.error("expired claim run scan", error);
    return null;
  }
  return (data as ExpiredClaimRun[] | null) ?? [];
}

type ExpiredClaimHandlerArgs = {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  businessId: string;
  from: string;
  ackTo: string;
  eventId: string;
  envelope: unknown;
  telnyxApiKey: string;
  messagingProfileId: string;
  smsFromE164: string;
  digit: string;
  timeframe: string;
  /** Reversed-reply constraint, see LateClaimArgs.matchedRunIds. */
  matchedRunIds?: string[] | null;
};

/**
 * "1, <name>" after the 24h late window. A warm call inside 7 days is armed
 * for CALL. Anything else that still names an expired offer is closed
 * without a restart. "none" leaves the reply for the owner ask or the
 * live unmatched copy.
 */
async function tryExpiredClaim(args: ExpiredClaimHandlerArgs): Promise<Response | null> {
  if (args.digit !== "1") return null;
  const typed = args.timeframe.trim();
  if (!typed || looksLikeTimeframe(typed) || isOfferAnswerText(typed)) return null;
  const nowMs = Date.now();
  const loaded = await loadRecentRoutedRuns(args.supabase, args.businessId, nowMs);
  const resolved = matchExpiredClaimReply({
    runs: loaded ?? [],
    from: args.from,
    digit: args.digit,
    timeframe: typed,
    nowMs,
    matchedRunIds: args.matchedRunIds
  });
  if (resolved.outcome === "none") return null;
  if (resolved.outcome === "ambiguous") {
    return await consumeAmbiguousOfferReply({
      supabase: args.supabase,
      businessId: args.businessId,
      from: args.from,
      ackTo: args.ackTo,
      eventId: args.eventId,
      envelope: args.envelope,
      telnyxApiKey: args.telnyxApiKey,
      messagingProfileId: args.messagingProfileId,
      smsFromE164: args.smsFromE164,
      text: ambiguousClaimText(resolved.labels),
      decision: OFFER_REPLY_DECISION.expired_claim_ambiguous,
      keySuffix: "expired-claim-ambiguous"
    });
  }
  const hit = resolved.hit;
  let text = expiredOfferClosedNotice(hit.label, hit.expiredAtMs);
  let decision: OfferReplyDecision = OFFER_REPLY_DECISION.expired_offer_closed;
  let keySuffix = "expired-offer-closed";
  if (resolved.outcome === "warm") {
    const routing = parseRouting(hit.run.context?.routing);
    armExpiredWarmCallPrompt(routing, args.from, nowMs);
    const nextContext = { ...(hit.run.context ?? {}), routing };
    const { data: armed, error: armErr } = await args.supabase
      .from("ai_flow_runs")
      .update({
        context: nextContext,
        updated_at: new Date().toISOString()
      })
      .eq("id", hit.run.id)
      .eq("revision", hit.run.revision)
      .in("status", EXPIRED_CLAIM_RUN_STATUSES)
      .select("id");
    if (armErr) {
      console.error("expired warm call arm", armErr);
      return new Response(JSON.stringify({ ok: false, error: "expired_claim_failed" }), {
        status: 503,
        headers: { "Content-Type": "application/json" }
      });
    }
    if (armed && (armed as unknown[]).length > 0) {
      text = expiredWarmCallNotice(hit.label, hit.expiredAtMs);
      decision = OFFER_REPLY_DECISION.expired_warm_call;
      keySuffix = "expired-warm-call";
    }
  }
  return await consumeAmbiguousOfferReply({
    supabase: args.supabase,
    businessId: args.businessId,
    from: args.from,
    ackTo: args.ackTo,
    eventId: args.eventId,
    envelope: args.envelope,
    telnyxApiKey: args.telnyxApiKey,
    messagingProfileId: args.messagingProfileId,
    smsFromE164: args.smsFromE164,
    text,
    decision,
    keySuffix
  });
}

type WarmCallRestartArgs = {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  businessId: string;
  from: string;
  ackTo: string;
  eventId: string;
  envelope: unknown;
  telnyxApiKey: string;
  messagingProfileId: string;
  smsFromE164: string;
  /** Already passed through normalizeOfferReply. */
  body: string;
};

/**
 * CALL after the expired warm-call notice. Rewinds the armed run onto the
 * warm-call step with last_event claim, which is the worker's
 * call-owner-then-connect path. A missing arm falls through.
 */
async function tryWarmCallRestart(args: WarmCallRestartArgs): Promise<Response | null> {
  if (!isWarmCallRestartCommand(args.body)) return null;
  const {
    supabase,
    businessId,
    from,
    ackTo,
    eventId,
    envelope,
    telnyxApiKey,
    messagingProfileId,
    smsFromE164
  } = args;
  const nowMs = Date.now();
  const loaded = await loadRecentRoutedRuns(supabase, businessId, nowMs);
  if (loaded == null) {
    return new Response(JSON.stringify({ ok: false, error: "warm_call_restart_failed" }), {
      status: 503,
      headers: { "Content-Type": "application/json" }
    });
  }
  const run = findArmedWarmCallRestart({ runs: loaded, from, nowMs });
  if (!run) return null;
  const routing = parseRouting(run.context?.routing);
  const stepIndex = applyWarmCallRestart(routing, from);
  if (stepIndex == null) return null;

  const { data: bizRow } = await supabase
    .from("business_telnyx_settings")
    .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
    .eq("business_id", businessId)
    .maybeSingle();
  const biz = bizRow as
    | { telnyx_messaging_profile_id?: string | null; telnyx_sms_from_e164?: string | null }
    | null;
  const ackProfile =
    (biz?.telnyx_messaging_profile_id && biz.telnyx_messaging_profile_id.trim()) ||
    messagingProfileId;
  const ackFrom =
    (biz?.telnyx_sms_from_e164 && biz.telnyx_sms_from_e164.trim()) || ackTo || smsFromE164;
  const canAck = Boolean(telnyxApiKey && ackProfile && from);
  const ack = async (text: string, keySuffix: string): Promise<void> => {
    let ackSent: string | null = null;
    if (canAck) {
      const send = await sendQuotaReservedSms(supabase, businessId, {
        apiKey: telnyxApiKey,
        messagingProfileId: ackProfile,
        fromE164: ackFrom,
        toE164: from,
        text,
        idempotencyKey: `${eventId}:${keySuffix}`
      }, { surface: "warm_call_restart_ack" });
      if (!send.ok) console.error("warm-call restart ack", send.status, send.body.slice(0, 300));
      else ackSent = text;
    }
    await persistOfferReplyJob({
      supabase,
      businessId,
      eventId,
      envelope,
      from,
      staffKind: "team",
      ackSent
    });
  };

  const nextContext = withResumeMarkerVar(
    { ...(run.context ?? {}), routing },
    routing.route_step_id ?? null
  );
  const { data: reopened, error: reopenErr } = await supabase
    .from("ai_flow_runs")
    .update({
      status: "queued",
      current_step: stepIndex,
      awaiting_agent_e164: null,
      respond_by_at: null,
      claimed_at: null,
      earliest_claim_at: null,
      context: nextContext,
      updated_at: new Date().toISOString()
    })
    .eq("id", run.id)
    .eq("revision", run.revision)
    .in("status", EXPIRED_CLAIM_RUN_STATUSES)
    .select("id");
  if (reopenErr) {
    console.error("warm call restart", reopenErr);
    return new Response(JSON.stringify({ ok: false, error: "warm_call_restart_failed" }), {
      status: 503,
      headers: { "Content-Type": "application/json" }
    });
  }
  if (!reopened || (reopened as unknown[]).length === 0) {
    await ack("Thanks, that warm call is already being handled.", "warm-call-restart-race");
    await telemetryRecord(supabase, "ai_flow_agent_offer_reply", {
      business_id: businessId,
      run_id: run.id,
      event_id: eventId,
      decision: OFFER_REPLY_DECISION.warm_call_restart_raced
    });
    return new Response(JSON.stringify({ ok: true, agent_offer: "warm_call_restart_raced" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }

  const named = typeof routing.warm_call_lead === "string" ? routing.warm_call_lead : "";
  const vars = ((run.context as { vars?: Record<string, unknown> } | null)?.vars ??
    {}) as Record<string, unknown>;
  await ack(warmCallClaimAck(named.trim() || leadLabelFromVars(vars)), "warm-call-restart");
  await telemetryRecord(supabase, "ai_flow_agent_offer_reply", {
    business_id: businessId,
    run_id: run.id,
    event_id: eventId,
    decision: OFFER_REPLY_DECISION.warm_call_restart
  });
  const kicked = await kickAiFlowWorker({
    supabaseUrl: Deno.env.get("SUPABASE_URL") ?? "",
    cronSecret: Deno.env.get("INTERNAL_CRON_SECRET") ?? ""
  });
  await telemetryRecord(supabase, "ai_flow_worker_kicked", {
    business_id: businessId,
    event_id: eventId,
    accepted: kicked
  });
  return new Response(JSON.stringify({ ok: true, agent_offer: "warm_call_restart" }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}

type StaleOfferAckArgs = {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  businessId: string;
  from: string;
  /** DID the inbound arrived on, safest ack sender fallback. */
  ackTo: string;
  eventId: string;
  /** Full Telnyx webhook envelope, persisted so the reply shows in Texts. */
  envelope: unknown;
  telnyxApiKey: string;
  messagingProfileId: string;
  smsFromE164: string;
  /** The reply's leading digit (bare "1"/"2", or the comma'd "2, <reason>"). */
  digit: string;
};

/**
 * Stale offer reply: the digit matched no LIVE offer, no owner approval, and
 * no late-claimable run (someone else took the lead, or it's past the
 * late-claim window / not re-openable), but this teammate WAS offered a lead
 * recently. Consume it with a deterministic "here's what happened to that
 * lead" ack instead of letting it fall through to the chat AI, which has no
 * offer context and improvises a baffling reply. This never claims, the
 * "1" claim paths keep that role (and "86" unclaims). Returns a Response when
 * consumed, or null when the reply should fall through to the normal inbound path.
 */
async function tryStaleOfferAck(args: StaleOfferAckArgs): Promise<Response | null> {
  const {
    supabase,
    businessId,
    from,
    ackTo,
    eventId,
    envelope,
    telnyxApiKey,
    messagingProfileId,
    smsFromE164,
    digit
  } = args;

  const { data: staleRows } = await supabase
    .from("ai_flow_runs")
    .select("id, status, context, awaiting_agent_e164, updated_at")
    .eq("business_id", businessId)
    .in("status", ["done", "awaiting_agent", "queued", "awaiting_approval"])
    .not("context->routing", "is", null)
    .order("updated_at", { ascending: false })
    .limit(25);
  let ownerE164s: string[] = [];
  try {
    const looked = await ownerAlertNumbers(supabase, businessId);
    if (!looked.readFailed) ownerE164s = looked.numbers;
  } catch (e) {
    console.error("stale offer owner numbers", e);
  }
  const stale = classifyStaleOfferReply({
    candidates: (staleRows as StaleOfferCandidate[] | null) ?? [],
    from,
    digit,
    nowMs: Date.now(),
    windowMs: LATE_CLAIM_WINDOW_MS,
    ownerE164s
  });
  if (!stale) return null;

  // An owner's "1" after the fallback text settles claimed_by when the run
  // is still unclaimed. A prose claim that already stamped the run wins
  // (this writes nothing), and a later prose claim sees the stamp and does
  // not assign again. Never claims the contact by itself.
  if (digit === "1") {
    let ownerE164s: string[] = [];
    try {
      const looked = await ownerAlertNumbers(supabase, businessId);
      if (!looked.readFailed) ownerE164s = looked.numbers;
    } catch (e) {
      console.error("owner fallback ack numbers", e);
    }
    await persistOwnerFallbackDigitAck(supabase, {
      businessId,
      runId: stale.runId,
      senderE164: from,
      ownerE164s
    });
  }

  // Ack sender resolution mirrors the late-claim path: per-tenant settings
  // win, then the DID the message arrived on, then the global from.
  const { data: bizRow } = await supabase
    .from("business_telnyx_settings")
    .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
    .eq("business_id", businessId)
    .maybeSingle();
  const biz = bizRow as
    | { telnyx_messaging_profile_id?: string | null; telnyx_sms_from_e164?: string | null }
    | null;
  const ackProfile =
    (biz?.telnyx_messaging_profile_id && biz.telnyx_messaging_profile_id.trim()) || messagingProfileId;
  const ackFrom = (biz?.telnyx_sms_from_e164 && biz.telnyx_sms_from_e164.trim()) || ackTo || smsFromE164;
  const canAck = Boolean(telnyxApiKey && ackProfile && from);

  const ackText = staleOfferAckText(stale);
  let ackSent: string | null = null;
  if (canAck) {
    const send = await sendQuotaReservedSms(supabase, businessId, {
      apiKey: telnyxApiKey,
      messagingProfileId: ackProfile,
      fromE164: ackFrom,
      toE164: from,
      text: ackText,
      idempotencyKey: `${eventId}:stale-offer-ack`
    }, { surface: "stale_offer_ack" });
    if (!send.ok) {
      console.error("stale offer ack reply", send.status, send.body.slice(0, 300));
    } else {
      ackSent = ackText;
    }
  }
  await persistOfferReplyJob({
    supabase,
    businessId,
    eventId,
    envelope,
    from,
    staffKind: "team",
    ackSent
  });
  await telemetryRecord(supabase, "ai_flow_agent_offer_reply", {
    business_id: businessId,
    run_id: stale.runId,
    event_id: eventId,
    decision: staleOfferDecision(stale.kind)
  });
  return new Response(JSON.stringify({ ok: true, agent_offer: "stale_reply" }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}

/** The tag whose tag_changed event starts the AI follow-up cadence. */
const FOLLOW_UP_TAG = "Needs Follow Up";
/**
 * How many recent contacts a follow-up reply may resolve against. Bounded like
 * the live-offer scan: a teammate naming a lead older than this is better told
 * nothing matched than handed a guess.
 */
const FOLLOW_UP_CANDIDATE_SCAN = 50;

/**
 * How many live runs the pending-follow-up fallback sifts. Smaller than the
 * contact scan because only runs that have NOT filed a contact yet qualify,
 * and a tenant has a handful of those at a time, not fifty.
 */
const FOLLOW_UP_RUN_SCAN = 25;

/**
 * Mark a lead for AI follow-up from a teammate's text ("F", "Daniel, F",
 * "needs follow up").
 *
 * Returns a Response when it handled the text, null to fall through to every
 * other reply path unchanged.
 *
 * Deliberately resolves against RECENT LEAD CONTACTS rather than live offers,
 * which is what makes it useful: a claim reply only means anything while an
 * offer is parked (about 15 minutes), and "this one needs following up" is
 * something a teammate realizes after a call that went nowhere, days later.
 *
 * The tag is the whole mechanism. Writing it fires the same tag_changed
 * chokepoint the dashboard's tag editor and the worker's update_contact step
 * use, so the follow-up flow starts exactly as it would from any other tagger,
 * and this function never needs to know the flow exists.
 */
async function tryFollowUpTag(args: FollowUpTagArgs): Promise<Response | null> {
  const {
    supabase,
    businessId,
    from,
    body,
    ackTo,
    eventId,
    envelope,
    telnyxApiKey,
    messagingProfileId,
    smsFromE164
  } = args;

  // The command is recognizable without the business zone. The start date
  // is not: "tomorrow" is a calendar day in that business's timezone, so
  // the zone is loaded once we know this text is a follow-up at all.
  const peeked = parseFollowUpReply(body);
  if (!peeked) return null;

  // Only a teammate may tag a lead. Without this a customer texting "f" would
  // put THEMSELVES into a calling cadence.
  //
  // The roster read's error is NOT swallowed: a lookup failure that reads as
  // "not staff" silently drops a teammate's instruction on the floor, and the
  // owner arm below shipped with exactly that defect.
  const { data: memberRow, error: memberErr } = await supabase
    .from("ai_flow_team_members")
    .select("id")
    .eq("business_id", businessId)
    .eq("phone_e164", from)
    .eq("active", true)
    .maybeSingle();
  if (memberErr) {
    console.error("follow-up roster gate", memberErr);
    return new Response(JSON.stringify({ ok: false, error: "team_lookup_failed" }), {
      status: 503,
      headers: { "Content-Type": "application/json" }
    });
  }
  // The owner arm used to filter `businesses` on an `owner_alert_e164` column
  // that has never existed on that table. PostgREST answered 400, only `data`
  // was destructured, so `ownerRow` was unconditionally null and the owner
  // could never use "F" at all unless they also happened to sit on the roster
  // (found Aug 28 2026). It now asks the shared owner rule, the same three
  // numbers the inbound staff gate and the dashboard's "owner" label use.
  let isOwner = false;
  if (!memberRow) {
    const ownerCheck = await isBusinessOwnerPhone(supabase, businessId, from);
    if (ownerCheck.readFailed) {
      return new Response(JSON.stringify({ ok: false, error: "team_lookup_failed" }), {
        status: 503,
        headers: { "Content-Type": "application/json" }
      });
    }
    isOwner = ownerCheck.owner;
  }
  if (!memberRow && !isOwner) return null;

  const timeZone = await businessTimeZone(supabase, businessId);
  const parsed = parseFollowUpReply(body, { nowMs: Date.now(), timeZone }) ?? peeked;
  const startAt = parsed.startOn ? followUpStartInstantIso(parsed.startOn, timeZone) : null;

  const ackProfile = messagingProfileId;
  const ackFrom = ackTo || smsFromE164;
  const ack = async (text: string, keySuffix: string): Promise<Response> => {
    let ackSent: string | null = null;
    if (telnyxApiKey && ackProfile) {
      const send = await sendQuotaReservedSms(supabase, businessId, {
        apiKey: telnyxApiKey,
        messagingProfileId: ackProfile,
        fromE164: ackFrom,
        toE164: from,
        text,
        idempotencyKey: `${eventId}:${keySuffix}`
      }, { surface: "follow_up_ack" });
      if (!send.ok) console.error("follow-up ack reply", send.status, send.body.slice(0, 300));
      else ackSent = text;
    }
    await persistOfferReplyJob({
      supabase,
      businessId,
      eventId,
      envelope,
      from,
      staffKind: "team",
      ackSent
    });
    return new Response(JSON.stringify({ ok: true, follow_up_tag: keySuffix }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };

  // Recent leads, newest first.
  //
  // Column names matter here and were got wrong once: this table stores
  // `display_name`, not `name`, and has no `is_staff` column. PostgREST
  // rejects a select naming a column that does not exist, and the error was
  // swallowed, so every reply fell through to "no recent lead" and nothing was
  // ever tagged (Bugbot, PR #1304).
  const { data: rows, error: rowsErr } = await supabase
    .from("contacts")
    .select("id, display_name, customer_e164, email, tags, type, updated_at")
    .eq("business_id", businessId)
    .order("updated_at", { ascending: false })
    .limit(FOLLOW_UP_CANDIDATE_SCAN);
  if (rowsErr) {
    // Say so rather than claiming there was nothing to tag: the two are very
    // different for a teammate deciding whether to chase the lead themselves.
    console.error("follow-up candidate lookup", rowsErr);
    return await ack(
      "Could not look up recent leads just now, so nothing was marked for follow-up. Please try again.",
      "fu-lookup-error"
    );
  }
  // A teammate is never a lead, and this is the guard deciding whether a
  // contact may be put into an AI CALLING cadence, so it uses the shared staff
  // rule rather than its own idea of staff.
  //
  // A type check plus roster phones is not enough: owner numbers are usually
  // DERIVED (the business phone, the forward cell, the coworker's own DID) and
  // the owner's contact row is very often typed "customer", so a bare "F"
  // could otherwise have started the cadence on Amy herself.
  //
  // Loaded ONCE for the whole page. Asking per candidate re-read the roster
  // and the business numbers every time, turning one inbound text into dozens
  // of round trips on the webhook path.
  const staff = await loadStaffMatcher(supabase, businessId);
  if (staff.readFailed) {
    // "Could not check" is not "nothing to tag". Saying the wrong one is what
    // made the earlier column bug invisible, so the two stay distinct.
    return await ack(
      "Could not verify our team's numbers just now, so nothing was marked for follow-up. Please try again.",
      "fu-staff-error"
    );
  }
  const candidates = followUpCandidatesFrom((rows ?? []) as FollowUpContactRow[], {
    senderE164: from
  }).filter((c) => !staff.isStaff(c.phone, c.type));

  const match = matchFollowUpTarget(candidates, parsed.name, {
    phone: parsed.phone,
    email: parsed.email
  });
  let target: { contactId: string; name: string; phone: string; tags: string[] } | null = null;
  if (match.kind === "ambiguous") {
    return await ack(
      followUpAmbiguityText(match.candidates.map((c) => c.name)),
      "fu-ambiguous"
    );
  }
  if (match.kind === "one") {
    target = candidates.find((c) => c.contactId === match.candidate.contactId) ?? null;
  } else if (parsed.phone || parsed.email) {
    // A phone or email that matched nobody on file is the lead's own
    // details, pasted under the command. File the contact from them (and
    // from a run that finished in the last day, when it saved the same
    // identity) instead of answering "no contact on file".
    const filed = await fileFollowUpFromDetail({
      supabase,
      businessId,
      parsed,
      staff,
      ack
    });
    if (filed.kind === "stop") return filed.response;
    target = filed.target;
  } else {
    // No contact matched, which does NOT mean we have never heard of them. A
    // referral network withholds a lead's phone and email until the claim is
    // confirmed on its side, so for the minutes or hours in between, the lead
    // exists to us only as a live run. Amy's two "F, Rhonda" texts both landed
    // inside a 38-minute gap like that (Aug 28 2026) and were answered "no
    // recent lead matches" about a lead we had texted her about four minutes
    // earlier. Park the request on the run instead; the worker applies it the
    // moment it files the contact.
    return await tryPendingFollowUp({
      supabase,
      businessId,
      from,
      parsed,
      timeZone,
      ack,
      staff,
      eventId
    });
  }
  if (!target) {
    return await tryPendingFollowUp({
      supabase,
      businessId,
      from,
      parsed,
      timeZone,
      ack,
      staff,
      eventId
    });
  }
  // An email-keyed contact has nothing to dial. When the paste includes a
  // phone, move that row onto the number (or onto the phone row that already
  // exists) before the tag, so the cadence does not start on `email:`.
  const pastedPhone = (parsed.phone ?? "").trim();
  if (target.phone.startsWith("email:") && pastedPhone) {
    if (staff.isStaff(pastedPhone, null)) {
      return await ack(followUpStaffBlockedText(target.name || "that contact"), "fu-staff");
    }
    target = await promoteEmailKeyedFollowUp(supabase, businessId, target, {
      phone: pastedPhone,
      email: parsed.email ?? "",
      name: parsed.name
    });
  }
  return await applyFollowUpTag({
    supabase,
    businessId,
    eventId,
    target,
    startOn: parsed.startOn ?? "",
    startAt,
    ack
  });
}


/**
 * Stop AI follow-up for a named lead from a teammate text ("Stop Test Lead A",
 * "S, Test Lead A"). This is not carrier opt-out: the lead can still text in
 * and be answered. Only the follow-up machinery is stopped.
 */
async function tryFollowUpStop(args: FollowUpTagArgs): Promise<Response | null> {
  const {
    supabase,
    businessId,
    from,
    body,
    ackTo,
    eventId,
    envelope,
    telnyxApiKey,
    messagingProfileId,
    smsFromE164
  } = args;
  const name = parseFollowUpStopReply(body);
  if (!name) return null;

  const { data: memberRow, error: memberErr } = await supabase
    .from("ai_flow_team_members")
    .select("id")
    .eq("business_id", businessId)
    .eq("phone_e164", from)
    .eq("active", true)
    .maybeSingle();
  if (memberErr) {
    console.error("follow-up stop roster gate", memberErr);
    return new Response(JSON.stringify({ ok: false, error: "team_lookup_failed" }), {
      status: 503,
      headers: { "Content-Type": "application/json" }
    });
  }
  let isOwner = false;
  if (!memberRow) {
    const ownerCheck = await isBusinessOwnerPhone(supabase, businessId, from);
    if (ownerCheck.readFailed) {
      return new Response(JSON.stringify({ ok: false, error: "team_lookup_failed" }), {
        status: 503,
        headers: { "Content-Type": "application/json" }
      });
    }
    isOwner = ownerCheck.owner;
  }
  if (!memberRow && !isOwner) return null;

  const ackProfile = messagingProfileId;
  const ackFrom = ackTo || smsFromE164;
  const ack = async (text: string, keySuffix: string): Promise<Response> => {
    let ackSent: string | null = null;
    if (telnyxApiKey && ackProfile) {
      const send = await sendQuotaReservedSms(supabase, businessId, {
        apiKey: telnyxApiKey,
        messagingProfileId: ackProfile,
        fromE164: ackFrom,
        toE164: from,
        text,
        idempotencyKey: `${eventId}:${keySuffix}`
      }, { surface: "follow_up_stop_ack" });
      if (!send.ok) console.error("follow-up stop ack reply", send.status, send.body.slice(0, 300));
      else ackSent = text;
    }
    await persistOfferReplyJob({
      supabase,
      businessId,
      eventId,
      envelope,
      from,
      staffKind: "team",
      ackSent
    });
    return new Response(JSON.stringify({ ok: true, follow_up_stop: keySuffix }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };

  // Page through every named contact for the business and let the JS
  // name matcher decide. No ilike filter is a superset of the matcher
  // (initials, accents, and punctuation variants all match in JS), and a
  // broad prefix pattern truncates on common names and refuses valid
  // unique stops. Ordering by id keeps pages stable while scanning; the
  // scan cap inside fetchFollowUpStopContacts only refuses businesses
  // with an unmanageable contact table, never a common first name.
  const select =
    "id, display_name, customer_e164, email, tags, type, never_auto_follow_up";
  const lookup = await fetchFollowUpStopContacts<Record<string, unknown>>(
    async (rangeFrom, rangeTo) => {
      const { data, error } = await supabase
        .from("contacts")
        .select(select)
        .eq("business_id", businessId)
        .not("display_name", "is", null)
        .order("id", { ascending: true })
        .range(rangeFrom, rangeTo);
      return { data: data as Record<string, unknown>[] | null, error };
    }
  );
  if (lookup.error) {
    console.error("follow-up stop candidate lookup", lookup.error);
    return await ack(
      "Could not look up that lead just now, so nothing was stopped. Please try again.",
      "fu-stop-lookup-error"
    );
  }
  if (lookup.truncated) {
    return await ack(followUpStopTruncatedText(name), "fu-stop-truncated");
  }
  const staff = await loadStaffMatcher(supabase, businessId);
  if (staff.readFailed) {
    return await ack(
      "Could not verify our team's numbers just now, so nothing was stopped. Please try again.",
      "fu-stop-staff-error"
    );
  }
  const byId = new Map<string, Record<string, unknown>>();
  for (const row of lookup.rows) {
    if (row && typeof row.id === "string" && !byId.has(row.id)) byId.set(row.id, row);
  }
  const rows = [...byId.values()] as Array<FollowUpContactRow & {
    never_auto_follow_up?: boolean | null;
  }>;
  const neverById = new Map(rows.map((row) => [row.id, row.never_auto_follow_up === true]));
  const candidates: FollowUpStopCandidate[] = followUpCandidatesFrom(rows, {
    senderE164: from
  })
    .filter((candidate) => !staff.isStaff(candidate.phone, candidate.type))
    .map((candidate) => ({
      ...candidate,
      neverAutoFollowUp: neverById.get(candidate.contactId) ?? false
    }));

  let ackResponse: Response | null = null;
  await handleFollowUpStopReply({
    isStaff: true,
    name,
    candidates,
    effects: {
      updateContact: async (candidate, nextTags) => {
        const { error } = await supabase
          .from("contacts")
          .update({
            never_auto_follow_up: true,
            tags: nextTags,
            updated_at: new Date().toISOString()
          })
          .eq("id", candidate.contactId)
          .eq("business_id", businessId);
        if (error) throw error;
      },
      cancelFollowUpRuns: async (candidate) => {
        const phone = candidate.phone;
        const match = [
          `context->trigger->>from.eq.${phone}`,
          `context->vars->>lead_phone.eq.${phone}`,
          `context->waiting_reply->>from.eq.${phone}`,
          `context->waiting_call->>to.eq.${phone}`
        ].join(",");
        const { data: runs, error: runsErr } = await supabase
          .from("ai_flow_runs")
          .select("id, flow_id, status, context, revision")
          .eq("business_id", businessId)
          .in("status", [
            "queued",
            "running",
            "awaiting_reply",
            "awaiting_call",
            "awaiting_approval",
            "awaiting_agent"
          ])
          .or(match)
          .limit(100);
        if (runsErr) throw runsErr;
        const runRows = (runs ?? []) as Array<{
          id: string;
          flow_id?: string | null;
          status: string;
          context?: Record<string, unknown> | null;
          revision: number;
        }>;
        const flowIds = [...new Set(runRows.flatMap((run) => (run.flow_id ? [run.flow_id] : [])))];
        const followUpFlowIds = new Set<string>();
        if (flowIds.length > 0) {
          const { data: flows, error: flowsErr } = await supabase
            .from("ai_flows")
            .select("id, definition")
            .eq("business_id", businessId)
            .in("id", flowIds);
          if (flowsErr) throw flowsErr;
          for (const flow of flows ?? []) {
            if (flowIsLeadFollowUp(flow.definition)) followUpFlowIds.add(flow.id);
          }
        }
        let canceled = 0;
        const nowIso = new Date().toISOString();
        for (const run of runRows) {
          if (!run.flow_id || !followUpFlowIds.has(run.flow_id)) continue;
          const { data: updated, error: updateErr } = await supabase
            .from("ai_flow_runs")
            .update({
              status: "canceled",
              context: {
                ...(run.context ?? {}),
                canceled: {
                  by: "owner_stop_follow_up",
                  at: nowIso,
                  from_status: run.status
                }
              },
              claimed_at: null,
              respond_by_at: null,
              updated_at: nowIso
            })
            .eq("id", run.id)
            .eq("revision", run.revision)
            .in("status", [
              "queued",
              "running",
              "awaiting_reply",
              "awaiting_call",
              "awaiting_approval",
              "awaiting_agent"
            ])
            .select("id");
          if (updateErr) throw updateErr;
          if ((updated ?? []).length > 0) canceled += 1;
        }
        return canceled;
      },
      cancelScheduledSms: async (candidate) => {
        const { data, error } = await supabase
          .from("scheduled_sms")
          .update({ status: "canceled", error: "owner_stop_follow_up" })
          .eq("business_id", businessId)
          .eq("to_e164", candidate.phone)
          .eq("status", "pending")
          .select("id");
        if (error) throw error;
        return (data ?? []).length;
      },
      reply: async (text, keySuffix) => {
        ackResponse = await ack(text, keySuffix);
      }
    }
  });
  return ackResponse;
}

type FollowUpTagTarget = { contactId: string; name: string; phone: string; tags: string[] };

/**
 * Write the follow-up tag and start the cadence. An existing tag confirms
 * instead of writing again, so one lead is not enrolled twice.
 */
async function applyFollowUpTag(args: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  businessId: string;
  eventId: string;
  target: FollowUpTagTarget;
  startOn: string;
  startAt: string | null;
  ack: (text: string, keySuffix: string) => Promise<Response>;
}): Promise<Response> {
  const { supabase, businessId, eventId, target, startOn, startAt, ack } = args;
  const already = target.tags.some((t) => t.trim().toLowerCase() === FOLLOW_UP_TAG.toLowerCase());
  if (already) {
    if (startAt) {
      await holdQueuedContactRunsUntil(
        supabase,
        businessId,
        target.phone,
        startAt,
        FOLLOW_UP_TAG
      );
    }
    return await ack(followUpAckText(target.name, startOn), "fu-already");
  }

  const nextTags = [...target.tags, FOLLOW_UP_TAG];
  const { error: updErr } = await supabase
    .from("contacts")
    .update({ tags: nextTags, updated_at: new Date().toISOString() })
    .eq("id", target.contactId)
    .eq("business_id", businessId);
  if (updErr) {
    console.error("follow-up tag write", updErr);
    return await ack(
      "Could not mark that lead for follow-up just now. Please try again.",
      "fu-error"
    );
  }
  await enqueueContactEventRuns(supabase, businessId, {
    kind: "tag_changed",
    contact: { e164: target.phone, name: target.name, tags: nextTags },
    tag: FOLLOW_UP_TAG,
    change: "added",
    dedupeKey: `ce:fu:${eventId}:${target.contactId}`,
    ...(startAt ? { notBeforeIso: startAt } : {})
  });
  return await ack(followUpAckText(target.name, startOn), "fu-ok");
}

type FollowUpRunQueryRow = FollowUpRunRow & { updated_at?: string };

/**
 * Match a follow-up by name against live runs and runs finished in the last
 * day. A saved phone does not prove a contact row exists. When the run has
 * a phone or email and no contact, file the contact and apply the tag.
 * A live run that still has neither is parked for the worker's upsert step.
 */
async function tryPendingFollowUp(args: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  businessId: string;
  from: string;
  parsed: FollowUpReply;
  timeZone: string;
  ack: (text: string, keySuffix: string) => Promise<Response>;
  staff: StaffMatcher;
  eventId: string;
}): Promise<Response> {
  const { supabase, businessId, from, parsed, timeZone, ack, staff, eventId } = args;
  const since = finishedFollowUpSinceIso(Date.now());
  const liveQuery = supabase
    .from("ai_flow_runs")
    .select("id, status, revision, context, updated_at")
    .eq("business_id", businessId)
    // "running" stays out: the worker owns that row, and a context write
    // underneath it would be clobbered by its next persist.
    .in("status", ["queued", "awaiting_agent", "awaiting_approval", "awaiting_reply"])
    .order("updated_at", { ascending: false })
    .limit(FOLLOW_UP_RUN_SCAN);
  const doneQuery = supabase
    .from("ai_flow_runs")
    .select("id, status, revision, context, updated_at")
    .eq("business_id", businessId)
    .eq("status", "done")
    .gte("updated_at", since)
    .order("updated_at", { ascending: false })
    .limit(FOLLOW_UP_RUN_SCAN);
  const [liveRes, doneRes] = await Promise.all([liveQuery, doneQuery]);
  if (liveRes.error || doneRes.error) {
    console.error("follow-up run lookup", liveRes.error ?? doneRes.error);
    return await ack(
      "Could not check the leads we're still working just now, so nothing was " +
        "marked for follow-up. Please try again.",
      "fu-pending-lookup-error"
    );
  }
  const merged = new Map<string, FollowUpRunQueryRow>();
  for (const row of [...(liveRes.data ?? []), ...(doneRes.data ?? [])] as FollowUpRunQueryRow[]) {
    if (!row?.id) continue;
    const prior = merged.get(row.id);
    if (!prior || (row.updated_at ?? "") > (prior.updated_at ?? "")) merged.set(row.id, row);
  }
  const runRows = [...merged.values()].sort((a, b) =>
    (b.updated_at ?? "").localeCompare(a.updated_at ?? "")
  );
  const runCandidates = followUpRunCandidatesFrom(runRows);
  const runMatch = matchFollowUpRun(runCandidates, parsed.name);
  if (runMatch.kind === "none") {
    return await ack(followUpNoLeadText(parsed.name), "fu-none");
  }
  if (runMatch.kind === "ambiguous") {
    return await ack(
      followUpRunAmbiguityText(runMatch.runs.map((r) => r.leadName)),
      "fu-pending-ambiguous"
    );
  }
  const target = runMatch.run;
  let existing: ContactIdentityRow | null = null;
  if (target.phone || target.email) {
    try {
      existing = await findContactByIdentity(supabase, businessId, target.phone, target.email);
    } catch (e) {
      console.error("follow-up run contact lookup", e);
      return await ack(
        "Could not look up that contact just now, so nothing was marked for follow-up. Please try again.",
        "fu-lookup-error"
      );
    }
  }
  if (existing && isStaffContact(staff, existing)) {
    return await ack(followUpStaffBlockedText(target.leadName || "that contact"), "fu-staff");
  }
  const plan = planFollowUpForRun({
    status: target.status,
    phone: target.phone,
    email: target.email,
    contactExists: Boolean(existing?.id)
  });
  const startAt = parsed.startOn ? followUpStartInstantIso(parsed.startOn, timeZone) : null;
  if (plan === "tag_contact" && existing?.id) {
    const filed = await applyPastedIdentity(
      supabase,
      businessId,
      existing,
      target.leadName,
      target.email
    );
    return await applyFollowUpTag({
      supabase,
      businessId,
      eventId,
      target: filed,
      startOn: parsed.startOn ?? "",
      startAt,
      ack
    });
  }
  const targetRow = runRows.find((r) => r.id === target.runId);
  if (!targetRow) {
    console.error("follow-up park: run row vanished", target.runId);
    return await ack(
      "Could not note that follow-up request just now. Please try again.",
      "fu-pending-lookup-error"
    );
  }
  if (plan === "file_and_tag") {
    const context =
      targetRow.context && typeof targetRow.context === "object" ? { ...targetRow.context } : {};
    const vars =
      context.vars && typeof context.vars === "object"
        ? { ...(context.vars as Record<string, unknown>) }
        : {};
    context.vars = vars;
    const sight = await saveLeadOnFirstSight(supabase, {
      businessId,
      vars,
      isStaff: async (phone) => staff.isStaff(phone, null)
    });
    if (sight.kind === "skipped") {
      return await ack(followUpStaffBlockedText(target.leadName || "that contact"), "fu-staff");
    }
    if (sight.kind === "error" || sight.kind === "waiting") {
      return await ack(
        "Could not file that contact just now, so nothing was marked for follow-up. Please try again.",
        "fu-error"
      );
    }
    const contactId = sight.contactId;
    return await followUpStampThenTag(
      supabase,
      {
        businessId,
        runId: target.runId,
        revision: target.revision,
        context,
        contactId
      },
      async () => {
        let name = sight.kind === "saved" ? sight.name : target.leadName;
        let phone = sight.kind === "saved" ? sight.phone : target.phone;
        let tags = sight.kind === "saved" ? sight.tags : [];
        if (sight.kind === "already") {
          const { data: held, error: heldErr } = await supabase
            .from("contacts")
            .select("id, display_name, customer_e164, email, tags, type")
            .eq("id", contactId)
            .eq("business_id", businessId)
            .maybeSingle();
          if (heldErr || !held) {
            console.error("follow-up filed contact reread", heldErr);
            return await ack(
              "Could not file that contact just now, so nothing was marked for follow-up. Please try again.",
              "fu-error"
            );
          }
          const row = held as ContactIdentityRow;
          if (isStaffContact(staff, row)) {
            return await ack(followUpStaffBlockedText(target.leadName || "that contact"), "fu-staff");
          }
          name = (row.display_name ?? "").trim() || target.leadName;
          phone = (row.customer_e164 ?? "").trim() || target.phone;
          tags = Array.isArray(row.tags) ? row.tags : [];
        }
        return await applyFollowUpTag({
          supabase,
          businessId,
          eventId,
          target: { contactId, name: name || target.leadName, phone, tags },
          startOn: parsed.startOn ?? "",
          startAt,
          ack
        });
      }
    );
  }
  if (plan !== "park") {
    return await ack(followUpNoLeadText(parsed.name), "fu-none");
  }
  if (target.alreadyPending) {
    return await ack(
      followUpPendingText(target.leadName, {
        claimState: target.claimState,
        startOn: parsed.startOn
      }),
      "fu-pending-already"
    );
  }
  const { data: parked, error: parkErr } = await supabase
    .from("ai_flow_runs")
    .update({
      context: withPendingFollowUp(targetRow.context as Record<string, unknown> | null | undefined, {
        requestedBy: from,
        leadName: target.leadName,
        ...(parsed.startOn
          ? {
              startOn: parsed.startOn,
              startAt: followUpStartInstantIso(parsed.startOn, timeZone) ?? ""
            }
          : {})
      }),
      updated_at: new Date().toISOString()
    })
    .eq("id", target.runId)
    .eq("business_id", businessId)
    .eq("revision", target.revision)
    .select("id");
  if (parkErr) {
    console.error("follow-up park on run", parkErr);
    return await ack(
      "Could not note that follow-up request just now. Please try again.",
      "fu-pending-error"
    );
  }
  if (!parked || (parked as unknown[]).length === 0) {
    // The worker moved the run between our read and our write. Saying "noted"
    // would be a claim we cannot stand behind, so ask for the retry instead.
    return await ack(
      `${target.leadName} is being worked right now, so I couldn't note that. ` +
        "Send it again in a moment.",
      "fu-pending-raced"
    );
  }
  return await ack(
    followUpPendingText(target.leadName, {
      claimState: target.claimState,
      startOn: parsed.startOn
    }),
    "fu-pending-ok"
  );
}

/** IANA zone on the business, or UTC when it is missing or the read fails. */
async function businessTimeZone(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  businessId: string
): Promise<string> {
  try {
    const { data, error } = await supabase
      .from("businesses")
      .select("timezone")
      .eq("id", businessId)
      .maybeSingle();
    if (error) return "UTC";
    const tz = (data as { timezone?: string | null } | null)?.timezone?.trim() ?? "";
    return tz || "UTC";
  } catch {
    return "UTC";
  }
}

type FollowUpAck = (text: string, keySuffix: string) => Promise<Response>;

type FiledContact = {
  contactId: string;
  name: string;
  phone: string;
  tags: string[];
};

/**
 * File or update a contact from a phone or email the teammate pasted.
 *
 * A finished run from the last 24 hours that saved the same phone or email
 * supplies the name the referral site used, so "Richard Arvizu" can replace
 * "Richard R A." and a contact that never made the recent-50 page is still
 * found. A miss creates the row. A staff number is refused before any write.
 */
async function fileFollowUpFromDetail(args: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  businessId: string;
  parsed: FollowUpReply;
  staff: StaffMatcher;
  ack: FollowUpAck;
}): Promise<{ kind: "stop"; response: Response } | { kind: "ready"; target: FiledContact }> {
  const { supabase, businessId, parsed, staff, ack } = args;
  const saved = await savedFollowUpRun(supabase, businessId, parsed, ack);
  if (saved.kind === "stop") return saved;
  const phone = (parsed.phone || saved.run?.phone || "").trim();
  const email = (parsed.email || saved.run?.email || "").trim().toLowerCase();
  const name = fullerLeadName(parsed.name, saved.run?.leadName ?? "");
  const label = name || phone || email;

  if (phone && staff.isStaff(phone, "")) {
    return { kind: "stop", response: await ack(followUpStaffBlockedText(label), "fu-staff") };
  }

  let existing: ContactIdentityRow | null = null;
  try {
    existing = await findContactByIdentity(supabase, businessId, phone, email);
  } catch (e) {
    console.error("follow-up identity lookup", e);
    return {
      kind: "stop",
      response: await ack(
        "Could not look up that contact just now, so nothing was marked for follow-up. Please try again.",
        "fu-lookup-error"
      )
    };
  }
  if (existing && isStaffContact(staff, existing)) {
    return { kind: "stop", response: await ack(followUpStaffBlockedText(label), "fu-staff") };
  }
  if (existing) {
    const updated = await applyPastedIdentity(supabase, businessId, existing, name, email);
    return { kind: "ready", target: updated };
  }

  const key = phone || emailContactKey(email);
  if (!key) {
    return { kind: "stop", response: await ack(followUpNoLeadText(parsed.name), "fu-none") };
  }
  const { data, error } = await supabase.rpc("record_customer_interaction", {
    p_business_id: businessId,
    p_customer_e164: key,
    p_channel: phone ? "sms" : "email",
    p_display_name: name || null
  });
  if (error) {
    console.error("follow-up file contact", error);
    return {
      kind: "stop",
      response: await ack(
        "Could not file that contact just now, so nothing was marked for follow-up. Please try again.",
        "fu-error"
      )
    };
  }
  const profile = (Array.isArray(data) ? data[0] : data) as ContactIdentityRow | null;
  if (!profile?.id) {
    return {
      kind: "stop",
      response: await ack(
        "Could not file that contact just now, so nothing was marked for follow-up. Please try again.",
        "fu-error"
      )
    };
  }
  const updated = await applyPastedIdentity(supabase, businessId, profile, name, email);
  return { kind: "ready", target: updated };
}

type ContactIdentityRow = {
  id?: string;
  display_name?: string | null;
  customer_e164?: string | null;
  email?: string | null;
  tags?: string[] | null;
  type?: string | null;
  name_source?: string | null;
};

/** A run finished in the last 24h that saved this phone or email, if any. */
async function savedFollowUpRun(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  businessId: string,
  parsed: FollowUpReply,
  ack: FollowUpAck
): Promise<
  | { kind: "stop"; response: Response }
  | { kind: "one"; run: { phone: string; email: string; leadName: string } | null }
> {
  // A failed read is logged and the paste still files the contact. Refusing
  // the command because this bonus lookup failed would bring back "no
  // contact on file" for a lead whose number was in the text.
  let rows: FollowUpRunRow[] = [];
  try {
    const { data, error } = await supabase
      .from("ai_flow_runs")
      .select("id, status, revision, context")
      .eq("business_id", businessId)
      .eq("status", "done")
      .gte("updated_at", finishedFollowUpSinceIso(Date.now()))
      .order("updated_at", { ascending: false })
      .limit(FOLLOW_UP_RUN_SCAN);
    if (error) console.error("follow-up finished-run lookup", error);
    else rows = (data ?? []) as FollowUpRunRow[];
  } catch (e) {
    console.error("follow-up finished-run lookup", e);
  }
  const match = matchFollowUpSavedIdentity(followUpSavedIdentityFrom(rows), {
    phone: parsed.phone,
    email: parsed.email
  });
  if (match.kind === "ambiguous") {
    const names = match.runs.map((r) => r.leadName || r.phone || r.email);
    return {
      kind: "stop",
      response: await ack(followUpRunAmbiguityText(names), "fu-pending-ambiguous")
    };
  }
  if (match.kind !== "one") return { kind: "one", run: null };
  return {
    kind: "one",
    run: { phone: match.run.phone, email: match.run.email, leadName: match.run.leadName }
  };
}

function isStaffContact(staff: StaffMatcher, row: ContactIdentityRow): boolean {
  const type = (row.type ?? "").trim().toLowerCase();
  if (type === "owner" || type === "employee") return true;
  const phone = (row.customer_e164 ?? "").trim();
  if (!phone || phone.startsWith("email:")) return false;
  return staff.isStaff(phone, type);
}

async function findContactByIdentity(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  businessId: string,
  phone: string,
  email: string
): Promise<ContactIdentityRow | null> {
  const columns = "id, display_name, customer_e164, email, tags, type, name_source";
  if (phone) {
    const filter = contactAliasOrFilter(phone);
    if (filter) {
      const { data, error } = await supabase
        .from("contacts")
        .select(columns)
        .eq("business_id", businessId)
        .or(filter)
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      if (data) return data as ContactIdentityRow;
    }
  }
  if (email && isFilterSafeEmail(email)) {
    const key = emailContactKey(email);
    if (key) {
      const { data, error } = await supabase
        .from("contacts")
        .select(columns)
        .eq("business_id", businessId)
        .eq("customer_e164", key)
        .maybeSingle();
      if (error) throw error;
      if (data) return data as ContactIdentityRow;
    }
    const { data, error } = await supabase
      .from("contacts")
      .select(columns)
      .eq("business_id", businessId)
      .ilike("email", emailIlikePattern(email))
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    if (data) return data as ContactIdentityRow;
  }
  return null;
}

/**
 * Write the fuller name and a missing email onto a contact the paste
 * identified. An abbreviated referral name ("First L.") is replaced. A name
 * an owner already wrote in full is left alone.
 */
async function applyPastedIdentity(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  businessId: string,
  row: ContactIdentityRow,
  name: string,
  email: string
): Promise<FiledContact> {
  try {
    return await applyPastedContactIdentity(supabase, { businessId, row, name, email });
  } catch (e) {
    console.error(
      JSON.stringify({
        event: "follow_up_identity_update_failed",
        business_id: businessId,
        contact_id: row.id ?? "",
        message: e instanceof Error ? e.message : String(e)
      })
    );
    const current = (row.display_name ?? "").trim();
    return {
      contactId: row.id ?? "",
      name: current || name,
      phone: (row.customer_e164 ?? "").trim(),
      tags: Array.isArray(row.tags) ? row.tags : []
    };
  }
}

/**
 * An email-keyed contact cannot be called. A pasted phone becomes the key
 * through promote_email_contact_to_phone: the same row when the number is
 * free, or the contact that already owns the number, with this profile
 * merged in. A failed write leaves the email key in place.
 */
async function promoteEmailKeyedFollowUp(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  businessId: string,
  contact: { contactId: string; name: string; phone: string; tags: string[] },
  parsed: { phone: string; email: string; name: string }
): Promise<{ contactId: string; name: string; phone: string; tags: string[] }> {
  const phone = parsed.phone.trim();
  if (!phone || !contact.phone.startsWith("email:")) return contact;
  const { data, error } = await supabase.rpc("promote_email_contact_to_phone", {
    p_business_id: businessId,
    p_email_key: contact.phone,
    p_phone: phone
  });
  if (error || !data) {
    console.error("follow-up phone promote", error);
    return contact;
  }
  const row = (Array.isArray(data) ? data[0] : data) as {
    id?: string;
    display_name?: string | null;
    customer_e164?: string | null;
    tags?: unknown;
  } | null;
  if (!row?.id) {
    console.error("follow-up phone promote", "no contact");
    return contact;
  }
  const tags = Array.isArray(row.tags)
    ? row.tags.filter((tag): tag is string => typeof tag === "string")
    : contact.tags;
  return {
    contactId: row.id,
    name: (row.display_name ?? "").trim() || contact.name,
    phone: (row.customer_e164 ?? "").trim() || phone,
    tags: tags.length > 0 ? tags : contact.tags
  };
}

type FollowUpTagArgs = {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  businessId: string;
  from: string;
  /** The teammate's raw inbound text. */
  body: string;
  ackTo: string;
  eventId: string;
  envelope: unknown;
  telnyxApiKey: string;
  messagingProfileId: string;
  smsFromE164: string;
};

type UnclaimArgs = {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  businessId: string;
  from: string;
  /** DID the inbound arrived on, safest ack sender fallback. */
  ackTo: string;
  eventId: string;
  /** Full Telnyx webhook envelope, persisted so the reply shows in Texts. */
  envelope: unknown;
  telnyxApiKey: string;
  messagingProfileId: string;
  smsFromE164: string;
};

/**
 * Handle a teammate's retroactive UNCLAIM ("86"): they release a lead they had
 * claimed. Returns a Response when consumed, or null when this teammate has no
 * claimed lead to release (so the caller falls through to the normal path).
 *
 * Finds the most recent route_to_team run within LATE_CLAIM_WINDOW_MS whose
 * routing.claimed_by is this teammate, re-opens it at the durable route step
 * (routing.route_step_index, stamped on park and NOT cleared by the claim),
 * and stamps last_event='unclaim'. The worker then clears the claim, notifies
 * the owner the lead bounced back, and ends the run without replaying steps.
 */
async function tryUnclaim(args: UnclaimArgs): Promise<Response | null> {
  const {
    supabase,
    businessId,
    from,
    ackTo,
    eventId,
    envelope,
    telnyxApiKey,
    messagingProfileId,
    smsFromE164
  } = args;

  // Ack sender resolution mirrors the late-claim path.
  const { data: bizRow } = await supabase
    .from("business_telnyx_settings")
    .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
    .eq("business_id", businessId)
    .maybeSingle();
  const biz = bizRow as
    | { telnyx_messaging_profile_id?: string | null; telnyx_sms_from_e164?: string | null }
    | null;
  const ackProfile =
    (biz?.telnyx_messaging_profile_id && biz.telnyx_messaging_profile_id.trim()) || messagingProfileId;
  const ackFrom = (biz?.telnyx_sms_from_e164 && biz.telnyx_sms_from_e164.trim()) || ackTo || smsFromE164;
  const canAck = Boolean(telnyxApiKey && ackProfile && from);
  const ack = async (text: string, keySuffix: string): Promise<void> => {
    let ackSent: string | null = null;
    if (canAck) {
      const send = await sendQuotaReservedSms(supabase, businessId, {
        apiKey: telnyxApiKey,
        messagingProfileId: ackProfile,
        fromE164: ackFrom,
        toE164: from,
        text,
        idempotencyKey: `${eventId}:${keySuffix}`
      }, { surface: "unclaim_ack" });
      if (!send.ok) console.error("unclaim ack reply", send.status, send.body.slice(0, 300));
      else ackSent = text;
    }
    await persistOfferReplyJob({
      supabase,
      businessId,
      eventId,
      envelope,
      from,
      staffKind: "team",
      ackSent
    });
  };

  // Recent route_to_team runs this teammate may have claimed. A claim finalizes
  // the run as 'done' (claimed_by stamped on routing); include the same statuses
  // as late-claim so a re-opened/parked run is still findable. awaiting_reply is
  // included because a post-claim flow can park a wait_for_reply on the CLAIMER
  // (the bad-phone-report pattern), without it their "86" would miss the
  // unclaim and be swallowed by that wait as a "report" text.
  const { data: rows } = await supabase
    .from("ai_flow_runs")
    .select("id, status, context, updated_at, revision")
    .eq("business_id", businessId)
    .in("status", ["done", "awaiting_agent", "queued", "awaiting_approval", "awaiting_reply"])
    .not("context->routing", "is", null)
    .order("updated_at", { ascending: false })
    .limit(25);
  const candidates =
    (rows as
      | Array<{
          id: string;
          status: string;
          context: Record<string, unknown> | null;
          updated_at: string;
          revision: number;
        }>
      | null) ?? [];

  const nowMs = Date.now();
  let match: (typeof candidates)[number] | null = null;
  let routeStepIndex = -1;
  for (const row of candidates) {
    const routing =
      row.context?.routing && typeof row.context.routing === "object"
        ? parseRouting(row.context.routing)
        : null;
    if (!routing) continue;
    if (nowMs - Date.parse(row.updated_at) > LATE_CLAIM_WINDOW_MS) continue;
    // Only the teammate who currently holds the lead may release it.
    if (routing.claimed_by !== from) continue;
    // Need the durable route step to rewind to (stamped on park, survives the
    // claim). Without it we can't re-run the route handback cleanly.
    const idx = routing.route_step_index ?? -1;
    if (idx < 0) continue;
    match = row;
    routeStepIndex = idx;
    break;
  }

  if (!match) return null;

  const routing = parseRouting(match.context!.routing);
  routing.last_event = "unclaim";
  routing.reply_from = from;
  // Same marker refresh as the claim rewind above: current_step is being
  // moved outside the worker's loop.
  const nextContext = withResumeMarkerVar(
    { ...(match.context ?? {}), routing },
    routing.route_step_id ?? null
  );

  // Optimistic concurrency: gate on the revision we read (trigger-bumped on
  // every update) so a racing duplicate "86" (or the worker mutating the row)
  // can't double-process.
  const { data: reopened, error: reopenErr } = await supabase
    .from("ai_flow_runs")
    .update({
      status: "queued",
      current_step: routeStepIndex,
      awaiting_agent_e164: null,
      respond_by_at: null,
      claimed_at: null,
      earliest_claim_at: null,
      context: nextContext,
      updated_at: new Date().toISOString()
    })
    .eq("id", match.id)
    .eq("revision", match.revision)
    .in("status", ["done", "awaiting_agent", "queued", "awaiting_approval", "awaiting_reply"])
    .select("id");
  if (reopenErr) {
    console.error("ai_flow_runs unclaim reopen", reopenErr);
    return new Response(JSON.stringify({ ok: false, error: "unclaim_failed" }), {
      status: 503,
      headers: { "Content-Type": "application/json" }
    });
  }
  if (!reopened || (reopened as unknown[]).length === 0) {
    await ack("Thanks, looks like this lead was already updated.", "unclaim-race");
    await telemetryRecord(supabase, "ai_flow_agent_offer_reply", {
      business_id: businessId,
      run_id: match.id,
      event_id: eventId,
      decision: OFFER_REPLY_DECISION.unclaim_raced
    });
    return new Response(JSON.stringify({ ok: true, agent_offer: "unclaim_raced" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }

  await ack("Got it, you've released this lead. It's back with the owner.", "unclaim-ack");
  await telemetryRecord(supabase, "ai_flow_agent_offer_reply", {
    business_id: businessId,
    run_id: match.id,
    event_id: eventId,
    decision: OFFER_REPLY_DECISION.unclaim
  });
  return new Response(JSON.stringify({ ok: true, agent_offer: "unclaimed" }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}

import { edgeMessage, type EdgeLocale } from "../_shared/edge_messages.ts";

/** Reply in the language the keyword itself was sent in (AYUDA → Spanish). */
function complianceReplyLocale(bodyNorm: string): EdgeLocale {
  return isSpanishComplianceKeyword(bodyNorm) ? "es" : "en";
}

// Structural client: the handler's typed client and this helper both fit.
// deno-lint-ignore no-explicit-any
type SmsApprovalDb = any;

type SmsApprovalRow = {
  id: string;
  context: Record<string, unknown> | null;
  updated_at?: string | null;
};

type SmsApprovalSettlement =
  | { kind: "none" }
  | { kind: "failed"; error: unknown }
  | {
      kind: "handled";
      /** Set when a gate was decided. Absent for an ask or a refused always-allow. */
      decision: string | null;
      actionLabel: string;
      applied: boolean;
      /** Extra sentence after approvalDecisionAck. Empty for asks and plain decisions. */
      suffix: string;
      /** Ask or refusal text. Unused when decision is set. */
      text: string;
      runId: string | null;
    };

/**
 * Bind an owner SMS to one open approval. Several open gates never execute:
 * the owner has to name which one. Writes the decision when it is unambiguous.
 */
async function settleOwnerApprovalReply(
  supabase: SmsApprovalDb,
  args: {
    businessId: string;
    from: string;
    reply: string;
    flowRows: SmsApprovalRow[];
    newerOtherAtMs: number | null;
    nowMs: number;
  }
): Promise<SmsApprovalSettlement> {
  if (!looksLikeApprovalCommand(args.reply)) return { kind: "none" };
  const newerOtherAtMs = args.newerOtherAtMs;
  const taskQuery = await supabase
    .from("owner_delegated_tasks")
    .select("id, subject, body, action_label, created_at, expires_at")
    .eq("business_id", args.businessId)
    .eq("status", "needs_approval")
    .order("created_at", { ascending: false })
    .limit(10);
  // A task-table miss must not swallow a flow approval the owner already
  // answered. The flow rows were loaded before this query.
  if (taskQuery.error) console.error("owner delegated tasks lookup", taskQuery.error);
  const flowGates = openApprovalGates(args.flowRows, newerOtherAtMs, args.nowMs);
  const taskGates: OpenApproval[] = [];
  const taskBody = new Map<string, string>();
  const taskRows = taskQuery.error ? [] : ((taskQuery.data ?? []) as Array<Record<string, unknown>>);
  for (const row of taskRows) {
    if (typeof row.id !== "string" || !row.id) continue;
    const created = timeOf(row.created_at);
    const expires = timeOf(row.expires_at) ?? (created != null ? created + APPROVAL_SMS_TTL_MS : null);
    if (
      !approvalSmsEligible({
        expiresAt: expires,
        promptedAt: row.created_at,
        parkedAt: row.created_at,
        latestPromptAtMs: newerOtherAtMs,
        nowMs: args.nowMs
      })
    ) {
      continue;
    }
    const subject = typeof row.subject === "string" ? row.subject.trim() : "";
    const label = typeof row.action_label === "string" ? row.action_label.trim() : "";
    taskGates.push({
      id: row.id,
      kind: "email_task",
      actionLabel: label || subject || "email task",
      options: ["approve", "cancel"],
      alwaysAllowEligible: true, // pragma: allowlist secret
      actionKind: "owner_email_task",
      flowId: null,
      promptedAtMs: created
    });
    taskBody.set(row.id, typeof row.body === "string" ? row.body : "");
  }
  const tasksUnknown = Boolean(taskQuery.error) && !taskTableMissing(taskQuery.error);
  const resolution = tasksUnknown
    ? approvalWhenTasksUnknown(args.reply, sortApprovalsNewestFirst(flowGates))
    : resolveOwnerApprovalReply(args.reply, sortApprovalsNewestFirst([...flowGates, ...taskGates]));
  if (resolution.kind === "none") return { kind: "none" };
  if (resolution.kind === "ask" || resolution.kind === "refuse_always") {
    return {
      kind: "handled",
      decision: null,
      actionLabel: "",
      applied: true, // pragma: allowlist secret
      suffix: "",
      text: resolution.text,
      runId: null
    };
  }
  const decidedAt = new Date(args.nowMs).toISOString();
  const decidedBy = `sms:${args.from}`;
  if (resolution.gateKind === "email_task") {
    const status = delegatedTaskStatus(resolution.decision);
    const updated = await supabase
      .from("owner_delegated_tasks")
      .update({ status, decided_at: decidedAt, decided_by: decidedBy })
      .eq("business_id", args.businessId)
      .eq("id", resolution.id)
      .eq("status", "needs_approval")
      .select("id");
    if (updated.error) return { kind: "failed", error: updated.error };
    const applied = (updated.data ?? []).length > 0;
    let todoNote = "";
    if (applied && status === "queued") {
      const title = (resolution.actionLabel || "Email task").slice(0, 200);
      const todo = await supabase
        .from("todos")
        .insert({
          business_id: args.businessId,
          title,
          details: (taskBody.get(resolution.id) ?? "").slice(0, 2000),
          created_by: null
        })
        .select("id")
        .single();
      const todoId = (todo.data as { id?: unknown } | null)?.id;
      if (todo.error || typeof todoId !== "string") {
        console.error("owner email task to-do", todo.error ?? "missing id");
        todoNote = TODO_FILE_FAILED_NOTE;
      } else {
        const linked = await supabase
          .from("owner_delegated_tasks")
          .update({ todo_id: todoId })
          .eq("id", resolution.id)
          .eq("business_id", args.businessId);
        if (linked.error) {
          console.error("owner email task to-do link", linked.error);
          todoNote = TODO_FILE_FAILED_NOTE;
        }
      }
    }
    return finishSmsDecision(supabase, args.businessId, resolution, applied, decidedBy, todoNote);
  }
  const flow = args.flowRows.find((row) => row.id === resolution.id);
  const updated = await supabase
    .from("ai_flow_runs")
    .update({
      status: flowRunStatusForDecision(resolution.decision),
      context: {
        ...(flow?.context ?? {}),
        approval: {
          decision: resolution.decision,
          decided_by: decidedBy,
          note: null,
          decided_at: decidedAt
        }
      },
      claimed_at: null,
      updated_at: decidedAt
    })
    .eq("id", resolution.id)
    .eq("status", "awaiting_approval")
    .select("id");
  if (updated.error) return { kind: "failed", error: updated.error };
  return finishSmsDecision(supabase, args.businessId, resolution, (updated.data ?? []).length > 0, decidedBy);
}

async function finishSmsDecision(
  supabase: SmsApprovalDb,
  businessId: string,
  resolution: {
    decision: string;
    actionLabel: string;
    alwaysAllow: boolean;
    actionKind: string;
    flowId: string | null;
    id: string;
  },
  applied: boolean,
  decidedBy: string,
  todoNote = ""
): Promise<SmsApprovalSettlement> {
  let suffix = todoNote;
  if (applied && resolution.alwaysAllow) {
    const granted = await supabase.from("owner_always_allow_rules").insert({
      business_id: businessId,
      action_kind: resolution.actionKind,
      flow_id: resolution.flowId,
      label: (resolution.actionLabel || resolution.actionKind || "Routine action").slice(0, 200),
      created_by: decidedBy
    });
    const duplicate =
      granted.error?.code === "23505" ||
      (granted.error?.message ?? "").toLowerCase().includes("duplicate");
    if (granted.error && !duplicate) {
      suffix = `${todoNote} I couldn't save the always-allow rule.`;
    } else {
      suffix = `${todoNote} I'll always allow this from now on. You can turn that off in Coworker settings.`;
    }
  }
  return {
    kind: "handled",
    decision: resolution.decision,
    actionLabel: resolution.actionLabel,
    applied,
    suffix,
    text: "",
    runId: resolution.id
  };
}

serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const publicKey = Deno.env.get("TELNYX_PUBLIC_KEY") ?? "";
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const telnyxApiKey = Deno.env.get("TELNYX_API_KEY") ?? "";
  const messagingProfileId = Deno.env.get("TELNYX_MESSAGING_PROFILE_ID") ?? "";
  const smsFromE164 = Deno.env.get("TELNYX_SMS_FROM_E164") ?? "";

  if (!publicKey || !supabaseUrl || !serviceKey) {
    return new Response("Server misconfigured", { status: 500 });
  }

  const supabase = createClient(supabaseUrl, serviceKey);

  const rawBody = await req.text();
  if (rawBody.length > MAX_BODY) {
    await telemetryRecord(supabase, "edge_webhook_rejected", {
      reason: "size",
      route: "telnyx_sms_inbound"
    });
    return new Response("Payload too large", { status: 413 });
  }

  const clientIp = telnyxWebhookClientIp(req);
  const rate = await telnyxWebhookRateAllow(
    supabase,
    clientIp,
    "telnyx_sms_inbound",
    readTelnyxWebhookRateLimits((k) => Deno.env.get(k))
  );
  if (!rate.ok) {
    await telemetryRecord(supabase, "edge_webhook_rejected", {
      reason: "rate",
      route: "telnyx_sms_inbound",
      detail: rate.raw
    });
    return new Response(JSON.stringify({ ok: false, error: "rate_limited" }), {
      status: 429,
      headers: { "Content-Type": "application/json" }
    });
  }

  const v = await verifyTelnyxWebhook(
    rawBody,
    header(req, "telnyx-signature-ed25519"),
    header(req, "telnyx-timestamp"),
    publicKey
  );
  if (!v.ok) {
    await telemetryRecord(supabase, "telnyx_webhook_signature_reject", {
      class: v.reason,
      route: "telnyx_sms_inbound"
    });
    return new Response(JSON.stringify({ ok: false, error: "bad_signature" }), {
      status: 403,
      headers: { "Content-Type": "application/json" }
    });
  }

  let envelope: { data?: { id?: string; event_type?: string; payload?: Record<string, unknown> } };
  try {
    envelope = JSON.parse(rawBody);
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }

  const data = envelope.data;
  const eventId = data?.id;
  const eventType = data?.event_type ?? "";
  if (!eventId) {
    return new Response("Missing event id", { status: 400 });
  }

  const { data: beginRaw, error: beginErr } = await supabase.rpc("telnyx_webhook_try_begin", {
    p_event_id: eventId,
    p_event_type: eventType
  });
  if (beginErr) {
    console.error("telnyx_webhook_try_begin", beginErr);
    return new Response("Webhook begin error", { status: 500 });
  }
  const begin = beginRaw as { status?: string } | null;
  if (begin?.status === "done") {
    return new Response(
      JSON.stringify({ ok: true, duplicate: true, webhook_complete: true }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }
  if (begin?.status === "busy") {
    await telemetryRecord(supabase, "edge_webhook_rejected", {
      reason: "concurrent_claim",
      route: "telnyx_sms_inbound",
      event_id: eventId
    });
    return new Response(JSON.stringify({ ok: false, error: "event_in_flight" }), {
      status: 503,
      headers: { "Content-Type": "application/json" }
    });
  }
  if (begin?.status !== "work") {
    console.error("telnyx_webhook_try_begin unexpected", beginRaw);
    return new Response("Webhook begin state error", { status: 500 });
  }

  const response = await (async (): Promise<Response> => {
    // Outbound DLR observability: log delivery_failed / sending_failed reasons
    // for outbound replies. Telnyx accepts the message (HTTP 200 + id) and
    // then the carrier silently drops it for unregistered A2P (10DLC),
    // policy violations, or destination-unreachable. Without surfacing the
    // `to[].status` from message.finalized we have no way to tell a "queued"
    // message apart from a "delivery_failed" one. Telemetry-only for now,
    // we don't fail the webhook on outbound DLRs.
    if (eventType === "message.finalized" || eventType === "message.sent") {
      const payload = (data?.payload ?? {}) as Record<string, unknown>;
      const recipients = Array.isArray(payload.to)
        ? (payload.to as Array<Record<string, unknown>>)
        : [];
      for (const recipient of recipients) {
        const status = typeof recipient.status === "string" ? recipient.status : "";
        if (status && status !== "delivered" && status !== "queued" && status !== "sent" && status !== "sending") {
          await telemetryRecord(supabase, "telnyx_sms_outbound_dlr", {
            event_id: eventId,
            event_type: eventType,
            outbound_message_id:
              typeof (payload.id as string | undefined) === "string"
                ? (payload.id as string)
                : null,
            recipient_e164: typeof recipient.phone_number === "string"
              ? (recipient.phone_number as string)
              : null,
            recipient_status: status,
            recipient_carrier:
              typeof recipient.carrier === "string" ? (recipient.carrier as string) : null,
            errors: Array.isArray(payload.errors) ? payload.errors : null
          });
        }
      }
      return new Response(JSON.stringify({ ok: true, skipped: eventType }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    if (eventType !== "message.received") {
      return new Response(JSON.stringify({ ok: true, skipped: eventType }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }

    const payload = (data?.payload ?? {}) as Record<string, unknown>;
    const toDid = normalizeE164(telnyxMessagingPhoneString(payload, "to"));
    const from = normalizeE164(telnyxMessagingPhoneString(payload, "from"));

    // RCS inbound carries NO recipient phone number, `to[]` holds the RCS
    // agent (`agent_id` + `agent_name`) instead, so the agent id is the only
    // routing key. Resolved against business_channel_settings below.
    const inboundChannel: "sms" | "rcs" = isRcsInboundPayload(payload) ? "rcs" : "sms";
    const rcsAgent = inboundChannel === "rcs" ? rcsInboundAgentId(payload) : null;

    if (!toDid && !rcsAgent) {
      return new Response(JSON.stringify({ ok: true, skip: "no_to" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }

    const bodyNorm = inboundSmsBody(payload).trim().toUpperCase();
    const canAutoReply = Boolean(telnyxApiKey && messagingProfileId && smsFromE164 && from);

    // Route lookup: compliance keyword handling must persist opt-out/in state keyed by
    // business + sender, so resolve the business here before the keyword branches. If
    // the DID isn't routed, we still auto-reply (carrier compliance applies per-DID),
    // just without DB persistence.
    let businessId: string | null = null;
    let rcsTenantDid: string | null = null;
    if (rcsAgent) {
      const { data: channelRow } = await supabase
        .from("business_channel_settings")
        .select("business_id")
        .eq("rcs_agent_id", rcsAgent)
        .maybeSingle();
      businessId = (channelRow?.business_id as string | undefined) ?? null;
      // Resolve the tenant's own DID so every downstream sender fallback
      // ("reply from the DID the message arrived on") keeps working on the
      // RCS path, replies go out via normal per-tenant sender resolution.
      if (businessId && !toDid) {
        const { data: didRow } = await supabase
          .from("business_telnyx_settings")
          .select("telnyx_sms_from_e164")
          .eq("business_id", businessId)
          .maybeSingle();
        rcsTenantDid = normalizeE164(
          (didRow as { telnyx_sms_from_e164?: string | null } | null)?.telnyx_sms_from_e164 ?? ""
        );
        // Tenant resolved via the RCS agent but no per-tenant from-number:
        // the inbound worker and compliance replies both fall back to the
        // platform sender, so dropping the message here would silently lose
        // routable RCS inbounds (including STOP/HELP/START). Use the platform
        // from-number as the synthetic DID instead.
        if (!rcsTenantDid) {
          rcsTenantDid = normalizeE164(smsFromE164);
        }
      }
    } else {
      const { data: route } = await supabase
        .from("telnyx_voice_routes")
        .select("business_id")
        .eq("to_e164", toDid)
        .maybeSingle();
      businessId = (route?.business_id as string | undefined) ?? null;

      // Shared international gateway: a reply from an international owner
      // (or lead) arrives AT the gateway number, which has no per-tenant
      // route row. Resolve the tenant from the SENDER instead: owner-phone
      // columns first, then the most recent outbound conversation. An
      // unmatched message is parked loudly (system log + telemetry), never
      // guessed.
      // Both sides normalized: toDid is already E.164-normalized upstream,
      // and the env value may carry formatting (Bugbot High).
      if (
        !businessId &&
        toDid &&
        from &&
        normalizeE164(internationalGatewayFrom() ?? "") === toDid
      ) {
        const match = await resolveGatewayInboundBusiness(supabase, from);
        if (match) {
          businessId = match.businessId;
          await telemetryRecord(supabase, "sms_gateway_inbound_routed", {
            event_id: eventId,
            matched_by: match.matchedBy,
            business_id: match.businessId
          });
        } else {
          await supabase.from("system_logs").insert({
            business_id: null,
            source: "sms_gateway",
            level: "warn",
            event: "gateway_inbound_unrouted",
            message: `Inbound at the international gateway from ${from} matched no tenant; parked`,
            payload: { event_id: eventId, from }
          });
          await telemetryRecord(supabase, "sms_gateway_inbound_unrouted", {
            event_id: eventId
          });
          return new Response(JSON.stringify({ ok: true, skip: "gateway_unrouted" }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
      }
    }

    const to = toDid ?? rcsTenantDid;
    if (!to) {
      // RCS message whose agent didn't map to a tenant at all, or mapped but
      // NO reply sender exists anywhere (no tenant DID and no platform
      // TELNYX_SMS_FROM_E164): nothing downstream could respond. Skip (200 so
      // Telnyx doesn't retry) but leave a telemetry trail for operators.
      await telemetryRecord(supabase, "sms_inbound_rcs_unrouted", {
        event_id: eventId,
        agent_id: rcsAgent,
        routed_business: businessId
      });
      return new Response(JSON.stringify({ ok: true, skip: "rcs_unrouted" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }

    // Compliance auto-reply retry semantics:
    //   - If the opt-out/opt-in persist RPC fails, or the outbound auto-reply fails,
    //     return 503 so Telnyx retries the webhook. The inbound-event dedupe RPC keeps
    //     the outer handler idempotent (mark_complete is skipped on non-2xx response
    //     below), and `Idempotency-Key` on the Telnyx send dedupes the reply on Telnyx
    //     side if the webhook is retried after a successful send but a later failure.
    //   - Silently returning 200 on send failure would drop STOP/HELP/START confirmations
    //     without any retry, a carrier-compliance miss.
    const stopReplyIdem = `${eventId}:compliance-stop`;
    const helpReplyIdem = `${eventId}:compliance-help`;
    const startReplyIdem = `${eventId}:compliance-start`;

    // The classifier wins over a regex explicit stop (Daniel P Milton,
    // Dec 4 audit): a text the platform intent calls wants_human, not_now,
    // or needs_review is not a stop, so no opt-out is written and no stop
    // confirmation goes out. Callers gate on this BEFORE persistExplicitStop
    // and fall through to the normal path, where the worker settles the
    // intent through the review route and alerts the owner. A missing
    // verdict (route unreachable) behaves as today; the worker is the
    // backstop. Bare carrier keywords never reach here.
    async function explicitStopIsNotAStop(stopText: string): Promise<boolean> {
      if (!businessId) return false;
      const platformBase =
        Deno.env.get("PLATFORM_PUBLIC_BASE_URL") ??
        Deno.env.get("AIFLOW_PLATFORM_URL") ??
        Deno.env.get("OWNER_SMS_PLATFORM_URL") ??
        Deno.env.get("NEXT_PUBLIC_APP_URL") ??
        "";
      const resolved = await resolveInboundIntent({
        platformBaseUrl: platformBase,
        bearer: Deno.env.get("INTERNAL_CRON_SECRET") ?? "",
        businessId,
        text: stopText,
        ...(typeof eventId === "string" ? { sourceId: eventId } : {})
      });
      if (!resolved) return false;
      return (
        resolved.intent === "wants_human" ||
        resolved.intent === "not_now" ||
        resolved.intent === "needs_review"
      );
    }

    // Decide whether a regex explicit stop is really a stop, BEFORE any
    // opt-out or flag is written. The review route settles the intent
    // first: a wants_human, not_now, no_reply, or needs_review verdict
    // returns "not_a_stop" and nothing is written here. A failed or
    // skipped post behaves as today (local apply), unless the text
    // mentions a person, human, real agent, or "call anytime": then the
    // model verdict is the only thing that could clear the regex hit,
    // and without it the text is never opted out on a regex hit alone.
    // The normal path calls this after inserting its claim row, so a
    // not_a_stop verdict settles the claim to pending and the text falls
    // through with no opt-out.
    async function decideExplicitStopDnc(
      stopText: string
    ): Promise<"remote" | "local" | "local_failed" | "not_a_stop"> {
      if (!eventId || !businessId || !from) {
        return "local_failed";
      }
      const platformBase =
        Deno.env.get("PLATFORM_PUBLIC_BASE_URL") ??
        Deno.env.get("AIFLOW_PLATFORM_URL") ??
        Deno.env.get("OWNER_SMS_PLATFORM_URL") ??
        Deno.env.get("NEXT_PUBLIC_APP_URL") ??
        "";
      try {
        return await ensureStopIsDoNotContact({
          client: supabase,
          platformBaseUrl: platformBase,
          bearer: Deno.env.get("INTERNAL_CRON_SECRET") ?? "",
          businessId,
          fromE164: from,
          sourceId: eventId,
          keyword: stopText
        });
      } catch (err) {
        console.error("do_not_contact explicit stop", err);
        return "local_failed";
      }
    }

    // Shared by the normal path and Safe Mode. Decides first, then writes
    // the opt-out, and returns a 503 Response when either step fails, so
    // the caller can return it without enqueueing a cadence. A not_a_stop
    // verdict writes nothing and returns { dnc: "not_a_stop" }; the caller
    // falls through the same way it does for the pre-check. Callers that
    // already decided (the normal path, after its claim settles to done)
    // pass the verdict in so the review route is settled exactly once.
    // A committed stop (opts.committedStop) is different: the claim is
    // already confirming, so the verdict was serialized when it moved
    // there and must not be re-decided. The resume applies the DNC flag
    // directly and idempotently (the first attempt may have crashed
    // after the CAS and before the flag write, or its decide may have
    // failed), then writes the opt-out. It never fires an owner alert
    // on resume: no dashboard notice here, since the first attempt
    // already sent it, or the stop is being retried after a crash.
    async function persistExplicitStop(
      stopText: string,
      decidedDnc?: "remote" | "local" | "local_failed" | "not_a_stop",
      opts?: { committedStop?: boolean }
    ): Promise<Response | { dnc: "remote" | "local" | "not_a_stop" }> {
      if (!eventId || !businessId || !from) {
        return new Response(JSON.stringify({ ok: false, error: "explicit_stop_unrouted" }), {
          status: 503,
          headers: { "Content-Type": "application/json" }
        });
      }
      // A committed stop must not re-run the classifier/decide: the
      // verdict is final, and a re-decide could return not_a_stop (and
      // alert the owner that the contact wants a human or needs review)
      // while the stop is already committed, and it would never apply
      // the DNC flag. Apply the flag directly and idempotently instead.
      let dnc: "remote" | "local" | "local_failed" | "not_a_stop";
      if (opts?.committedStop && decidedDnc === undefined) {
        const applied = await applyDoNotContact(supabase, {
          businessId,
          phoneE164: from,
          source: "sms_stop",
          sourceId: eventId,
          quote: stopText,
          reason: "texted STOP"
        });
        if (!applied.ok) {
          await telemetryRecord(supabase, "sms_explicit_stop_dnc_failed", {
            event_id: eventId,
            business_id: businessId
          });
          return new Response(JSON.stringify({ ok: false, error: "dnc_persist_failed" }), {
            status: 503,
            headers: { "Content-Type": "application/json" }
          });
        }
        dnc = "local";
      } else {
        dnc = decidedDnc ?? (await decideExplicitStopDnc(stopText));
      }
      if (dnc === "not_a_stop" && !opts?.committedStop) {
        return { dnc: "not_a_stop" };
      }
      const { error: optErr } = await supabase.rpc("sms_set_opt_out", {
        p_business_id: businessId,
        p_sender_e164: from,
        p_kind: "stop"
      });
      if (optErr) {
        console.error("sms_set_opt_out (explicit stop)", optErr);
        await telemetryRecord(supabase, "sms_compliance_persist_failed", {
          keyword: "explicit_stop",
          event_id: eventId,
          business_id: businessId,
          error: optErr.message
        });
        return new Response(JSON.stringify({ ok: false, error: "opt_out_persist_failed" }), {
          status: 503,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (dnc === "local_failed") {
        await telemetryRecord(supabase, "sms_explicit_stop_dnc_failed", {
          event_id: eventId,
          business_id: businessId
        });
        return new Response(JSON.stringify({ ok: false, error: "dnc_persist_failed" }), {
          status: 503,
          headers: { "Content-Type": "application/json" }
        });
      }
      // A committed stop reports the local application: the flag was
      // applied directly above, and the opt-out was written.
      return { dnc: dnc === "not_a_stop" ? "local" : dnc };
    }

    if (isStopKeyword(bodyNorm)) {
      // CTIA / A2P 10DLC: STOP must suppress further messages until START. Persist the
      // opt-out BEFORE sending the confirmation reply so a crash between reply+persist
      // never re-messages an opted-out sender. The confirmation reply itself is allowed
      // under carrier rules even though downstream traffic is suppressed.
      if (businessId && from) {
        const { error: optErr } = await supabase.rpc("sms_set_opt_out", {
          p_business_id: businessId,
          p_sender_e164: from,
          p_kind: "stop"
        });
        if (optErr) {
          console.error("sms_set_opt_out", optErr);
          await telemetryRecord(supabase, "sms_compliance_persist_failed", {
            keyword: "stop",
            event_id: eventId,
            business_id: businessId,
            error: optErr.message
          });
          return new Response(JSON.stringify({ ok: false, error: "opt_out_persist_failed" }), {
            status: 503,
            headers: { "Content-Type": "application/json" }
          });
        }
      }
      if (canAutoReply) {
        const send = await sendOperationalSms(supabase, businessId, {
          apiKey: telnyxApiKey,
          messagingProfileId,
          fromE164: smsFromE164,
          toE164: from!,
          text: edgeMessage("SMS_STOP_REPLY", complianceReplyLocale(bodyNorm)),
          idempotencyKey: stopReplyIdem
        });
        if (!send.ok) {
          console.error("compliance STOP reply", send.status, send.body.slice(0, 300));
          await telemetryRecord(supabase, "sms_compliance_reply_failed", {
            keyword: "stop",
            event_id: eventId,
            status: send.status
          });
          return new Response(JSON.stringify({ ok: false, error: "compliance_reply_failed" }), {
            status: 503,
            headers: { "Content-Type": "application/json" }
          });
        }
      } else {
        console.warn("telnyx-sms-inbound: STOP without TELNYX_API_KEY/Messaging env; no auto-reply");
      }
      await telemetryRecord(supabase, "sms_inbound_stop_keyword", {
        to,
        event_id: eventId,
        business_id: businessId,
        persisted: Boolean(businessId && from)
      });
      // STOP already blocks texts. Also flag the contact so follow-up CALLS
      // stop. Best-effort: a failure here must not 503 the webhook, because
      // the carrier confirmation was already sent.
      if (businessId && from) {
        const platformBase =
          Deno.env.get("PLATFORM_PUBLIC_BASE_URL") ??
          Deno.env.get("AIFLOW_PLATFORM_URL") ??
          Deno.env.get("OWNER_SMS_PLATFORM_URL") ??
          Deno.env.get("NEXT_PUBLIC_APP_URL") ??
          "";
        try {
          const dnc = await ensureStopIsDoNotContact({
            client: supabase,
            platformBaseUrl: platformBase,
            bearer: Deno.env.get("INTERNAL_CRON_SECRET") ?? "",
            businessId,
            fromE164: from,
            sourceId: eventId,
            keyword: bodyNorm
          });
          if (dnc === "local_failed") {
            console.error("do_not_contact stop fallback failed", eventId);
          }
        } catch (err) {
          console.error("do_not_contact stop", err);
        }
      }
      return new Response(JSON.stringify({ ok: true, compliance: "stop" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }

    if (isHelpKeyword(bodyNorm)) {
      if (canAutoReply) {
        const send = await sendOperationalSms(supabase, businessId, {
          apiKey: telnyxApiKey,
          messagingProfileId,
          fromE164: smsFromE164,
          toE164: from!,
          text: edgeMessage("SMS_HELP_REPLY", complianceReplyLocale(bodyNorm)),
          idempotencyKey: helpReplyIdem
        });
        if (!send.ok) {
          console.error("compliance HELP reply", send.status, send.body.slice(0, 300));
          await telemetryRecord(supabase, "sms_compliance_reply_failed", {
            keyword: "help",
            event_id: eventId,
            status: send.status
          });
          return new Response(JSON.stringify({ ok: false, error: "compliance_reply_failed" }), {
            status: 503,
            headers: { "Content-Type": "application/json" }
          });
        }
      } else {
        console.warn("telnyx-sms-inbound: HELP without TELNYX_API_KEY/Messaging env; no auto-reply");
      }
      await telemetryRecord(supabase, "sms_inbound_help_keyword", { to, event_id: eventId });
      return new Response(JSON.stringify({ ok: true, compliance: "help" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }

    if (isStartKeyword(bodyNorm)) {
      if (businessId && from) {
        const { error: clrErr } = await supabase.rpc("sms_clear_opt_out", {
          p_business_id: businessId,
          p_sender_e164: from
        });
        if (clrErr) {
          console.error("sms_clear_opt_out", clrErr);
          await telemetryRecord(supabase, "sms_compliance_persist_failed", {
            keyword: "start",
            event_id: eventId,
            business_id: businessId,
            error: clrErr.message
          });
          return new Response(JSON.stringify({ ok: false, error: "opt_in_persist_failed" }), {
            status: 503,
            headers: { "Content-Type": "application/json" }
          });
        }
      }
      if (canAutoReply) {
        const send = await sendOperationalSms(supabase, businessId, {
          apiKey: telnyxApiKey,
          messagingProfileId,
          fromE164: smsFromE164,
          toE164: from!,
          text: edgeMessage("SMS_START_REPLY", complianceReplyLocale(bodyNorm)),
          idempotencyKey: startReplyIdem
        });
        if (!send.ok) {
          console.error("compliance START reply", send.status, send.body.slice(0, 300));
          await telemetryRecord(supabase, "sms_compliance_reply_failed", {
            keyword: "start",
            event_id: eventId,
            status: send.status
          });
          return new Response(JSON.stringify({ ok: false, error: "compliance_reply_failed" }), {
            status: 503,
            headers: { "Content-Type": "application/json" }
          });
        }
      } else {
        console.warn("telnyx-sms-inbound: START without TELNYX_API_KEY/Messaging env; no auto-reply");
      }
      await telemetryRecord(supabase, "sms_inbound_start_keyword", {
        to,
        event_id: eventId,
        business_id: businessId,
        cleared: Boolean(businessId && from)
      });
      return new Response(JSON.stringify({ ok: true, compliance: "start" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }

    if (!businessId) {
      return new Response(JSON.stringify({ ok: true, skip: "unrouted" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }

    // route_to_team agent reply: a teammate currently being offered a lead texts
    // back 1 (claim) or 2 (reject). Intercept BEFORE the customer path so their
    // reply is never treated as a customer message or given a Coworker reply.
    //
    // Match on context.routing.offered (the agent the worker is currently
    // offering) rather than awaiting_agent_e164 alone: the escalation sweep can
    // re-queue the run (clearing awaiting_agent_e164) in the same window the
    // agent replies, but it leaves routing.offered set until the worker retires
    // it, so matching on routing.offered across both 'awaiting_agent' and
    // 'queued' avoids dropping a raced claim into the customer path. 1/2 don't
    // collide with STOP/HELP/START keywords (handled above).
    if (from) {
      const replyBody = inboundSmsBody(payload).trim();
      // Stars and quotes around the digit are copy we put in the offer, not
      // part of the reply grammar. Bare "1" / "86" checks use the stripped
      // form; parseClaimWithTimeframe strips internally too. The raw body
      // stays on follow-up matching, which is not a digit reply.
      const offerReplyBody = normalizeOfferReply(replyBody);
      // Comma'd offer reply: "<n>, <text>", "1, <eta>" (claim + when they'll
      // reach out), "2, <reason>" (pass + why), "86, <note>". The comma is the
      // signal that free text annotates the digit. `let`, not `const`: the
      // reversed "<name>, <digit>" form below may fill this in once the name
      // is matched against the sender's own live candidates.
      let claimTf = parseClaimWithTimeframe(replyBody);
      // Candidate ids a reversed "<name>, <digit>" reply whole-word matched,
      // when claimTf came from that form. The comma branch acts on exactly
      // these ids and never rematches the typed name: matchOfferByLeadName
      // flattens punctuation, so its rematch can claim a different lead than
      // the whole-word match identified ("Mary-Jane, 1" vs a live "Mary Jane").
      let nameFirstMatchedRunIds: string[] | null = null;

      // "F" / "Needs Follow Up" / "<name>, F" from a teammate: mark a lead for
      // the AI follow-up cadence. Checked BEFORE the offer digits because it is
      // not a digit at all and cannot collide with them, and before the
      // customer path so a teammate's instruction is never answered by the
      // Coworker as if it were a customer message.
      const followUpStopHandled = await tryFollowUpStop({
        supabase,
        businessId,
        from,
        body: replyBody,
        ackTo: to,
        eventId,
        envelope,
        telnyxApiKey,
        messagingProfileId,
        smsFromE164
      });
      if (followUpStopHandled) return followUpStopHandled;

      const followUpHandled = await tryFollowUpTag({
        supabase,
        businessId,
        from,
        body: replyBody,
        ackTo: to,
        eventId,
        envelope,
        telnyxApiKey,
        messagingProfileId,
        smsFromE164
      });
      if (followUpHandled) return followUpHandled;

      // CALL reopens a warm call whose Reply 1 already expired. It is not a
      // digit, so it runs before the 86 check and before any owner relay.
      const restartHandled = await tryWarmCallRestart({
        supabase,
        businessId,
        from,
        ackTo: to,
        eventId,
        envelope,
        telnyxApiKey,
        messagingProfileId,
        smsFromE164,
        body: offerReplyBody
      });
      if (restartHandled) return restartHandled;

      // route_to_team retroactive UNCLAIM ("86"): a teammate RELEASES a lead
      // they had claimed; the worker hands it back to the owner.
      // Matched BEFORE the 1-9 owner/agent block so a multi-digit "86" is never
      // misread as an approval digit; we accept a bare "86" or "86, <note>".
      if (offerReplyBody === "86" || (claimTf && claimTf.digit === "86")) {
        const handled = await tryUnclaim({
          supabase,
          businessId,
          from,
          ackTo: to,
          eventId,
          envelope,
          telnyxApiKey,
          messagingProfileId,
          smsFromE164
        });
        if (handled) return handled;
        // No claimed lead for this teammate, fall through to the normal path
        // so a stray "86" is still handled like any other inbound text.
      }

      // Reversed named reply: "<name>, <digit>" ("Carlos, 1" claims Carlos,
      // "Carlos, 2" passes on him). Teammates text this order even though the
      // offer copy teaches "1, <name>"; digit-first parsing missed it and the
      // reply fell through to the team-member gate, stored silent, while the
      // lead was re-offered. The shape alone proves nothing ("Table 2"), so
      // it only becomes a comma'd reply when the name matches one of THIS
      // sender's live candidates, resolved exactly as the digit-first named
      // path below resolves them (offers + unowned alerts + booking claims,
      // collapsed). A match or a genuine ambiguity feeds { digit, timeframe:
      // name } into that same branch, so behavior is identical to
      // "1, Carlos" / "2, Carlos", including the "Which one?" ask-back. No
      // match, or no live candidates, leaves claimTf null and the reply on
      // today's path, with no new ask-back. Checked here, after the
      // follow-up, warm-call, and 86 handlers, so the candidate lookups only
      // run for a reply nothing earlier consumed; the comma branch then
      // re-fetches candidates as it always has, but resolves a reversed
      // reply from the matched ids, never by rematching the typed name.
      if (!claimTf) {
        const nameFirst = parseNameThenDigitOfferReply(replyBody);
        if (nameFirst) {
          const liveOffers = await findLiveOfferRunsFor(supabase, businessId, from);
          const alertCands = await findLiveUnownedAlertsFor(
            supabase,
            businessId,
            from,
            new Date().toISOString()
          );
          const bookingCands = await findLiveBookingClaimsFor(
            supabase,
            businessId,
            from,
            new Date().toISOString()
          );
          const combined: OfferCandidate[] = collapseOfferCandidates([
            ...liveOffers.map((o) => o.candidate),
            ...alertCands.map((a) => ({
              runId: `${ALERT_CANDIDATE_PREFIX}${a.alertId}`,
              leadLabel: a.leadLabel ?? "",
              leadPhone: a.leadE164
            })),
            ...bookingCands.map((b) => ({
              runId: `${BOOKING_CANDIDATE_PREFIX}${b.offerId}`,
              leadLabel: b.attendeeName || b.summary || "",
              leadPhone: ""
            }))
          ]);
          const resolved = resolveNameFirstOfferReply(nameFirst, combined);
          if (resolved) {
            claimTf = { digit: resolved.digit, timeframe: resolved.timeframe };
            nameFirstMatchedRunIds = resolved.matchedRunIds;
          }
        }
      }

      // Comma'd reply ("<n>, <text>", n != 86): try a LIVE claim first ("1" is
      // the only claim digit), then a LIVE pass-with-reason ("2, out of town",
      // the reason is surfaced to the owner). If neither resolves it, try a
      // retroactive/LATE claim ("1, <eta>" re-opens a lapsed offer within 24h).
      // Finally, a reply to an offer that can no longer be claimed gets the
      // deterministic stale-offer ack instead of the chat AI.
      if (claimTf && claimTf.digit !== "86") {
        // Does the comma'd text NAME one of this teammate's own live leads?
        // Tried before the ETA reading, because "1, Daniel" is a lead picker
        // and "1, 20 min" is a timeframe, and only the lead list can tell
        // them apart. No match leaves everything exactly as it was: the ETA
        // is stamped and the newest offer is claimed.
        let resolvedOffer: { run: LiveOfferRun; broadcast: boolean } | undefined;
        let ackLeadLabel: string | undefined;
        let ackKind: OfferReplyKind | undefined;
        // An answer word ("1, yes") is not an ETA and names nobody: it
        // behaves exactly like a bare "1", ambiguity gate included (see
        // answerWordAskBackText in the digit branches below).
        let effectiveTimeframe = isOfferAnswerText(claimTf.timeframe)
          ? ""
          : claimTf.timeframe;
        // A named pass ("2, Jane") resolves to exactly that lead, the same
        // lead picker as a named claim: on a spoke check it is a no for
        // Jane only, never a pass on whichever run was touched most
        // recently with "Jane" stamped as the reason.
        let resolvedPassOffer: { run: LiveOfferRun; broadcast: boolean } | undefined;
        let effectivePassReason = claimTf.timeframe;
        // Set when the sender NAMED a lead none of their claimable ones answer
        // to, and the text is not an ETA either. Nothing may be claimed on
        // that: see the ask-back below the late-claim attempt.
        let namedNoMatch = false;
        let namedNoMatchLabels: string[] = [];
        let namedNoMatchKind: OfferReplyKind = "claim";
        // True when the unmatched name arrived on a "2": the ask-again
        // text is pass or spoke wording, never the claim text.
        let namedPassNoMatch = false;
        if (claimTf.digit === "1") {
          const liveOffers = await findLiveOfferRunsFor(supabase, businessId, from);
          // Alerts join the name match too. The ask-back that produced this
          // reply listed offers AND alerts together, so the answer has to be
          // able to name either; matching only offers would send "1, Richard"
          // down the ETA path and stamp the typed name as a timeframe on an
          // unrelated offer, which is the exact bug PR #1270 removed.
          // `matchOfferByLeadName` reads nothing but the label and an opaque
          // id, so a prefixed id is enough to tell the two apart afterwards.
          const alertCands = await findLiveUnownedAlertsFor(
            supabase,
            businessId,
            from,
            new Date().toISOString()
          );
          // Booking invites join too: the ask-back can list them, so the
          // named answer must be able to pick one (the PR #1270 rule).
          const bookingCands = await findLiveBookingClaimsFor(
            supabase,
            businessId,
            from,
            new Date().toISOString()
          );
          const combined: OfferCandidate[] = collapseOfferCandidates([
            ...liveOffers.map((o) => o.candidate),
            ...alertCands.map((a) => ({
              runId: `${ALERT_CANDIDATE_PREFIX}${a.alertId}`,
              leadLabel: a.leadLabel ?? "",
              leadPhone: a.leadE164
            })),
            ...bookingCands.map((b) => ({
              runId: `${BOOKING_CANDIDATE_PREFIX}${b.offerId}`,
              leadLabel: b.attendeeName || b.summary || "",
              leadPhone: ""
            }))
          ]);
          if (combined.length > 0) {
            // An answer word ("1, yes") names nobody, so it goes through
            // the bare-"1" ambiguity gate over offers, alerts, and
            // bookings together: several pending asks which lead instead
            // of silently claiming the newest (Bugbot, PR #2599 round 6).
            const answerAsk = answerWordAskBackText("1", claimTf.timeframe, combined);
            if (answerAsk) {
              return await consumeAmbiguousOfferReply({
                supabase,
                businessId,
                from,
                ackTo: to,
                eventId,
                envelope,
                telnyxApiKey,
                messagingProfileId,
                smsFromE164,
                text: answerAsk
              });
            }
            // Exactly one pending surface and it is an alert or a booking:
            // a bare "1" claims it here, so "1, yes" does too, rather than
            // falling through to the late-claim scan. A single offer falls
            // through to tryAgentClaimWithTimeframe below, unnamed.
            if (isOfferAnswerText(claimTf.timeframe) && combined.length === 1) {
              const only = combined[0];
              if (only.runId.startsWith(ALERT_CANDIDATE_PREFIX)) {
                const alertId = only.runId.slice(ALERT_CANDIDATE_PREFIX.length);
                const picked = alertCands.find((a) => a.alertId === alertId);
                if (picked) {
                  return await consumeAlertClaim({
                    supabase,
                    businessId,
                    from,
                    ackTo: to,
                    eventId,
                    envelope,
                    telnyxApiKey,
                    messagingProfileId,
                    smsFromE164,
                    candidate: picked
                  });
                }
              }
              if (only.runId.startsWith(BOOKING_CANDIDATE_PREFIX)) {
                const offerId = only.runId.slice(BOOKING_CANDIDATE_PREFIX.length);
                const picked = bookingCands.find((b) => b.offerId === offerId);
                if (picked) {
                  return await consumeBookingClaim({
                    supabase,
                    businessId,
                    from,
                    ackTo: to,
                    eventId,
                    envelope,
                    telnyxApiKey,
                    messagingProfileId,
                    smsFromE164,
                    candidate: picked
                  });
                }
              }
            }
            // A reversed reply already identified its candidate(s) by
            // whole-word match; act on those ids only. Rematching the typed
            // name here would flatten punctuation and could claim a
            // different lead ("Mary-Jane, 1" rematching onto "Mary Jane").
            const match = nameFirstMatchedRunIds
              ? resolvedNameFirstMatch(combined, nameFirstMatchedRunIds)
              : matchNamedOfferReply(combined, claimTf.timeframe, "1");
            if (match.kind === "ambiguous") {
              return await consumeAmbiguousOfferReply({
                supabase,
                businessId,
                from,
                ackTo: to,
                eventId,
                envelope,
                telnyxApiKey,
                messagingProfileId,
                smsFromE164,
                text: ambiguousClaimText(match.labels, offerReplyKind(combined))
              });
            }
            if (match.kind === "one" && match.runId.startsWith(ALERT_CANDIDATE_PREFIX)) {
              // They named an ALERT. No run to resume, so claim it here
              // rather than falling through to the offer machinery.
              const alertId = match.runId.slice(ALERT_CANDIDATE_PREFIX.length);
              const picked = alertCands.find((a) => a.alertId === alertId);
              if (picked) {
                return await consumeAlertClaim({
                  supabase,
                  businessId,
                  from,
                  ackTo: to,
                  eventId,
                  envelope,
                  telnyxApiKey,
                  messagingProfileId,
                  smsFromE164,
                  candidate: picked
                });
              }
            }
            if (match.kind === "one" && match.runId.startsWith(BOOKING_CANDIDATE_PREFIX)) {
              // They named a BOOKING invite: same shape, no run to resume.
              const offerId = match.runId.slice(BOOKING_CANDIDATE_PREFIX.length);
              const picked = bookingCands.find((b) => b.offerId === offerId);
              if (picked) {
                return await consumeBookingClaim({
                  supabase,
                  businessId,
                  from,
                  ackTo: to,
                  eventId,
                  envelope,
                  telnyxApiKey,
                  messagingProfileId,
                  smsFromE164,
                  candidate: picked
                });
              }
            }
            // Named a lead, matched nothing they hold, and it does not read
            // as an ETA. The late-claim path below gets first refusal (the
            // lead may be claimable there); if it declines, we ask rather
            // than claim whichever run was touched most recently.
            // A reversed reply whose matched candidate vanished between the
            // two fetches is a named no-match too, even when the name reads
            // as a timeframe word: never fall back to the newest offer.
            // An answer word ("1, yes") names nobody, so it is never an
            // unmatched name either.
            if (
              match.kind === "none" &&
              (nameFirstMatchedRunIds !== null ||
                (!looksLikeTimeframe(claimTf.timeframe) &&
                  !isOfferAnswerText(claimTf.timeframe)))
            ) {
              namedNoMatch = true;
              namedNoMatchLabels = askBackLabels(combined);
              namedNoMatchKind = offerReplyKind(combined);
            }
            if (match.kind === "one") {
              const picked = liveOffers.find((o) => o.run.id === match.runId);
              if (picked) {
                resolvedOffer = { run: picked.run, broadcast: picked.broadcast };
                // The text was a name, not an ETA. Leaving it in the timeframe
                // slot would text the owner "ETA to contact lead: Daniel" and
                // suppress the first-to-claim yank.
                effectiveTimeframe = "";
                // Confirm only when there was something to disambiguate. With
                // a single live offer the sender already knows what they took,
                // and acking every named claim would add a text per lead.
                if (combined.length > 1) {
                  ackLeadLabel = match.label;
                  ackKind = picked.candidate.spokeCheck ? "spoke_check" : "claim";
                }
              }
            }
          } else if (nameFirstMatchedRunIds !== null) {
            // The reversed reply matched a candidate that is already gone;
            // same named no-match as above, with nothing left to list.
            namedNoMatch = true;
          }
        }
        if (claimTf.digit === "2") {
          // Does the comma'd text name one of this teammate's live offers?
          // "2, Jane" is a no (spoke check) or a pass (claim offer) for
          // Jane only, resolved on a full first-name or full-name match.
          // A pass reason ("2, out of town") names nobody and keeps the
          // older behavior: pass the newest offer with the text as the
          // reason. An answer word ("2, no") names nobody either, but it
          // behaves exactly like a bare "2", so with several pending
          // leads where any is a spoke check it asks which lead the no
          // is for instead of passing the newest (Bugbot, PR #2599
          // round 6); all-claim pending keeps the bare pass exemption.
          // But a plausible name that
          // matches no live offer asks again below, exactly like the
          // named "1" path: falling through would reject the newest
          // offer for a mistyped or stale name.
          // Alerts and bookings have nothing to pass, so only offers join.
          const liveOffers = await findLiveOfferRunsFor(supabase, businessId, from);
          const candidates = collapseOfferCandidates(liveOffers.map((o) => o.candidate));
          const answerAsk = answerWordAskBackText("2", claimTf.timeframe, candidates);
          if (answerAsk) {
            return await consumeAmbiguousOfferReply({
              supabase,
              businessId,
              from,
              ackTo: to,
              eventId,
              envelope,
              telnyxApiKey,
              messagingProfileId,
              smsFromE164,
              text: answerAsk
            });
          }
          const match = nameFirstMatchedRunIds
            ? resolvedNameFirstMatch(candidates, nameFirstMatchedRunIds)
            : matchNamedOfferReply(candidates, claimTf.timeframe, "2");
          if (match.kind === "ambiguous") {
            return await consumeAmbiguousOfferReply({
              supabase,
              businessId,
              from,
              ackTo: to,
              eventId,
              envelope,
              telnyxApiKey,
              messagingProfileId,
              smsFromE164,
              text: ambiguousPassText(match.labels, offerReplyKind(candidates))
            });
          }
          if (match.kind === "one") {
            const picked = liveOffers.find((o) => o.run.id === match.runId);
            if (picked) {
              resolvedPassOffer = { run: picked.run, broadcast: picked.broadcast };
              // The text was a name, not a reason.
              effectivePassReason = "";
            }
          }
          if (
            match.kind === "none" &&
            (nameFirstMatchedRunIds !== null ||
              (candidates.length > 0 &&
                isPlausibleNamedOfferReply(claimTf.timeframe, candidates)))
          ) {
            namedNoMatch = true;
            namedPassNoMatch = true;
            namedNoMatchLabels = askBackLabels(candidates);
            namedNoMatchKind = offerReplyKind(candidates);
          }
        }
        // Skipped entirely on an unmatched name: tryAgentClaimWithTimeframe
        // falls back to the sender's newest live offer, which is exactly the
        // guess we must not make here.
        const liveHandled = namedNoMatch
          ? null
          : await tryAgentClaimWithTimeframe({
              supabase,
              businessId,
              from,
              ackTo: to,
              eventId,
              envelope,
              telnyxApiKey,
              messagingProfileId,
              smsFromE164,
              digit: claimTf.digit,
              timeframe: effectiveTimeframe,
              ...(resolvedOffer ? { resolvedOffer } : {}),
              ...(ackLeadLabel ? { ackLeadLabel } : {}),
              ...(ackKind ? { ackKind } : {})
            });
        if (liveHandled) return liveHandled;

        // Skipped on an unmatched named pass for the same reason: the
        // pass fallback is the newest offer, which the named form ruled out.
        const passHandled = namedPassNoMatch
          ? null
          : await tryAgentPassWithReason({
              supabase,
              businessId,
              from,
              ackTo: to,
              eventId,
              envelope,
              telnyxApiKey,
              messagingProfileId,
              smsFromE164,
              digit: claimTf.digit,
              timeframe: claimTf.timeframe,
              passReason: effectivePassReason,
              ...(resolvedPassOffer ? { resolvedOffer: resolvedPassOffer } : {}),
              matchedRunIds: nameFirstMatchedRunIds
            });
        if (passHandled) return passHandled;

        const lateHandled = await tryLateClaim({
          supabase,
          businessId,
          from,
          ackTo: to,
          eventId,
          envelope,
          telnyxApiKey,
          messagingProfileId,
          smsFromE164,
          digit: claimTf.digit,
          // Answer words go in as a bare digit, never as an ETA.
          timeframe: isOfferAnswerText(claimTf.timeframe) ? "" : claimTf.timeframe,
          matchedRunIds: nameFirstMatchedRunIds,
          liveNamedNoMatch: namedNoMatch,
          namedNoMatchKind: namedNoMatch ? namedNoMatchKind : undefined
        });
        if (lateHandled) return lateHandled;

        // Past the 24h late window, a named "1, <lead>" can still match an
        // expired warm call inside 7 days. This runs before the live
        // unmatched ask, so a named expired lead wins even when other live
        // offers exist.
        const expiredHandled = await tryExpiredClaim({
          supabase,
          businessId,
          from,
          ackTo: to,
          eventId,
          envelope,
          telnyxApiKey,
          messagingProfileId,
          smsFromE164,
          digit: claimTf.digit,
          timeframe: isOfferAnswerText(claimTf.timeframe) ? "" : claimTf.timeframe,
          matchedRunIds: nameFirstMatchedRunIds
        });
        if (expiredHandled) return expiredHandled;

        // Named a lead nobody can hand them, and the late-claim scan had
        // nothing to say either. Answer with what they DO have instead of
        // claiming something they never asked for.
        if (namedNoMatch) {
          return await consumeAmbiguousOfferReply({
            supabase,
            businessId,
            from,
            ackTo: to,
            eventId,
            envelope,
            telnyxApiKey,
            messagingProfileId,
            smsFromE164,
            text: namedPassNoMatch
              ? unmatchedPassText(claimTf.timeframe, namedNoMatchLabels, namedNoMatchKind)
              : unmatchedClaimText(
                  claimTf.timeframe,
                  namedNoMatchLabels,
                  undefined,
                  namedNoMatchKind
                ),
            decision: OFFER_REPLY_DECISION.claim_name_unmatched,
            keySuffix: "offer-reply-unmatched"
          });
        }

        const staleHandled = await tryStaleOfferAck({
          supabase,
          businessId,
          from,
          ackTo: to,
          eventId,
          envelope,
          telnyxApiKey,
          messagingProfileId,
          smsFromE164,
          digit: claimTf.digit
        });
        if (staleHandled) return staleHandled;
      }

      // Single digits 1-9: agent offers understand 1/2; owner approvals map
      // the digit against the option list stored on the pending run (gates
      // offer up to 4 options today, approve / skip / bypass quiet hours /
      // cancel-last). Anything unmatched falls through to the customer path.
      // A bare 1-9 right after a knowledge-conflict text is the owner
      // settling that alert ("1" meaning the first side), not a lead
      // claim. The conflict text has to be the newest prompt: a lead
      // offer or approval sent after it still owns the digit. Day-1
      // alerts are dashboard-only, so they never take this branch.
      let knowledgeConflictOwnsDigit = false;
      if (/^[1-9]$/.test(offerReplyBody)) {
        knowledgeConflictOwnsDigit = await ownerKnowledgeConflictPreemptsDigit(
          supabase,
          businessId,
          from
        );
      }
      if (/^[1-9]$/.test(offerReplyBody) && !knowledgeConflictOwnsDigit) {
        // AiFlow agent/owner acks must reply from the business's OWN number (the
        // per-tenant DID the worker also sends prompts from), NOT the global
        // TELNYX_SMS_FROM_E164, otherwise the ack lands in a separate thread
        // from the prompt. Mirror the worker's messagingConfig: per-tenant
        // settings override env, and the DID the message arrived on (`to`) is
        // the safest final fallback (it's always a valid sender on the profile).
        const { data: bizSettingsRow } = await supabase
          .from("business_telnyx_settings")
          .select("forward_to_e164, telnyx_messaging_profile_id, telnyx_sms_from_e164")
          .eq("business_id", businessId)
          .maybeSingle();
        const bizSettings = bizSettingsRow as
          | {
              forward_to_e164?: string | null;
              telnyx_messaging_profile_id?: string | null;
              telnyx_sms_from_e164?: string | null;
            }
          | null;
        const ackProfile =
          (bizSettings?.telnyx_messaging_profile_id &&
            bizSettings.telnyx_messaging_profile_id.trim()) ||
          messagingProfileId;
        const ackFrom =
          (bizSettings?.telnyx_sms_from_e164 && bizSettings.telnyx_sms_from_e164.trim()) ||
          to ||
          smsFromE164;
        const canAck = Boolean(telnyxApiKey && ackProfile && from);

        // Matches the sender's newest live offer across BOTH shapes: a
        // single offer (routing.offered) or a broadcast fan-out
        // (routing.offered_all, route_to_team agentNames).
        const found = await findLiveOfferRunFor(supabase, businessId, from);
        const offer = found?.run ?? null;
        const isBroadcast = found?.broadcast === true;
        // Agent offers: "1" claims, "2" passes, universal on every flow. Any
        // other digit falls through to the owner-approval check and then the
        // normal customer path.
        const bareClaim = offerReplyBody === "1";
        const barePass = offerReplyBody === "2";
        // Unowned-lead ALERTS are claimable too: teammates reply "1" to them
        // out of habit, and without a record that digit lands on an unrelated
        // older offer. Claims only. A "2" retires the sender from an offer,
        // and there is nothing to retire from on an alert.
        const alertCandidates = bareClaim
          ? await findLiveUnownedAlertsFor(supabase, businessId, from, new Date().toISOString())
          : [];
        // Broadcast BOOKING invites are the third claimable class ("first to
        // reply 1 takes it"). Claims only, same as alerts: there is nothing
        // for a "2" to retire from.
        const bookingCandidates = bareClaim
          ? await findLiveBookingClaimsFor(supabase, businessId, from, new Date().toISOString())
          : [];

        // The owner's eligible SMS approval, resolved before a bare "1"
        // claims a lead or asks which lead. Loaded once: the decision
        // below reuses the row. A lookup failure stores null, so the claim
        // is not suppressed and the gate is not approved.
        type PendingApproval = {
          id: string;
          context: Record<string, unknown> | null;
          updated_at?: string | null;
        };
        let pendingApproval: PendingApproval | null | undefined;
        let cachedApprovalRows: PendingApproval[] | null = null;
        const loadPendingApproval = async (): Promise<PendingApproval | null> => {
          if (pendingApproval !== undefined) return pendingApproval;
          pendingApproval = null;
          if (!businessId || !from) return pendingApproval;
          const ownerForward = normalizeE164(bizSettings?.forward_to_e164 ?? "");
          if (!ownerForward || from !== ownerForward) return pendingApproval;
          const { data: apprRows, error: apprErr } = await supabase
            .from("ai_flow_runs")
            .select("id, context, updated_at")
            .eq("business_id", businessId)
            .eq("status", "awaiting_approval")
            .order("updated_at", { ascending: false })
            .limit(10);
          if (apprErr) {
            console.error("ai_flow_runs approval sms lookup", apprErr);
            return pendingApproval;
          }
          cachedApprovalRows = (apprRows ?? []) as PendingApproval[];
          const latestPrompt = await lookupLatestReplyPromptAtMs(supabase, businessId, from, {
            countOwnerPrompts: true
          });
          if (latestPrompt.ok !== true) return pendingApproval;
          pendingApproval = pickApprovalSmsRun(
            cachedApprovalRows,
            latestPrompt.atMs,
            Date.now()
          );
          return pendingApproval;
        };
        const approvalForClaim = bareClaim ? await loadPendingApproval() : null;
        const approvalPromptMs = approvalForClaim ? approvalPromptAtMs(approvalForClaim) : null;

        // A lone "1" while several leads are pending does not say WHICH lead.
        // It used to take whichever run was touched most recently, which is
        // not even reliably the newest offer, and nothing was texted back, so
        // the wrong lead could be claimed silently. Ask instead, in the
        // wording of what is pending: spoke checks ask "1, <name>" for yes,
        // "2, <name>" for no, never claim wording. A pass on claim offers
        // stays exempt below: "2" retires the sender from an offer rather
        // than assigning anyone, so picking the newest cannot mis-assign a
        // lead. A spoke-check "2" is a lead-specific no, so it asks too.
        //
        // Offers and alerts are counted TOGETHER, because from the phone they
        // are indistinguishable: two texts, both about a lead, both answered
        // with "1".
        if (bareClaim && (offer || alertCandidates.length > 0 || bookingCandidates.length > 0)) {
          const liveOffers = offer ? await findLiveOfferRunsFor(supabase, businessId, from) : [];
          // Offers, alerts, and bookings are counted TOGETHER, then collapsed
          // to one row per lead. Stacked alerts about the same phone used to
          // make a lone "1" ask "Christopher or Christopher".
          const uniqueLeads = collapseOfferCandidates([
            ...liveOffers.map((o) => o.candidate),
            ...alertCandidates.map((a) => ({
              runId: `${ALERT_CANDIDATE_PREFIX}${a.alertId}`,
              leadLabel: a.leadLabel ?? "",
              leadPhone: a.leadE164
            })),
            ...bookingCandidates.map((b) => ({
              runId: `${BOOKING_CANDIDATE_PREFIX}${b.offerId}`,
              leadLabel: bookingClaimLabel(b),
              leadPhone: ""
            }))
          ]);
          const surfaceClocks: Array<number | null> = [
            ...liveOffers.map((live) =>
              offerReplyPromptAtMs({
                lastOfferSmsAtMs: parseRouting(live.run.context?.routing).last_offer_sms_at_ms,
                updatedAt: null,
                kind: "live"
              })
            ),
            ...alertCandidates.map((alert) => timeOf(alert.promptedAt)),
            ...bookingCandidates.map((booking) => timeOf(booking.promptedAt))
          ];
          // Every pending surface is older than the approval, so this "1"
          // answers the approval. A missing send time keeps the ask or the
          // claim: that surface may be the newer prompt.
          const surfacesYield = ambiguousOffersYieldToApproval({
            offerPromptAtMs: surfaceClocks,
            unknownOfferClock: surfaceClocks.some((at) => at == null),
            approvalPromptAtMs: approvalPromptMs
          });
          if (uniqueLeads.length > 1 && !surfacesYield) {
            const replyKind = offerReplyKind(uniqueLeads);
            return await consumeAmbiguousOfferReply({
              supabase,
              businessId,
              from,
              ackTo: to,
              eventId,
              envelope,
              telnyxApiKey,
              messagingProfileId,
              smsFromE164,
              text: bareDigitAmbiguityText(askBackLabels(uniqueLeads), replyKind)
            });
          }
          const onlyLead = uniqueLeads[0];
          // Exactly one candidate and it is an alert: no run to resume, so
          // claim the alert here. An offer falls through to the paths below.
          if (!surfacesYield && onlyLead?.runId.startsWith(ALERT_CANDIDATE_PREFIX)) {
            const picked = alertCandidates.find(
              (a) => `${ALERT_CANDIDATE_PREFIX}${a.alertId}` === onlyLead.runId
            );
            if (picked) {
              return await consumeAlertClaim({
                supabase,
                businessId,
                from,
                ackTo: to,
                eventId,
                envelope,
                telnyxApiKey,
                messagingProfileId,
                smsFromE164,
                candidate: picked
              });
            }
          }
          // Exactly one candidate and it is a booking invite: same shape.
          if (!surfacesYield && onlyLead?.runId.startsWith(BOOKING_CANDIDATE_PREFIX)) {
            const picked = bookingCandidates.find(
              (b) => `${BOOKING_CANDIDATE_PREFIX}${b.offerId}` === onlyLead.runId
            );
            if (picked) {
              return await consumeBookingClaim({
                supabase,
                businessId,
                from,
                ackTo: to,
                eventId,
                envelope,
                telnyxApiKey,
                messagingProfileId,
                smsFromE164,
                candidate: picked
              });
            }
          }
        }
        // A bare "2" with several pending leads where at least one is a
        // spoke check does not say WHICH lead the no is for, and a spoke
        // no escalates that specific lead. Ask in spoke (or mixed)
        // wording instead of passing the newest. All-claim pending keeps
        // the pass exemption documented above.
        let barePassAmbiguity = false;
        if (barePass && offer) {
          const liveOffers = await findLiveOfferRunsFor(supabase, businessId, from);
          const uniqueLeads = collapseOfferCandidates(liveOffers.map((o) => o.candidate));
          const replyKind = offerReplyKind(uniqueLeads);
          barePassAmbiguity = uniqueLeads.length > 1 && replyKind !== "claim";
          if (barePassAmbiguity) {
            return await consumeAmbiguousOfferReply({
              supabase,
              businessId,
              from,
              ackTo: to,
              eventId,
              envelope,
              telnyxApiKey,
              messagingProfileId,
              smsFromE164,
              text: bareDigitAmbiguityText(askBackLabels(uniqueLeads), replyKind)
            });
          }
        }
        // A live countdown yields only when its offer text is present and
        // not strictly newer than the approval. A missing stamp does not
        // drop the claim. A pass ("2") never yields.
        const liveOfferYields = Boolean(
          offer &&
            bareClaim &&
            claimYieldsToNewerApproval({
              offerPromptAtMs: offerReplyPromptAtMs({
                lastOfferSmsAtMs: parseRouting(offer.context?.routing).last_offer_sms_at_ms,
                updatedAt: null,
                kind: "live"
              }),
              approvalPromptAtMs: approvalPromptMs,
              missingOfferClockYields: false
            })
        );
        if (offer && (bareClaim || barePass) && !liveOfferYields) {
          const claimed = bareClaim;
          // Ownership gate (claims only; a pass is always welcome): see
          // contactOwnerBlocking.
          if (claimed) {
            const blocked = await contactOwnerBlocking(supabase, businessId, offer.context, from, offer.id);
            if (blocked) {
              return await consumeOwnerBlockedClaim({
                supabase,
                businessId,
                from,
                ackTo: to,
                eventId,
                envelope,
                telnyxApiKey,
                messagingProfileId,
                smsFromE164,
                digit: offerReplyBody,
                timeframe: "",
                runId: offer.id,
                ...blocked
              });
            }
          }
          const prevRouting = parseRouting(offer.context?.routing);
          // Broadcast: a competing offeree's claim already in flight wins.
          // A losing claim gets the correction text; a pass on a taken lead
          // is just logged.
          if (isBroadcast && broadcastClaimConflict(prevRouting, from)) {
            return await consumeRacedOfferReply({
              supabase,
              businessId,
              from,
              ackTo: to,
              eventId,
              envelope,
              telnyxApiKey,
              messagingProfileId,
              smsFromE164,
              digit: offerReplyBody,
              timeframe: "",
              telemetryDecision: claimed
                ? OFFER_REPLY_DECISION.claim_raced
                : OFFER_REPLY_DECISION.reject_raced,
              textBack: claimed
            });
          }
          prevRouting.last_event = claimed ? "claim" : "reject";
          prevRouting.reply_from = from;
          // A bare digit answers the question asked (on a spoke check, a
          // bare "1" confirms spoke); it never named a lead.
          delete prevRouting.claim_named;
          if (isBroadcast && claimed) {
            // Stamp the claimer into offered/offered_name so the worker's
            // shared claim finalization sees a normal claim; offered_all
            // stays intact, the worker texts the losing offerees off it.
            prevRouting.offered = from;
            prevRouting.offered_name = prevRouting.offered_names?.[from] ?? "";
          }
          // Broadcast run (offered_all present, even when this sender
          // matched via a pending-claim `offered` stamp): a pass retires just
          // this passer, and a passer retracting a still-pending claim loses
          // the `offered` pointer so they can't re-claim what they passed on.
          if (!claimed && (prevRouting.offered_all ?? []).length > 0) {
            prevRouting.offered_all = (prevRouting.offered_all ?? []).filter(
              (p) => p !== from
            );
            if (prevRouting.offered === from) {
              delete prevRouting.offered;
              delete prevRouting.offered_name;
            }
          }
          // A pass_reason stamped by an earlier "2, <reason>" (not yet consumed
          // by the worker) belongs to THAT reply, a bare digit carries none, so
          // clear it or the worker would attribute the old text to this reply.
          delete prevRouting.pass_reason;
          const nextContext = { ...(offer.context ?? {}), routing: prevRouting };
          // Only block terminal rows; 'awaiting_agent' and 'queued' are both
          // valid to resume (the latter covers the sweep-raced window above).
          // Optimistic concurrency: gate on the revision we read (trigger-
          // bumped on every update) so a concurrent first-to-claim yank is
          // never overwritten by this stale routing snapshot.
          const { data: resumed, error: resumeErr } = await supabase
            .from("ai_flow_runs")
            .update({
              status: "queued",
              awaiting_agent_e164: null,
              respond_by_at: null,
              context: nextContext,
              updated_at: new Date().toISOString()
            })
            .eq("id", offer.id)
            .eq("revision", offer.revision)
            .in("status", ["awaiting_agent", "queued"])
            .select("id");
          if (resumeErr) {
            console.error("ai_flow_runs resume from agent reply", resumeErr);
            return new Response(
              JSON.stringify({ ok: false, error: "agent_resume_failed" }),
              { status: 503, headers: { "Content-Type": "application/json" } }
            );
          }
          if (!resumed || (resumed as unknown[]).length === 0) {
            // Lost the race (e.g. a first-to-claim yank landed first). A raced
            // claim gets a correction text; a raced pass is just logged.
            return await consumeRacedOfferReply({
              supabase,
              businessId,
              from,
              ackTo: to,
              eventId,
              envelope,
              telnyxApiKey,
              messagingProfileId,
              smsFromE164,
              digit: offerReplyBody,
              timeframe: "",
              telemetryDecision: claimed
                ? OFFER_REPLY_DECISION.claim_raced
                : OFFER_REPLY_DECISION.reject_raced,
              textBack: claimed
            });
          }
          // A teammate's offer reply is NEVER a customer message: short-circuit
          // regardless of how many rows the guarded update touched.
          //
          // Team offers stay quiet: the offer SMS already carried the lead
          // details. A warm call is the exception, because the next thing
          // that happens is a phone call and the owner needs the lead's name.
          let ackSent: string | null = null;
          if (claimed && prevRouting.warm_call === true) {
            const vars = (offer.context?.vars ?? {}) as Record<string, unknown>;
            const named =
              typeof prevRouting.warm_call_lead === "string" ? prevRouting.warm_call_lead : "";
            const text = warmCallClaimAck(named.trim() || leadLabelFromVars(vars));
            if (canAck) {
              const send = await sendQuotaReservedSms(supabase, businessId, {
                apiKey: telnyxApiKey,
                messagingProfileId: ackProfile,
                fromE164: ackFrom,
                toE164: from,
                text,
                idempotencyKey: `${eventId}:warm-call-claim`
              }, { surface: "warm_call_claim_ack" });
              if (!send.ok) {
                console.error("warm-call claim ack", send.status, send.body.slice(0, 300));
              } else {
                ackSent = text;
              }
            }
          }
          await persistOfferReplyJob({
            supabase,
            businessId,
            eventId,
            envelope,
            from,
            staffKind: "team",
            ackSent
          });
          await telemetryRecord(supabase, "ai_flow_agent_offer_reply", {
            business_id: businessId,
            run_id: offer.id,
            event_id: eventId,
            decision: claimed ? OFFER_REPLY_DECISION.claim : OFFER_REPLY_DECISION.reject
          });
          return new Response(
            JSON.stringify({ ok: true, agent_offer: claimed ? "claimed" : "rejected" }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }

        // Lead-specific matching runs before the approval decision. A "1"
        // answers the lead offer, including a warm call whose 5-minute
        // window closed and whose 24-hour claim window has not, unless the
        // eligible approval prompt is newer than or equal to that offer.
        {
          const lateHandled = await tryLateClaim({
            supabase,
            businessId,
            from,
            ackTo: to,
            eventId,
            envelope,
            telnyxApiKey,
            messagingProfileId,
            smsFromE164,
            digit: offerReplyBody,
            timeframe: "",
            yieldToPromptAtMs: approvalPromptMs
          });
          if (lateHandled) return lateHandled;
        }

        /**
         * Both a parked approval gate and a pending "what would you like me to
         * say?" relay prompt are answered by free text, so when both are open
         * one has to yield. Newest wins, which is the same rule this handler
         * already applies to multiple pending approvals, and it matches what
         * an owner means: they are answering the last thing that was asked.
         *
         * Compared against the approval's own `decided_at`-less park time, so
         * the run's `updated_at` stands in for when the gate asked.
         */
        const ownerReplyPromptIsNewer = async (
          db: typeof supabase,
          bizId: string,
          appr: { updated_at?: string | null }
        ): Promise<boolean> => {
          const { data } = await db
            .from("sms_owner_reply_prompts")
            .select("created_at")
            .eq("business_id", bizId)
            .is("answered_at", null)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
          const promptAt = (data as { created_at?: string } | null)?.created_at;
          if (!promptAt || !isPromptFresh(promptAt, Date.now())) return false;
          const parkedAt = appr.updated_at ? Date.parse(appr.updated_at) : NaN;
          const asked = Date.parse(promptAt);
          if (!Number.isFinite(asked)) return false;
          // An unparseable park time yields to the relay: a customer waiting on
          // a verbatim answer is the worse thing to strand.
          return !Number.isFinite(parkedAt) || asked > parkedAt;
        };

        // Owner approval via SMS: the digit maps against the option list the
        // worker STORED on the pending run when it parked (approve and skip
        // lead, optional extras like "bypass quiet hours" in between, cancel
        // is always the last digit), mirroring the dashboard buttons
        // (decideAiFlowApproval). Only honored when the reply comes from the
        // business's configured owner forward number, and only after no lead
        // offer matched above (an owner who is also a roster agent
        // claims/rejects their own offer first). The gate must still be
        // inside its 24-hour window, and its prompt must be the latest
        // prompt sent to this owner. Dashboard and Slack buttons are not
        // filtered here. A lookup failure fails closed: do not approve.
        // The row was already loaded for the claim yield above.
        if (businessId) {
          const ownerForward = normalizeE164(bizSettings?.forward_to_e164 ?? "");
          if (ownerForward && from === ownerForward) {
            const appr = await loadPendingApproval();
            const newerOther = await lookupLatestReplyPromptAtMs(supabase, businessId, from, {
              countOwnerPrompts: true, // pragma: allowlist secret
              countApprovalStamps: false
            });
            if (newerOther.ok && cachedApprovalRows) {
              const settled = await settleOwnerApprovalReply(supabase, {
                businessId,
                from,
                reply: offerReplyBody,
                flowRows: cachedApprovalRows,
                newerOtherAtMs: newerOther.atMs,
                nowMs: Date.now()
              });
              if (settled.kind === "failed") {
                console.error("ai_flow_runs approve from owner sms", settled.error);
                return new Response(
                  JSON.stringify({ ok: false, error: "approval_resume_failed" }),
                  { status: 503, headers: { "Content-Type": "application/json" } }
                );
              }
              if (settled.kind === "handled") {
                const ack = settled.decision
                  ? settled.applied
                    ? approvalDecisionAck(settled.decision, settled.actionLabel) + settled.suffix
                    : "That request was already handled, no change made."
                  : settled.text;
                let ackSent: string | null = null;
                if (canAck) {
                  const send = await sendQuotaReservedSms(supabase, businessId, {
                    apiKey: telnyxApiKey,
                    messagingProfileId: ackProfile,
                    fromE164: ackFrom,
                    toE164: from,
                    text: ack,
                    idempotencyKey: `${eventId}:approval-ack`
                  }, { surface: "approval_ack" });
                  if (!send.ok) {
                    console.error("approval ack reply", send.status, send.body.slice(0, 300));
                  } else {
                    ackSent = ack;
                  }
                }
                await persistOfferReplyJob({
                  supabase,
                  businessId,
                  eventId,
                  envelope,
                  from,
                  staffKind: "owner",
                  ackSent
                });
                await telemetryRecord(supabase, "ai_flow_approval_sms_reply", {
                  business_id: businessId,
                  run_id: settled.runId,
                  event_id: eventId,
                  decision: settled.applied && settled.decision ? settled.decision : "noop"
                });
                return new Response(
                  JSON.stringify({
                    ok: true, // pragma: allowlist secret
                    approval: settled.applied && settled.decision ? settled.decision : settled.decision ? "noop" : "ask"
                  }),
                  { status: 200, headers: { "Content-Type": "application/json" } }
                );
              }
            }
            const approvalCtx =
              appr?.context?.approval && typeof appr.context.approval === "object"
                ? (appr.context.approval as Record<string, unknown>)
                : null;

            // Not a digit: a modify-capable gate also takes the answer an
            // owner actually sends ("shorter, drop the second paragraph").
            // Runs immediately after the digit branch and BEFORE the
            // owner-reply relay below, because a parked approval is the more
            // specific pending question; a relay prompt raised more recently
            // still wins, on the same most-recent rule this handler already
            // uses for multiple approvals.
            const modify = appr
              ? approvalModifyForReply(
                  parseStoredRedraftStepIndex(approvalCtx?.redraft_step_index),
                  offerReplyBody
                )
              : null;
            if (appr && modify && !(await ownerReplyPromptIsNewer(supabase, businessId, appr))) {
              // Re-point the resume marker at the step we are rewinding TO.
              // The run parked on the gate, so vars.__resume_step_id still
              // names the gate; resolveResumeIndex follows the marker over
              // current_step, so leaving it would land the resume right back
              // on the gate and silently drop the redraft. This is the same
              // external-writer case withResumeMarkerVar documents, and the
              // same call the route-claim and goal rewinds above already make.
              const redraftStepId =
                typeof approvalCtx?.redraft_step_id === "string"
                  ? approvalCtx.redraft_step_id
                  : null;
              const nextContext = withResumeMarkerVar(
                {
                  ...(appr.context ?? {}),
                  approval: {
                    decision: "modify",
                    decided_by: `sms:${from}`,
                    note: modify.note,
                    decided_at: new Date().toISOString()
                  }
                },
                redraftStepId
              );
              const { data: rewound, error: modErr } = await supabase
                .from("ai_flow_runs")
                .update({
                  status: "queued",
                  // Rewind: the run re-runs the drafting step with the note in
                  // scope, then parks at this same gate with the new draft.
                  current_step: modify.redraftStepIndex,
                  context: nextContext,
                  claimed_at: null,
                  updated_at: new Date().toISOString()
                })
                .eq("id", appr.id)
                .eq("status", "awaiting_approval")
                .select("id");
              if (modErr) {
                console.error("ai_flow_runs modify from owner sms", modErr);
                return new Response(
                  JSON.stringify({ ok: false, error: "approval_modify_failed" }),
                  { status: 503, headers: { "Content-Type": "application/json" } }
                );
              }
              const applied = (rewound ?? []).length > 0;
              const ack = applied
                ? "Got it, redoing that with your changes. I'll send it over."
                : "That request was already handled, no change made.";
              let ackSent: string | null = null;
              if (canAck) {
                const send = await sendQuotaReservedSms(supabase, businessId, {
                  apiKey: telnyxApiKey,
                  messagingProfileId: ackProfile,
                  fromE164: ackFrom,
                  toE164: from,
                  text: ack,
                  idempotencyKey: `${eventId}:approval-modify-ack`
                }, { surface: "approval_modify_ack" });
                if (!send.ok) {
                  console.error("approval modify ack", send.status, send.body.slice(0, 300));
                } else {
                  ackSent = ack;
                }
              }
              await persistOfferReplyJob({
                supabase,
                businessId,
                eventId,
                envelope,
                from,
                staffKind: "owner",
                ackSent
              });
              await telemetryRecord(supabase, "ai_flow_approval_sms_modify", {
                business_id: businessId,
                run_id: appr.id,
                event_id: eventId,
                applied
              });
              return new Response(
                JSON.stringify({ ok: true, approval: applied ? "modify" : "noop" }),
                { status: 200, headers: { "Content-Type": "application/json" } }
              );
            }
          }
        }

        // Stale offer reply (see tryStaleOfferAck): a digit that matched no
        // live offer, no approval, and no late-claimable run still gets a
        // deterministic "here's what happened to that lead" ack.
        const staleHandled = await tryStaleOfferAck({
          supabase,
          businessId,
          from,
          ackTo: to,
          eventId,
          envelope,
          telnyxApiKey,
          messagingProfileId,
          smsFromE164,
          digit: offerReplyBody
        });
        if (staleHandled) return staleHandled;
      }
    }

    // CTIA compliance gate: refuse to enqueue (and therefore refuse to auto-reply via
    // Rowboat) for senders who have already sent STOP. This is a hard-stop; no job row
    // is created so the worker never attempts an outbound reply.
    if (from) {
      const { data: optedRaw, error: optLookErr } = await supabase.rpc("sms_is_opted_out", {
        p_business_id: businessId,
        p_sender_e164: from
      });
      if (optLookErr) {
        console.error("sms_is_opted_out", optLookErr);
      } else if (optedRaw === true) {
        await telemetryRecord(supabase, "sms_inbound_suppressed_opt_out", {
          business_id: businessId,
          event_id: eventId
        });
        return new Response(JSON.stringify({ ok: true, skip: "opted_out" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
    }

    // Kill switch + Safe Mode gate (§CustomerChannelGate):
    //   is_paused           → drop the message, no reply, no forward.
    //   safe_mode + forward → forward the text to the owner's cell and stop.
    //   safe_mode w/o fwd   → treated as kill switch (fail-safe; the API
    //                         prevents this state but protects against
    //                         direct DB edits).
    // Runs AFTER STOP/HELP/START compliance so carrier-required auto-replies
    // always fire, and AFTER the opt-out check so we never forward messages
    // from suppressed senders.
    const { data: bizRow } = await supabase
      .from("businesses")
      .select("is_paused, customer_channels_enabled, owner_name, phone")
      .eq("id", businessId)
      .maybeSingle();
    const biz = bizRow as
      | {
          is_paused?: boolean;
          customer_channels_enabled?: boolean;
          owner_name?: string | null;
          phone?: string | null;
        }
      | null;

    // Roster lookup for the team-member gate (applied below on BOTH the Safe
    // Mode path and the normal path, only the kill switch outranks it). A
    // roster employee's free-text reply (anything that wasn't a 1/2 offer
    // digit or an approval digit above) must NEVER be treated as a customer
    // message, no Coworker auto-reply, no AiFlow lead trigger, no
    // customer-memory profile. Fail CLOSED on a lookup error (503 → Telnyx
    // redelivers): silently treating an employee as a customer is exactly
    // what this gate exists to prevent.
    let teamMember: { name?: string | null } | null = null;
    // Owner vs employee, drives staff_kind on the queued job and the persona
    // the worker builds. Null whenever teamMember is null (ordinary customer).
    let teamMemberKind: "owner" | "team" | null = null;
    if (from) {
      const { data: memberRow, error: memberErr } = await supabase
        .from("ai_flow_team_members")
        .select("name")
        .eq("business_id", businessId)
        .eq("phone_e164", from)
        .eq("active", true)
        .maybeSingle();
      if (memberErr) {
        console.error("team member lookup", memberErr);
        return new Response(
          JSON.stringify({ ok: false, error: "team_lookup_failed" }),
          { status: 503, headers: { "Content-Type": "application/json" } }
        );
      }
      teamMember = memberRow as { name?: string | null } | null;
      if (teamMember) teamMemberKind = "team";
      // The OWNER's own numbers get the same gate: a free text from the
      // owner is never a customer message, and without this the worker
      // would AI-chat with the owner and auto-create a customer profile for
      // their cell. Checked against ALL owner-configured numbers, the Safe
      // Mode forward cell, the notification alert phone, and the onboarding
      // phone, plus TELNYX_OWNER_PHONE when that env fallback is the number
      // dispatchUrgentNotification would actually text (no coercible alert
      // phone on the business). The gate's owner-forward is a no-op when
      // sender === forward number.
      //
      // This check runs even when the roster matched: owner > employee, same
      // precedence `resolveContactNames` applies. An owner whose cell is also
      // on the ai_flow_team_members roster must still be classified "owner",
      // it drives the worker persona AND the forward_owner reply relay below
      // (a roster-shadowed owner could otherwise never answer a "what would
      // you like me to say?" prompt).
      {
        const ownerCheck = await ownerAlertNumbers(supabase, businessId);
        if (ownerCheck.readFailed) {
          console.error("owner number lookup", "read failed");
          return new Response(
            JSON.stringify({ ok: false, error: "team_lookup_failed" }),
            { status: 503, headers: { "Content-Type": "application/json" } }
          );
        }
        const sender = normalizeE164(from) ?? "";
        if (sender && ownerCheck.numbers.includes(sender)) {
          // Keep the roster name when it exists (it's usually more specific
          // than the generic owner_name), but the KIND is owner.
          teamMember = {
            name: teamMember?.name?.trim() || biz?.owner_name?.trim() || "Owner"
          };
          teamMemberKind = "owner";
        }
      }
    }

    // Staff-SMS behavior flags (default: assistant replies, no owner forward).
    // Only read when the sender is staff, customers never hit this path.
    let staffReplyEnabled = true;
    let staffForwardEnabled = false;
    if (teamMember) {
      const [fwdCfgRes, staffModeRes] = await Promise.all([
        // Forwarding a staff text to the owner's cell is SMS-specific and
        // stays on the Telnyx settings row.
        supabase
          .from("business_telnyx_settings")
          .select("staff_sms_forward_to_owner_enabled")
          .eq("business_id", businessId)
          .maybeSingle(),
        // Whether staff get answered at all is now per surface, shared with
        // every other channel. Lockstep mirror of
        // src/lib/owner-surfaces/staff-mode.ts, which Deno cannot import:
        // same table, same key, same default (a missing row means enabled).
        // The migration that created the table backfilled every tenant's
        // previous staff_sms_assistant_reply_enabled value into it, so an
        // owner who had turned staff replies off stays off.
        supabase
          .from("coworker_staff_mode")
          .select("assistant_reply_enabled")
          .eq("business_id", businessId)
          .eq("surface_key", "sms")
          .maybeSingle()
      ]);
      staffForwardEnabled =
        (fwdCfgRes.data as { staff_sms_forward_to_owner_enabled?: boolean | null } | null)
          ?.staff_sms_forward_to_owner_enabled === true;
      staffReplyEnabled =
        (staffModeRes.data as { assistant_reply_enabled?: boolean | null } | null)
          ?.assistant_reply_enabled !== false;
    }

    // Owner/employee gate, shared by the Safe Mode and normal paths. Two
    // behaviors, controlled by the caller:
    //   reply=true   → enqueue a STAFF job (suppress_reply=false, staff_kind/
    //                  staff_name set). The worker answers in internal-assistant
    //                  mode, no lead intake, no customer profile, so staff can
    //                  text the assistant like they do in the dashboard chat.
    //   reply=false  → the legacy behavior: persist a suppressed `done` job so
    //                  there is no AI reply (used in Safe Mode, or when the
    //                  owner turns the staff reply off).
    //   forward=true → ALSO relay the text to the owner's cell ("[Team] …").
    // Either way the message never starts an AiFlow lead run and never creates
    // a customer-memory profile for a staff number.
    const respondTeamMemberGate = async (
      member: { name?: string | null },
      kind: "owner" | "team",
      opts: { reply: boolean; forward: boolean }
    ): Promise<Response> => {
      const { error: tmJobErr } = await supabase.from("sms_inbound_jobs").insert({
        business_id: businessId,
        telnyx_event_id: eventId,
        payload: envelope as unknown as Record<string, unknown>,
        // reply → leave the job claimable so the worker generates a staff reply;
        // otherwise mark it done so it stays audit-only with no outbound.
        status: opts.reply ? "pending" : "done",
        suppress_reply: !opts.reply,
        // Staff decision is known at insert, in both directions.
        reply_decision_final_at: new Date().toISOString(),
        customer_e164: from,
        staff_kind: kind,
        staff_name: member.name?.trim() || null,
        outbound_idempotency_key: crypto.randomUUID(),
        channel: inboundChannel
      });
      if (tmJobErr && (tmJobErr as { code?: string }).code !== "23505") {
        console.error("team member inbound persist", tmJobErr);
        // When we PROMISED an assistant reply (reply=true), a lost `pending`
        // job means the texter would get nothing AND Telnyx would stop
        // retrying after our 200. Fail loudly so Telnyx retries; the insert is
        // idempotent on telnyx_event_id (a later success dedups via 23505) and
        // the owner forward below is idempotency-keyed, so no double-send.
        if (opts.reply) {
          return new Response(
            JSON.stringify({ ok: false, error: "staff_job_persist_failed" }),
            { status: 500, headers: { "Content-Type": "application/json" } }
          );
        }
      }
      // Optional owner forward (mirrors the Safe Mode forward contract,
      // including its truncation caps). Skipped when the sender IS the
      // owner's forward number, no point forwarding to themselves.
      if (opts.forward) {
        const { data: fwdSettingsRow } = await supabase
          .from("business_telnyx_settings")
          .select("forward_to_e164, telnyx_messaging_profile_id, telnyx_sms_from_e164")
          .eq("business_id", businessId)
          .maybeSingle();
        const fwdSettings = fwdSettingsRow as
          | {
              forward_to_e164?: string | null;
              telnyx_messaging_profile_id?: string | null;
              telnyx_sms_from_e164?: string | null;
            }
          | null;
        const ownerCell = normalizeE164(fwdSettings?.forward_to_e164 ?? "");
        const fwdProfile =
          (fwdSettings?.telnyx_messaging_profile_id &&
            fwdSettings.telnyx_messaging_profile_id.trim()) ||
          messagingProfileId;
        const fwdFrom =
          (fwdSettings?.telnyx_sms_from_e164 && fwdSettings.telnyx_sms_from_e164.trim()) ||
          smsFromE164;
        if (telnyxApiKey && fwdProfile && ownerCell && from !== ownerCell) {
          const rawBody = inboundSmsBody(payload).slice(0, 1000);
          const who = member.name?.trim() || from;
          const send = await sendQuotaReservedSms(supabase, businessId, {
            apiKey: telnyxApiKey,
            messagingProfileId: fwdProfile,
            fromE164: fwdFrom,
            toE164: ownerCell,
            text: `[Team] ${who}: ${rawBody}`.slice(0, 1600),
            idempotencyKey: `${eventId}:team-forward`
          }, { surface: "team_forward" });
          if (!send.ok) {
            console.error("team member forward", send.status, send.body.slice(0, 300));
          }
        }
      }
      await telemetryRecord(supabase, "sms_inbound_team_member", {
        business_id: businessId,
        event_id: eventId,
        member_e164: from,
        staff_kind: kind,
        reply: opts.reply,
        forwarded: opts.forward
      });
      if (opts.reply) {
        return new Response(
          JSON.stringify({ ok: true, staff: kind }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ ok: true, skip: "team_member" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    };

    // Owner/manager assignment intercept: "Assign this lead to David:"
    // plus a forwarded lead, handled deterministically BEFORE the staff
    // reply gate and the owner reply relay, like the digit offer replies.
    // With assistant replies off the gate used to store the text done and
    // suppressed, so nobody was assigned and the parked run round-robined
    // the lead overnight (Amy Laidlaw, 2026-12-31). With replies on the
    // same deterministic path runs instead of a model turn. Non-assignment
    // staff texts return null here and keep their exact old handling; the
    // decision logic lives in _shared/owner_assignment.ts, this closure
    // only wires its IO.
    const tryOwnerAssignment = async (): Promise<Response | null> => {
      if (!teamMember || !from || !businessId) return null;
      const body = inboundSmsBody(payload);
      // Sender settings for both sends (details to the assignee, reply to
      // the sender), resolved once and only when a send actually happens.
      let sendSettings: { profile: string; fromE164: string } | null = null;
      const resolveSendSettings = async (): Promise<{
        profile: string;
        fromE164: string;
      }> => {
        if (sendSettings) return sendSettings;
        const { data: settingsRow } = await supabase
          .from("business_telnyx_settings")
          .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
          .eq("business_id", businessId)
          .maybeSingle();
        const settings = settingsRow as {
          telnyx_messaging_profile_id?: string | null;
          telnyx_sms_from_e164?: string | null;
        } | null;
        sendSettings = {
          profile:
            (settings?.telnyx_messaging_profile_id &&
              settings.telnyx_messaging_profile_id.trim()) ||
            messagingProfileId,
          fromE164:
            (settings?.telnyx_sms_from_e164 &&
              settings.telnyx_sms_from_e164.trim()) ||
            to ||
            smsFromE164
        };
        return sendSettings;
      };
      // Run revisions captured by leadRuns for the bookkeeping CAS writes.
      const runRevisions = new Map<string, number>();

      const outcome = await handleOwnerAssignment(
        { text: body, senderName: teamMember.name ?? null, senderPhone: from },
        {
          listMembers: async (): Promise<AssignmentMember[]> => {
            const { data, error } = await supabase
              .from("ai_flow_team_members")
              .select("id, name, phone_e164, email, active")
              .eq("business_id", businessId);
            if (error) throw new Error(`roster read: ${error.message}`);
            return ((data ?? []) as AssignmentMember[]).map((row) => ({
              id: row.id,
              name: row.name ?? "",
              phone_e164: row.phone_e164 ?? "",
              email: row.email ?? null,
              active: row.active === true
            }));
          },
          senderRole: async (members) => {
            if (teamMemberKind === "owner") return "owner";
            // Manager mirrors the dashboard claim tool: the sender's one
            // roster row's email, then the business membership role. Two
            // rows on one phone, or no email, stay staff.
            const mine = members.filter((member) => member.phone_e164 === from);
            if (mine.length !== 1) return "staff";
            const email = mine[0].email?.trim().toLowerCase();
            if (!email) return "staff";
            // A read error must not read as "not the owner": it throws
            // into the clarify path so the sender is asked to try again
            // instead of being refused as staff.
            const { data: bizRow2, error: bizError } = await supabase
              .from("businesses")
              .select("owner_email")
              .eq("id", businessId)
              .maybeSingle();
            if (bizError) {
              throw new Error(`sender role business read: ${bizError.message}`);
            }
            const ownerEmail = (
              bizRow2 as { owner_email?: string | null } | null
            )?.owner_email
              ?.trim()
              .toLowerCase();
            if (ownerEmail && ownerEmail === email) return "owner";
            const { data: memberRow, error: memberError } = await supabase
              .from("business_members")
              .select("role, status")
              .eq("business_id", businessId)
              .eq("email", email)
              .maybeSingle();
            if (memberError) {
              throw new Error(
                `sender role membership read: ${memberError.message}`
              );
            }
            const membership = memberRow as {
              role?: string | null;
              status?: string | null;
            } | null;
            if (!membership || membership.status === "revoked") return "staff";
            return membership.role === "manager" ? "manager" : "staff";
          },
          findContactByPhone: async (phone) => {
            const { data, error } = await supabase
              .from("contacts")
              .select("customer_e164, display_name, alias_e164s, owner_employee_id")
              .eq("business_id", businessId)
              .or(`customer_e164.eq.${phone},alias_e164s.cs.{${phone}}`)
              .maybeSingle();
            if (error) throw new Error(`contact lookup: ${error.message}`);
            return data ?? null;
          },
          searchContacts: async (name) => {
            const escaped = name.replace(/[%_\\]/g, (ch) => `\\${ch}`);
            const { data, error } = await supabase
              .from("contacts")
              .select("customer_e164, display_name, alias_e164s, owner_employee_id")
              .eq("business_id", businessId)
              .ilike("display_name", `%${escaped}%`)
              .limit(25);
            if (error) throw new Error(`contact search: ${error.message}`);
            const rows = data ?? [];
            return { rows, capped: rows.length >= 25 };
          },
          recentTexts: async () => {
            // sms_outbound_log is purged from central for a vps tenant,
            // and this context decides which lead "this lead" means, so
            // the outbound leg routes to the tenant box there. The
            // throwing read is deliberate: a failed box read lands in
            // handleOwnerAssignment's clarify path instead of resolving
            // the lead from a thread with its newest texts missing.
            const outboundRows = (await edgeIsVpsReadMode(supabase, businessId))
              ? await edgeReadMovedRows<{
                  body?: string | null;
                  created_at?: string | null;
                }>(supabase, businessId, {
                  table: "sms_outbound_log",
                  columns: ["body", "created_at"],
                  filters: [
                    { column: "business_id", op: "eq", value: businessId },
                    { column: "to_e164", op: "eq", value: from }
                  ],
                  order: [{ column: "created_at", ascending: false }],
                  limit: 12
                })
              : await (async () => {
                  const { data, error } = await supabase
                    .from("sms_outbound_log")
                    .select("body, created_at")
                    .eq("business_id", businessId)
                    .eq("to_e164", from)
                    .order("created_at", { ascending: false })
                    .limit(12);
                  if (error) {
                    throw new Error(`recent texts: ${error.message}`);
                  }
                  return (data ?? []) as Array<{
                    body?: string | null;
                    created_at?: string | null;
                  }>;
                })();
            const inRes = await supabase
              .from("sms_inbound_jobs")
              .select("payload, created_at")
              .eq("business_id", businessId)
              .eq("customer_e164", from)
              .neq("telnyx_event_id", eventId)
              .order("created_at", { ascending: false })
              .limit(12);
            // Same posture as the outbound leg: a failed inbound read
            // treated as empty could resolve "this lead" from an older
            // outbound name and assign the wrong contact, so it throws
            // into the clarify path and assigns nothing.
            if (inRes.error) {
              throw new Error(
                `recent inbound texts: ${inRes.error.message}`
              );
            }
            const stamped: Array<{ at: string; text: string }> = [];
            for (const row of outboundRows) {
              if (row.body?.trim()) {
                stamped.push({ at: row.created_at ?? "", text: row.body });
              }
            }
            for (const row of (inRes.data ?? []) as Array<{
              payload?: { data?: { payload?: Record<string, unknown> } } | null;
              created_at?: string | null;
            }>) {
              const text = inboundSmsBody(row.payload?.data?.payload ?? {});
              if (text.trim()) {
                stamped.push({ at: row.created_at ?? "", text });
              }
            }
            stamped.sort((a, b) => a.at.localeCompare(b.at));
            return stamped.slice(-12).map((entry) => entry.text);
          },
          setContactOwner: async (contact, member) => {
            const { data, error } = await supabase
              .from("contacts")
              .update({
                owner_employee_id: member.id,
                updated_at: new Date().toISOString()
              })
              .eq("business_id", businessId)
              .eq("customer_e164", contact.customer_e164)
              .select("customer_e164");
            if (error) throw new Error(`owner write: ${error.message}`);
            if (!data || data.length === 0) {
              throw new Error("owner write matched no contact row");
            }
          },
          leadRuns: async (contact): Promise<AssignmentRun[]> => {
            const phones = assignmentLeadPhones(contact);
            if (phones.length === 0) return [];
            // Stored lead phones are not always E.164: an extraction can
            // keep "(870) 555-0107". The eq arms cover the canonical
            // stored forms; the ilike arm matches the digit groups in
            // order inside any formatting, and the merge below re-checks
            // every row by normalized phone, so a loose server match
            // never binds a run to the wrong lead. Phone values here
            // are validated E.164 or digit groups, safe in an or().
            const orFilter = phones
              .flatMap((phone) => {
                const digits = phone.slice(1);
                const pattern =
                  digits.length === 11 && digits.startsWith("1")
                    ? `*${digits.slice(1, 4)}*${digits.slice(4, 7)}*${digits.slice(7)}*`
                    : `*${digits}*`;
                return [
                  ...e164LookupValues(phone).flatMap((form) => [
                    `context->vars->>lead_phone.eq.${form}`,
                    `context->trigger->>from.eq.${form}`
                  ]),
                  `context->vars->>lead_phone.ilike.${pattern}`,
                  `context->trigger->>from.ilike.${pattern}`
                ];
              })
              .join(",");
            type RunRow = {
              id: string;
              status: string;
              context: Record<string, unknown> | null;
              revision: number;
              flow_id: string | null;
              updated_at: string | null;
            };
            const runColumns =
              "id, status, context, revision, flow_id, updated_at";
            const recentRes = await supabase
              .from("ai_flow_runs")
              .select(runColumns)
              .eq("business_id", businessId)
              .or(orFilter)
              .order("updated_at", { ascending: false })
              .limit(20);
            if (recentRes.error) {
              throw new Error(`lead runs: ${recentRes.error.message}`);
            }
            // A live claim offer can fall outside the recent window
            // (older than 20 phone matches, or pushed out by trigger
            // matches for another lead), so live offers for this lead
            // are queried directly by status and phone as well.
            const liveRes = await supabase
              .from("ai_flow_runs")
              .select(runColumns)
              .eq("business_id", businessId)
              .in("status", ["awaiting_agent", "queued"])
              .not("context->routing", "is", null)
              .or(orFilter)
              .order("updated_at", { ascending: false })
              .limit(50);
            if (liveRes.error) {
              throw new Error(`lead live runs: ${liveRes.error.message}`);
            }
            const rows = mergeAssignmentRunRows(
              (recentRes.data ?? []) as RunRow[],
              (liveRes.data ?? []) as RunRow[],
              phones
            );
            for (const row of rows) runRevisions.set(row.id, row.revision);
            // Each run's flow route step carries the offer template and
            // screenshot attach config the claim path would use; the
            // details run is picked later, so every run needs its own.
            const routeSteps = new Map<string, AssignmentRun["routeStep"]>();
            const flowIds = [
              ...new Set(
                rows
                  .map((row) => row.flow_id)
                  .filter((flowId): flowId is string => Boolean(flowId))
              )
            ];
            if (flowIds.length > 0) {
              const { data: flowRows } = await supabase
                .from("ai_flows")
                .select("id, definition")
                .eq("business_id", businessId)
                .in("id", flowIds);
              const findRouteStep = (node: unknown): AssignmentRun["routeStep"] => {
                if (!node || typeof node !== "object") return null;
                if (Array.isArray(node)) {
                  for (const entry of node) {
                    const found = findRouteStep(entry);
                    if (found) return found;
                  }
                  return null;
                }
                const record = node as Record<string, unknown>;
                if (
                  record.type === "route_to_team" &&
                  typeof record.offerTemplate === "string"
                ) {
                  return {
                    offerTemplate: record.offerTemplate,
                    attachScreenshot: record.attachScreenshot === true,
                    attachScreenshots:
                      record.attachScreenshots === "all" ||
                      Array.isArray(record.attachScreenshots)
                        ? (record.attachScreenshots as string[] | "all")
                        : undefined
                  };
                }
                for (const value of Object.values(record)) {
                  const found = findRouteStep(value);
                  if (found) return found;
                }
                return null;
              };
              for (const flowRow of (flowRows ?? []) as Array<{
                id: string;
                definition?: unknown;
              }>) {
                routeSteps.set(flowRow.id, findRouteStep(flowRow.definition));
              }
            }
            return rows.map((row) => ({
              id: row.id,
              status: row.status,
              context: row.context,
              routeStep: routeSteps.get(row.flow_id ?? "") ?? null,
              revision: row.revision,
              updatedAt: row.updated_at,
              flowId: row.flow_id
            }));
          },
          applyBookkeeping: async (contact, member, runs, alreadyAssigned) => {
            const nowMs = Date.now();
            const nowIso = new Date(nowMs).toISOString();
            // The decision logic (which runs cancel, stamp, or stop)
            // lives in applyAssignmentRunBookkeeping; this closure only
            // wires its revision-CAS writes and the one re-read a lost
            // race gets. A write counts only when it matched a row.
            const result = await applyAssignmentRunBookkeeping({
              runs,
              member,
              nowMs,
              io: {
                writeRun: async ({ run, routing, cancelOffer }) => {
                  const revision = runRevisions.get(run.id) ?? run.revision;
                  if (revision === undefined) return false;
                  const context = {
                    ...(run.context ?? {}),
                    routing,
                    ...(cancelOffer
                      ? {
                          canceled: {
                            by: "owner_assignment",
                            at: nowIso,
                            from_status: run.status
                          }
                        }
                      : {})
                  };
                  let query = supabase
                    .from("ai_flow_runs")
                    .update(
                      cancelOffer
                        ? {
                            status: "canceled",
                            context,
                            claimed_at: null,
                            respond_by_at: null,
                            awaiting_agent_e164: null,
                            updated_at: nowIso
                          }
                        : { context, updated_at: nowIso }
                    )
                    .eq("id", run.id)
                    .eq("business_id", businessId)
                    .eq("revision", revision);
                  if (cancelOffer) {
                    query = query.in("status", ["awaiting_agent", "queued"]);
                  }
                  const { data, error } = await query.select("id");
                  if (error) {
                    console.error("owner assignment run write", error);
                    return false;
                  }
                  return (data ?? []).length > 0;
                },
                rereadRun: async (runId) => {
                  const { data, error } = await supabase
                    .from("ai_flow_runs")
                    .select(
                      "id, status, context, revision, flow_id, updated_at"
                    )
                    .eq("id", runId)
                    .eq("business_id", businessId)
                    .maybeSingle();
                  if (error || !data) {
                    if (error) {
                      console.error("owner assignment run reread", error);
                    }
                    return null;
                  }
                  const row = data as {
                    id: string;
                    status: string;
                    context: Record<string, unknown> | null;
                    revision: number;
                    flow_id: string | null;
                    updated_at: string | null;
                  };
                  runRevisions.set(row.id, row.revision);
                  return {
                    id: row.id,
                    status: row.status,
                    context: row.context,
                    routeStep: null,
                    revision: row.revision,
                    updatedAt: row.updated_at,
                    flowId: row.flow_id
                  };
                }
              }
            });
            try {
              await retireLiveUnownedAlertsForLead(supabase, {
                businessId,
                leadE164: contact.customer_e164,
                claimedByE164: member.phone_e164,
                memberId: member.id,
                nowIso
              });
            } catch (err) {
              console.error("owner assignment alert retire", err);
            }
            // An already-assigned retry finishes the idempotent
            // bookkeeping above but must not fire owner_assigned again.
            if (!alreadyAssigned) {
              try {
                await enqueueContactEventRuns(supabase, businessId, {
                  kind: "owner_assigned",
                  contact: { e164: contact.customer_e164 },
                  ownerName: member.name,
                  dedupeKey: `ce:owner:${contact.customer_e164}:${member.id}:${eventId}`
                });
              } catch (err) {
                console.error("owner assignment event enqueue", err);
              }
            }
            return result;
          },
          screenshotUrls: async (run) => {
            const vars = (run.context?.vars ?? {}) as Record<string, unknown>;
            // Same attach decision as the claim path: the route step's
            // config when known, every published shot when the run has
            // no route step to read. A step that attaches nothing stays
            // text-only.
            let attach: string[] | "all" | undefined;
            if (run.routeStep) {
              if (run.routeStep.attachScreenshots !== undefined) {
                attach = run.routeStep.attachScreenshots;
              } else if (!run.routeStep.attachScreenshot) {
                return [];
              }
            } else {
              attach = "all";
            }
            const paths = selectScreenshotPaths(
              businessId,
              vars[SCREENSHOT_REGISTRY_VAR],
              attach,
              vars.screenshot_path
            );
            const urls: string[] = [];
            for (const path of paths) {
              const { data: signed, error } = await supabase.storage
                .from("aiflow-screenshots")
                .createSignedUrl(path, 60 * 60);
              if (error || !signed?.signedUrl) {
                console.error(
                  "owner assignment screenshot sign failed",
                  error?.message ?? "no signed url"
                );
                continue;
              }
              urls.push(signed.signedUrl);
            }
            return urls;
          },
          sendDetails: async (member, text, mediaUrls) => {
            const settings = await resolveSendSettings();
            if (!telnyxApiKey || !settings.profile) return false;
            // A teammate who texted STOP gets no details text, same as
            // the offer path skipping opted-out recipients. The
            // assignment itself still stands.
            if (await isRecipientOptedOut(supabase, businessId, member.phone_e164)) {
              return false;
            }
            const send = await sendQuotaReservedSms(
              supabase,
              businessId,
              {
                apiKey: telnyxApiKey,
                messagingProfileId: settings.profile,
                fromE164: settings.fromE164,
                toE164: member.phone_e164,
                text,
                ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
                idempotencyKey: `${eventId}:owner-assignment-details`
              },
              { surface: "owner_assignment_details" }
            );
            if (!send.ok) {
              console.error(
                "owner assignment details",
                send.status,
                send.body.slice(0, 300)
              );
            }
            return send.ok;
          }
        }
      );
      if (!outcome.handled) return null;

      // Confirmation / clarifying question back to the sender, allowed
      // with staff replies off: it answers their own instruction, it is
      // not an assistant reply.
      const settings = await resolveSendSettings();
      let ackSent: string | null = null;
      if (telnyxApiKey && settings.profile) {
        const send = await sendQuotaReservedSms(
          supabase,
          businessId,
          {
            apiKey: telnyxApiKey,
            messagingProfileId: settings.profile,
            fromE164: settings.fromE164,
            toE164: from,
            text: outcome.replyText,
            idempotencyKey: `${eventId}:owner-assignment`
          },
          { surface: "owner_assignment" }
        );
        if (send.ok) ackSent = outcome.replyText;
        else {
          console.error(
            "owner assignment reply",
            send.status,
            send.body.slice(0, 300)
          );
        }
      }
      await persistOfferReplyJob({
        supabase,
        businessId,
        eventId,
        envelope,
        from,
        staffKind: teamMemberKind ?? "team",
        staffName: teamMember.name ?? null,
        ackSent
      });
      await telemetryRecord(supabase, "sms_owner_assignment", {
        business_id: businessId,
        event_id: eventId,
        kind: outcome.kind,
        staff_kind: teamMemberKind ?? "team"
      });
      return new Response(
        JSON.stringify({ ok: true, owner_assignment: outcome.kind }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const tryOwnerApprovalWords = async (): Promise<Response | null> => {
      const body = inboundSmsBody(payload).trim();
      if (!looksLikeApprovalCommand(body) || !businessId || !from) return null;
      // Bare digits stay in the offer/approval digit block. That block already
      // yields when a knowledge-conflict prompt owns the digit. Handling the
      // digit again here would approve an older gate instead. "1 please" is
      // folded to "1" by normalizeOfferReply, so it reaches that block too.
      const parsed = parseApprovalCommand(body);
      if (parsed && parsed.digit != null && parsed.optionWord == null && !parsed.remainder && !parsed.alwaysAllow) {
        return null;
      }
      const { data: settingsRow } = await supabase
        .from("business_telnyx_settings")
        .select("forward_to_e164, telnyx_messaging_profile_id, telnyx_sms_from_e164")
        .eq("business_id", businessId)
        .maybeSingle();
      const settings = settingsRow as {
        forward_to_e164?: string | null;
        telnyx_messaging_profile_id?: string | null;
        telnyx_sms_from_e164?: string | null;
      } | null;
      const ownerForward = normalizeE164(settings?.forward_to_e164 ?? "");
      if (!ownerForward || from !== ownerForward) return null;
      const { data: apprRows, error: apprErr } = await supabase
        .from("ai_flow_runs")
        .select("id, context, updated_at")
        .eq("business_id", businessId)
        .eq("status", "awaiting_approval")
        .order("updated_at", { ascending: false })
        .limit(10);
      if (apprErr) return null;
      const newerOther = await lookupLatestReplyPromptAtMs(supabase, businessId, from, {
        countOwnerPrompts: true, // pragma: allowlist secret
        countApprovalStamps: false
      });
      if (!newerOther.ok) return null;
      const settled = await settleOwnerApprovalReply(supabase, {
        businessId,
        from,
        reply: body,
        flowRows: (apprRows ?? []) as SmsApprovalRow[],
        newerOtherAtMs: newerOther.atMs,
        nowMs: Date.now()
      });
      if (settled.kind === "failed") {
        return new Response(JSON.stringify({ ok: false, error: "approval_resume_failed" }), {
          status: 503,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (settled.kind !== "handled") return null;
      const ack = settled.decision
        ? settled.applied
          ? approvalDecisionAck(settled.decision, settled.actionLabel) + settled.suffix
          : "That request was already handled, no change made."
        : settled.text;
      const ackProfile =
        (settings?.telnyx_messaging_profile_id && settings.telnyx_messaging_profile_id.trim()) ||
        messagingProfileId;
      const ackFrom =
        (settings?.telnyx_sms_from_e164 && settings.telnyx_sms_from_e164.trim()) || to || smsFromE164;
      let ackSent: string | null = null;
      if (telnyxApiKey && ackProfile && from) {
        const send = await sendQuotaReservedSms(
          supabase,
          businessId,
          {
            apiKey: telnyxApiKey,
            messagingProfileId: ackProfile,
            fromE164: ackFrom,
            toE164: from,
            text: ack,
            idempotencyKey: `${eventId}:approval-words`
          },
          { surface: "approval_ack" }
        );
        if (send.ok) ackSent = ack;
      }
      await persistOfferReplyJob({
        supabase,
        businessId,
        eventId,
        envelope,
        from,
        staffKind: "owner",
        ackSent
      });
      return new Response(JSON.stringify({ ok: true, approval: settled.decision ?? "ask" }), { // pragma: allowlist secret
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    };

    // Owner reply relay (contacts.sms_reply_mode = 'forward_owner'): when the
    // worker forwarded a customer's text to the owner with "What would you
    // like me to say?", the owner's next free-text reply back to the business
    // number is sent to that customer VERBATIM. Runs only for the owner,
    // only when a fresh unanswered prompt exists, and only for relayable
    // bodies. A digit-led command ("1", "86", "1, Fred Stewart") and a bare
    // CALL are never relayed. One fresh prompt sends the text. Two or more
    // ask which contact instead of picking the newest. A "1, <name>" that
    // the claim block did not consume asks the owner what they meant.
    // Shared by the Safe Mode and normal paths (a prompt created before Safe
    // Mode flipped on must still be answerable), so it outranks the staff
    // gate on both. Returns null to fall through to normal handling.
    const tryOwnerReplyRelay = async (): Promise<Response | null> => {
      if (teamMemberKind !== "owner" || !from) return null;
      const ownerReplyBody = inboundSmsBody(payload).trim();
      const parsedClaim = parseClaimWithTimeframe(ownerReplyBody);
      if (
        parsedClaim &&
        parsedClaim.digit === "1" &&
        parsedClaim.timeframe.trim() &&
        !looksLikeTimeframe(parsedClaim.timeframe)
      ) {
        return await consumeAmbiguousOfferReply({
          supabase,
          businessId,
          from,
          ackTo: to,
          eventId,
          envelope,
          telnyxApiKey,
          messagingProfileId,
          smsFromE164,
          text: expiredClaimUnmatchedText(parsedClaim.timeframe),
          decision: OFFER_REPLY_DECISION.expired_claim_unmatched,
          keySuffix: "expired-claim-unmatched"
        });
      }
      if (!isRelayableOwnerReply(ownerReplyBody)) return null;
      const { data: promptRows, error: promptErr } = await supabase
        .from("sms_owner_reply_prompts")
        .select("id, customer_e164, created_at, reply_body")
        .eq("business_id", businessId)
        .is("answered_at", null)
        .order("created_at", { ascending: false })
        .limit(OWNER_REPLY_PROMPT_SCAN);
      if (promptErr) {
        console.error("owner reply prompts", promptErr);
        return null;
      }
      const openPrompts = (promptRows as
        | Array<{
            id: string;
            customer_e164: string;
            created_at: string;
            reply_body: string | null;
          }>
        | null) ?? [];
      const phones = [...new Set(openPrompts.map((row) => row.customer_e164))];
      const labels = new Map<string, string>();
      if (phones.length > 0) {
        const { data: labelRows, error: labelErr } = await supabase
          .from("contacts")
          .select("customer_e164, display_name")
          .eq("business_id", businessId)
          .in("customer_e164", phones);
        if (labelErr) console.error("owner reply contact labels", labelErr);
        for (const row of (labelRows as
          | Array<{ customer_e164?: string | null; display_name?: string | null }>
          | null) ?? []) {
          const phone = (row.customer_e164 ?? "").trim();
          const name = row.display_name?.trim() || "";
          if (phone && name) labels.set(phone, name);
        }
      }
      const choice = chooseOwnerReplyTarget({
        prompts: openPrompts.map((row) => ({
          id: row.id,
          customerE164: row.customer_e164,
          customerLabel: labels.get(row.customer_e164) ?? "",
          createdAt: row.created_at,
          stagedReply: row.reply_body
        })),
        body: ownerReplyBody,
        nowMs: Date.now()
      });
      if (choice.kind === "none") return null;
      // Sender resolution mirrors the ack paths: per-tenant settings win,
      // then the DID the owner texted, then the global from. No send config
      // means we do not stage a which-contact reply either.
      const { data: relayRow } = await supabase
        .from("business_telnyx_settings")
        .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
        .eq("business_id", businessId)
        .maybeSingle();
      const relaySettings = relayRow as
        | { telnyx_messaging_profile_id?: string | null; telnyx_sms_from_e164?: string | null }
        | null;
      const relayProfile =
        (relaySettings?.telnyx_messaging_profile_id ?? "").trim() || messagingProfileId;
      const relayFrom =
        (relaySettings?.telnyx_sms_from_e164 ?? "").trim() || to || smsFromE164;
      if (!telnyxApiKey || !relayProfile) return null;
      if (choice.kind === "ask") {
        const stagedAt = new Date().toISOString();
        const { error: stageErr } = await supabase
          .from("sms_owner_reply_prompts")
          .update({ reply_body: choice.stageText, updated_at: stagedAt })
          .in("id", choice.promptIds)
          .is("answered_at", null);
        if (stageErr) console.error("owner reply stage", stageErr);
        const askSend = await sendQuotaReservedSms(supabase, businessId, {
          apiKey: telnyxApiKey,
          messagingProfileId: relayProfile,
          fromE164: relayFrom,
          toE164: from,
          text: choice.askText,
          idempotencyKey: `${eventId}:owner-relay-which`
        }, { surface: "owner_relay_which" });
        if (!askSend.ok) {
          console.error("owner reply which", askSend.status, askSend.body.slice(0, 300));
          return new Response(JSON.stringify({ ok: false, error: "owner_relay_which_failed" }), {
            status: 503,
            headers: { "Content-Type": "application/json" }
          });
        }
        await persistOfferReplyJob({
          supabase,
          businessId,
          eventId,
          envelope,
          from,
          staffKind: "owner",
          staffName: teamMember?.name ?? null,
          ackSent: choice.askText
        });
        await telemetryRecord(supabase, "sms_owner_reply_relay", {
          business_id: businessId,
          event_id: eventId,
          outcome: "which_contact",
          prompt_count: choice.promptIds.length
        });
        return new Response(JSON.stringify({ ok: true, owner_relay: "which_contact" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      const prompt = openPrompts.find((row) => row.id === choice.promptId);
      if (!prompt) return null;
      const relayText = choice.text.slice(0, 1600);
      const customerLabel = labels.get(prompt.customer_e164)?.trim() || prompt.customer_e164;
      const clearIds = choice.clearIds;

      // The relay IS a customer-facing outbound: reserve its billable units
      // exactly like the worker's default reply (hard stop at the cap).
      const relayUnits =
        smsTextUnits(relayText) *
        smsDestinationMultiplier(smsDestinationCountry(prompt.customer_e164));
      const { data: reserveRaw, error: reserveErr } = await supabase.rpc(
        "try_reserve_sms_outbound_slot",
        {
          p_business_id: businessId,
          p_text_units: relayUnits,
          p_destination_e164: prompt.customer_e164
        }
      );
      const reserve = reserveRaw as {
        ok?: boolean;
        source?: string;
        charge_id?: string | null;
      } | null;
      if (reserveErr || !reserve?.ok) {
        // Over cap (or reserve error): never silently drop, tell the
        // owner why nothing went out. The prompt stays pending. The
        // notice is itself quota-reserved: at the cap the helper fires
        // the once-per-window cap alert instead (that alert IS the
        // owner's notice), and ackSent stays null when nothing went out.
        const noticeText = `Couldn't send your reply to ${customerLabel}, monthly SMS limit reached.`;
        const noticeSend = await sendQuotaReservedSms(supabase, businessId, {
          apiKey: telnyxApiKey,
          messagingProfileId: relayProfile,
          fromE164: relayFrom,
          toE164: from,
          text: noticeText,
          idempotencyKey: `${eventId}:owner-relay-cap`
        }, { surface: "owner_relay_cap" });
        if (!noticeSend.ok) {
          console.error(
            "owner relay cap notice",
            noticeSend.capped ? "monthly_sms_limit" : noticeSend.status,
            noticeSend.body.slice(0, 300)
          );
        }
        await persistOfferReplyJob({
          supabase,
          businessId,
          eventId,
          envelope,
          from,
          staffKind: "owner",
          staffName: teamMember?.name ?? null,
          ackSent: noticeSend.ok ? noticeText : null
        });
        await telemetryRecord(supabase, "sms_owner_reply_relay", {
          business_id: businessId,
          event_id: eventId,
          prompt_id: prompt.id,
          outcome: "cap_blocked"
        });
        return new Response(JSON.stringify({ ok: true, owner_relay: "cap_blocked" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      // Claim the prompt BEFORE sending (guarded on answered_at) so a
      // concurrent delivery can never double-relay; a failed send
      // releases the claim below and 503s for a Telnyx retry.
      const { data: claimed } = await supabase
        .from("sms_owner_reply_prompts")
        .update({
          answered_at: new Date().toISOString(),
          reply_body: relayText,
          updated_at: new Date().toISOString()
        })
        .eq("id", prompt.id)
        .is("answered_at", null)
        .select("id");
      if (!claimed || (claimed as unknown[]).length === 0) {
        // Raced by another delivery: give the reserved units back and
        // fall through to the normal staff path.
        await supabase.rpc("release_sms_outbound_slot", {
          p_business_id: businessId,
          p_refund_bonus: reserve.source === "bonus" || reserve.source === "split",
          p_text_units: relayUnits,
          ...(typeof reserve.charge_id === "string" ? { p_charge_id: reserve.charge_id } : {})
        });
        return null;
      }
      const send = await telnyxSendSms({
        apiKey: telnyxApiKey,
        messagingProfileId: relayProfile,
        fromE164: relayFrom,
        toE164: prompt.customer_e164,
        text: relayText,
        idempotencyKey: `${eventId}:owner-relay`
      });
      if (!send.ok) {
        console.error("owner reply relay send", send.status, send.body.slice(0, 300));
        // Release the claim + slot and let Telnyx redeliver; the
        // idempotency keys make the retry safe end-to-end.
        await supabase
          .from("sms_owner_reply_prompts")
          .update({ answered_at: null, reply_body: null, updated_at: new Date().toISOString() })
          .eq("id", prompt.id);
        await supabase.rpc("release_sms_outbound_slot", {
          p_business_id: businessId,
          p_refund_bonus: reserve.source === "bonus" || reserve.source === "split",
          p_text_units: relayUnits,
          ...(typeof reserve.charge_id === "string" ? { p_charge_id: reserve.charge_id } : {})
        });
        return new Response(
          JSON.stringify({ ok: false, error: "owner_relay_send_failed" }),
          { status: 503, headers: { "Content-Type": "application/json" } }
        );
      }
      let relayMessageId: string | null = null;
      try {
        const parsed = JSON.parse(send.body) as { data?: { id?: string } };
        relayMessageId = parsed.data?.id ?? null;
      } catch {
        // Non-JSON success body, id stays null.
      }
      await supabase
        .from("sms_owner_reply_prompts")
        .update({
          reply_telnyx_message_id: relayMessageId,
          updated_at: new Date().toISOString()
        })
        .eq("id", prompt.id);
      if (clearIds.length > 0) {
        const { error: clearErr } = await supabase
          .from("sms_owner_reply_prompts")
          .update({ reply_body: null, updated_at: new Date().toISOString() })
          .in("id", clearIds)
          .is("answered_at", null);
        if (clearErr) console.error("owner relay clear staged", clearErr);
      }
      // Render in the customer's thread like every other manual send.
      const { error: logErr } = await supabase.from("sms_outbound_log").insert({
        business_id: businessId,
        to_e164: prompt.customer_e164,
        from_e164: relayFrom || null,
        body: relayText,
        source: "owner_manual",
        run_id: null,
        flow_id: null,
        telnyx_message_id: relayMessageId
      });
      if (logErr) console.error("owner relay outbound log", logErr);
      // The contact already has the text. Saving the correction and alerting
      // the owner must not 503 this webhook.
      try {
        const platformBase =
          Deno.env.get("PLATFORM_PUBLIC_BASE_URL") ??
          Deno.env.get("AIFLOW_PLATFORM_URL") ??
          Deno.env.get("OWNER_SMS_PLATFORM_URL") ??
          Deno.env.get("NEXT_PUBLIC_APP_URL") ??
          "";
        const noted = await postOwnerManualCorrection({
          platformBaseUrl: platformBase,
          bearer: Deno.env.get("INTERNAL_CRON_SECRET") ?? "",
          businessId,
          toE164: prompt.customer_e164,
          text: relayText
        });
        if (noted === "failed") console.error("owner relay correction note failed", eventId);
      } catch (noteErr) {
        console.error("owner relay correction note", noteErr);
      }
      const ack = buildOwnerReplyAck(customerLabel);
      const ackSend = await sendQuotaReservedSms(supabase, businessId, {
        apiKey: telnyxApiKey,
        messagingProfileId: relayProfile,
        fromE164: relayFrom,
        toE164: from,
        text: ack,
        idempotencyKey: `${eventId}:owner-relay-ack`
      }, { surface: "owner_relay_ack" });
      if (!ackSend.ok) {
        console.error("owner relay ack", ackSend.status, ackSend.body.slice(0, 300));
      }
      await persistOfferReplyJob({
        supabase,
        businessId,
        eventId,
        envelope,
        from,
        staffKind: "owner",
        staffName: teamMember?.name ?? null,
        ackSent: ackSend.ok ? ack : null
      });
      await telemetryRecord(supabase, "sms_owner_reply_relay", {
        business_id: businessId,
        event_id: eventId,
        prompt_id: prompt.id,
        outcome: "sent"
      });
      return new Response(JSON.stringify({ ok: true, owner_relay: "sent" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    };

    // Set when Safe Mode could not forward here. The worker must still see
    // a pending job so the owner gets the text. An explicit stop in that
    // case is persisted below, then left for the worker to forward.
    let safeModeForwardDeferred = false;

    if (biz?.is_paused || biz?.customer_channels_enabled === false) {
      const { data: settingsRow } = await supabase
        .from("business_telnyx_settings")
        .select(
          "forward_to_e164, telnyx_messaging_profile_id, telnyx_sms_from_e164"
        )
        .eq("business_id", businessId)
        .maybeSingle();
      const settings = settingsRow as
        | {
            forward_to_e164?: string | null;
            telnyx_messaging_profile_id?: string | null;
            telnyx_sms_from_e164?: string | null;
          }
        | null;

      const gate = evaluateCustomerChannelGate({
        isPaused: Boolean(biz?.is_paused),
        customerChannelsEnabled: biz?.customer_channels_enabled !== false,
        forwardToE164: settings?.forward_to_e164 ?? null
      });

      if (gate.kind === "paused") {
        await telemetryRecord(supabase, "sms_inbound_killswitch", {
          business_id: businessId,
          event_id: eventId,
          is_paused: Boolean(biz?.is_paused),
          had_forward: Boolean((settings?.forward_to_e164 ?? "").trim())
        });
        return new Response(
          JSON.stringify({ ok: true, skip: "paused" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (gate.kind === "safe_mode_forward") {
        // Owner reply relay outranks the Safe-Mode staff forward: a pending
        // "what would you like me to say?" prompt (created before Safe Mode
        // flipped on, or by the worker's Safe-Mode forward for a
        // forward_owner contact) must still be answerable, otherwise the
        // owner's reply would just be forwarded back to themselves.
        {
          const approvedWords = await tryOwnerApprovalWords();
          if (approvedWords) return approvedWords;
          // Assignment outranks the relay: an assign instruction must
          // never be relayed verbatim to a customer with an open prompt.
          const assigned = await tryOwnerAssignment();
          if (assigned) return assigned;
          const relayed = await tryOwnerReplyRelay();
          if (relayed) return relayed;
        }
        // Team-member gate outranks Safe Mode handling (only the kill switch
        // above outranks the gate): an employee's text must not enqueue
        // AiFlow lead runs or be answered/forwarded as a customer message.
        // Safe Mode means the AI is off for everyone, so staff get the legacy
        // forward-and-suppress here regardless of the staff-reply toggle.
        if (teamMember) {
          return await respondTeamMemberGate(teamMember, teamMemberKind ?? "team", {
            reply: false,
            forward: true
          });
        }
        // Label is "[Safe Mode]", Safe Mode is NOT the kill switch (paused path
        // is handled above), so saying "paused" would mislead the owner reading
        // the forwarded text on their phone.
        //
        // Mirror the worker's truncation contract (§sms-inbound-worker) so an
        // oversized MMS body cannot produce a multi-segment owner SMS or get
        // rejected outright by Telnyx:
        //   inbound body: cap to 1000 chars
        //   final forwarded text: cap to 1600 chars (Telnyx SMS limit)
        const rawBody = inboundSmsBody(payload).slice(0, 1000);
        const forwardText =
          `[Safe Mode] From ${from ?? "unknown"}: ${rawBody}`.slice(0, 1600);
        // Per-tenant settings override env fallbacks. `fwdFrom` may legitimately
        // be empty when the tenant relies on the messaging profile's number
        // pool, telnyxSendSms omits `from` when the string is empty.
        const fwdFrom =
          (settings?.telnyx_sms_from_e164 && settings.telnyx_sms_from_e164.trim()) ||
          smsFromE164;
        const fwdProfile =
          (settings?.telnyx_messaging_profile_id &&
            settings.telnyx_messaging_profile_id.trim()) ||
          messagingProfileId;
        // DO NOT require `fwdFrom`, profile-only sends are valid on Telnyx and
        // requiring it here would silently drop inbound customer SMS whenever
        // TELNYX_SMS_FROM_E164 is unset. The gate only needs api key + profile
        // + destination.
        const canForward = Boolean(telnyxApiKey && fwdProfile && gate.forwardToE164);
        if (canForward) {
          const send = await sendQuotaReservedSms(supabase, businessId, {
            apiKey: telnyxApiKey,
            messagingProfileId: fwdProfile,
            fromE164: fwdFrom,
            toE164: gate.forwardToE164,
            text: forwardText,
            idempotencyKey: `${eventId}:safe-mode-forward`
          }, { surface: "safe_mode_forward" });
          if (!send.ok) {
            console.error("sms_inbound safe mode forward", send.status, send.body.slice(0, 300));
            await telemetryRecord(supabase, "sms_inbound_safe_mode_forward_failed", {
              business_id: businessId,
              event_id: eventId,
              status: send.status
            });
            return new Response(
              JSON.stringify({ ok: false, error: "safe_mode_forward_failed" }),
              { status: 503, headers: { "Content-Type": "application/json" } }
            );
          }
          await telemetryRecord(supabase, "sms_inbound_safe_mode_forwarded", {
            business_id: businessId,
            event_id: eventId,
            forwarded: true
          });
          // Persist FIRST so a sibling "text then link" webhook can correlate
          // against this job. status=done: the worker never claims it, so there
          // is no double-forward and no AI reply. It also precedes the
          // stop/pause below: the pause call passes this row's id as the
          // pause trigger, so a row written after the pause would have no id
          // to pass and the opening reply would look new on wake and extend
          // the pause a second time. Then evaluate.
          const { data: persistedSafeJob, error: smJobErr } = await supabase
            .from("sms_inbound_jobs")
            .insert({
              business_id: businessId,
              telnyx_event_id: eventId,
              payload: envelope as unknown as Record<string, unknown>,
              status: "done",
              suppress_reply: true,
              // Safe Mode forwarded to the owner: terminal by design, the
              // team already has the text. Flow runs are recorded below.
              reply_decision_final_at: new Date().toISOString(),
              customer_e164: from,
              outbound_idempotency_key: crypto.randomUUID(),
              channel: inboundChannel
            })
            .select("id")
            .single();
          if (smJobErr && (smJobErr as { code?: string }).code !== "23505") {
            console.error("safe mode inbound persist", smJobErr);
          }
          // The row id this reply was persisted as, for the pause trigger
          // (a retried webhook dedupes on 23505; the first attempt already
          // recorded the trigger).
          const persistedSafeJobId =
            typeof (persistedSafeJob as { id?: unknown } | null)?.id === "string"
              ? (persistedSafeJob as { id: string }).id
              : undefined;
          // Stop on response: cancel this sender's pending runs of flows
          // that stop when the contact replies, BEFORE the enqueue below,
          // so a run this very reply starts is never eaten by its own
          // trigger. (Safe Mode never runs the wait-resume, so there are no
          // freshly-resumed runs to exempt.) Pause on response parks the
          // same sender's runs of pause flows instead of canceling them.
          // Best-effort, both.
          if (from) {
            await stopRunsOnResponse(supabase, businessId, from);
            await pauseRunsOnResponse(
              supabase,
              businessId,
              from,
              [],
              Date.now(),
              persistedSafeJobId,
              rawBody
            );
          }
          // A natural-language stop still has to be stored. This return used
          // to sit above the explicit-stop check, so "Stop texting me." was
          // forwarded to the owner, enqueued a cadence, and never opted out.
          // Keyword STOP is handled before Safe Mode and is unaffected.
          // A wants_human / not_now / needs_review verdict is not a stop
          // (Daniel P Milton): skip the opt-out and fall through to the
          // flow enqueue below, the worker settles it and alerts the owner.
          if (from && businessId && matchesExplicitStopRequest(rawBody)) {
            if (await explicitStopIsNotAStop(rawBody)) {
              await telemetryRecord(supabase, "sms_inbound_explicit_stop_not_a_stop", {
                to,
                event_id: eventId,
                business_id: businessId,
                safe_mode: true
              });
            } else {
              const persisted = await persistExplicitStop(rawBody);
              if (persisted instanceof Response) return persisted;
              // A not_a_stop verdict from the second settle falls through
              // to the flow enqueue below, the same as the pre-check above:
              // no confirmation goes out and nothing was written.
              if (persisted.dnc === "not_a_stop") {
                await telemetryRecord(supabase, "sms_inbound_explicit_stop_not_a_stop", {
                  to,
                  event_id: eventId,
                  business_id: businessId,
                  safe_mode: true
                });
              } else {
                if (canAutoReply) {
                  const send = await sendOperationalSms(supabase, businessId, {
                    apiKey: telnyxApiKey,
                    messagingProfileId,
                    fromE164: smsFromE164,
                    toE164: from,
                    text: edgeMessage("SMS_NATURAL_STOP_REPLY", complianceReplyLocale(bodyNorm)),
                    idempotencyKey: stopReplyIdem
                  });
                  if (!send.ok) {
                    console.error(
                      "safe mode explicit-stop reply",
                      send.status,
                      send.body.slice(0, 300)
                    );
                    return new Response(
                      JSON.stringify({ ok: false, error: "compliance_reply_failed" }),
                      { status: 503, headers: { "Content-Type": "application/json" } }
                    );
                  }
                }
                await telemetryRecord(supabase, "sms_inbound_explicit_stop", {
                  to,
                  event_id: eventId,
                  business_id: businessId,
                  dnc: persisted.dnc,
                  safe_mode: true
                });
                return new Response(
                  JSON.stringify({
                    ok: true,
                    skip: "safe_mode_explicit_stop",
                    dnc: persisted.dnc
                  }),
                  { status: 200, headers: { "Content-Type": "application/json" } }
                );
              }
            }
          }
          // Safe Mode only changes how the CUSTOMER reply is handled (owner does
          // it manually); owner-configured lead automations must still start.
          const safeEval = await evaluateAndEnqueueAiFlows(supabase, businessId, {
            from,
            to,
            eventId,
            bodyText: inboundSmsBody(payload),
            participants: normalizedParticipants(payload),
            image: telnyxInboundImages(payload)[0]
          });
          if (safeEval.suppressingRunIds.length > 0) {
            const { error: safeOwnerErr } = await supabase
              .from("sms_inbound_jobs")
              .update({ suppressing_run_ids: safeEval.suppressingRunIds })
              .eq("business_id", businessId)
              .eq("telnyx_event_id", eventId);
            if (safeOwnerErr) console.error("safe mode suppressing runs stamp", safeOwnerErr);
          }
          // Goal Events: Safe Mode changes only who ANSWERS the customer,
          // their text is still a reply, so parked/queued runs jump to a
          // "replied" goal exactly like on the normal path. (Safe Mode never
          // runs the wait-resume, so there are no freshly-resumed runs to
          // exempt.) Best-effort, never blocks the forward path.
          if (from) {
            await applyGoalEvent(supabase, businessId, from, { kind: "replied" });
            // A lead answering is the "Engaged" moment on the pipeline board.
            // Forward-only inside, so only the FIRST reply transitions; a
            // teammate's number is dropped by the staff guard.
            await applyLifecycleStage(supabase, businessId, from, "replied", {
              dedupeSuffix: eventId
            });
          }
          return new Response(
            JSON.stringify({ ok: true, skip: "safe_mode_forwarded" }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        // Fallthrough: Safe Mode is on but forwarding credentials aren't
        // available (e.g. `TELNYX_API_KEY` unset, no messaging profile). We
        // must NOT short-circuit with `{ ok: true, skip: "safe_mode_forwarded",
        // forwarded: false }`, that silently drops the customer's message.
        // Instead, drop through to the regular enqueue path so:
        //   1. the inbound is persisted in sms_inbound_jobs (audit trail),
        //   2. the worker re-evaluates the gate with the same canForward
        //      check, and
        //   3. if still not forwardable, the worker dead-letters the job with
        //      `safe_mode_missing_telnyx_env` instead of pretending success.
        safeModeForwardDeferred = true;
        console.warn(
          "telnyx-sms-inbound: safe mode forward deferred to worker, missing send config"
        );
        await telemetryRecord(supabase, "sms_inbound_safe_mode_forward_deferred", {
          business_id: businessId,
          event_id: eventId,
          has_api_key: Boolean(telnyxApiKey),
          has_profile: Boolean(fwdProfile),
          has_forward_to: Boolean(gate.forwardToE164)
        });
        // Fallthrough, enqueue below.
      }
    }

    // Owner reply relay, normal path (the Safe Mode branch above runs the
    // same relay before its staff gate).
    {
      const approvedWords = await tryOwnerApprovalWords();
      if (approvedWords) return approvedWords;
      // Assignment before the relay and before the staff gate, so it
      // works with assistant replies off and is never relayed verbatim
      // to a customer with an open prompt.
      const assigned = await tryOwnerAssignment();
      if (assigned) return assigned;
      const relayed = await tryOwnerReplyRelay();
      if (relayed) return relayed;
    }

    // Team-member gate, normal path (the Safe Mode branch above applies the
    // same gate before its forward). Staff get an internal-assistant reply
    // when enabled (the default), with an optional owner forward.
    //
    // ONE exception, for flow testability: when a parked wait_for_reply run is
    // watching THIS staff number (an employee testing a flow with their own
    // phone), the flow owns the turn, resume the wait with their message and
    // persist a suppressed audit row instead of the internal-assistant reply.
    // Everything else about staff treatment is unchanged (no lead runs, no
    // customer profile; the contact/tag guards protect staff rows separately),
    // and offer replies ("1"/"2"/"86") were already intercepted above, so a
    // claim can never be swallowed by a coincidental wait.
    if (teamMember) {
      // Fail open on a prompt lookup: the deadline still closes an old
      // wait, and a blip must not drop a real lead reply.
      let latestPromptAtMs: number | null = null;
      if (from) {
        const latest = await lookupLatestReplyPromptAtMs(supabase, businessId, from, {
          countOwnerPrompts: teamMemberKind === "owner",
          // Sibling waits must not block each other. Offers and approvals still do.
          countWaitingReplies: false
        });
        if (latest.ok) latestPromptAtMs = latest.atMs;
      }
      // Resume a parked wait only when this text is a plausible answer to
      // that sender's own prompt (a digit, "1, name", yes/no). On 2026-10-20
      // "David Lane will be claiming France Chester Brown Lead." resumed an
      // unrelated wait. The job was stored done with no reply and
      // attempt_count stayed 0. Prose, including a claim sentence, queues a
      // normal owner turn instead. Offer replies ("1") were already
      // intercepted above, so a HomeLight claim is not a wait answer.
      const staffBody = inboundSmsBody(payload);
      const staffWait = await resumeStaffParkedWait(staffBody, () =>
        resumeAwaitingReplyRun(supabase, businessId, from, staffBody, {
          latestPromptAtMs
        })
      );
      if (staffWait.take) {
        const { error: swJobErr } = await supabase.from("sms_inbound_jobs").insert({
          business_id: businessId,
          telnyx_event_id: eventId,
          payload: envelope as unknown as Record<string, unknown>,
          status: "done",
          suppress_reply: true,
          reply_decision_final_at: new Date().toISOString(),
          suppressing_run_ids: staffWait.result?.resumedIds ?? [],
          customer_e164: from,
          staff_kind: teamMemberKind ?? "team",
          staff_name: teamMember.name?.trim() || null,
          outbound_idempotency_key: crypto.randomUUID(),
          channel: inboundChannel
        });
        if (swJobErr && (swJobErr as { code?: string }).code !== "23505") {
          console.error("staff wait-resume inbound persist", swJobErr);
        }
        await telemetryRecord(supabase, "ai_flow_staff_wait_resumed", {
          business_id: businessId,
          event_id: eventId,
          staff_kind: teamMemberKind ?? "team"
        });
        return new Response(JSON.stringify({ ok: true, path: "staff_wait_resumed" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      // Staff replies off silences assistant chatter, not a direct
      // question about a lead or handoff: the owner asking "Which
      // teammate did you connect the lead to?" still gets a short factual
      // answer (Dec 19). Claim replies and Stop were intercepted far
      // above this gate and the classifier refuses them too, so both
      // behave exactly as before; non-question chatter stays suppressed.
      return await respondTeamMemberGate(teamMember, teamMemberKind ?? "team", {
        reply:
          staffReplyEnabled ||
          isStaffLeadHandoffQuestion(inboundSmsBody(payload)),
        forward: staffForwardEnabled
      });
    }

    // Duplicate-delivery guard: the same text from the same sender arriving
    // again inside DUPLICATE_DELIVERY_WINDOW_MS is a transport duplicate
    // (carrier or app double-send with distinct Telnyx message AND event
    // ids, so the event-id unique index below cannot catch it; Amy Laidlaw
    // 2026-08-19: two copies of a lead's question 412ms apart each drew a
    // reply AND re-ran trigger evaluation). The earlier copy already ran
    // this whole path (wait resume, response stop, goal events, lifecycle,
    // flow enqueue), so the duplicate must not re-run ANY of it: persist a
    // suppressed done-state audit row so the thread still shows what
    // arrived, and stop. Same-event redeliveries are excluded so they keep
    // flowing to the insert's 23505 handling below. Best-effort: a lookup
    // failure fails open to normal processing, where the worker's own
    // duplicate check still suppresses the reply; it cannot un-enqueue
    // flows, which is why this guard sits ahead of evaluateAndEnqueueAiFlows.
    //
    // A claimed or confirming row is the first attempt's lock on this text,
    // so it counts as a duplicate prior while it is young. Past the
    // takeover threshold it is orphaned (its attempt crashed) and the
    // redelivery takes it over instead of being suppressed.
    const STALE_CLAIMED_TAKEOVER_MS = 120_000;
    // The guard below captures an orphaned claimed or confirming row for
    // the same text here; the claim flow adopts it (conditional update on
    // id plus old status and claim time) instead of inserting a second
    // row, so there is exactly one row per event and the sweep never
    // replays it.
    let takeoverCandidate: { id: string; createdAt: string; status: string } | null = null;
    if (from) {
      try {
        const dupCheckNowMs = Date.now();
        const { data: dupRows, error: dupErr } = await supabase
          .from("sms_inbound_jobs")
          .select("id, created_at, telnyx_event_id, payload, status")
          .eq("business_id", businessId)
          .eq("customer_e164", from)
          .neq("telnyx_event_id", eventId)
          .gte(
            "created_at",
            new Date(
              dupCheckNowMs - Math.max(DUPLICATE_DELIVERY_WINDOW_MS, STALE_CLAIMED_TAKEOVER_MS)
            ).toISOString()
          )
          .is("deleted_at", null)
          .order("created_at", { ascending: false })
          .limit(8);
        if (dupErr) throw dupErr;
        // The incoming copy has no row yet, so it carries no id and any
        // equal-millisecond stored row counts as earlier. Newest first.
        const incoming = { text: inboundSmsBody(payload), atMs: dupCheckNowMs };
        const mappedDupRows = (dupRows ?? []).map((r) => {
          const env = r.payload as { data?: { payload?: Record<string, unknown> } };
          return {
            id: r.id as string,
            atMs: Date.parse(r.created_at as string),
            createdAt: r.created_at as string,
            text: inboundSmsBody(env?.data?.payload ?? {}),
            eventId: (r.telnyx_event_id as string | null) ?? null,
            status: (r.status as string | null) ?? null
          };
        });
        // A young claimed or confirming row for the same text is a
        // duplicate prior (the first attempt may still be live); a stale
        // one is orphaned and captured for the takeover in the claim flow
        // below. The first (newest) stale match wins.
        let dup: (typeof mappedDupRows)[number] | undefined;
        for (const r of mappedDupRows) {
          if (r.status === "claimed" || r.status === "confirming") {
            // A claimed or confirming row is the first attempt's lock
            // on this text. It suppresses a redelivery while the first
            // attempt may still be live; past the takeover threshold
            // it is orphaned and the redelivery takes it over. The
            // text must match (a lock on a different text is a
            // different conversation) and the prior must be earlier.
            const target = normalizeSmsFingerprint(incoming.text);
            if (target.length === 0) continue;
            if (normalizeSmsFingerprint(r.text) !== target) continue;
            if (r.atMs > incoming.atMs) continue;
            if (incoming.atMs - r.atMs > STALE_CLAIMED_TAKEOVER_MS) {
              // Orphaned: capture it for the takeover in the claim
              // flow below, which adopts this row instead of inserting
              // a second one. The newest one wins; it is not a
              // duplicate, so keep looking for a young duplicate.
              if (!takeoverCandidate) {
                takeoverCandidate = { id: r.id, createdAt: r.createdAt, status: r.status };
              }
              continue;
            }
            dup = r;
            break;
          }
          if (inboundAlreadyAnswered([r], incoming)) {
            dup = r;
            break;
          }
        }
        if (dup) {
          const { error: dupJobErr } = await supabase.from("sms_inbound_jobs").insert({
            business_id: businessId,
            telnyx_event_id: eventId,
            payload: envelope as unknown as Record<string, unknown>,
            status: "done",
            suppress_reply: true,
            reply_decision_final_at: new Date().toISOString(),
            customer_e164: from,
            outbound_idempotency_key: crypto.randomUUID(),
            channel: inboundChannel
          });
          if (dupJobErr && (dupJobErr as { code?: string }).code !== "23505") {
            console.error("duplicate inbound persist", dupJobErr);
          }
          await telemetryRecord(supabase, "sms_inbound_duplicate_suppressed", {
            business_id: businessId,
            event_id: eventId,
            duplicate_of_event_id: dup.eventId,
            gap_ms: dupCheckNowMs - dup.atMs
          });
          return new Response(JSON.stringify({ ok: true, path: "duplicate_suppressed" }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        // Stale takeover lookup (round 8, c7AEN-6): the main lookup
        // above only loads rows newer than STALE_CLAIMED_TAKEOVER_MS,
        // so a stale claimed or confirming row is never in it, and the
        // takeover candidate is never set. Query stale rows separately:
        // claimed or confirming rows for this sender older than the
        // threshold, newest first, matched by text fingerprint. Load
        // several and take the newest text match: a newer stale row
        // for a different text must not hide an older matching one.
        // The newest match becomes the takeover candidate for the claim
        // flow below; a young duplicate was already returned above, so
        // this only runs when no duplicate suppressed the delivery.
        if (!takeoverCandidate) {
          const { data: staleRows, error: staleErr } = await supabase
            .from("sms_inbound_jobs")
            .select("id, created_at, telnyx_event_id, payload, status")
            .eq("business_id", businessId)
            .eq("customer_e164", from)
            .neq("telnyx_event_id", eventId)
            .in("status", ["claimed", "confirming"])
            .lt(
              "created_at",
              new Date(dupCheckNowMs - STALE_CLAIMED_TAKEOVER_MS).toISOString()
            )
            .is("deleted_at", null)
            .order("created_at", { ascending: false })
            .limit(8);
          if (staleErr) throw staleErr;
          const target = normalizeSmsFingerprint(incoming.text);
          for (const staleRow of (staleRows ?? []) as Array<{
            id: string;
            created_at: string;
            telnyx_event_id: string | null;
            payload: unknown;
            status: string | null;
          }>) {
            const staleEnv = staleRow.payload as {
              data?: { payload?: Record<string, unknown> };
            };
            const staleText = inboundSmsBody(staleEnv?.data?.payload ?? {});
            if (target.length > 0 && normalizeSmsFingerprint(staleText) === target) {
              takeoverCandidate = {
                id: staleRow.id,
                createdAt: staleRow.created_at,
                status: staleRow.status ?? "claimed"
              };
              break;
            }
          }
        }
      } catch (e) {
        console.error("duplicate delivery check", e);
      }
    }

    // Deterministic explicit-stop precedence (Susan Nelson, Nov 4, job
    // 8bb51e8c): a high-confidence natural-language stop ("I don't need a
    // realtor. Please stop now.") must win BEFORE a pending job exists,
    // so the worker cannot claim the row and send a second confirmation.
    // Keyword STOP returns before any job insert for the same reason.
    // The stop is settled first (see the decide call below), then the
    // opt-out and the do-not-contact flag are stored. The job is claimed
    // before the decide and is already done on a stop verdict. The
    // confirmation uses the same idempotency key the worker would use if
    // it still saw the row.
    // A wants_human / not_now / needs_review verdict is not a stop
    // (Daniel P Milton): the claim becomes the pending job and the text
    // falls through to the normal pending insert. The worker settles it
    // and alerts the owner.
    //
    // The claim is a compare-and-set on its own state. The claim row is
    // inserted BEFORE the slow pre-check below, so a second delivery is
    // always caught by the duplicate guard (the claim row exists while
    // the pre-check runs). The claim carries status "claimed", a marker
    // only the claim has, never plain done. Every later transition is a
    // conditional update by id AND a from-status (claimed -> confirming
    // on a real stop, confirming -> done once the opt-out, the DNC flag
    // and the confirmation have all succeeded, claimed -> pending on
    // not_a_stop), and a zero-row result means another attempt already
    // owns the settlement: return 200 without enqueueing or sending
    // anything, except a confirming row, which resumes the unfinished
    // steps. A not_a_stop verdict either hands the text to the worker
    // through that one transition or returns; no path falls through to
    // resume waits / enqueue flows / 200 enqueued:true while the row
    // stays done+suppress_reply.
    // The worker never claims a "claimed" or "confirming" row
    // (claim_sms_inbound_jobs takes status "pending" only) and the
    // duplicate guard has no status filter, so a claimed or confirming
    // row counts as a duplicate prior while it is young.
    let stopClaimJobId: string | undefined;
    let stopClaimExists = false;
    if (
      from &&
      businessId &&
      !safeModeForwardDeferred &&
      matchesExplicitStopRequest(inboundSmsBody(payload))
    ) {
      const stopText = inboundSmsBody(payload);
      // The sender is narrowed to a string by the outer if; capture it
      // so the resume helper below (a nested function declaration, which
      // does not inherit the narrowing) types it as a string.
      const senderE164: string = from;
      // A stale claimed or confirming row for this text (the first attempt
      // crashed) is taken over here: adopt it as this delivery's claim row
      // with a conditional update on its id, its old status and its claim
      // time, so only one attempt owns it and the sweep never replays it.
      // The claim insert below then hits 23505 on the adopted row and the
      // verdict drives it to its final state. The claim time is refreshed
      // so the adopted row is no longer stale. A zero-row result means
      // another attempt (or the sweep) already took the row: re-read it
      // and fall back to the duplicate path (a suppressed done-state
      // audit row for this event and a 200 duplicate-suppressed
      // response), never inserting a second job. Only when the row is
      // gone (or the re-read fails) does the claim insert below create
      // this delivery's own row. An update error fails open the same way.
      if (takeoverCandidate) {
        const { data: takeoverRows, error: takeoverErr } = await supabase
          .from("sms_inbound_jobs")
          .update({
            telnyx_event_id: eventId,
            payload: envelope as unknown as Record<string, unknown>,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            // The adopted claim restarts the decision: no final stamp and
            // no flow owner carry over from the crashed attempt.
            reply_decision_final_at: null,
            suppressing_run_ids: null
          })
          .eq("id", takeoverCandidate.id)
          .eq("status", takeoverCandidate.status)
          .eq("created_at", takeoverCandidate.createdAt)
          .select("id");
        if (takeoverErr) {
          console.error("explicit stop claim takeover", takeoverErr);
        } else if (!Array.isArray(takeoverRows) || takeoverRows.length === 0) {
          // Lost the compare-and-set: another attempt (or the sweep)
          // already took or transitioned the row. Do not insert a
          // second job. The text is already being handled (its pending
          // row reaches the worker, or another attempt owns it), so
          // suppress this delivery as a duplicate of it.
          const { data: takenRow, error: takenErr } = await supabase
            .from("sms_inbound_jobs")
            .select("status, telnyx_event_id, created_at")
            .eq("id", takeoverCandidate.id)
            .maybeSingle();
          if (!takenErr && takenRow) {
            const taken = takenRow as {
              status?: unknown;
              telnyx_event_id?: unknown;
              created_at?: unknown;
            };
            const { error: dupJobErr } = await supabase.from("sms_inbound_jobs").insert({
              business_id: businessId,
              telnyx_event_id: eventId,
              payload: envelope as unknown as Record<string, unknown>,
              status: "done",
              suppress_reply: true,
              reply_decision_final_at: new Date().toISOString(),
              customer_e164: senderE164,
              outbound_idempotency_key: crypto.randomUUID(),
              channel: inboundChannel
            });
            if (dupJobErr && (dupJobErr as { code?: string }).code !== "23505") {
              console.error("duplicate inbound persist", dupJobErr);
            }
            await telemetryRecord(supabase, "sms_inbound_duplicate_suppressed", {
              business_id: businessId,
              event_id: eventId,
              duplicate_of_event_id: (taken.telnyx_event_id as string | null) ?? null,
              gap_ms:
                Date.now() -
                Date.parse((taken.created_at as string | undefined) ?? new Date().toISOString())
            });
            return new Response(JSON.stringify({ ok: true, path: "duplicate_suppressed" }), {
              status: 200,
              headers: { "Content-Type": "application/json" }
            });
          }
          // The row is gone (or the re-read failed): fall through to
          // the claim insert below, which creates this delivery's own
          // row.
        }
      }
      // Insert the claim BEFORE the pre-check. The duplicate guard
      // above only sees rows that already exist, and the pre-check is
      // slow (classifier plus retries), so a second Telnyx delivery
      // with a different event id would otherwise pass the guard during
      // that window and both copies would send a stop confirmation. The
      // claim is a claimed row with suppress_reply, so the worker never
      // claims it and a second copy's guard matches its text and
      // suppresses it. It writes no opt-out and no flag: the decision
      // still comes first, and on a stop verdict this row becomes the
      // done row, so no second insert follows the decide.
      const { data: stopClaimJob, error: stopClaimErr } = await supabase
        .from("sms_inbound_jobs")
        .insert({
          business_id: businessId,
          telnyx_event_id: eventId,
          payload: envelope as unknown as Record<string, unknown>,
          status: "claimed",
          suppress_reply: true,
          customer_e164: from,
          outbound_idempotency_key: crypto.randomUUID(),
          channel: inboundChannel
        })
        .select("id")
        .single();
      if (stopClaimErr && (stopClaimErr as { code?: string }).code === "23505") {
        // A row for this event already exists (a redelivery after the
        // pending insert ran, or a same-event redelivery while the
        // first attempt is still settling). Leave it alone until the
        // verdict is known: only a row still in the claimed state is
        // ever transitioned.
        stopClaimExists = true;
      } else if (stopClaimErr) {
        // Fail closed: without a claim row the duplicate guard cannot
        // see this delivery, so deciding now could let a second copy
        // confirm again. Return 500 before deciding, writing the
        // opt-out, or sending a confirmation, so Telnyx redelivers
        // and the guard sees the next attempt. This matches the old
        // done-row insert, which 500'd on a non-unique failure.
        console.error("explicit stop claim insert", stopClaimErr);
        return new Response(JSON.stringify({ ok: false, error: "explicit_stop_claim_failed" }), {
          status: 500,
          headers: { "Content-Type": "application/json" }
        });
      } else if (typeof (stopClaimJob as { id?: unknown } | null)?.id === "string") {
        stopClaimJobId = (stopClaimJob as { id: string }).id;
      }

      // Compare-and-set the claim to its next state. The update is
      // conditional on the from-status: a zero-row result means
      // another attempt already owns the settlement (it transitioned
      // the row, or the row was never ours), so the caller returns 200
      // without enqueueing or sending anything, except a confirming row,
      // which resumes the unfinished steps. An update error is a
      // failure: return 500 so Telnyx redelivers. The owner matches by
      // its claim id; a redelivery (whose insert hit 23505) matches by
      // event id. A done row (a stored stop) or a pending row (already
      // handed to the worker) is never transitioned, so a finished or
      // opted-out job can never be reopened.
      const settleStopClaim = async (
        next: "pending" | "confirming" | "done",
        from: "claimed" | "confirming"
      ): Promise<{ settled: boolean } | Response> => {
        const update =
          next === "pending"
            ? // Not a stop: the flow evaluation below still decides, so
              // the decision stays non-final and the claim gate holds.
              { status: "pending" }
            : {
                status: next,
                suppress_reply: true,
                reply_decision_final_at: new Date().toISOString()
              };
        const result = stopClaimJobId
          ? await supabase
              .from("sms_inbound_jobs")
              .update(update)
              .eq("id", stopClaimJobId)
              .eq("status", from)
              .select("id")
          : await supabase
              .from("sms_inbound_jobs")
              .update(update)
              .eq("business_id", businessId)
              .eq("telnyx_event_id", eventId)
              .eq("status", from)
              .select("id");
        if (result.error) {
          console.error("explicit stop claim settle", result.error);
          return new Response(
            JSON.stringify({ ok: false, error: "explicit_stop_claim_settle_failed" }),
            { status: 500, headers: { "Content-Type": "application/json" } }
          );
        }
        return { settled: Array.isArray(result.data) && result.data.length > 0 };
      };

      // Another attempt already owns the settlement. Return 200 without
      // enqueueing or sending anything; the owning attempt handles the
      // text (its pending row reaches the worker, or its stop reply
      // already went out).
      const alreadySettled = () =>
        new Response(JSON.stringify({ ok: true, skipped: "explicit_stop_already_settled" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });

      // The pre-check runs AFTER the claim insert, so a second delivery
      // during the call is caught by the duplicate guard (the claim row
      // exists). A not_a_stop verdict here hands the text to the worker
      // through the one claimed -> pending transition and falls through
      // to the normal pending insert below.
      if (await explicitStopIsNotAStop(stopText)) {
        await telemetryRecord(supabase, "sms_inbound_explicit_stop_not_a_stop", {
          to,
          event_id: eventId,
          business_id: businessId
        });
        const settled = await settleStopClaim("pending", "claimed");
        if (settled instanceof Response) return settled;
        if (!settled.settled) {
          // Zero rows: another attempt owns the settlement. A confirming
          // row means the stop decision is already committed, so resume
          // the unfinished stop steps instead of returning
          // already-settled (which would drop the confirmation after
          // the opt-out was written). A done or pending row returns
          // already-settled.
          const statusOrResponse = await lookupStopClaimStatus();
          if (statusOrResponse instanceof Response) return statusOrResponse;
          if (statusOrResponse !== "confirming") return alreadySettled();
          return await finishConfirmingStop(undefined, true);
        }
        // Fall through to the normal pending insert below (23505 on the
        // now-pending claim row; the worker processes it).
      } else {
        // Decide with the claim in place. The pre-check above already
        // settled once, but it returns false on a flaky route, and the
        // second settle can land differently; a not_a_stop verdict here
        // hands the text to the worker through the same one transition,
        // and a stop verdict transitions the claim to done before the
        // opt-out is written. The verdict is passed into persist so the
        // review route is settled exactly once.
        const decidedDnc = await decideExplicitStopDnc(stopText);
        if (decidedDnc === "not_a_stop") {
          await telemetryRecord(supabase, "sms_inbound_explicit_stop_not_a_stop", {
            to,
            event_id: eventId,
            business_id: businessId
          });
          const settled = await settleStopClaim("pending", "claimed");
          if (settled instanceof Response) return settled;
          if (!settled.settled) {
            // Zero rows: another attempt owns the settlement. A
            // confirming row means the stop decision is already
            // committed, so resume the unfinished stop steps instead of
            // returning already-settled (which would drop the
            // confirmation after the opt-out was written). A done or
            // pending row returns already-settled.
            const statusOrResponse = await lookupStopClaimStatus();
            if (statusOrResponse instanceof Response) return statusOrResponse;
            if (statusOrResponse !== "confirming") return alreadySettled();
            return await finishConfirmingStop(undefined, true);
          }
          // Fall through to the normal pending insert below.
        } else {
          // A stop verdict moves the claim to "confirming" first, a
          // non-terminal state, so the verdict is serialized before any
          // side effect. Only the winner proceeds to the opt-out, the
          // DNC flag and the confirmation; the claim moves to done only
          // after all three succeed. A zero-row result means another
          // attempt already owns the settlement: a pending row (a
          // not_a_stop verdict won) or a done row returns 200 without
          // doing anything and never writes an opt-out; a confirming row
          // resumes the unfinished steps below. The opt-out upsert and
          // the per-event idempotency key make the resume safe.
          const confirming = await settleStopClaim("confirming", "claimed");
          if (confirming instanceof Response) return confirming;
          if (!confirming.settled) {
            const statusOrResponse = await lookupStopClaimStatus();
            if (statusOrResponse instanceof Response) return statusOrResponse;
            if (statusOrResponse !== "confirming") return alreadySettled();
            // Confirming: fall through and resume the unfinished steps.
          }
          return await finishConfirmingStop(decidedDnc);
        }
      }

      // A redelivery whose settle returned zero rows looks up the settled
      // row's status. Returns the status, or a 500 Response when the
      // lookup fails or the row is gone (Telnyx redelivers).
      async function lookupStopClaimStatus(): Promise<string | Response> {
        const { data: settledRow, error: settledErr } = await supabase
          .from("sms_inbound_jobs")
          .select("status")
          .eq("business_id", businessId)
          .eq("telnyx_event_id", eventId)
          .maybeSingle();
        if (settledErr) {
          console.error("explicit stop settlement lookup", settledErr);
          return new Response(
            JSON.stringify({ ok: false, error: "explicit_stop_settlement_lookup_failed" }),
            { status: 500, headers: { "Content-Type": "application/json" } }
          );
        }
        if (!settledRow) {
          console.error("explicit stop settlement lookup: no row for event", eventId);
          return new Response(
            JSON.stringify({ ok: false, error: "explicit_stop_settlement_lookup_failed" }),
            { status: 500, headers: { "Content-Type": "application/json" } }
          );
        }
        return (settledRow as { status?: unknown }).status as string;
      }

      // Finish a confirming claim: write the opt-out, apply the DNC
      // flag, send the confirmation (same per-event idempotency key,
      // so a retry dedupes), then move the claim to done. A committed
      // stop (resume) applies the flag directly and never re-decides:
      // the verdict is final. A failed send returns 503 so Telnyx
      // redelivers and the resume runs again.
      async function finishConfirmingStop(
        decidedDnc?: "remote" | "local" | "local_failed" | "not_a_stop",
        committedStop = false
      ): Promise<Response> {
        const persisted = await persistExplicitStop(stopText, decidedDnc, { committedStop });
        if (persisted instanceof Response) return persisted;
        if (canAutoReply) {
          const send = await sendOperationalSms(supabase, businessId, {
            apiKey: telnyxApiKey,
            messagingProfileId,
            fromE164: smsFromE164,
            toE164: senderE164,
            text: edgeMessage("SMS_NATURAL_STOP_REPLY", complianceReplyLocale(bodyNorm)),
            idempotencyKey: stopReplyIdem
          });
          if (!send.ok) {
            console.error("compliance explicit-stop reply", send.status, send.body.slice(0, 300));
            await telemetryRecord(supabase, "sms_compliance_reply_failed", {
              keyword: "explicit_stop",
              event_id: eventId,
              status: send.status
            });
            return new Response(JSON.stringify({ ok: false, error: "compliance_reply_failed" }), {
              status: 503,
              headers: { "Content-Type": "application/json" }
            });
          }
        }
        // All three steps succeeded (opt-out, DNC flag,
        // confirmation). Only now move the claim to done. A zero-row
        // result means another attempt settled it first (or the sweep
        // reclaimed it); the stop was still processed here, so return
        // 200 without doing anything more.
        const done = await settleStopClaim("done", "confirming");
        if (done instanceof Response) return done;
        if (!done.settled) return alreadySettled();
        await telemetryRecord(supabase, "sms_inbound_explicit_stop", {
          to,
          event_id: eventId,
          business_id: businessId,
          dnc: persisted.dnc
        });
        return new Response(
          JSON.stringify({ ok: true, compliance: "explicit_stop", dnc: persisted.dnc }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    }

    // Safe Mode could not forward. Store the stop, insert a pending job so
    // the worker can still put the text on the owner's phone, and return
    // before wait-resume and flow enqueue. Falling through used to resume
    // the cadence and start a new run after the opt-out was already stored.
    // A wants_human / not_now / needs_review verdict is not a stop
    // (Daniel P Milton): skip the opt-out and fall through to the normal
    // pending insert below, the worker settles it and alerts the owner.
    const deferredStopNotAStop =
      safeModeForwardDeferred &&
      Boolean(from) &&
      Boolean(businessId) &&
      matchesExplicitStopRequest(inboundSmsBody(payload)) &&
      (await explicitStopIsNotAStop(inboundSmsBody(payload)));
    if (deferredStopNotAStop) {
      await telemetryRecord(supabase, "sms_inbound_explicit_stop_not_a_stop", {
        to,
        event_id: eventId,
        business_id: businessId,
        safe_mode_deferred: true
      });
    }
    if (
      safeModeForwardDeferred &&
      from &&
      businessId &&
      matchesExplicitStopRequest(inboundSmsBody(payload)) &&
      !deferredStopNotAStop
    ) {
      const persisted = await persistExplicitStop(inboundSmsBody(payload));
      if (persisted instanceof Response) return persisted;
      // A not_a_stop verdict from the second settle falls through to the
      // normal pending insert below, the same as the pre-check above: no
      // pending row is stored here and no confirmation goes out.
      if (persisted.dnc === "not_a_stop") {
        await telemetryRecord(supabase, "sms_inbound_explicit_stop_not_a_stop", {
          to,
          event_id: eventId,
          business_id: businessId,
          safe_mode_deferred: true
        });
      } else {
        const { error: deferredJobErr } = await supabase.from("sms_inbound_jobs").insert({
          business_id: businessId,
          telnyx_event_id: eventId,
          payload: envelope as unknown as Record<string, unknown>,
          status: "pending",
          suppress_reply: true,
          // Explicit stop already stored and confirmed; the worker only
          // forwards in Safe Mode. Decision final, no flow owner, so the
          // backstop leaves this row alone.
          reply_decision_final_at: new Date().toISOString(),
          customer_e164: from,
          outbound_idempotency_key: crypto.randomUUID(),
          channel: inboundChannel
        });
        if (deferredJobErr && (deferredJobErr as { code?: string }).code !== "23505") {
          console.error("safe mode explicit stop job insert", deferredJobErr);
          return new Response("Queue error", { status: 500 });
        }
        if (canAutoReply) {
          const send = await sendOperationalSms(supabase, businessId, {
            apiKey: telnyxApiKey,
            messagingProfileId,
            fromE164: smsFromE164,
            toE164: from,
            text: edgeMessage("SMS_NATURAL_STOP_REPLY", complianceReplyLocale(bodyNorm)),
            idempotencyKey: stopReplyIdem
          });
          if (!send.ok) {
            return new Response(JSON.stringify({ ok: false, error: "compliance_reply_failed" }), {
              status: 503,
              headers: { "Content-Type": "application/json" }
            });
          }
        }
        await telemetryRecord(supabase, "sms_inbound_explicit_stop", {
          to,
          event_id: eventId,
          business_id: businessId,
          dnc: persisted.dnc,
          safe_mode_deferred: true
        });
        return new Response(
          JSON.stringify({
            ok: true,
            compliance: "explicit_stop",
            dnc: persisted.dnc,
            safe_mode_deferred: true
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    }

    // Persist the inbound job BEFORE wait-resume / trigger evaluation so a
    // sibling "text then link" webhook (HomeLight sends the alert and the URL
    // 35ms apart) can see this row in the correlation window. Evaluate used
    // to run first, so neither SMS matched and the run only started on the
    // later "no longer available" text.
    //
    // suppress_reply starts TRUE and reply_decision_final_at starts NULL:
    // claim_sms_inbound_jobs cannot take a customer row until the decision
    // below stamps it final (60 second fallback if this webhook dies), so
    // the worker can no longer close the row suppressed before evaluation
    // finishes. After eval we flip suppress_reply false only when no
    // suppressing flow queued and the wait does not own the coworker, and
    // stamp the decision final in both directions. An explicit stop never
    // reaches this insert.
    const inboundIdempotencyKey = crypto.randomUUID();
    const { data: persistedJob, error: persistErr } = await supabase
      .from("sms_inbound_jobs")
      .insert({
        business_id: businessId,
        telnyx_event_id: eventId,
        payload: envelope as unknown as Record<string, unknown>,
        status: "pending",
        suppress_reply: true,
        reply_decision_final_at: null,
        suppressing_run_ids: null,
        customer_e164: from,
        outbound_idempotency_key: inboundIdempotencyKey,
        channel: inboundChannel
      })
      .select("id")
      .single();
    if (persistErr && (persistErr as { code?: string }).code !== "23505") {
      console.error("sms queue insert", persistErr);
      return new Response("Queue error", { status: 500 });
    }
    // The row id this reply was persisted as, so the pause below can record
    // it as the pause trigger. A retried webhook dedupes on 23505 and has
    // no id to pass; the first attempt already recorded the trigger. A
    // not_a_stop verdict on a natural-language stop converts the claim
    // row to the pending job instead, so the claim id stands in here.
    const persistedJobId =
      typeof (persistedJob as { id?: unknown } | null)?.id === "string"
        ? (persistedJob as { id: string }).id
        : stopClaimJobId;

    // wait_for_reply resume: if a flow run is parked waiting for THIS sender's
    // next text, capture the message into the run and re-queue it so remaining
    // no_reply nudges skip. That does NOT mute the coworker unless the waiting
    // flow set suppressDefaultReply (it will send its own next customer text).
    // A silence-nudge cadence (KIN 2026-09-02) must hand the reply to the
    // coworker: "if they reply the ai worker will nurture".
    let customerLatestAtMs: number | null = null;
    if (from) {
      const latest = await lookupLatestReplyPromptAtMs(supabase, businessId, from, {
        countOwnerPrompts: false,
        // Sibling waits must not block each other. Offers and approvals still do.
        countWaitingReplies: false
      });
      if (latest.ok) customerLatestAtMs = latest.atMs;
    }
    const waitResume = await resumeAwaitingReplyRun(
      supabase,
      businessId,
      from,
      inboundSmsBody(payload),
      { latestPromptAtMs: customerLatestAtMs }
    );
    const resumedWaitRunIds = waitResume.resumedIds;
    const waitReplyResumed = resumedWaitRunIds.length > 0;
    const waitOwnsCoworker = waitResume.suppressCoworker;

    // Stop on response: cancel this sender's pending runs of flows that stop
    // when the contact replies. Runs whose wait just consumed this reply are
    // exempt, the flow authored that wait, so the reply flows through its
    // branch logic instead of canceling it. Runs BEFORE the goal jump (the
    // schema forbids stopOnResponse + a replied goal on one flow, so the two
    // never compete) and before the enqueue below, so a run this very reply
    // starts is never eaten by its own trigger. Pause on response parks the
    // same sender's runs of pause flows for their pause days instead of
    // canceling them. A wait-for-reply follow-up sequence holds its
    // canned nudges for 5 days on a substantive reply, including the run
    // this reply just resumed (Item E), while its non-lead steps (branch,
    // notify_owner, update_contact, goal) run at once; the coworker reply
    // below is unaffected. Best-effort, both.
    if (from) {
      await stopRunsOnResponse(supabase, businessId, from, resumedWaitRunIds);
      await pauseRunsOnResponse(
        supabase,
        businessId,
        from,
        resumedWaitRunIds,
        Date.now(),
        persistedJobId,
        inboundSmsBody(payload)
      );
    }

    // Goal Events: any lead text may fast-forward their OTHER parked/queued
    // runs to a "replied" goal checkpoint. Runs whose wait just consumed this
    // reply are exempt, the reply must flow through their authored branch
    // logic, not leapfrog it. Best-effort, never blocks inbound processing.
    if (from) {
      await applyGoalEvent(supabase, businessId, from, { kind: "replied" }, resumedWaitRunIds);
      // A lead answering is the "Engaged" moment on the pipeline board.
      // Forward-only inside, so only the FIRST reply transitions; a
      // teammate's number is dropped by the staff guard.
      await applyLifecycleStage(supabase, businessId, from, "replied", {
        dedupeSuffix: eventId
      });
    }

    // Evaluate AiFlow triggers + enqueue runs. Skipped entirely when a parked
    // wait_for_reply consumed this message: the reply belongs to the waiting
    // flow's turn, and letting it ALSO start fresh runs (e.g. a match-every-SMS
    // flow) would double-process the lead.
    const evalOutcome = waitReplyResumed
      ? { suppressingRunQueued: false, suppressingRunIds: [] as string[] }
      : await evaluateAndEnqueueAiFlows(supabase, businessId, {
          from,
          to,
          eventId,
          bodyText: inboundSmsBody(payload),
          participants: normalizedParticipants(payload),
          image: telnyxInboundImages(payload)[0]
        });
    const suppressingRunQueued = evalOutcome.suppressingRunQueued;

    if (suppressingRunQueued || waitOwnsCoworker) {
      // A flow owns the turn. Stamp the decision final and record the
      // owning runs so the claim gate releases the row and the backstop
      // sweep can verify the owner replied or alerted the team. The row
      // may already be processing or done suppressed_by_ai_flow when the
      // 60 second fallback claim beat a slow evaluation; the stamp covers
      // those too. A row with an owner already recorded (a retry) and a
      // row already answered are left alone.
      const ownerRunIds = [
        ...new Set([...waitResume.suppressingResumedIds, ...evalOutcome.suppressingRunIds])
      ];
      const { error: suppressStampErr } = await supabase
        .from("sms_inbound_jobs")
        .update({
          suppress_reply: true,
          suppressing_run_ids: ownerRunIds,
          reply_decision_final_at: new Date().toISOString()
        })
        .eq("business_id", businessId)
        .eq("telnyx_event_id", eventId)
        .is("suppressing_run_ids", null)
        .or(
          "status.in.(pending,processing),and(status.eq.done,last_error.eq.suppressed_by_ai_flow)"
        );
      if (suppressStampErr) {
        // The row stays non-final and suppressed: the fallback claim
        // closes it and the backstop alerts the team, never silence.
        console.error("sms suppress decision stamp", suppressStampErr);
      }
    } else {
      // One transaction: flip suppress_reply, stamp the decision final,
      // reopen a fallback-closed suppressed row, and slide the quiet
      // window. Two calls left a gap where a tick could claim the job with
      // no reply_not_before and answer the first bubble alone. The event
      // id finds the row on a webhook retry that did not insert a new job.
      // A flow that owns the turn never enters here, so a cadence is not
      // held. An empty customer number still unsuppresses and reopens;
      // only the slide needs the number.
      const { error: slideErr } = await supabase.rpc("unsuppress_and_slide_sms_reply", {
        p_business_id: businessId,
        p_telnyx_event_id: eventId,
        p_customer_e164: from ?? ""
      });
      if (slideErr) {
        // The RPC rolls back, so suppress_reply would stay true and this
        // text would never be answered. Fall open to a reply with no
        // quiet window rather than silence: flip pending/processing rows
        // and reopen a fallback-closed suppressed row, both guarded so a
        // genuinely flow-owned row is never touched.
        console.error("unsuppress_and_slide_sms_reply", slideErr);
        const finalAt = new Date().toISOString();
        const { error: unsuppressErr } = await supabase
          .from("sms_inbound_jobs")
          .update({ suppress_reply: false, reply_decision_final_at: finalAt })
          .eq("business_id", businessId)
          .eq("telnyx_event_id", eventId)
          .in("status", ["pending", "processing"])
          .is("suppressing_run_ids", null);
        if (unsuppressErr) console.error("sms unsuppress", unsuppressErr);
        const { error: reopenErr } = await supabase
          .from("sms_inbound_jobs")
          .update({
            status: "pending",
            suppress_reply: false,
            last_error: null,
            processing_started_at: null,
            reply_decision_final_at: finalAt
          })
          .eq("business_id", businessId)
          .eq("telnyx_event_id", eventId)
          .eq("status", "done")
          .eq("last_error", "suppressed_by_ai_flow")
          // Same widening as the RPC: a final stamp with suppress_reply
          // false is the unsuppress decision itself, not a deliberate
          // suppression, so that residue reopens too.
          .or("reply_decision_final_at.is.null,suppress_reply.eq.false")
          .is("suppressing_run_ids", null);
        if (reopenErr) console.error("sms unsuppress reopen", reopenErr);
      }
    }

    await telemetryRecord(supabase, "sms_inbound_enqueued", { business_id: businessId, event_id: eventId });

    return new Response(JSON.stringify({ ok: true, enqueued: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  })();

  if (response.ok) {
    const { error: mErr } = await supabase.rpc("telnyx_webhook_mark_complete", { p_event_id: eventId });
    if (mErr) console.error("telnyx_webhook_mark_complete", mErr);
  }
  return response;
});
