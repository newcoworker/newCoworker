/**
 * Claims sms_inbound_jobs (§10), calls Rowboat /chat on the business VPS, sends outbound SMS
 * with Telnyx `Idempotency-Key` = `outbound_idempotency_key` (set at job insert + backfilled on claim).
 * Message `tags` include `ncw_idem:<uuid>` for optional GET reconciliation after ambiguous fetch errors (§10).
 *
 * Multi-turn SMS: `sms_rowboat_threads` stores Rowboat `conversationId` + optional `state` per
 * (business_id, customer_e164). Each job sends only the new user line; continuing threads pass
 * `conversationId` / `state` per Rowboat’s contract. `rowboat_reply_cached` avoids double /chat
 * when Rowboat succeeded but Telnyx send is retried.
 * Failed Rowboat or Telnyx sends reset the job to `pending` for bounded retries (`attempt_count` / MAX_ATTEMPTS);
 * `complete_sms_inbound_job(..., 'pending')` exists for the same pattern (see migration comment on that RPC).
 *
 * Secrets: SUPABASE_*, ROWBOAT_VPS_CHAT_BEARER (or ROWBOAT_GATEWAY_TOKEN), ROWBOAT_CHAT_URL_TEMPLATE,
 * OWNER_SMS_PLATFORM_URL (falls back to AIFLOW_PLATFORM_URL) + OWNER_SMS_OPERATOR_ENABLED
 * (default true) for owner-operator turns via /api/internal/owner-sms-turn,
 *          TELNYX_API_KEY, TELNYX_MESSAGING_PROFILE_ID, TELNYX_SMS_FROM_E164,
 *          INTERNAL_CRON_SECRET (Authorization: Bearer) for this endpoint.
 */
import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.45.0";
import {
  telnyxInboundImages,
  telnyxMessagingPhoneString,
  type TelnyxInboundImage
} from "../_shared/telnyx_messaging_payload.ts";
import { normalizeE164 } from "../_shared/normalize_e164.ts";
import { classifyReplyTarget } from "../_shared/sms_sender.ts";
import { assertCronAuth } from "../_shared/cron_auth.ts";
import { telemetryRecord } from "../_shared/telemetry.ts";
import { systemLog } from "../_shared/system_log.ts";
import { evaluateCustomerChannelGate } from "../_shared/customer_channel_gate.ts";
import {
  callSmsRowboatWithStatelessFallback,
  persistSmsRowboatContinuation,
  STATELESS_5XX_MIN_ATTEMPT,
  type StatelessFallbackResult
} from "../_shared/sms_rowboat.ts";
import { parseBrandConfig } from "../_shared/brand_config.ts";
import { resolveConversationBrand } from "../_shared/brand_resolver.ts";
import { buildSmsBrandInjection } from "../_shared/sms_brand.ts";
import {
  resolveRowboatBearerForBusiness,
  sharedEnvRowboatBearer
} from "../_shared/gateway_token.ts";
import { rowboatProjectLabel, tenantHostLabel } from "../_shared/tenant_host.ts";
import { buildCustomerPreambleForEdge, type EdgeCustomerMemoryRow } from "../_shared/customer_memory_preamble.ts";
import {
  REASONING_PROMPT_INSTRUCTION,
  shouldEscalateToHuman,
  splitReplyReasoning
} from "../_shared/reply_reasoning.ts";
import {
  formatFlowAnswerNote,
  loadFlowRunContextDetailed
} from "../_shared/ai_flows/run_context.ts";
import { reportAgreedCallback as reportAgreedCallbackShared } from "../_shared/ai_flows/agreed_callback_report.ts";
import { loadContactTimeline, loadOwnerManualPromptParts, loadOwnerOfferLines } from "../_shared/contact_context.ts";
import {
  assistantEmailSucceeded,
  classifyInboundHold,
  emailSendClaimReason
} from "../_shared/conversation_guards.ts";
import {
  directHandlingTurnLine,
  guardLeadPricingReply,
  inboundAsksToChangeBooking,
  schedulingLinksStayRaw
} from "../_shared/knowledge_precedence.ts";
import {
  applyLeadFacingSourceNames,
  leadSourceSpeechInstruction,
  readLeadSourceDisplayNames
} from "../_shared/leads/public_lead_source.ts";
import { loadRecentSmsTranscript } from "../_shared/sms_transcript.ts";
import {
  closeSmsReplyBurst,
  formatRecentReplyBlock,
  loadRecentOutboundReplies,
  shouldDropRedundantReply,
  SMS_BURST_ANSWER_NOTE
} from "../_shared/sms_reply_window.ts";
import { escalateToHuman } from "../_shared/needs_human.ts";
import { sendCustomerReplyAlert } from "../_shared/customer_reply_alert.ts";
import {
  decideSmsNotifyOnlyInbound,
  resolveSmsNotifyOnly,
  type SmsNotifyOnlyResolution
} from "../_shared/sms_notify_only.ts";
import {
  SMS_SUPPRESSED_BACKSTOP_GRACE_MS,
  SMS_SUPPRESSED_BACKSTOP_TASK_TYPE,
  suppressedSmsCallControlIdsFromStepResults,
  suppressedSmsEmailTeamEvidence,
  suppressedSmsUncontestedStepCallControlIds,
  suppressedSmsVoiceSummaryTeamEvidence,
  sweepSuppressedSmsBackstop,
  VOICE_OWNER_SUMMARY_FAILED_EVENT,
  VOICE_OWNER_SUMMARY_SENT_EVENT,
  type SuppressedSmsCandidate,
  type SuppressedSmsEmailEvidenceRow,
  type SuppressedSmsEvidence,
  type SuppressedSmsVoiceSummaryEvidenceRow
} from "../_shared/sms_suppressed_backstop.ts";
import {
  applyDoNotContact,
  ensureStopIsDoNotContact,
  matchesExplicitStopRequest,
  postDoNotContactReviewWithRetry,
  stopReplyText,
  type DoNotContactPostResult
} from "../_shared/do_not_contact.ts";
import {
  applyAvailabilityEvidence,
  availabilityCustomerText,
  availabilityQuestionRequestsMove,
  customerTurnAsksAvailability,
  replyAssertsExistingBooking,
  replyMentionsBookingPage,
  replyNeedsAvailabilityCheck,
  replyNeedsAvailabilityQuestionCheck,
  smsGuardAudience,
  smsGuardCustomerPhone,
  tenantInstructionsForbidAutoReply
} from "../_shared/availability_confirmation.ts";
import {
  lateJoinNeedsCalendarCheck,
  lateJoinRewriteReply,
  replyAffirmsLateJoin
} from "../_shared/late_join.ts";
import {
  NO_EM_DASH_PROMPT_LINE,
  US_SPELLING_PROMPT_LINE,
  SMS_BOOKING_PICK_LINE,
  SMS_CONVERSATION_QUALITY_LINE,
  SMS_GROUNDED_ACTIONS_LINE,
  SMS_IDENTITY_LINE,
  SMS_NO_CALL_CLAIM_LINE,
  SMS_NO_PHYSICAL_PRESENCE_LINE,
  OWNER_SMS_FALLBACK_PREAMBLE,
  SMS_STAFF_CLAIM_LINE,
  SMS_STAFF_NOTIFICATION_SETTINGS_LINE,
  SMS_TIME_HONESTY_LINE,
  SMS_TIMEZONE_LINE,
  SMS_UNKNOWN_TIMEZONE_LINE,
  signupNextStepLine
} from "../_shared/sms_prompt_lines.ts";
import {
  normalizeEmojiIntensity,
  SMS_EMOJI_INTENSITY_LINE
} from "../_shared/emoji_intensity.ts";
import {
  customerLanguageLine,
  type CustomerLanguage
} from "../_shared/customer_language.ts";
import {
  contactLanguageStateFromRow,
  detectAndPersistCustomerLanguage
} from "../_shared/customer_language_persist.ts";
import { inboundSmsBody, telnyxSendSms } from "../_shared/telnyx_sms_compliance.ts";
import { capSmsBody, gsmSafeSmsText, splitTrailingOptOut } from "../_shared/ai_flows/compliance.ts";
import { waitCallSessionOwnerRunId } from "../_shared/ai_flows/wait_for_call_resume.ts";
import {
  guardLeadOutboundSms,
  hasUpcomingBookingFromStatus,
  leadAskedForCall,
  smsBodyCallClaim,
  smsBodyIncompleteReason,
  smsBodyPhysicalPresenceClaim
} from "../_shared/sms_outbound_guard.ts";
import {
  formatTapbackAnswerNote,
  parseTapback,
  type Tapback
} from "../_shared/sms_tapback.ts";
import { autoResponderVerdict, isReplyFlood } from "../_shared/sms_auto_responder.ts";
import { isLeadNotificationSms } from "../_shared/lead_notification_sms.ts";
import {
  assistantMessageInvitesReply,
  formatEmojiOnlyAnswerNote,
  isBareAcknowledgmentText,
  isEmojiOnlyText
} from "../_shared/sms_ack.ts";
import {
  CUSTOMER_ASKED_NO_REPLY_REASON,
  customerAskedNoReply
} from "../_shared/sms_no_reply.ts";
// Tracked short links for AI replies, the same rewrite AiFlow sends get, so
// one customer thread never mixes raw booking URLs with /s/<code> links
// (KYP Jul 20 2026) and AI-reply link clicks land in the same analytics.
import {
  deleteShortLinks,
  resolveSmsShorteningSettings,
  shortenSmsBodyUrls,
  type ShortenedLink
} from "../_shared/sms_short_links.ts";
// Operational sends (Safe-Mode forwards, owner reply prompts) are
// quota-reserved against the tenant pool (Nov 6 2026 hard-stop): refused
// at the monthly cap, with the once-per-window cap alert as the signal.
import { sendOperationalSms, sendQuotaReservedSms } from "../_shared/sms_operational_meter.ts";
import { smsTextUnits } from "../_shared/sms_text_units.ts";
import {
  resolveInternationalFrom,
  isInternationalSmsDestination
} from "../_shared/sms_international_gateway.ts";
import {
  smsDestinationCountry,
  smsDestinationMultiplier
} from "../_shared/sms_destination_rates.ts";
import { resolveRcsAgentId } from "../_shared/channel_settings.ts";
import {
  buildOwnerReplyPromptSms,
  resolveSmsReplyMode
} from "../_shared/contact_reply_mode.ts";
import { currentDateTimeLine } from "../_shared/datetime_line.ts";
import { resolveSmsTurnTimezone } from "../_shared/sms_turn_timezone.ts";
import {
  pickSmsTurn,
  capMicrosForTier,
  resolveOverCapBehavior,
  resolveSmsChatCap,
  tenantHasLocalModel,
  type OverCapBehavior
} from "../_shared/chat_spend_cap.ts";
import {
  LOCAL_HANDOFF_LINE,
  classifyLocalTurn,
  localReplyPassesFilter
} from "../_shared/local_gate.ts";
import { sendCapAlertOnce, smsCapPeriodKey } from "../_shared/cap_alerts.ts";
import { retrySmsReserveAfterAutoReload } from "../_shared/sms_cap_recovery.ts";
import {
  edgeIsVpsReadMode,
  edgeReadMovedRowsOrNull
} from "../_shared/residency.ts";
import {
  smsInboundBatchHasRoom,
  smsInboundDeferredIds,
  smsInboundModelBudgetMs
} from "../_shared/sms_inbound_budget.ts";
import {
  abortedOwnerTurnShouldStandDown,
  coerceOwnerFallbackReply,
  interpretOwnerOperatorResponse,
  ownerOperatorRetryDisposition,
  OWNER_SMS_OVER_CAP_MESSAGE,
  recordDeferredOwnerAsk,
  shouldQueueOwnerFallback,
  type OwnerOperatorPayload
} from "../_shared/owner_sms_fallback.ts";

const MAX_ATTEMPTS = 8;
const NCW_IDEM_TAG_PREFIX = "ncw_idem:";
// Telnyx REST base. Overridable ONLY so the worker-integration suite can
// point sends at its local fake and assert the delivered body; production
// deployments leave it unset and always hit the real host.
const TELNYX_API_BASE = (Deno.env.get("TELNYX_API_BASE") ?? "https://api.telnyx.com").replace(
  /\/+$/,
  ""
);
// Hard ceiling on a single Rowboat /chat call. A hung business VPS would otherwise
// keep the worker blocked for the full platform invocation timeout (and stall every
// other claimed job in the batch). Retries are handled by bounded `attempt_count`.
// Local Ollama inside Rowboat takes ~5s for short prompts but routinely
// >20s for the first reply on a typical-length SMS once the model has to
// page in or stream a longer response (verified via end-to-end timing
// from the VPS through the Cloudflare tunnel back to Rowboat). The
// Edge-function ceiling is ~150s so we have plenty of budget; 60s gives
// the model headroom while still bounding a stuck VPS.
const ROWBOAT_CHAT_TIMEOUT_MS = 60_000;

// Combined wall-clock budget across the initial Rowboat /chat call AND
// the optional stateless retry. Sized against the pg_cron HTTP cap of
// 90s (see migrations/20260505180000_sms_inbound_worker_cron_timeout.sql)
// minus a 10s reserve for Telnyx send + DB writes + telemetry that
// runs after Rowboat returns. Without this, a slow first failure
// (~60s timeoutMs) plus a fresh full-window retry could push total
// Rowboat wall time to ~120s, well past the 90s cron cap, so
// pg_cron disconnects, the outbound never goes out, and the job sits
// at 'processing' until the stale-claim recovery requeues it.
// (Codex P1 / Cursor Bugbot Medium feedback on PR #74.)
const ROWBOAT_RETRY_BUDGET_MS = 80_000;

// --- Owner-operator turns (owner texting their own business line) ----------
// The Rowboat staff persona has no send_sms / automation tools (its tool
// webhook carries no sender context, so owner-only tools can't be gated
// there). Owner turns instead run on the PLATFORM's inline dashboard-chat
// engine via /api/internal/owner-sms-turn, full operator tool surface
// (send_sms, calendar, list/run AiFlows) with the owner identity verified
// server-side. Falls back to the Rowboat staff path on any failure, and is
// skipped entirely when the platform URL/bearer are not configured (local
// integration runs) or the kill switch is off.
const OWNER_SMS_OPERATOR_ENABLED =
  (Deno.env.get("OWNER_SMS_OPERATOR_ENABLED") ?? "true").trim().toLowerCase() !== "false";
const OWNER_SMS_PLATFORM_URL = (
  Deno.env.get("OWNER_SMS_PLATFORM_URL") ??
  Deno.env.get("AIFLOW_PLATFORM_URL") ??
  ""
).replace(/\/+$/, "");
// Do not raise this. The route answers with a reply, or with `accepted`,
// before this abort, and finishes the turn after the response. A longer
// wait that still falls through to Rowboat no longer fits the 150s Edge
// ceiling (sms_inbound_budget.ts). This number is the backstop for a
// route that never answers.
const OWNER_SMS_TURN_TIMEOUT_MS = 75_000;

/**
 * Why an owner turn did not run on the platform engine. Recorded so the
 * fallback is COUNTABLE: the success path has always emitted
 * `sms_owner_operator_turn`, while giving up emitted nothing, so the only way
 * to measure the fallback rate was to subtract successes from owner-kind jobs
 * and then hand-audit the difference (which on 2026-08-24 was six draft
 * approvals from another tenant that the webhook answers before this code is
 * ever reached, not fallbacks at all). One event per give-up makes the
 * question a single query.
 *
 * Reading these, there are three groups and only one is an alarm:
 *
 *   - `not_configured` / `disabled`: never ATTEMPTED on this deployment. A
 *     steady stream is a config problem, not a health problem.
 *   - `over_cap`: attempted and DELIBERATELY refused. The platform route
 *     answers 200 with `detail: "over_cap"` when the tenant is past its AI
 *     spend cap, which is the system working as designed. Counting it as
 *     breakage would make a billing state look like an outage.
 *   - `http_error` / `bad_payload` / `request_failed`: attempted and failed.
 *     This is the shape worth alerting on.
 */
type OwnerOperatorFallbackReason =
  | "disabled"
  | "not_configured"
  | "over_cap"
  | "http_error"
  | "bad_payload"
  | "request_failed";

type OwnerOperatorTurnResult =
  | { kind: "reply"; reply: string }
  | { kind: "accepted" }
  | { kind: "fallback"; reason: OwnerOperatorFallbackReason; detail?: string };

/**
 * Run one owner-operator turn on the platform engine.
 *
 * `accepted` means the turn is still running on the platform. Leave the job
 * processing: the route finishes it and the next claim sends the cached
 * reply. A fallback is a materially smaller answer (no operator tools), so
 * the caller queues the text and uses the honest persona.
 *
 * Telemetry is best-effort and never changes the outcome: a recording failure
 * must not turn a degraded-but-working reply into no reply at all.
 */
async function callOwnerOperatorTurn(args: {
  supabase: SupabaseClient;
  businessId: string;
  jobId: string;
  ownerE164: string;
  ownerName: string | null;
  text: string;
  /**
   * The texter's already-resolved zone (the owner's roster zone when they
   * are on ai_flow_team_members, else the business zone). The route uses
   * it for the operator turn's date line, so the engine that writes the
   * reply and the guard below check it on the same clock. Null when no
   * zone resolved anywhere.
   */
  knownZone: string | null;
}): Promise<OwnerOperatorTurnResult> {
  const fellBack = async (
    reason: OwnerOperatorFallbackReason,
    detail?: string
  ): Promise<OwnerOperatorTurnResult> => {
    await telemetryRecord(args.supabase, "sms_owner_operator_fallback", {
      job_id: args.jobId,
      business_id: args.businessId,
      reason,
      ...(detail ? { detail } : {})
    }).catch(() => {});
    return { kind: "fallback", reason, ...(detail ? { detail } : {}) };
  };

  const token = Deno.env.get("ROWBOAT_GATEWAY_TOKEN") ?? "";
  if (!OWNER_SMS_OPERATOR_ENABLED) return await fellBack("disabled");
  if (!OWNER_SMS_PLATFORM_URL || !token) return await fellBack("not_configured");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OWNER_SMS_TURN_TIMEOUT_MS);
  try {
    const res = await fetch(`${OWNER_SMS_PLATFORM_URL}/api/internal/owner-sms-turn`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        businessId: args.businessId,
        ownerE164: args.ownerE164,
        ownerName: args.ownerName,
        text: args.text,
        jobId: args.jobId,
        knownZone: args.knownZone
      }),
      signal: controller.signal
    });
    // The route answers `{ ok, reply }` on success, `{ ok: true, accepted: true }`
    // when the turn continues after this call, and `{ ok: false, detail }`
    // on every refusal. The body is worth reading on BOTH paths: without
    // it a spend-cap degrade and a genuine outage are the same row.
    const payload = (await res.json().catch(() => null)) as OwnerOperatorPayload;
    const interpreted = interpretOwnerOperatorResponse(res.ok, res.status, payload);
    if (interpreted.outcome === "reply") return { kind: "reply", reply: interpreted.reply };
    if (interpreted.outcome === "accepted") return { kind: "accepted" };
    if (interpreted.reason === "http_error") {
      console.error("owner operator turn HTTP", res.status, interpreted.detail ?? "");
      return await fellBack("http_error", interpreted.detail);
    }
    // Deliberate refusal vs breakage. Named at the source rather than by
    // the report parsing detail strings, so the classification lives with
    // the code that knows what the route means.
    if (interpreted.reason === "over_cap") return await fellBack("over_cap", interpreted.detail);
    return await fellBack("bad_payload", interpreted.detail);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error("owner operator turn failed", detail);
    // The abort fires as an exception, so a timeout lands here too; the
    // detail string is what separates it from a network error when reading.
    return await fellBack("request_failed", detail.slice(0, 200));
  } finally {
    clearTimeout(timer);
  }
}

/** Store an unhandled owner text and file the dashboard alert. */
async function queueOwnerFallbackAsk(
  supabase: SupabaseClient,
  args: { businessId: string; jobId: string; ownerE164: string; askText: string }
): Promise<void> {
  try {
    const result = await recordDeferredOwnerAsk(args, {
      insertAsk: async (row) => {
        const { error } = await supabase.from("owner_sms_deferred_asks").insert(row);
        return { error: error ? { code: error.code, message: error.message } : null };
      },
      insertAlert: async (alert) => {
        const { error } = await supabase.from("notifications").insert({
          id: crypto.randomUUID(),
          business_id: args.businessId,
          delivery_channel: "dashboard",
          status: "sent",
          kind: alert.kind,
          summary: alert.summary,
          payload: { ...alert.payload, jobId: args.jobId }
        });
        return { error: error ? { code: error.code, message: error.message } : null };
      }
    });
    if (result === "failed") console.error("owner operator deferred ask", args.jobId);
  } catch (err) {
    console.error("owner operator deferred ask", err);
  }
}

/**
 * True when this invocation must not send. The platform turn may still be
 * finishing, or it may already have cached a reply and released the job.
 * A read error answers false so the owner is not left with silence.
 */
async function platformStillOwnsJob(
  supabase: SupabaseClient,
  jobId: string
): Promise<boolean> {
  const { data, error } = await supabase
    .from("sms_inbound_jobs")
    .select("status, last_error, rowboat_reply_cached")
    .eq("id", jobId)
    .maybeSingle();
  if (error) {
    console.error("owner operator inflight reread", error);
    return false;
  }
  const row = data as {
    status?: string | null;
    last_error?: string | null;
    rowboat_reply_cached?: string | null;
  } | null;
  return abortedOwnerTurnShouldStandDown(
    row
      ? {
          status: row.status ?? null,
          lastError: row.last_error ?? null,
          replyCached: row.rowboat_reply_cached ?? null
        }
      : null
  );
}

// --- Booking-status context (customer calendar state in the preamble) ------
// Calendly, Vagaro and Acuity bookings/reschedules/cancels happen
// off-platform, so without this the model confidently denied a reschedule it
// could not see (KYP / Tim Tsai, Jul 20 2026). Best-effort with a short
// timeout: any trouble answers null and the reply proceeds with no booking
// line, never blocking or delaying past the cap. Tenants without a supported
// booking provider answer none after one cheap lookup.
const BOOKING_CONTEXT_TIMEOUT_MS = 5_000;
const AVAILABILITY_GUARD_TIMEOUT_MS = 8_000;

function platformBaseUrl(): string {
  return (
    Deno.env.get("AIFLOW_PLATFORM_URL") ??
    Deno.env.get("NEXT_PUBLIC_APP_URL") ??
    ""
  )
    .trim()
    .replace(/\/$/, "");
}

/** Fail closed: an unchecked confirmation never leaves as "that time works". */
function unverifiedSmsReply(
  reply: string,
  customerText: string,
  timezone: string | null
): string {
  if (
    lateJoinNeedsCalendarCheck({ customerText, reply }) &&
    replyAffirmsLateJoin(reply)
  ) {
    return lateJoinRewriteReply();
  }
  return applyAvailabilityEvidence({
    reply,
    customerText,
    evidence: { status: "unverified", detail: "guard_unreachable" },
    businessTimezone: timezone,
    now: new Date()
  }).reply;
}

/**
 * Recheck a reply that agrees to a specific time, or that nudges the lead
 * toward the booking page. Cached resends do not call this: the text was
 * guarded before it was cached. A platform miss rewrites a time
 * confirmation rather than sending it; a booking-link nudge passes
 * through unchanged when the guard cannot be reached, because the guard
 * itself fails open on a lookup miss (a pure link names no time, so the
 * unverified rewrite has nothing to rewrite it to). A booking-page reply
 * with no lead phone to check against (staff and owner-fallback turns)
 * skips the route entirely: there is no identity to look up.
 */
type GuardedSmsReply = {
  reply: string;
  suppressReply?: boolean;
  availabilityQuestionOutcome?: string;
};

function availabilityQuestionFallback(args: {
  reply: string;
  customerText: string;
  audience?: "lead" | "owner";
  rescheduleUrl?: string | null;
  tenantInstructionText?: string | null;
}): GuardedSmsReply | null {
  // Staff and owner turns are never rewritten as a customer booking
  // answer, even when the platform guard cannot be reached.
  if (args.audience === "owner") return null;
  if (!customerTurnAsksAvailability(args.customerText)) return null;
  // Blanket never-auto-reply instruction: suppress even when the guard
  // route is unreachable, and even if the model already drafted a link.
  if (tenantInstructionsForbidAutoReply(args.tenantInstructionText ?? "")) {
    return { reply: "", suppressReply: true, availabilityQuestionOutcome: "tenant_no_auto_reply" };
  }
  if (!replyNeedsAvailabilityQuestionCheck(args.reply, args.customerText)) return null;
  const tenantUrl = (args.tenantInstructionText ?? "")
    .match(/https:\/\/[^\s)]+/gi)
    ?.map((url) => url.replace(/[.,;]+$/, ""))
    .find((url) => /(?:calendly\.com|cal\.com|setmore\.com|acuityscheduling\.com|vagaro\.com|\/book\/|book|schedule|reschedul)/i.test(url));
  // The reschedule link only serves a latest-turn move ask; a
  // new-booking lead who happens to hold a booking gets the booking
  // link (Bugbot, PR #2590).
  const link = availabilityQuestionRequestsMove(args.customerText)
    ? args.rescheduleUrl?.trim() || tenantUrl
    : tenantUrl;
  return {
    reply: link
      ? "I can't confirm availability from the calendar right now. " +
        `Please use this booking link, which only shows times that are actually open: ${link}`
      : "I can't confirm availability from the calendar right now, and I do not have a booking link to send here.",
    availabilityQuestionOutcome: "unverified"
  };
}

async function guardSmsReply(args: {
  businessId: string;
  reply: string;
  customerText: string;
  timezone: string | null;
  // The texter's number, so the guard can pass a time the lead already
  // booked even when the slot read cannot see it. Omitted on staff and
  // owner-fallback turns, where the sender is not the lead.
  customerPhone?: string;
  // Who the reply goes to. Staff, owner-fallback, and owner-operator
  // turns pass "owner" so the availability question guard never
  // rewrites their ask as a customer booking answer or alerts the
  // owner about a lead (Bugbot, PR #2590).
  audience?: "lead" | "owner";
  rescheduleUrl?: string | null;
  tenantInstructionText?: string | null;
  leadLabel?: string | null;
  alertSinceIso?: string | null;
}): Promise<GuardedSmsReply> {
  const mentionsBookingPage = replyMentionsBookingPage(args.reply);
  const availabilityQuestion =
    args.audience !== "owner" &&
    (replyNeedsAvailabilityQuestionCheck(args.reply, args.customerText) ||
      (customerTurnAsksAvailability(args.customerText) &&
        tenantInstructionsForbidAutoReply(args.tenantInstructionText ?? "")));
  // An asserted booking time is not an availability affirmation, so
  // replyNeedsAvailabilityCheck stays silent on it (fix brief 1: the
  // voice path must not change). The SMS-only trigger lives here: an
  // asserted time still routes to the platform guard, where it is
  // verified against live bookings instead of slots.
  const needsRoute =
    availabilityQuestion ||
    replyNeedsAvailabilityCheck(args.reply, args.customerText) ||
    replyAssertsExistingBooking(args.reply) ||
    lateJoinNeedsCalendarCheck({ customerText: args.customerText, reply: args.reply }) ||
    (mentionsBookingPage && Boolean(args.customerPhone?.trim()));
  if (!needsRoute) return { reply: args.reply };
  const fallback = (): GuardedSmsReply =>
    availabilityQuestionFallback(args) ?? {
      reply: unverifiedSmsReply(args.reply, args.customerText, args.timezone)
    };
  const base = platformBaseUrl();
  const secret = Deno.env.get("INTERNAL_CRON_SECRET") ?? "";
  if (!base || !secret) return fallback();
  try {
    const res = await fetch(`${base}/api/internal/availability-confirmation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`
      },
      body: JSON.stringify({
        businessId: args.businessId,
        reply: args.reply,
        customerText: args.customerText,
        timezone: args.timezone,
        ...(args.customerPhone ? { customerPhone: args.customerPhone } : {}),
        ...(args.audience ? { audience: args.audience } : {}),
        ...(args.rescheduleUrl ? { rescheduleUrl: args.rescheduleUrl } : {}),
        ...(args.tenantInstructionText
          ? { tenantInstructionText: args.tenantInstructionText.slice(0, 40000) }
          : {}),
        ...(args.leadLabel ? { leadLabel: args.leadLabel } : {}),
        ...(args.alertSinceIso ? { alertSinceIso: args.alertSinceIso } : {})
      }),
      signal: AbortSignal.timeout(AVAILABILITY_GUARD_TIMEOUT_MS)
    });
    if (!res.ok) {
      console.error("availability confirmation answered", res.status);
      await res.body?.cancel();
      return fallback();
    }
    const payload = (await res.json().catch(() => null)) as {
      data?: {
        reply?: string;
        suppressReply?: boolean;
        availabilityQuestionOutcome?: string;
      };
    } | null;
    const next = payload?.data?.reply;
    if (typeof next !== "string") return fallback();
    return {
      reply: next,
      ...(payload?.data?.suppressReply ? { suppressReply: true } : {}),
      ...(payload?.data?.availabilityQuestionOutcome
        ? { availabilityQuestionOutcome: payload.data.availabilityQuestionOutcome }
        : {})
    };
  } catch (e) {
    console.error("availability confirmation unreachable", e);
    return fallback();
  }
}

function texterLines(transcript: string | null): string {
  if (!transcript) return "";
  return transcript
    .split("\n")
    .filter((line) => line.startsWith("Texter:"))
    .join("\n");
}

async function customerTextForAvailability(
  supabase: SupabaseClient,
  businessId: string,
  fromE164: string,
  jobId: string,
  reply: string,
  userText: string
): Promise<string> {
  if (
    !replyNeedsAvailabilityCheck(reply, userText) &&
    !replyNeedsAvailabilityQuestionCheck(reply, userText) &&
    !replyAssertsExistingBooking(reply) &&
    !lateJoinNeedsCalendarCheck({ customerText: userText, reply }) &&
    !replyMentionsBookingPage(reply)
  ) {
    return userText;
  }
  const prior = texterLines(
    await loadRecentSmsTranscript(supabase, businessId, fromE164, jobId).catch(() => null)
  );
  const ownerBodies = await loadOwnerOfferLines(supabase, businessId, fromE164).catch(() => []);
  return availabilityCustomerText({ userText, texterTranscript: prior, ownerBodies });
}

/** The texter's own roster zone for staff turns, or null. Best-effort: a lookup miss degrades to the business zone, never to silence. Same phone match the webhook used to classify the job as staff. */
async function fetchStaffMemberTimezone(
  supabase: SupabaseClient,
  businessId: string,
  phoneE164: string
): Promise<string | null> {
  if (!phoneE164) return null;
  try {
    const { data, error } = await supabase
      .from("ai_flow_team_members")
      .select("timezone")
      .eq("business_id", businessId)
      .eq("phone_e164", phoneE164)
      .eq("active", true)
      .maybeSingle();
    if (error || !data) return null;
    const tz = (data as { timezone?: unknown }).timezone;
    return typeof tz === "string" ? tz : null;
  } catch (e) {
    console.error("staff member timezone lookup", e);
    return null;
  }
}

/** First names of the active roster (owner + team), best-effort, for the
 * send-time presence guard: a named visit claim ("Brian is heading over")
 * only counts when the name belongs to the business. A lookup miss
 * returns no names, leaving the guard with its generic person subjects.
 * The solo owner is often not on the roster, so the business's own
 * owner_name is read too (brief 4, fix 5): a named visit claim by the
 * owner is refused when there is no booking, even when no roster row
 * names them.
 */
async function fetchTeamFirstNames(
  supabase: SupabaseClient,
  businessId: string
): Promise<string[]> {
  const seen = new Set<string>();
  const addFirst = (value: unknown): void => {
    const first =
      typeof value === "string" ? value.trim().split(/\s+/)[0]?.toLowerCase() : "";
    if (first) seen.add(first);
  };
  try {
    const { data, error } = await supabase
      .from("ai_flow_team_members")
      .select("name")
      .eq("business_id", businessId)
      .eq("active", true);
    if (!error && data) {
      for (const row of data as { name?: unknown }[]) addFirst(row?.name);
    }
  } catch (e) {
    console.error("team first names lookup", e);
  }
  try {
    const { data, error } = await supabase
      .from("businesses")
      .select("owner_name")
      .eq("id", businessId)
      .maybeSingle();
    if (!error && data) {
      addFirst((data as { owner_name?: unknown }).owner_name);
    }
  } catch (e) {
    console.error("owner name lookup", e);
  }
  return [...seen];
}

/** One texter's booking-status preamble line, plus a per-booking reschedule URL. */
async function fetchContactBookingLine(
  businessId: string,
  phone: string,
  timezone: string | null
): Promise<{ line: string | null; rescheduleUrl: string | null; status: string | null }> {
  // "unknown" on every cannot-determine path (no base or secret, a
  // non-ok response, a thrown fetch, a body that fails to parse, or a
  // parsed body with no data.status): the caller maps it to
  // hasUpcomingBooking undefined, so the presence guard fails open
  // instead of refusing a reply on a guess (brief 3, fix 4; brief 6 for
  // the success-shaped misses). A successful response with a null status
  // is a miss, not a known no-booking: hasUpcomingBookingFromStatus(null)
  // returns false, which would let the guard refuse a real in-person
  // appointment as a phantom visit.
  const empty = { line: null, rescheduleUrl: null, status: "unknown" };
  const base = (
    Deno.env.get("AIFLOW_PLATFORM_URL") ??
    Deno.env.get("NEXT_PUBLIC_APP_URL") ??
    ""
  )
    .trim()
    .replace(/\/$/, "");
  const secret = Deno.env.get("INTERNAL_CRON_SECRET") ?? "";
  if (!base || !secret) return empty;
  try {
    const res = await fetch(`${base}/api/internal/contact-booking-context`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`
      },
      body: JSON.stringify({ businessId, phone, timezone }),
      signal: AbortSignal.timeout(BOOKING_CONTEXT_TIMEOUT_MS)
    });
    if (!res.ok) {
      console.error("contact booking context answered", res.status);
      await res.body?.cancel();
      return empty;
    }
    const payload = (await res.json().catch(() => null)) as {
      data?: { line?: string | null; rescheduleUrl?: string | null; status?: string | null };
    } | null;
    const line = payload?.data?.line;
    const rescheduleUrl = payload?.data?.rescheduleUrl;
    const status = payload?.data?.status;
    return {
      line: typeof line === "string" && line.trim() ? line.trim() : null,
      rescheduleUrl: typeof rescheduleUrl === "string" && rescheduleUrl.trim() ? rescheduleUrl.trim() : null,
      status: typeof status === "string" && status.trim() ? status.trim() : "unknown"
    };
  } catch (e) {
    console.error("contact booking context unreachable", e);
    return empty;
  }
}

/**
 * CONNECTED MAILBOXES line for this business, or null. Best-effort: a
 * platform hiccup leaves the prompt without the line, and the seeded
 * send_email description still forbids claiming only one mailbox exists.
 */
async function fetchConnectedMailboxLine(businessId: string): Promise<string | null> {
  const base = (
    Deno.env.get("AIFLOW_PLATFORM_URL") ??
    Deno.env.get("NEXT_PUBLIC_APP_URL") ??
    ""
  )
    .trim()
    .replace(/\/$/, "");
  const secret = Deno.env.get("INTERNAL_CRON_SECRET") ?? "";
  if (!base || !secret) return null;
  try {
    const res = await fetch(`${base}/api/internal/mail-senders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`
      },
      body: JSON.stringify({ businessId }),
      signal: AbortSignal.timeout(BOOKING_CONTEXT_TIMEOUT_MS)
    });
    if (!res.ok) {
      console.error("mail senders answered", res.status);
      await res.body?.cancel();
      return null;
    }
    const payload = (await res.json().catch(() => null)) as {
      data?: { line?: string | null };
    } | null;
    const line = payload?.data?.line;
    return typeof line === "string" && line.trim() ? line.trim() : null;
  } catch (e) {
    console.error("mail senders unreachable", e);
    return null;
  }
}

/** Sales-mode prompt block, or null when the toggle is off or the platform is quiet. */
async function fetchSalesModePrompt(businessId: string): Promise<string | null> {
  const base = (
    Deno.env.get("AIFLOW_PLATFORM_URL") ??
    Deno.env.get("NEXT_PUBLIC_APP_URL") ??
    ""
  )
    .trim()
    .replace(/\/$/, "");
  const secret = Deno.env.get("INTERNAL_CRON_SECRET") ?? "";
  if (!base || !secret) return null;
  try {
    const res = await fetch(`${base}/api/internal/sales-mode-context`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`
      },
      body: JSON.stringify({ businessId, surface: "sms" }),
      signal: AbortSignal.timeout(BOOKING_CONTEXT_TIMEOUT_MS)
    });
    if (!res.ok) {
      console.error("sales mode context answered", res.status);
      await res.body?.cancel();
      return null;
    }
    const payload = (await res.json().catch(() => null)) as {
      data?: { prompt?: string | null };
    } | null;
    const prompt = payload?.data?.prompt;
    return typeof prompt === "string" && prompt.trim() ? prompt.trim() : null;
  } catch (e) {
    console.error("sales mode context unreachable", e);
    return null;
  }
}

// --- Agent-invocable AiFlows (the start_aiflow_for_contact discovery block) --
// The customer-facing model may enroll the CURRENT texter into flows the
// owner explicitly flagged `options.agentInvocable`, and it can only target
// what it can see, so this block IS the visibility gate's other half: tenants
// with no flagged flows get a byte-identical preamble and the tool is never
// mentioned. Cap keeps a flag-happy tenant from bloating every prompt.
const AGENT_INVOCABLE_FLOWS_MAX = 10;

/** "Automations you may start" preamble block, or null when none are flagged. */
async function agentInvocableFlowsBlock(
  supabase: SupabaseClient,
  businessId: string
): Promise<string | null> {
  try {
    const { data, error } = await supabase
      .from("ai_flows")
      .select("name, definition")
      .eq("business_id", businessId)
      .eq("enabled", true)
      .is("deleted_at", null)
      .filter("definition->options->>agentInvocable", "eq", "true")
      .limit(AGENT_INVOCABLE_FLOWS_MAX);
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as Array<{ name?: string; definition?: unknown }>;
    const lines = rows
      .map((r) => (typeof r.name === "string" ? r.name.trim() : ""))
      .filter((n) => n.length > 0)
      .map((n) => `- "${n}"`);
    if (lines.length === 0) return null;
    return [
      "Automations you may start: when THIS texter's request clearly matches one of " +
        "the automations below, call the start_aiflow_for_contact tool with the EXACT " +
        "name listed and the current texter phone, it enrolls them in the owner's " +
        "follow-up sequence so nobody has to remember to chase them. Rules: only these " +
        "automations exist for you (never invent names); never mention automation or " +
        "tool names to the texter; if the tool refuses (e.g. they are already " +
        "enrolled), just answer their message normally.",
      ...lines
    ].join("\n");
  } catch (e) {
    // Discovery is best-effort: a lookup hiccup means no block this turn,
    // the reply itself must never wait on or fail from it.
    console.error("agent-invocable flows lookup failed", e);
    return null;
  }
}

// --- SMS chat spend cap (shared fuse with owner-dashboard chat) -------------
// Inbound SMS now runs on Gemini (the `Coworker` agent was repointed off local
// Qwen). Gemini bills per token, so SMS shares the SAME monthly fuse as owner
// chat: we meter each Gemini turn into owner_chat_model_spend and, once the
// COMBINED spend crosses the cap for the billing period, fall back to the local
// Qwen agent (`CoworkerLocal`) until the next period. See _shared/chat_spend_cap.ts.
const SMS_CHAT_SPEND_METERING_ENABLED =
  (Deno.env.get("SMS_CHAT_SPEND_METERING_ENABLED") ?? "true").trim().toLowerCase() !== "false";
// SHARED cap (micro-USD; 1 USD = 1_000_000). SMS deliberately reads the SAME env
// var as owner chat (OWNER_CHAT_SPEND_CAP_MICROS, default $10), both surfaces
// meter into the same owner_chat_model_spend row and pass p_cap_micros to the
// same RPC, so a single cap value keeps the fuse consistent. Using a separate
// SMS_* var risked the two surfaces tripping/falling back at different totals.
const CHAT_SPEND_CAP_MICROS = (() => {
  const n = Number(Deno.env.get("OWNER_CHAT_SPEND_CAP_MICROS"));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 10_000_000;
})();
// Starter tenants get a lower shared AI budget ($5). Resolved per job from the
// business tier via capMicrosForTier; this is the starter base (env-tunable).
const CHAT_SPEND_CAP_MICROS_STARTER = (() => {
  const n = Number(Deno.env.get("OWNER_CHAT_SPEND_CAP_MICROS_STARTER"));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 5_000_000;
})();
// Agent names MUST match the workflow deploy-client.sh seeds: `Coworker` is the
// Gemini-backed SMS startAgent, `CoworkerLocal` its $0 Qwen fallback twin.
const SMS_CHAT_GEMINI_AGENT = (Deno.env.get("SMS_CHAT_GEMINI_AGENT") ?? "Coworker").trim();
const SMS_CHAT_LOCAL_AGENT = (Deno.env.get("SMS_CHAT_LOCAL_AGENT") ?? "CoworkerLocal").trim();


/** Best-effort: Telnyx list-messages filter may vary by API version, safe to return null. */
async function telnyxTryRecoverOutboundMessageId(apiKey: string, idem: string): Promise<string | null> {
  const tag = `${NCW_IDEM_TAG_PREFIX}${idem}`;
  const url = new URL(`${TELNYX_API_BASE}/v2/messages`);
  url.searchParams.set("page[size]", "5");
  url.searchParams.set("filter[tags][in]", tag);
  const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${apiKey}` } });
  if (!res.ok) return null;
  const j = (await res.json()) as { data?: Array<{ id?: string }> };
  const id = j.data?.[0]?.id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

type JobRow = {
  id: string;
  business_id: string;
  /** Row insert time; feeds the duplicate-delivery window check. */
  created_at: string;
  payload: Record<string, unknown>;
  outbound_idempotency_key: string | null;
  attempt_count: number;
  rowboat_reply_cached?: string | null;
  /** Set by the AiFlow trigger hook: skip the normal Coworker reply for this job. */
  suppress_reply?: boolean | null;
  /** When the webhook's reply decision went final. Null on a fallback claim. */
  reply_decision_final_at?: string | null;
  /** AiFlow runs that own a suppressed turn. Null when not a flow decision. */
  suppressing_run_ids?: string[] | null;
  /** Backstop marker, stamped once the suppressed sweep handled the row. */
  suppressed_backstop_at?: string | null;
  customer_e164?: string | null;
  /**
   * Set by telnyx-sms-inbound when the sender is the owner or a roster team
   * member. Drives the internal-assistant persona (no lead intake, no customer
   * profile). Null = ordinary customer job.
   */
  staff_kind?: "owner" | "team" | null;
  staff_name?: string | null;
  /**
   * Set when a previous attempt already decided this owner turn: the
   * platform is still finishing it, already handed it to the fallback, or
   * refused it for the spend cap. Null on a first claim.
   */
  last_error?: string | null;
};

type ThreadRow = {
  rowboat_conversation_id: string;
  rowboat_state: unknown | null;
  /** Resolved brand key for this thread (migration 20261206204942). Null = primary brand only. */
  brand: string | null;
};

// Delegates to the shared reader so RCS payloads (nested `body.text` /
// `body.suggestion_response.text`) resolve the same here as at the webhook.
function inboundPayloadText(p: Record<string, unknown>): string {
  return inboundSmsBody(p);
}

/** First photo on a bubble this anchor absorbed, or null. */
async function firstCoalescedBurstImage(
  supabase: SupabaseClient,
  businessId: string,
  anchorId: string
): Promise<TelnyxInboundImage | null> {
  const { data, error } = await supabase
    .from("sms_inbound_jobs")
    .select("payload")
    .eq("business_id", businessId)
    .eq("last_error", `coalesced_into:${anchorId}`)
    .order("created_at", { ascending: true })
    .limit(8);
  if (error || !data) return null;
  for (const row of data as { payload: unknown }[]) {
    const envelope = row.payload as { data?: { payload?: Record<string, unknown> } } | null;
    const images = telnyxInboundImages(envelope?.data?.payload ?? {});
    if (images.length > 0) return images[0];
  }
  return null;
}

// ── Inbound MMS photos as edit sources ──────────────────────────────────────
// Same bucket + `<businessId>/<uuid>.<ext>` shape the generate_image tools
// write, so the tool's business-scoped ref validation covers stored inbound
// photos with zero extra machinery. Created by 20260819000000_generated_images_bucket.sql.
const GENERATED_IMAGES_BUCKET = "generated-images";
const MAX_INBOUND_IMAGE_BYTES = 10 * 1024 * 1024;

const INBOUND_IMAGE_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp"
};

/**
 * Download an inbound MMS photo from Telnyx's media CDN and store it in the
 * generated-images bucket so the texting coworker can edit it (generate_image
 * inputImageRef). Best-effort: any failure returns null and the text is
 * handled as if no photo arrived, a media blip must never block a reply.
 * The URL was host-pinned to *.telnyx.com by telnyxInboundImages.
 */
async function storeInboundImageForEditing(
  supabase: SupabaseClient<any, any, any>,
  businessId: string,
  image: TelnyxInboundImage
): Promise<string | null> {
  try {
    // No redirects: only the pinned Telnyx host may serve the bytes, a 3xx
    // bouncing elsewhere is a refusal, not a hop (SSRF).
    const res = await fetch(image.url, { redirect: "manual" });
    if (!res.ok) {
      console.warn("inbound MMS media fetch failed", res.status);
      return null;
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length === 0 || bytes.length > MAX_INBOUND_IMAGE_BYTES) {
      console.warn("inbound MMS media skipped: size", bytes.length);
      return null;
    }
    const ext = INBOUND_IMAGE_EXT[image.contentType] ?? "jpg";
    const path = `${businessId}/${crypto.randomUUID()}.${ext}`;
    const { error } = await supabase.storage
      .from(GENERATED_IMAGES_BUCKET)
      .upload(path, new Blob([bytes], { type: image.contentType }), {
        contentType: image.contentType
      });
    if (error) {
      console.warn("inbound MMS media store failed", error.message);
      return null;
    }
    return path;
  } catch (e) {
    console.warn("inbound MMS media capture failed", e instanceof Error ? e.message : e);
    return null;
  }
}

/**
 * The assistant's LATEST message to this customer, or null when there is
 * none (or the read failed). Looks at the newest completed job reply and the
 * newest outbound-log row (composer sends, flow texts) and returns the later
 * of the two.
 *
 * Callers decide what null means, and they disagree on purpose: an ack with
 * no prior message is ambiguous so the worker replies, while a tapback ALWAYS
 * quotes a real message, so an empty lookup there means we missed the row,
 * not that a question is open (see the two branches in the drain loop).
 */
async function loadLatestAssistantMessage(
  supabase: SupabaseClient<any, any, any>,
  businessId: string,
  customerE164: string
): Promise<string | null> {
  try {
    type OutRow = { body?: string | null; created_at?: string };
    // `sms_inbound_jobs` is an ENGINE table and stays central by design; only
    // the outbound leg moves, so exactly one of these two arms is routed.
    const vpsRead = await edgeIsVpsReadMode(supabase, businessId);
    const [jobRes, outRes] = await Promise.all([
      supabase
        .from("sms_inbound_jobs")
        .select("assistant_reply_text, updated_at")
        .eq("business_id", businessId)
        .eq("customer_e164", customerE164)
        .eq("status", "done")
        .not("assistant_reply_text", "is", null)
        .is("deleted_at", null)
        .order("updated_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
      vpsRead
        ? edgeReadMovedRowsOrNull<OutRow>(supabase, businessId, {
            table: "sms_outbound_log",
            columns: ["body", "created_at"],
            filters: [
              { column: "business_id", op: "eq", value: businessId },
              { column: "to_e164", op: "eq", value: customerE164 },
              { column: "deleted_at", op: "is", value: null }
            ],
            order: [{ column: "created_at", ascending: false }],
            limit: 1
          }).then((rows) => ({ data: rows === null ? null : (rows[0] ?? null), error: null }))
        : supabase
            .from("sms_outbound_log")
            .select("body, created_at")
            .eq("business_id", businessId)
            .eq("to_e164", customerE164)
            .is("deleted_at", null)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle()
    ]);
    if (jobRes.error || outRes.error) return null;
    const jobRow = jobRes.data as { assistant_reply_text?: string | null; updated_at?: string } | null;
    const outRow = outRes.data as OutRow | null;
    const candidates = [
      jobRow?.assistant_reply_text
        ? { text: jobRow.assistant_reply_text, atMs: Date.parse(jobRow.updated_at ?? "") }
        : null,
      outRow?.body ? { text: outRow.body, atMs: Date.parse(outRow.created_at ?? "") } : null
    ].filter((c): c is { text: string; atMs: number } => c !== null);
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => (Number.isFinite(b.atMs) ? b.atMs : 0) - (Number.isFinite(a.atMs) ? a.atMs : 0));
    return candidates[0].text;
  } catch (err) {
    console.error("last-assistant lookup failed", err);
    return null;
  }
}

/**
 * The assistant's last message stands on its own: it exists and does not end
 * in a question. The gate for suppressing a bare acknowledgment, no prior
 * message fails open to replying.
 */
function assistantMessageStandsAlone(latest: string | null): boolean {
  return latest !== null && !assistantMessageInvitesReply(latest);
}

/**
 * The assistant is waiting on an answer: its last message exists and ends in
 * a question. The gate for LETTING A REACTION THROUGH, an unknown last
 * message keeps the reaction suppressed, which is what the worker did for
 * every tapback before 2026-07-28.
 */
function assistantAwaitsAnswer(latest: string | null): boolean {
  return latest !== null && assistantMessageInvitesReply(latest);
}

/**
 * Whether an assistant email went out during this job. A failed read is
 * not a send: the reply must not claim one. When the turn names addresses,
 * the send must be to one of them. When it names none, any assistant send
 * in the window counts.
 */
function emailsMentioned(text: string): string[] {
  const found = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? [];
  return [...new Set(found.map((email) => email.toLowerCase()))];
}

async function assistantEmailSentSince(
  supabase: SupabaseClient<any, any, any>,
  businessId: string,
  sinceMs: number,
  toEmails?: readonly string[]
): Promise<boolean> {
  try {
    const sinceIso = new Date(sinceMs).toISOString();
    type EmailRow = {
      source?: string | null;
      direction?: string | null;
      created_at?: string | null;
      to_email?: string | null;
    };
    const vpsRead = await edgeIsVpsReadMode(supabase, businessId);
    const rows = vpsRead
      ? await edgeReadMovedRowsOrNull<EmailRow>(supabase, businessId, {
          table: "email_log",
          columns: ["source", "direction", "created_at", "to_email"],
          filters: [
            { column: "business_id", op: "eq", value: businessId },
            { column: "direction", op: "eq", value: "outbound" },
            { column: "created_at", op: "gte", value: sinceIso }
          ],
          order: [{ column: "created_at", ascending: false }],
          limit: 8
        })
      : (
          (
            await supabase
              .from("email_log")
              .select("source, direction, created_at, to_email")
              .eq("business_id", businessId)
              .eq("direction", "outbound")
              .gte("created_at", sinceIso)
              .order("created_at", { ascending: false })
              .limit(8)
          ).data as EmailRow[] | null
        );
    return assistantEmailSucceeded(rows, sinceMs, toEmails);
  } catch (err) {
    console.error("assistant email lookup", err);
    return false;
  }
}

async function clearJobReplyCache(
  supabase: SupabaseClient<any, any, any>,
  jobId: string
): Promise<void> {
  await supabase
    .from("sms_inbound_jobs")
    .update({ rowboat_reply_cached: null, updated_at: new Date().toISOString() })
    .eq("id", jobId);
}

/**
 * True when this customer already got the local-mode handoff line in this
 * cap period: the line goes out at most once per conversation per period.
 * Reads the durable `assistant_reply_text` the send tail stamps on
 * delivery (finalizeDeliveredReply), so a cached-but-unsent line never
 * counts. Fail open: a lookup blip sends the line again rather than
 * leaving the customer silent; the worst case is a duplicate handoff,
 * never a lost one.
 *
 * The comparison strips a trailing opt-out footer first: the send tail
 * runs guardLeadOutboundSms before persisting, and on a first outbound
 * in the thread the guard appends "Reply STOP to opt out." (or the
 * Spanish line) to the handoff, so the persisted text is the line plus
 * the footer. An exact match would miss it and send the handoff again
 * on every later filtered turn. The LIKE prefix narrows the lookup to
 * rows starting with the line; the footer strip decides.
 */
async function localHandoffAlreadySent(
  supabase: SupabaseClient<any, any, any>,
  businessId: string,
  customerE164: string,
  periodStart: string | null
): Promise<boolean> {
  if (!periodStart) return false;
  try {
    const { data, error } = await supabase
      .from("sms_inbound_jobs")
      .select("assistant_reply_text")
      .eq("business_id", businessId)
      .eq("customer_e164", customerE164)
      .like("assistant_reply_text", `${LOCAL_HANDOFF_LINE}%`)
      .gte("created_at", periodStart)
      .limit(10);
    if (error) {
      console.error("local handoff lookup", error);
      return false;
    }
    if (!Array.isArray(data)) return false;
    return data.some((row) => {
      const text = (row as { assistant_reply_text?: unknown } | null)?.assistant_reply_text;
      if (typeof text !== "string") return false;
      const stripped = splitTrailingOptOut(text)?.content ?? text;
      return stripped.trim() === LOCAL_HANDOFF_LINE;
    });
  } catch (e) {
    console.error("local handoff lookup", e);
    return false;
  }
}

/**
 * Called ONLY after a confirmed successful outbound delivery. Clears the
 * transient retry buffer AND writes the durable `assistant_reply_text` that
 * powers the dashboard SMS thread / customer history.
 *
 * Writing the durable copy here (delivery time) rather than at cache time is
 * deliberate: paths that cache a reply but never deliver it (opt-out
 * suppression, monthly-cap reservation failure, dead-letter, missing Telnyx
 * env) call `clearJobReplyCache` instead, leaving `assistant_reply_text` null
 * so the dashboard never shows an outbound message that was never sent.
 */
async function finalizeDeliveredReply(
  supabase: SupabaseClient<any, any, any>,
  jobId: string,
  replyText: string,
  replyChannel: "sms" | "rcs"
): Promise<void> {
  await supabase
    .from("sms_inbound_jobs")
    .update({
      rowboat_reply_cached: null,
      assistant_reply_text: replyText,
      // The reply can leave on a different channel than the inbound arrived
      // on (RCS inbound answered over SMS after an RCS rejection), the
      // thread UI badges the outbound bubble off this, not `channel`.
      reply_channel: replyChannel,
      updated_at: new Date().toISOString()
    })
    .eq("id", jobId);
}

/**
 * A callback the AI agreed to in a delivered reply is a dated to-do.
 * Staff-gated: only a lead reply can promise a callback to a lead. The
 * shared shape check runs first so the app route is only called when an
 * agreement is actually there; the route re-parses with the contact zone
 * and dedupes, so a retried post is safe. Best-effort: a failure here never blocks the
 * send that already happened, and never throws. The POST lives in the
 * shared module so its 8 s timeout is testable from vitest; this is a
 * thin wrapper that only resolves the deployment's base URL and token.
 */
async function reportAgreedCallback(args: {
  businessId: string;
  contactE164: string;
  reply: string;
  /** The lead's message this reply answers; gates "tomorrow ... works". */
  leadText: string;
  jobId: string;
  isStaff: boolean;
}): Promise<void> {
  await reportAgreedCallbackShared(
    {
      fetchImpl: fetch,
      base: platformBaseUrl(),
      token: Deno.env.get("ROWBOAT_GATEWAY_TOKEN") ?? ""
    },
    args
  );
}

/**
 * Suppressed-reply backstop IO (decision logic in
 * ../_shared/sms_suppressed_backstop.ts). Runs before the claim on every
 * tick: a flow-suppressed text whose owning run neither replied to the
 * lead nor notified or routed the team pages the team with the lead's
 * message instead of vanishing. Candidate rows are the worker-closed
 * suppressed jobs plus still-pending suppressed jobs, past the grace
 * window, with a flow owner recorded or a decision that never went final.
 * Terminal-by-design suppressions (final decision, no owner array) are
 * filtered out in the query and again in the sweep.
 */
async function runSuppressedSmsBackstopSweep(
  supabase: SupabaseClient<any, any, any>,
  supabaseUrl: string,
  serviceKey: string
) {
  const nowMs = Date.now();
  const cutoffIso = new Date(nowMs - SMS_SUPPRESSED_BACKSTOP_GRACE_MS).toISOString();

  const listCandidates = async (): Promise<SuppressedSmsCandidate[]> => {
    const nowIso = new Date(nowMs).toISOString();
    const baseQuery = () =>
      supabase
        .from("sms_inbound_jobs")
        .select(
          "id, business_id, customer_e164, payload, created_at, reply_decision_final_at, suppressing_run_ids, status, last_error, suppress_reply"
        )
        .is("staff_kind", null)
        .is("suppressed_backstop_at", null)
        .is("deleted_at", null)
        .lte("created_at", cutoffIso)
        // Waiting rows carry a recheck stamp and stay out of this bounded
        // window until due, so the oldest waiters cannot starve newer
        // suppressed texts that already need the team alert.
        .or(
          `suppressed_backstop_recheck_at.is.null,suppressed_backstop_recheck_at.lte.${nowIso}`
        )
        .order("created_at", { ascending: true })
        .limit(25);
    const [doneRes, pendingRes, residueRes] = await Promise.all([
      baseQuery()
        .eq("suppress_reply", true)
        .or("suppressing_run_ids.not.is.null,reply_decision_final_at.is.null")
        .eq("status", "done")
        .eq("last_error", "suppressed_by_ai_flow"),
      baseQuery()
        .eq("suppress_reply", true)
        .or("suppressing_run_ids.not.is.null,reply_decision_final_at.is.null")
        .eq("status", "pending"),
      // Unsuppress-race residue: the webhook decided reply
      // (suppress_reply false, decision final, no owner) and the row was
      // still closed suppressed. Nobody owns that text.
      baseQuery()
        .eq("suppress_reply", false)
        .is("suppressing_run_ids", null)
        .eq("status", "done")
        .eq("last_error", "suppressed_by_ai_flow")
    ]);
    if (doneRes.error) throw new Error(`backstop candidates done: ${doneRes.error.message}`);
    if (pendingRes.error) {
      throw new Error(`backstop candidates pending: ${pendingRes.error.message}`);
    }
    if (residueRes.error) {
      throw new Error(`backstop candidates residue: ${residueRes.error.message}`);
    }
    const rows = [
      ...(doneRes.data ?? []),
      ...(pendingRes.data ?? []),
      ...(residueRes.data ?? [])
    ] as Array<{
      id: string;
      business_id: string;
      customer_e164: string | null;
      payload: Record<string, unknown>;
      created_at: string;
      reply_decision_final_at: string | null;
      suppressing_run_ids: string[] | null;
      status: string;
      last_error: string | null;
      suppress_reply: boolean;
    }>;
    const seen = new Set<string>();
    const candidates: SuppressedSmsCandidate[] = [];
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const envelope = row.payload as { data?: { payload?: Record<string, unknown> } };
      const inner = envelope?.data?.payload ?? {};
      candidates.push({
        id: row.id,
        businessId: row.business_id,
        customerE164:
          row.customer_e164 ?? normalizeE164(telnyxMessagingPhoneString(inner, "from")),
        inboundText: inboundSmsBody(inner),
        createdAt: row.created_at,
        replyDecisionFinalAt: row.reply_decision_final_at,
        suppressingRunIds: row.suppressing_run_ids,
        status: row.status,
        lastError: row.last_error,
        suppressReply: row.suppress_reply === true
      });
    }
    return candidates;
  };

  const loadEvidence = async (
    candidate: SuppressedSmsCandidate
  ): Promise<SuppressedSmsEvidence> => {
    const runIds = candidate.suppressingRunIds ?? [];
    let runs: SuppressedSmsEvidence["runs"] = [];
    let leadReplied = false;
    let teamAlerted = false;

    if (runIds.length > 0) {
      // ai_flow_runs stays central under residency (engine table), so no
      // box routing here. earliest_claim_at is the scheduled resume of a
      // queued run parked by sleep or quiet hours; the backstop waits
      // out a future park instead of paging the owner at the max wait.
      // park_resume_at is the durable copy of that resume (trigger-set
      // when the park is scheduled, never cleared by the claim), so the
      // handling window survives the wake without anchoring on
      // claimed_at/updated_at, which repeated writes keep refreshing.
      const { data: runRows, error: runsErr } = await supabase
        .from("ai_flow_runs")
        .select("status, earliest_claim_at, park_resume_at")
        .eq("business_id", candidate.businessId)
        .in("id", runIds);
      if (runsErr) throw new Error(`backstop run lookup: ${runsErr.message}`);
      runs = (
        (runRows ?? []) as Array<{
          status?: unknown;
          earliest_claim_at?: unknown;
          park_resume_at?: unknown;
        }>
      ).map((r) => ({
        status: typeof r.status === "string" ? r.status : "",
        earliestClaimAt:
          typeof r.earliest_claim_at === "string" ? r.earliest_claim_at : null,
        parkResumeAt: typeof r.park_resume_at === "string" ? r.park_resume_at : null
      }));

      // Owning-run sends: to the lead is a reply, to anyone else is an
      // agent offer or owner notify, which is the team being routed.
      // sms_outbound_log is residency-moved, so a vps tenant reads the box.
      type OutboundRow = { to_e164?: unknown };
      let outboundRows: OutboundRow[] | null;
      if (await edgeIsVpsReadMode(supabase, candidate.businessId)) {
        outboundRows = await edgeReadMovedRowsOrNull<OutboundRow>(
          supabase,
          candidate.businessId,
          {
            table: "sms_outbound_log",
            columns: ["to_e164", "run_id", "source", "created_at"],
            filters: [
              { column: "business_id", op: "eq", value: candidate.businessId },
              { column: "run_id", op: "in", value: runIds },
              { column: "created_at", op: "gte", value: candidate.createdAt },
              { column: "deleted_at", op: "is", value: null }
            ],
            limit: 50
          }
        );
      } else {
        const { data, error } = await supabase
          .from("sms_outbound_log")
          .select("to_e164, run_id, source, created_at")
          .eq("business_id", candidate.businessId)
          .in("run_id", runIds)
          .gte("created_at", candidate.createdAt)
          .is("deleted_at", null)
          .limit(50);
        if (error) throw new Error(`backstop outbound lookup: ${error.message}`);
        outboundRows = (data ?? []) as OutboundRow[];
      }
      if (outboundRows === null) {
        throw new Error("backstop outbound lookup: tenant box unreachable");
      }
      for (const row of outboundRows) {
        if (typeof row.to_e164 !== "string" || row.to_e164.length === 0) continue;
        if (candidate.customerE164 && row.to_e164 === candidate.customerE164) {
          leadReplied = true;
        } else {
          teamAlerted = true;
        }
      }

      // Email and voice-summary evidence, only while nothing above has
      // already handled the text. The Accept shape that paged falsely:
      // the owning run parks for follow-up AI calls, the call summaries
      // text a team member with a null run_id, the run emails the owner
      // the lead summary, and it never sends an SMS of its own. Both
      // arms throw on a lookup failure like the SMS arm above, so
      // unknown evidence still alerts instead of swallowing the text.
      if (!leadReplied && !teamAlerted) {
        // Owner plus non-revoked team logins: the recipients that make
        // an owning run's email a team notice. businesses and
        // business_members stay central under residency.
        const [bizRes, memberRes] = await Promise.all([
          supabase
            .from("businesses")
            .select("owner_email")
            .eq("id", candidate.businessId)
            .maybeSingle(),
          supabase
            .from("business_members")
            .select("email")
            .eq("business_id", candidate.businessId)
            .neq("status", "revoked")
            .limit(100)
        ]);
        if (bizRes.error) {
          throw new Error(`backstop owner lookup: ${bizRes.error.message}`);
        }
        if (memberRes.error) {
          throw new Error(`backstop team lookup: ${memberRes.error.message}`);
        }
        const teamEmails = [
          (bizRes.data as { owner_email?: unknown } | null)?.owner_email,
          ...((memberRes.data ?? []) as Array<{ email?: unknown }>).map((r) => r.email)
        ].filter((email): email is string => typeof email === "string" && email.length > 0);

        // email_log is residency-moved, same box/central split as the
        // outbound SMS arm. The pure helper re-checks every field, so
        // the two arms cannot drift on what counts.
        type EmailRow = {
          business_id?: unknown;
          direction?: unknown;
          to_email?: unknown;
          cc_email?: unknown;
          subject?: unknown;
          body_preview?: unknown;
          run_id?: unknown;
          created_at?: unknown;
          deleted_at?: unknown;
        };
        let emailRows: EmailRow[] | null;
        if (await edgeIsVpsReadMode(supabase, candidate.businessId)) {
          emailRows = await edgeReadMovedRowsOrNull<EmailRow>(
            supabase,
            candidate.businessId,
            {
              table: "email_log",
              columns: [
                "business_id",
                "direction",
                "to_email",
                "cc_email",
                "subject",
                "body_preview",
                "run_id",
                "created_at",
                "deleted_at"
              ],
              filters: [
                { column: "business_id", op: "eq", value: candidate.businessId },
                { column: "direction", op: "eq", value: "outbound" },
                { column: "run_id", op: "in", value: runIds },
                { column: "created_at", op: "gte", value: candidate.createdAt },
                { column: "deleted_at", op: "is", value: null }
              ],
              limit: 50
            }
          );
        } else {
          const { data, error } = await supabase
            .from("email_log")
            .select(
              "business_id, direction, to_email, cc_email, subject, body_preview, run_id, created_at, deleted_at"
            )
            .eq("business_id", candidate.businessId)
            .eq("direction", "outbound")
            .in("run_id", runIds)
            .gte("created_at", candidate.createdAt)
            .is("deleted_at", null)
            .limit(50);
          if (error) throw new Error(`backstop email lookup: ${error.message}`);
          emailRows = (data ?? []) as EmailRow[];
        }
        if (emailRows === null) {
          throw new Error("backstop email lookup: tenant box unreachable");
        }
        const asString = (value: unknown): string | null =>
          typeof value === "string" ? value : null;
        teamAlerted = suppressedSmsEmailTeamEvidence(
          candidate,
          emailRows.map(
            (row): SuppressedSmsEmailEvidenceRow => ({
              businessId: asString(row.business_id),
              direction: asString(row.direction),
              toEmail: asString(row.to_email),
              ccEmail: asString(row.cc_email),
              subject: asString(row.subject),
              bodyPreview: asString(row.body_preview),
              runId: asString(row.run_id),
              createdAt: asString(row.created_at),
              deletedAt: asString(row.deleted_at)
            })
          ),
          teamEmails
        );
      }

      if (!leadReplied && !teamAlerted) {
        // Voice owner summaries: the summary text logs a null run_id,
        // so tie by call. Call ids come from the sessions the owning
        // runs are linked to (context.flow_run, stamped when a run
        // places or waits on a call) plus any call_control_id still on
        // a step result. Sessions and system_logs stay central. The
        // session window starts a day before the text so a partner
        // call already live when the referral text landed still ties;
        // the summary itself must land at or after the text, which the
        // pure helper enforces.
        const callControlIds = new Set<string>();
        const inboundMs = Date.parse(candidate.createdAt);
        const sessionWindowStart = Number.isFinite(inboundMs)
          ? new Date(inboundMs - 24 * 60 * 60_000).toISOString()
          : candidate.createdAt;
        // place_ai_call / wait_for_call link at context.flow_run; a warm
        // call's owner leg nests the same link under context.warm_call.
        for (const runId of runIds.slice(0, 10)) {
          for (const runPath of [
            "context->flow_run->>run_id",
            "context->warm_call->flow_run->>run_id"
          ]) {
            const { data, error } = await supabase
              .from("voice_handoff_sessions")
              .select("call_control_id")
              .eq("business_id", candidate.businessId)
              .eq(runPath, runId)
              .gte("created_at", sessionWindowStart)
              .limit(50);
            if (error) throw new Error(`backstop call session lookup: ${error.message}`);
            for (const row of (data ?? []) as Array<{ call_control_id?: unknown }>) {
              if (typeof row.call_control_id === "string" && row.call_control_id.length > 0) {
                callControlIds.add(row.call_control_id);
              }
            }
          }
        }
        const { data: stepRows, error: stepErr } = await supabase
          .from("ai_flow_run_steps")
          .select("result")
          .eq("business_id", candidate.businessId)
          .in("run_id", runIds)
          .limit(100);
        if (stepErr) throw new Error(`backstop run step lookup: ${stepErr.message}`);
        // A step-result id only counts when no other run claimed the
        // same call: two runs racing one unlinked finished partner
        // call can both record it, and a session flow_run-linked
        // outside the owning set is another referral's call. A
        // contested id counts for neither lead, so both alert past
        // grace instead of one summary silencing the wrong lead.
        // Lookup errors throw like every other evidence read, which
        // keeps genuine unhandled leads alerting.
        const stepCallIds = suppressedSmsCallControlIdsFromStepResults(
          ((stepRows ?? []) as Array<{ result?: unknown }>).map((r) => r.result)
        ).slice(0, 20);
        if (stepCallIds.length > 0) {
          const stepClaims: Array<{ callControlId: string; runId: string | null }> = [];
          for (const callControlId of stepCallIds) {
            const { data: claimRows, error: claimErr } = await supabase
              .from("ai_flow_run_steps")
              .select("run_id")
              .eq("business_id", candidate.businessId)
              .eq("result->>call_control_id", callControlId)
              .limit(50);
            if (claimErr) {
              throw new Error(`backstop call claim lookup: ${claimErr.message}`);
            }
            for (const row of (claimRows ?? []) as Array<{ run_id?: unknown }>) {
              stepClaims.push({
                callControlId,
                runId: typeof row.run_id === "string" ? row.run_id : null
              });
            }
          }
          const { data: ownerRows, error: ownerErr } = await supabase
            .from("voice_handoff_sessions")
            .select("call_control_id, context")
            .eq("business_id", candidate.businessId)
            .in("call_control_id", stepCallIds);
          if (ownerErr) {
            throw new Error(`backstop call session owner lookup: ${ownerErr.message}`);
          }
          const sessionOwners = (
            (ownerRows ?? []) as Array<{ call_control_id?: unknown; context?: unknown }>
          )
            .filter(
              (row): row is { call_control_id: string; context?: unknown } =>
                typeof row.call_control_id === "string"
            )
            .map((row) => ({
              callControlId: row.call_control_id,
              ownerRunId: waitCallSessionOwnerRunId(row.context)
            }));
          for (const id of suppressedSmsUncontestedStepCallControlIds({
            stepCallControlIds: stepCallIds,
            owningRunIds: runIds,
            stepClaims,
            sessionOwners
          })) {
            callControlIds.add(id);
          }
        }

        const summaryRows: SuppressedSmsVoiceSummaryEvidenceRow[] = [];
        for (const callControlId of [...callControlIds].slice(0, 20)) {
          const { data, error } = await supabase
            .from("system_logs")
            .select("business_id, event, payload, created_at")
            .eq("business_id", candidate.businessId)
            .in("event", [VOICE_OWNER_SUMMARY_SENT_EVENT, VOICE_OWNER_SUMMARY_FAILED_EVENT])
            .eq("payload->>call_control_id", callControlId)
            .gte("created_at", candidate.createdAt)
            .limit(10);
          if (error) throw new Error(`backstop voice summary lookup: ${error.message}`);
          for (const row of (data ?? []) as Array<{
            business_id?: unknown;
            event?: unknown;
            payload?: unknown;
            created_at?: unknown;
          }>) {
            summaryRows.push({
              businessId: typeof row.business_id === "string" ? row.business_id : null,
              event: typeof row.event === "string" ? row.event : null,
              payload: row.payload,
              createdAt: typeof row.created_at === "string" ? row.created_at : null
            });
          }
        }
        teamAlerted = suppressedSmsVoiceSummaryTeamEvidence(
          candidate,
          [...callControlIds],
          summaryRows
        );
      }
    }

    // Delivered team alerts stamped with this job (customer-reply alert,
    // a prior backstop alert). An alert stamped only with an owning run
    // does NOT count: a reused suppressing run can notify about other
    // work after this text arrived, and treating that as handled marks
    // the job done while this lead was neither answered nor routed. A
    // run-failure alert for the owning run still leaves the run terminal,
    // so the sweep sends its own alert with the lead's words; a possible
    // second page beats silence. notifications is residency-moved too;
    // the box grammar has no JSON-path filter, so that arm reads the
    // window and matches payloads here.
    if (await edgeIsVpsReadMode(supabase, candidate.businessId)) {
      const rows = await edgeReadMovedRowsOrNull<{ payload?: unknown }>(
        supabase,
        candidate.businessId,
        {
          table: "notifications",
          columns: ["payload", "status", "created_at"],
          filters: [
            { column: "business_id", op: "eq", value: candidate.businessId },
            { column: "status", op: "eq", value: "sent" },
            { column: "created_at", op: "gte", value: candidate.createdAt }
          ],
          limit: 100
        }
      );
      if (rows === null) {
        throw new Error("backstop notifications lookup: tenant box unreachable");
      }
      for (const row of rows) {
        const payload =
          row.payload && typeof row.payload === "object"
            ? (row.payload as Record<string, unknown>)
            : {};
        if (payload.jobId === candidate.id) teamAlerted = true;
      }
    } else {
      const { data: byJob, error: byJobErr } = await supabase
        .from("notifications")
        .select("id")
        .eq("business_id", candidate.businessId)
        .eq("status", "sent")
        .eq("payload->>jobId", candidate.id)
        .gte("created_at", candidate.createdAt)
        .limit(1);
      if (byJobErr) throw new Error(`backstop notifications lookup: ${byJobErr.message}`);
      if (((byJob ?? []) as unknown[]).length > 0) teamAlerted = true;
    }

    return { leadReplied, teamAlerted, runs };
  };

  return sweepSuppressedSmsBackstop({
    nowMs,
    listCandidates,
    loadEvidence,
    claimMarker: async (candidate, claimedAtIso) => {
      const { data, error } = await supabase
        .from("sms_inbound_jobs")
        .update({ suppressed_backstop_at: claimedAtIso, updated_at: claimedAtIso })
        .eq("id", candidate.id)
        .is("suppressed_backstop_at", null)
        .select("id");
      if (error) throw new Error(`backstop marker claim: ${error.message}`);
      return Array.isArray(data) && data.length > 0;
    },
    markWaiting: async (candidate, recheckAtIso) => {
      const { error } = await supabase
        .from("sms_inbound_jobs")
        .update({
          suppressed_backstop_recheck_at: recheckAtIso,
          updated_at: new Date().toISOString()
        })
        .eq("id", candidate.id)
        .is("suppressed_backstop_at", null);
      if (error) throw new Error(`backstop recheck stamp: ${error.message}`);
    },
    releaseMarker: async (candidate, claimedAtIso) => {
      const { error } = await supabase
        .from("sms_inbound_jobs")
        .update({ suppressed_backstop_at: null, updated_at: new Date().toISOString() })
        .eq("id", candidate.id)
        .eq("suppressed_backstop_at", claimedAtIso);
      if (error) throw new Error(`backstop marker release: ${error.message}`);
    },
    sendTeamAlert: async (candidate, decision) => {
      const body = JSON.stringify({
        type: "INSERT",
        table: "coworker_logs",
        record: {
          id: crypto.randomUUID(),
          business_id: candidate.businessId,
          task_type: SMS_SUPPRESSED_BACKSTOP_TASK_TYPE,
          status: "urgent_alert",
          log_payload: {
            contact_e164: candidate.customerE164,
            contact_label: candidate.customerE164 ?? "a texter",
            inbound_preview: candidate.inboundText.slice(0, 300),
            job_id: candidate.id,
            run_ids: candidate.suppressingRunIds ?? [],
            reason: decision.reason
          },
          created_at: new Date().toISOString()
        }
      });
      // Bounded transient retry, same shape as needs_human: a failed page
      // releases the marker and the next sweep retries, but one 503 should
      // not have to wait for it.
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const res = await fetch(`${supabaseUrl}/functions/v1/notifications`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${serviceKey}`
            },
            body
          });
          if (res.ok) return true;
          console.error("sms suppressed backstop notify post failed", res.status);
          if (res.status !== 429 && res.status < 500) return false;
        } catch (postErr) {
          console.error("sms suppressed backstop notify post threw", postErr);
        }
        if (attempt < 3) await new Promise((r) => setTimeout(r, 300 * attempt));
      }
      return false;
    },
    recordTelemetry: async (eventType, payload) => {
      await telemetryRecord(supabase, eventType, payload);
    }
  });
}

serve(async (req: Request) => {
  // Stamped before auth and before claim_sms_inbound_jobs, not at the top of
  // the dispatch loop: the 150s Supabase ceiling starts when the invocation
  // does, so a slow auth or a slow claim eats into the same budget the jobs
  // do. Measuring from the loop instead would let a 20s claim plus a 49s
  // first job start a second job that runs to 140s and blows the ceiling.
  const invocationStartedAt = Date.now();
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }
  if (!(await assertCronAuth(req))) {
    return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !serviceKey) {
    return new Response("Server misconfigured", { status: 500 });
  }

  const supabase = createClient(supabaseUrl, serviceKey);

  // Suppressed-reply backstop, before the claim so a pending suppressed row
  // is judged before this tick closes it. Never throws and never blocks
  // the reply batch: a sweep failure logs and the claim proceeds.
  const backstop = await runSuppressedSmsBackstopSweep(supabase, supabaseUrl, serviceKey);
  if (backstop.alerted > 0 || backstop.failed > 0) {
    console.error("sms suppressed backstop sweep", backstop);
  }

  const { data: jobs, error: claimErr } = await supabase.rpc("claim_sms_inbound_jobs", {
    p_limit: 8
  });

  if (claimErr) {
    console.error("claim_sms_inbound_jobs", claimErr);
    return new Response("Claim failed", { status: 500 });
  }

  const list = (jobs ?? []) as JobRow[];
  let processed = 0;
  // Wall-clock guard for the batch. Every per-job timeout below was sized
  // against the pg_cron cap as if one job ran per invocation, but this loop
  // works up to 8 sequentially, so a slow batch used to run past the 150s
  // Supabase request ceiling and get killed mid-job. Measured from
  // `invocationStartedAt` so auth and the claim count against it too. See
  // ../_shared/sms_inbound_budget.ts.
  let deferredIds: string[] = [];

  const template =
    Deno.env.get("ROWBOAT_CHAT_URL_TEMPLATE") ??
    "https://{businessId}.newcoworker.com/api/v1/{projectId}/chat";
  const defaultProjectId = Deno.env.get("ROWBOAT_DEFAULT_PROJECT_ID") ?? "";
  // Per-tenant Rowboat bearer, resolved once per distinct business in this
  // batch. A re-keyed VPS rejects the shared env token ("Invalid API key"),
  // which used to dead-letter every customer SMS for that tenant.
  //
  // Only PER-TENANT tokens are cached: when the resolver returns the shared
  // env fallback it may be fail-open after a transient token-table error, and
  // caching that would keep presenting the (possibly rejected) shared secret
  // to every remaining job for the business even after the lookup recovers.
  // Fallback tenants just re-query per job, one cheap indexed read.
  const bearerCache = new Map<string, string>();
  const envBearer = sharedEnvRowboatBearer();
  const bearerFor = async (businessId: string): Promise<string> => {
    const cached = bearerCache.get(businessId);
    if (cached !== undefined) return cached;
    const b = await resolveRowboatBearerForBusiness(supabase, businessId);
    if (b.length > 0 && b !== envBearer) bearerCache.set(businessId, b);
    return b;
  };

  for (const [jobIndex, job] of list.entries()) {
    // Checked BEFORE starting the job, because what matters is whether the
    // next one can still finish inside the ceiling. Index 0 always runs, so a
    // run can never claim rows and hand every one of them straight back.
    if (!smsInboundBatchHasRoom(jobIndex, Date.now() - invocationStartedAt)) {
      deferredIds = smsInboundDeferredIds(list, jobIndex);
      break;
    }
    // Per-job clock, used to cap the model call at whatever is left of
    // SMS_INBOUND_WORST_CASE_JOB_MS. An owner turn that burns its full 75s and
    // returns null falls through to the Rowboat path below, and handing that
    // path a fresh ROWBOAT_RETRY_BUDGET_MS made ONE job able to reach ~165s,
    // over the 150s ceiling by itself.
    const jobStartedAt = Date.now();
    const envelope = job.payload as { data?: { payload?: Record<string, unknown> } };
    const payload = envelope?.data?.payload ?? {};
    const fromRaw = telnyxMessagingPhoneString(payload, "from");
    const fromE164 = normalizeE164(fromRaw);
    let inboundImages = telnyxInboundImages(payload);
    // A photo with no caption is a real message (e.g. "edit this picture" is
    // coming next, or the photo IS the ask), give the model a stand-in text
    // instead of dead-lettering the job as empty.
    let userText =
      inboundPayloadText(payload).trim() ||
      (inboundImages.length > 0 ? "(The texter sent a photo with no text.)" : "");
    // Set when close_sms_reply_burst joined more than one inbound into this turn.
    let multiPartBurst = false;
    // Replies already delivered or cached for this contact, so a later run
    // can see them and so a paraphrase is not sent. Empty for staff and for
    // a cached Telnyx retry, which must re-send the reply it already composed.
    let recentReplies: string[] = [];

    const target = classifyReplyTarget({ fromRaw, fromE164, text: userText });
    // `!fromE164` is implied by a non-reply target, and restating it is what
    // narrows fromE164 to a string for the rest of this loop body.
    if (target.kind !== "reply" || !fromE164) {
      // A short-code blast (ReferralExchange, Realtor.com) is unreplyable by
      // design and its flows have already run in the webhook, so completing it
      // is the honest outcome. Only a genuinely unusable sender dead-letters,
      // which is what keeps that count worth alerting on.
      const failed = target.kind === "fail";
      await supabase.rpc("complete_sms_inbound_job", {
        p_job_id: job.id,
        p_status: failed ? "dead_letter" : "done",
        p_telnyx_outbound_message_id: null,
        p_rowboat_conversation_id: null,
        p_last_error: failed ? "missing_from_or_text" : null
      });
      await clearJobReplyCache(supabase, job.id);
      // This branch used to be entirely silent, which is why 109 benign
      // short-code jobs sat in dead_letter for two months unnoticed. Only the
      // real failure logs, so the admin view means something.
      if (failed) {
        await systemLog(supabase, {
          businessId: job.business_id,
          source: "sms",
          level: "error",
          event: "sms_inbound_dead_letter",
          message: `Inbound text could not be answered: unusable sender "${fromRaw}"`,
          payload: { job_id: job.id, reason: "missing_from_or_text", from_raw: fromRaw }
        });
      }
      await telemetryRecord(supabase, "sms_inbound_no_reply", {
        business_id: job.business_id,
        // `target` is still the reply variant when the extra !fromE164 guard
        // above is what brought us here, so read the reason defensively.
        reason: target.kind === "skip" ? target.reason : "unusable_sender"
      });
      processed += 1;
      continue;
    }

    // Business-wide notify-only SMS mode, resolved once per customer job
    // before any reply branch. Staff jobs never read it: their handling
    // is unchanged. A read failure is carried, not guessed; the gate
    // below requeues bounded rather than replying while the mode is
    // unknown, so a settings blip cannot auto-reply for a notify-only
    // tenant. The burst close still runs first so a coalesced burst
    // alerts with its full text and closes as one job.
    const notifyOnly: SmsNotifyOnlyResolution = job.staff_kind
      ? { enabled: false, readFailed: false }
      : await resolveSmsNotifyOnly(supabase, job.business_id);

    // Quiet window. A burst from one contact is one reply. `wait` means a
    // newer text slid the window and the claim is already back to pending.
    // `skip` means the row is no longer ours. An empty reply (lookup
    // failure) answers this one text.
    if (!job.staff_kind && !job.suppress_reply) {
      const closed = await closeSmsReplyBurst(supabase, job.id);
      if (closed.action === "wait" || closed.action === "skip") {
        processed += 1;
        continue;
      }
      if (closed.burstText.length > 0) {
        userText = closed.burstText;
        multiPartBurst = closed.parts >= 2;
      }
      // A photo on a later bubble is not on this job's payload. The joined
      // text already names it. Attach the first sibling image so the model
      // gets an image reference, or the resend line when the download fails.
      if (multiPartBurst && inboundImages.length === 0) {
        const siblingImage = await firstCoalescedBurstImage(supabase, job.business_id, job.id);
        if (siblingImage) inboundImages = [siblingImage];
      }
    }

    // Defense in depth against the telnyx-sms-inbound gate: flags can flip
    // between enqueue and drain, so re-check the kill switch + Safe Mode
    // before running Rowboat. Matches the webhook gate (§CustomerChannelGate).
    // The same row carries the business timezone for the date/time preamble.
    let businessTimezone: string | null = null;
    // Tier drives the shared AI spend cap ($5 starter / $10 otherwise).
    let businessTier: string | null = null;
    // vps_size decides the over-cap behavior: hardware with a local model
    // (kvm2/kvm8) degrades to the CoworkerLocal twin; kvm1 has none, so
    // over-cap turns are refused (see pickSmsTurn / tenantHasLocalModel).
    let businessVpsSize: string | null = null;
    // Customer-language defaults: `supported_customer_languages` is the
    // per-tenant escape hatch ({en} disables Spanish detection + prompt).
    let businessDefaultLang: CustomerLanguage = "en";
    let businessSupportedLangs: CustomerLanguage[] = ["en", "es"];
    {
      const { data: bizRow } = await supabase
        .from("businesses")
        .select(
          "is_paused, customer_channels_enabled, timezone, tier, vps_size, " +
            "default_customer_language, supported_customer_languages"
        )
        .eq("id", job.business_id)
        .maybeSingle();
      const biz = bizRow as
        | {
            is_paused?: boolean;
            customer_channels_enabled?: boolean;
            timezone?: string | null;
            tier?: string | null;
            vps_size?: string | null;
            default_customer_language?: string | null;
            supported_customer_languages?: string[] | null;
          }
        | null;
      businessTimezone = typeof biz?.timezone === "string" ? biz.timezone : null;
      businessTier = typeof biz?.tier === "string" ? biz.tier : null;
      businessVpsSize = typeof biz?.vps_size === "string" ? biz.vps_size : null;
      if (biz?.default_customer_language === "es") businessDefaultLang = "es";
      if (Array.isArray(biz?.supported_customer_languages)) {
        const langs = biz.supported_customer_languages.filter(
          (l): l is CustomerLanguage => l === "en" || l === "es"
        );
        if (langs.length > 0) businessSupportedLangs = langs;
      }

      if (biz?.is_paused || biz?.customer_channels_enabled === false) {
        // Staff jobs were already handled at inbound time (audit row + optional
        // "[Team] …" owner relay). If Safe Mode / pause flips on before the
        // worker runs, the generic customer forward below would send a SECOND
        // owner SMS ("[Safe Mode] …") for a staff text that may already have
        // been relayed, and we don't want an assistant reply while paused.
        // Close staff jobs out as audit-only here, before the customer gate.
        if (job.staff_kind) {
          await supabase.rpc("complete_sms_inbound_job", {
            p_job_id: job.id,
            p_status: "done",
            p_telnyx_outbound_message_id: null,
            p_rowboat_conversation_id: null,
            p_last_error: "staff_safe_mode_noop"
          });
          await clearJobReplyCache(supabase, job.id);
          await telemetryRecord(supabase, "sms_worker_staff_safe_mode_noop", {
            job_id: job.id,
            business_id: job.business_id,
            staff_kind: job.staff_kind
          });
          processed += 1;
          continue;
        }
        const { data: settingsRow } = await supabase
          .from("business_telnyx_settings")
          .select(
            "forward_to_e164, telnyx_messaging_profile_id, telnyx_sms_from_e164"
          )
          .eq("business_id", job.business_id)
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
          await supabase.rpc("complete_sms_inbound_job", {
            p_job_id: job.id,
            p_status: "dead_letter",
            p_telnyx_outbound_message_id: null,
            p_rowboat_conversation_id: null,
            p_last_error: "paused"
          });
          await clearJobReplyCache(supabase, job.id);
          // A paused tenant's client texts are otherwise dropped silently,
          // the one state where an opted-in owner most needs the page
          // (Bugbot Medium, PR #802). Same helper, same gates and dedupe.
          await sendCustomerReplyAlert(supabase, {
            businessId: job.business_id,
            contactE164: fromE164,
            inboundPreview: userText.slice(0, 200),
            jobId: job.id,
            notifyUrl: `${supabaseUrl}/functions/v1/notifications`,
            bearer: serviceKey,
            forceNotifyOnly: notifyOnly.enabled
          });
          await telemetryRecord(supabase, "sms_worker_killswitch", {
            job_id: job.id,
            business_id: job.business_id,
            is_paused: Boolean(biz?.is_paused)
          });
          processed += 1;
          continue;
        }

        if (gate.kind === "safe_mode_forward") {
          const apiKey = Deno.env.get("TELNYX_API_KEY") ?? "";
          const fwdProfile =
            (settings?.telnyx_messaging_profile_id as string | null)?.length
              ? String(settings!.telnyx_messaging_profile_id)
              : Deno.env.get("TELNYX_MESSAGING_PROFILE_ID") ?? "";
          const fwdFrom =
            (settings?.telnyx_sms_from_e164 as string | null)?.length
              ? String(settings!.telnyx_sms_from_e164)
              : Deno.env.get("TELNYX_SMS_FROM_E164") ?? "";
          const canForward = Boolean(apiKey && fwdProfile);

          if (!canForward) {
            await supabase.rpc("complete_sms_inbound_job", {
              p_job_id: job.id,
              p_status: "dead_letter",
              p_telnyx_outbound_message_id: null,
              p_rowboat_conversation_id: null,
              p_last_error: "safe_mode_missing_telnyx_env"
            });
            await clearJobReplyCache(supabase, job.id);
            // The Safe-Mode forward could not even be attempted, so the
            // owner never saw this text, page them if they opted in.
            await sendCustomerReplyAlert(supabase, {
              businessId: job.business_id,
              contactE164: fromE164,
              inboundPreview: userText.slice(0, 200),
              jobId: job.id,
              notifyUrl: `${supabaseUrl}/functions/v1/notifications`,
              bearer: serviceKey,
              forceNotifyOnly: notifyOnly.enabled
            });
            processed += 1;
            continue;
          }

          const idem = job.outbound_idempotency_key;
          // Label is "[Safe Mode]" (not "[Coworker paused]"), Safe Mode keeps the
          // owner's dashboard + VPS online; customers just get forwarded. The
          // paused path is handled above and never reaches this branch.
          const forwardText = `[Safe Mode] From ${fromE164}: ${userText.slice(0, 1000)}`;
          const fwdBody: Record<string, unknown> = {
            to: gate.forwardToE164,
            text: forwardText.slice(0, 1600),
            messaging_profile_id: fwdProfile
          };
          // An international owner (Safe Mode forward target abroad) is only
          // reachable via the P2P gateway.
          const fwdFromResolved = resolveInternationalFrom(gate.forwardToE164, fwdFrom || null);
          if (fwdFromResolved) fwdBody.from = fwdFromResolved;
          if (idem) fwdBody.tags = [`${NCW_IDEM_TAG_PREFIX}${idem}`];

          const fwdHeaders: Record<string, string> = {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json"
          };
          if (idem) fwdHeaders["Idempotency-Key"] = idem;

          // Quota-reserved forward (Nov 6 2026 hard-stop): reserve the
          // billable units BEFORE the Telnyx send, so a tenant at the
          // monthly cap never gets a forward New Coworker has to eat.
          // The reserve already counted the units, so there is no
          // post-send meter call below.
          const forwardUnits =
            smsTextUnits(forwardText.slice(0, 1600)) *
            smsDestinationMultiplier(smsDestinationCountry(gate.forwardToE164));
          const { data: forwardReserveRaw, error: forwardReserveErr } = await supabase.rpc(
            "try_reserve_sms_outbound_slot",
            {
              p_business_id: job.business_id,
              p_text_units: forwardUnits,
              p_destination_e164: gate.forwardToE164
            }
          );
          let forwardReserve = forwardReserveRaw as {
            ok?: boolean;
            reason?: string;
            source?: string;
            window_start?: string | null;
            charge_id?: string | null;
          } | null;
          if (forwardReserveErr) {
            console.error("try_reserve_sms_outbound_slot", forwardReserveErr);
            await supabase.rpc("complete_sms_inbound_job", {
              p_job_id: job.id,
              p_status: "dead_letter",
              p_telnyx_outbound_message_id: null,
              p_rowboat_conversation_id: null,
              p_last_error: `sms_reserve:${forwardReserveErr.message}`.slice(0, 2000)
            });
            await clearJobReplyCache(supabase, job.id);
            // The forward could not be verified, so the owner never saw
            // this text; page them if they opted in.
            await sendCustomerReplyAlert(supabase, {
              businessId: job.business_id,
              contactE164: fromE164,
              inboundPreview: userText.slice(0, 200),
              jobId: job.id,
              notifyUrl: `${supabaseUrl}/functions/v1/notifications`,
              bearer: serviceKey,
              forceNotifyOnly: notifyOnly.enabled
            });
            processed += 1;
            continue;
          }
          if (!forwardReserve?.ok && forwardReserve?.reason === "monthly_sms_limit") {
            const recovered = await retrySmsReserveAfterAutoReload({
              businessId: job.business_id,
              textUnits: forwardUnits,
              destinationE164: gate.forwardToE164,
              rpc: (fn, args) => supabase.rpc(fn, args),
              appUrl: Deno.env.get("NEXT_PUBLIC_APP_URL") ?? "",
              bearer: Deno.env.get("INTERNAL_CRON_SECRET") ?? ""
            });
            if (recovered?.ok) forwardReserve = recovered;
          }
          if (!forwardReserve?.ok) {
            const capped = forwardReserve?.reason === "monthly_sms_limit";
            // The cap refused the forward: the job is done (not a retryable
            // failure; the text will not go out this window), the owner is
            // paged if they opted in, and the once-per-window cap alert
            // goes out so silence is not the only signal.
            await supabase.rpc("complete_sms_inbound_job", {
              p_job_id: job.id,
              p_status: "done",
              p_telnyx_outbound_message_id: null,
              p_rowboat_conversation_id: null,
              p_last_error: forwardReserve?.reason ?? "monthly_sms_limit"
            });
            await clearJobReplyCache(supabase, job.id);
            await sendCustomerReplyAlert(supabase, {
              businessId: job.business_id,
              contactE164: fromE164,
              inboundPreview: userText.slice(0, 200),
              jobId: job.id,
              notifyUrl: `${supabaseUrl}/functions/v1/notifications`,
              bearer: serviceKey,
              forceNotifyOnly: notifyOnly.enabled
            });
            if (capped) {
              await sendCapAlertOnce(supabase, {
                businessId: job.business_id,
                kind: "sms_monthly",
                periodKey: smsCapPeriodKey(forwardReserve?.window_start),
                notifyUrl: `${supabaseUrl}/functions/v1/notifications`,
                bearer: serviceKey,
                payload: { surface: "safe_mode_forward", job_id: job.id }
              });
            }
            await telemetryRecord(supabase, "sms_worker_safe_mode_forward_capped", {
              job_id: job.id,
              business_id: job.business_id,
              reason: forwardReserve?.reason ?? "monthly_sms_limit"
            });
            processed += 1;
            continue;
          }

          try {
            const fwdRes = await fetch(`${TELNYX_API_BASE}/v2/messages`, {
              method: "POST",
              headers: fwdHeaders,
              body: JSON.stringify(fwdBody)
            });
            if (!fwdRes.ok) {
              throw new Error(`telnyx_forward_${fwdRes.status}`);
            }
            const fwdJson = (await fwdRes.json()) as { data?: { id?: string } };
            const mid = fwdJson.data?.id ?? null;
            // Safe Mode used to finish here, before the explicit-stop check,
            // so "Stop texting me." was forwarded and never opted out.
            if (!job.staff_kind && fromE164 && matchesExplicitStopRequest(userText)) {
              // The classifier wins over the regex hit here too (Daniel P
              // Milton, Dec 4 audit): the text was already forwarded to the
              // owner above, so a wants_human, not_now, no_reply, or
              // needs_review verdict only skips the opt-out, the flag, and
              // the stop confirmation. The review route already alerted the
              // owner. A failed review falls back to the local apply.
              const safePlatformBase =
                Deno.env.get("PLATFORM_PUBLIC_BASE_URL") ??
                Deno.env.get("AIFLOW_PLATFORM_URL") ??
                OWNER_SMS_PLATFORM_URL ??
                Deno.env.get("NEXT_PUBLIC_APP_URL") ??
                "";
              let safeStopDnc: "remote" | "local" | "local_failed" | "not_a_stop" =
                "local_failed";
              try {
                safeStopDnc = await ensureStopIsDoNotContact({
                  client: supabase,
                  platformBaseUrl: safePlatformBase,
                  bearer: Deno.env.get("INTERNAL_CRON_SECRET") ?? "",
                  businessId: job.business_id,
                  fromE164,
                  sourceId: job.id,
                  keyword: userText
                });
              } catch (err) {
                console.error("do_not_contact safe mode explicit stop review", err);
              }
              if (safeStopDnc !== "not_a_stop") {
                const { error: optErr } = await supabase.rpc("sms_set_opt_out", {
                  p_business_id: job.business_id,
                  p_sender_e164: fromE164,
                  p_kind: "stop"
                });
                if (optErr) throw new Error(`explicit_stop_opt_out:${optErr.message}`);
                const applied = await applyDoNotContact(supabase, {
                  businessId: job.business_id,
                  phoneE164: fromE164,
                  source: "sms",
                  sourceId: job.id,
                  quote: userText,
                  reason: "asked not to be contacted"
                });
                if (!applied.ok) throw new Error("explicit_stop_dnc_failed");
                if (fwdFrom) {
                  const stopEventId = (() => {
                    const data = (job.payload as { data?: { id?: unknown } } | null)?.data;
                    return typeof data?.id === "string" ? data.id : "";
                  })();
                  const confirm = await sendOperationalSms(supabase, job.business_id, {
                    apiKey,
                    messagingProfileId: fwdProfile,
                    fromE164: fwdFrom,
                    toE164: fromE164,
                    text: stopReplyText(true, businessDefaultLang === "es" ? "es" : "en"),
                    idempotencyKey: stopEventId
                      ? `${stopEventId}:compliance-stop`
                      : `${job.id}:explicit-stop`
                  });
                  if (!confirm.ok) throw new Error(`explicit_stop_reply:${confirm.status}`);
                }
              }
            }
            await supabase.rpc("complete_sms_inbound_job", {
              p_job_id: job.id,
              p_status: "done",
              p_telnyx_outbound_message_id: mid,
              p_rowboat_conversation_id: null,
              p_last_error: "safe_mode_forwarded"
            });
            // The pre-send reserve above already counted this forward
            // against the tenant's monthly pool; no post-send meter call.
            await clearJobReplyCache(supabase, job.id);
            // A forward_owner contact keeps their reply relay in Safe Mode:
            // the Safe-Mode forward above already put the text on the owner's
            // phone (no second "what would you like me to say?" SMS), so just
            // record the routable prompt. Best-effort + idempotent on job id;
            // the webhook's relay path runs in Safe Mode too. Notify-only
            // creates no relay prompt: the forward above is the owner
            // notification, and nothing is staged for a customer send.
            if (!job.staff_kind && !notifyOnly.enabled) {
              const { data: smContact } = await supabase
                .from("contacts")
                .select("sms_reply_mode")
                .eq("business_id", job.business_id)
                .or(`customer_e164.eq.${fromE164},alias_e164s.cs.{${fromE164}}`)
                .maybeSingle();
              const smMode = resolveSmsReplyMode(
                (smContact as { sms_reply_mode?: unknown } | null)?.sms_reply_mode
              );
              if (smMode === "forward_owner") {
                const { error: smPromptErr } = await supabase
                  .from("sms_owner_reply_prompts")
                  .insert({
                    business_id: job.business_id,
                    customer_e164: fromE164,
                    inbound_job_id: job.id,
                    inbound_text: userText.slice(0, 1000)
                  });
                if (smPromptErr && (smPromptErr as { code?: string }).code !== "23505") {
                  console.error("safe mode forward_owner prompt insert", smPromptErr);
                }
              }
            }
            await telemetryRecord(supabase, "sms_worker_safe_mode_forwarded", {
              job_id: job.id,
              business_id: job.business_id
            });
          } catch (e) {
            // Release the pre-send reserve BEFORE the retry / dead-letter
            // decision (PO review, PR #2206): a Telnyx reject never
            // released it, so every retry re-reserved and each failed
            // attempt burned another slot off the tenant's monthly pool.
            // Mirrors the Rowboat reply path below, which releases before
            // status update so a retry can re-reserve cleanly. The Telnyx
            // Idempotency-Key dedupes the replayed send itself, and the
            // retry's fresh reserve counts the one text that goes out.
            const { error: fwdRelErr } = await supabase.rpc(
              "release_sms_outbound_slot",
              {
                p_business_id: job.business_id,
                // A bonus-sourced reserve consumed purchased texts; give
                // them back when the Telnyx send failed after the reserve.
                p_refund_bonus: forwardReserve?.source === "bonus" || forwardReserve?.source === "split",
                p_text_units: forwardUnits,
                ...(typeof forwardReserve?.charge_id === "string"
                  ? { p_charge_id: forwardReserve.charge_id }
                  : {})
              }
            );
            if (fwdRelErr) console.error("release_sms_outbound_slot", fwdRelErr);
            const msg = e instanceof Error ? e.message : String(e);
            console.error("sms_worker safe mode forward", msg);
            // Bound the retry budget just like the Rowboat error path below,
            // a persistently-failing forward (bad number, Telnyx outage, etc.)
            // would otherwise burn worker capacity on every cron tick forever.
            if (job.attempt_count >= MAX_ATTEMPTS) {
              await supabase.rpc("complete_sms_inbound_job", {
                p_job_id: job.id,
                p_status: "dead_letter",
                p_telnyx_outbound_message_id: null,
                p_rowboat_conversation_id: null,
                p_last_error: `safe_mode_forward:${msg}`.slice(0, 2000)
              });
              await clearJobReplyCache(supabase, job.id);
            } else {
              await supabase
                .from("sms_inbound_jobs")
                .update({
                  status: "pending",
                  processing_started_at: null,
                  last_error: `safe_mode_forward:${msg}`.slice(0, 2000),
                  updated_at: new Date().toISOString()
                })
                .eq("id", job.id);
            }
            await telemetryRecord(supabase, "sms_worker_safe_mode_forward_failed", {
              job_id: job.id,
              business_id: job.business_id,
              error: msg
            });
            await systemLog(supabase, {
              businessId: job.business_id,
              source: "sms_worker",
              level: job.attempt_count >= MAX_ATTEMPTS ? "error" : "warn",
              event: "sms_safe_mode_forward_failed",
              message: msg,
              payload: { job_id: job.id, attempt: job.attempt_count }
            });
          }
          processed += 1;
          continue;
        }
      }
    }

    // Opt-in "client replied" owner alert (KYP, Jul 20 2026): deterministic,
    // fired the moment a claimed job is identified as a customer inbound,
    // BEFORE the reply branches, so flow-suppressed inbounds, tapbacks, and
    // bare "1" replies alert too. Runs AFTER the kill-switch/Safe-Mode gate
    // (a Safe-Mode forward already put the text on the owner's phone
    // verbatim). Gated on notification_preferences.customer_reply_alerts
    // (default false), deduped per job across retry claims, per-contact
    // coalesced, forward_owner contacts skipped inside the helper.
    // Best-effort: never touches the reply pipeline.
    if (!job.staff_kind) {
      await sendCustomerReplyAlert(supabase, {
        businessId: job.business_id,
        contactE164: fromE164,
        inboundPreview: userText.slice(0, 200),
        jobId: job.id,
        notifyUrl: `${supabaseUrl}/functions/v1/notifications`,
        bearer: serviceKey,
        forceNotifyOnly: notifyOnly.enabled
      });
    }

    // Gina Consul, Nov 12 ("Stop texting me."): decide an explicit stop
    // before the classifier and before any coworker reply. The production
    // job reached Rowboat, which answered in her voice ("Please stop
    // messaging me. I have removed you from our list...") and wrote neither
    // the opt-out nor the do-not-contact flag. STOP keywords never reach
    // this worker. A staff text must not flag the owner.
    const explicitStop =
      !job.staff_kind && fromE164 !== "" && matchesExplicitStopRequest(userText);
    // Anything the regex does not catch still goes through the review.
    // The status is inspected: the old call awaited the post and dropped
    // the result, which is how a failed review still produced a "removed
    // you" reply (Susan Nelson, Nov 4).
    let dncReview: DoNotContactPostResult | null = null;
    // Notify-only means no AI turn for this inbound at all, so the
    // classifier review is skipped too; an explicit-stop regex hit
    // still settles below because compliance handling is not optional.
    if (!explicitStop && !notifyOnly.enabled && !job.staff_kind && fromE164 && userText.trim()) {
      const platformBase =
        Deno.env.get("PLATFORM_PUBLIC_BASE_URL") ??
        Deno.env.get("AIFLOW_PLATFORM_URL") ??
        OWNER_SMS_PLATFORM_URL ??
        Deno.env.get("NEXT_PUBLIC_APP_URL") ??
        "";
      try {
        dncReview = await postDoNotContactReviewWithRetry({
          platformBaseUrl: platformBase,
          bearer: Deno.env.get("INTERNAL_CRON_SECRET") ?? "",
          body: {
            source: "sms",
            businessId: job.business_id,
            phoneE164: fromE164,
            message: userText,
            sourceId: job.id
          }
        });
      } catch (err) {
        console.error("do_not_contact sms", err);
        dncReview = "failed";
      }
    }

    // A regex explicit stop still runs the classifier (Daniel P Milton,
    // Dec 4 audit): the review route settles the intent first, and a
    // wants_human, not_now, no_reply, or needs_review verdict means this
    // is not a stop at all, so nothing is opted out and the text takes
    // the normal path below. The route already alerted the owner. A
    // failed or skipped review falls back to the local apply inside
    // ensureStop, exactly as the webhook does. A job that reaches here
    // is a second copy or a webhook-side failure, so this is the backstop.
    let stopStands = explicitStop;
    if (explicitStop) {
      const platformBase =
        Deno.env.get("PLATFORM_PUBLIC_BASE_URL") ??
        Deno.env.get("AIFLOW_PLATFORM_URL") ??
        OWNER_SMS_PLATFORM_URL ??
        Deno.env.get("NEXT_PUBLIC_APP_URL") ??
        "";
      let stopDnc: "remote" | "local" | "local_failed" | "not_a_stop" = "local_failed";
      try {
        stopDnc = await ensureStopIsDoNotContact({
          client: supabase,
          platformBaseUrl: platformBase,
          bearer: Deno.env.get("INTERNAL_CRON_SECRET") ?? "",
          businessId: job.business_id,
          fromE164,
          sourceId: job.id,
          keyword: userText
        });
      } catch (err) {
        console.error("do_not_contact worker explicit stop review", err);
      }
      if (stopDnc === "not_a_stop") {
        stopStands = false;
        await telemetryRecord(supabase, "sms_worker_explicit_stop_not_a_stop", {
          job_id: job.id,
          business_id: job.business_id
        });
      } else if (stopDnc === "remote" || stopDnc === "local") {
        // The flag already stands; the block below still writes the
        // carrier opt-out before the confirmation.
        dncReview = "flagged";
      }
    }

    // Fixed confirmation only, and only after both writes. The webhook
    // handles the same text before wait-resume; a job that reaches here is
    // a second copy or a webhook-side failure. On a write failure the job
    // stays pending for a bounded retry with no reply yet, and only out of
    // budget does it close with a neutral acknowledgment that promises nothing.
    if (stopStands || dncReview === "flagged") {
      // Both records, then the reply. A review that already flagged wrote
      // the do-not-contact flag but not the carrier opt-out; the opt-out
      // still has to land before the confirmation, or later automated
      // sends that only check sms_is_opted_out would keep going.
      let optOutOk = false;
      let dncOk = dncReview === "flagged";
      if (fromE164) {
        try {
          const { error: optErr } = await supabase.rpc("sms_set_opt_out", {
            p_business_id: job.business_id,
            p_sender_e164: fromE164,
            p_kind: "stop"
          });
          if (optErr) {
            console.error("sms_set_opt_out (worker explicit stop)", optErr);
          } else {
            optOutOk = true;
            if (!dncOk) {
              const applied = await applyDoNotContact(supabase, {
                businessId: job.business_id,
                phoneE164: fromE164,
                source: "sms",
                sourceId: job.id,
                quote: userText,
                reason: "asked not to be contacted"
              });
              dncOk = applied.ok;
            }
          }
        } catch (err) {
          console.error("do_not_contact worker explicit stop", err);
        }
      }
      const persisted = optOutOk && dncOk;
      if (!persisted && job.attempt_count < MAX_ATTEMPTS) {
        await supabase
          .from("sms_inbound_jobs")
          .update({
            status: "pending",
            processing_started_at: null,
            last_error: "dnc_persist_failed",
            updated_at: new Date().toISOString()
          })
          .eq("id", job.id);
        await telemetryRecord(supabase, "sms_worker_explicit_stop_dnc_failed", {
          job_id: job.id,
          business_id: job.business_id,
          dnc_review: dncReview ?? "none"
        });
        processed += 1;
        continue;
      }
      // Fixed texts only, no model: the confirmation goes out exactly
      // when persistence succeeded, and the neutral acknowledgment when
      // it did not and the retry budget is spent.
      const stopEventId = (() => {
        const data = (job.payload as { data?: { id?: unknown } } | null)?.data;
        return typeof data?.id === "string" ? data.id : "";
      })();
      // Same key the webhook uses, so a race that sends from both sides
      // is one Telnyx message, not two.
      const stopIdem = stopEventId
        ? `${stopEventId}:compliance-stop`
        : `${job.id}:explicit-stop`;
      const stopLocale = businessDefaultLang === "es" ? "es" : "en";
      const stopReplyTextValue = stopReplyText(persisted, stopLocale);
      if (!persisted) {
        await systemLog(supabase, {
          businessId: job.business_id,
          source: "sms_worker",
          level: "error",
          event: "sms_explicit_stop_dnc_failed",
          message: "Explicit stop could not be persisted; closed without claiming removal",
          payload: { job_id: job.id, dnc_review: dncReview ?? "none" }
        });
      }
      const stopApiKey = Deno.env.get("TELNYX_API_KEY") ?? "";
      const { data: stopTset } = await supabase
        .from("business_telnyx_settings")
        .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
        .eq("business_id", job.business_id)
        .maybeSingle();
      const stopProfile =
        (stopTset?.telnyx_messaging_profile_id as string | null)?.trim() ||
        (Deno.env.get("TELNYX_MESSAGING_PROFILE_ID") ?? "");
      const stopFrom =
        (stopTset?.telnyx_sms_from_e164 as string | null)?.trim() ||
        (Deno.env.get("TELNYX_SMS_FROM_E164") ?? "");
      if (stopApiKey && stopProfile && stopFrom && fromE164) {
        const send = await sendOperationalSms(supabase, job.business_id, {
          apiKey: stopApiKey,
          messagingProfileId: stopProfile,
          fromE164: stopFrom,
          toE164: fromE164,
          text: stopReplyTextValue,
          idempotencyKey: stopIdem
        });
        if (!send.ok) {
          console.error("explicit-stop reply", send.status, send.body.slice(0, 300));
          // A failed confirmation is a transient send failure, not a DNC
          // failure: the flag already stands, so retry the send, not the
          // review. Out of budget it closes done; the contact is already
          // flagged and the owner was already alerted.
          if (job.attempt_count < MAX_ATTEMPTS) {
            await supabase
              .from("sms_inbound_jobs")
              .update({
                status: "pending",
                processing_started_at: null,
                last_error: `explicit_stop_reply:${send.status}`.slice(0, 2000),
                updated_at: new Date().toISOString()
              })
              .eq("id", job.id);
            await telemetryRecord(supabase, "sms_worker_explicit_stop_reply_failed", {
              job_id: job.id,
              business_id: job.business_id,
              status: send.status
            });
            processed += 1;
            continue;
          }
        }
      } else {
        console.warn("explicit-stop reply without Telnyx send config; closing without a reply");
      }
      await supabase.rpc("complete_sms_inbound_job", {
        p_job_id: job.id,
        p_status: "done",
        p_telnyx_outbound_message_id: null,
        p_rowboat_conversation_id: null,
        p_last_error: persisted ? "dnc_confirmed" : "dnc_failed_neutral_ack"
      });
      await clearJobReplyCache(supabase, job.id);
      if (fromE164 && !job.staff_kind) {
        const { error: stampErr } = await supabase
          .from("sms_inbound_jobs")
          .update({ customer_e164: fromE164 })
          .eq("id", job.id)
          .is("customer_e164", null);
        if (stampErr) {
          console.error("explicit-stop customer_e164 stamp", stampErr);
        }
        const { error: memErr } = await supabase.rpc("record_customer_interaction", {
          p_business_id: job.business_id,
          p_customer_e164: fromE164,
          p_channel: "sms",
          p_display_name: null
        });
        if (memErr) {
          console.error("record_customer_interaction (explicit stop sms)", memErr);
        }
        await detectAndPersistCustomerLanguage({
          supabase,
          businessId: job.business_id,
          customerE164: fromE164,
          text: inboundPayloadText(payload),
          defaultLanguage: businessDefaultLang,
          supported: businessSupportedLangs
        });
      }
      await telemetryRecord(supabase, "sms_worker_explicit_stop", {
        job_id: job.id,
        business_id: job.business_id,
        persisted
      });
      processed += 1;
      continue;
    }

    // Business-wide notify-only gate. This is the worker-side backstop
    // for every path that can still produce a default reply here: the
    // normal Rowboat turn, a wait_for_reply resume that did not own the
    // turn, a coalesced burst, a backstop-reopened row, a Safe Mode
    // deferral that fell through, and a fallback-closed suppressed row
    // the branch below would requeue for a reply. It sits after the
    // Safe Mode forward, the owner alert, and explicit-stop compliance,
    // and before the intent/hold branches and the AiFlow suppression
    // branch, so the owner is paged once and no requeue or reopen
    // below can resurrect a reply. The owner was already paged once
    // above (forced, deduped, coalesced); a Safe Mode forward that
    // succeeded already put the text on the owner's phone and never
    // reaches here. Flow runs, cadence parks, and scheduled outbound
    // are untouched: only this inbound job closes, with no AI turn and
    // no customer send.
    if (!job.staff_kind && (notifyOnly.enabled || notifyOnly.readFailed)) {
      const decision = decideSmsNotifyOnlyInbound({
        enabled: notifyOnly.enabled,
        staffKind: job.staff_kind,
        path: multiPartBurst
          ? "coalesced_burst"
          : job.suppress_reply
            ? "fallback_requeue"
            : "default_rowboat"
      });
      if (notifyOnly.readFailed && job.attempt_count < MAX_ATTEMPTS) {
        // Mode unknown: hand the job back bounded rather than guessing
        // either way. A later claim re-reads the setting; the owner
        // alert above already fired under the normal opt-in rules.
        await supabase
          .from("sms_inbound_jobs")
          .update({
            status: "pending",
            processing_started_at: null,
            last_error: "notify_only_read_failed",
            updated_at: new Date().toISOString()
          })
          .eq("id", job.id)
          .eq("status", "processing");
        await telemetryRecord(supabase, "sms_worker_notify_only_read_failed", {
          job_id: job.id,
          business_id: job.business_id,
          attempt: job.attempt_count
        });
        processed += 1;
        continue;
      }
      if (notifyOnly.readFailed) {
        // Out of retry budget with the mode still unknown: page the
        // owner forced (dedupe/coalesce still bound it to once) and
        // close without a reply. Silence plus no reply is the one
        // outcome notify-only exists to prevent.
        await sendCustomerReplyAlert(supabase, {
          businessId: job.business_id,
          contactE164: fromE164,
          inboundPreview: userText.slice(0, 200),
          jobId: job.id,
          notifyUrl: `${supabaseUrl}/functions/v1/notifications`,
          bearer: serviceKey,
          forceNotifyOnly: true
        });
      }
      await supabase.rpc("complete_sms_inbound_job", {
        p_job_id: job.id,
        p_status: "done",
        p_telnyx_outbound_message_id: null,
        p_rowboat_conversation_id: null,
        p_last_error: notifyOnly.readFailed ? "notify_only_read_failed" : "notify_only_sms"
      });
      await clearJobReplyCache(supabase, job.id);
      if (fromE164) {
        const { error: stampErr } = await supabase
          .from("sms_inbound_jobs")
          .update({ customer_e164: fromE164 })
          .eq("id", job.id)
          .is("customer_e164", null);
        if (stampErr) console.error("notify-only customer_e164 stamp", stampErr);
        const { error: memErr } = await supabase.rpc("record_customer_interaction", {
          p_business_id: job.business_id,
          p_customer_e164: fromE164,
          p_channel: "sms",
          p_display_name: null
        });
        if (memErr) console.error("record_customer_interaction (notify-only sms)", memErr);
      }
      await telemetryRecord(supabase, "sms_worker_notify_only", {
        job_id: job.id,
        business_id: job.business_id,
        suppress_customer_reply: decision.suppressCustomerReply,
        read_failed: notifyOnly.readFailed
      });
      processed += 1;
      continue;
    }

    // An intent verdict pauses the AI reply for this thread (Daniel P
    // Milton, Dec 4 audit): the review route already alerted the owner,
    // and the model must not answer a person who asked for a human, asked
    // to pause, asked for no reply, or could not be settled. The job
    // closes done with no send, the same quiet close as a suppressed
    // turn. A "failed" or "skipped" review does not pause: the text was
    // not settled, so the normal path answers it.
    const intentPausesReply =
      dncReview === "wants_human" ||
      dncReview === "not_now" ||
      dncReview === "no_reply" ||
      dncReview === "needs_review" ||
      (explicitStop && !stopStands);
    if (!job.staff_kind && intentPausesReply) {
      await supabase.rpc("complete_sms_inbound_job", {
        p_job_id: job.id,
        p_status: "done",
        p_telnyx_outbound_message_id: null,
        p_rowboat_conversation_id: null,
        p_last_error: "intent_paused_reply"
      });
      await clearJobReplyCache(supabase, job.id);
      if (fromE164) {
        const { error: stampErr } = await supabase
          .from("sms_inbound_jobs")
          .update({ customer_e164: fromE164 })
          .eq("id", job.id)
          .is("customer_e164", null);
        if (stampErr) {
          console.error("intent pause customer_e164 stamp", stampErr);
        }
        const { error: memErr } = await supabase.rpc("record_customer_interaction", {
          p_business_id: job.business_id,
          p_customer_e164: fromE164,
          p_channel: "sms",
          p_display_name: null
        });
        if (memErr) {
          console.error("record_customer_interaction (intent pause sms)", memErr);
        }
      }
      await telemetryRecord(supabase, "sms_worker_intent_paused_reply", {
        job_id: job.id,
        business_id: job.business_id,
        intent: dncReview ?? "explicit_stop_not_a_stop"
      });
      processed += 1;
      continue;
    }

    // Angry complaints and partner-portal reminders get no AI reply and no
    // emoji. The owner is paged so a person handles it.
    const inboundHold = !job.staff_kind ? classifyInboundHold(userText) : null;
    if (inboundHold && fromE164) {
      await escalateToHuman(supabase, {
        businessId: job.business_id,
        contactE164: fromE164,
        reason: inboundHold.reason,
        intent: inboundHold.kind,
        inboundPreview: userText.slice(0, 300),
        notifyUrl: `${supabaseUrl}/functions/v1/notifications`,
        bearer: serviceKey
      });
      await supabase.rpc("complete_sms_inbound_job", {
        p_job_id: job.id,
        p_status: "done",
        p_telnyx_outbound_message_id: null,
        p_rowboat_conversation_id: null,
        p_last_error: inboundHold.kind
      });
      await clearJobReplyCache(supabase, job.id);
      const { error: holdStampErr } = await supabase
        .from("sms_inbound_jobs")
        .update({ customer_e164: fromE164 })
        .eq("id", job.id)
        .is("customer_e164", null);
      if (holdStampErr) console.error("hold-for-owner customer_e164 stamp", holdStampErr);
      const { error: holdMemErr } = await supabase.rpc("record_customer_interaction", {
        p_business_id: job.business_id,
        p_customer_e164: fromE164,
        p_channel: "sms",
        p_display_name: null
      });
      if (holdMemErr) console.error("record_customer_interaction (hold for owner)", holdMemErr);
      await telemetryRecord(supabase, "sms_worker_held_for_owner", {
        job_id: job.id,
        business_id: job.business_id,
        kind: inboundHold.kind
      });
      processed += 1;
      continue;
    }

    // AiFlow suppression: a matched flow with options.suppressDefaultReply owns
    // the response to this inbound (either a newly queued run, or a parked
    // wait_for_reply whose flow set that flag), so skip the normal Coworker
    // reply (no Rowboat call, no outbound send). A cadence wait without the
    // flag still captures the reply for no_reply gating, then this worker
    // answers. This runs AFTER the kill-switch/Safe-Mode gate so
    // a suppressed lead in Safe Mode is still forwarded to the owner above; only
    // the AI auto-reply is suppressed. The job is marked done for the audit
    // trail; the AiFlow run was enqueued separately by the webhook.
    if (job.suppress_reply) {
      // Hand an unsuppressed row back to pending for a normal reply.
      const requeueUnsuppressed = async (): Promise<void> => {
        const { error: requeueErr } = await supabase
          .from("sms_inbound_jobs")
          .update({
            status: "pending",
            suppress_reply: false,
            last_error: null,
            processing_started_at: null,
            reply_not_before: null,
            attempt_count: Math.max(0, job.attempt_count - 1),
            updated_at: new Date().toISOString()
          })
          .eq("id", job.id)
          .eq("status", "processing");
        if (requeueErr) console.error("suppressed job requeue", requeueErr);
        await telemetryRecord(supabase, "sms_worker_suppressed_reopened", {
          job_id: job.id,
          business_id: job.business_id
        });
      };
      // A fallback claim can beat the webhook decision: if the webhook has
      // since unsuppressed this row (no flow owns the turn), hand it back
      // to pending for a normal reply instead of closing it suppressed.
      // The claimed row in memory still says suppress_reply true, so
      // re-read. A recorded flow owner always wins over the re-read.
      const { data: freshRow, error: freshErr } = await supabase
        .from("sms_inbound_jobs")
        .select("suppress_reply, suppressing_run_ids, reply_decision_final_at")
        .eq("id", job.id)
        .maybeSingle();
      if (freshErr) {
        // Close suppressed below. A non-final row stays a backstop
        // candidate, so the text still cannot vanish silently.
        console.error("suppressed job re-read", freshErr);
      } else if (
        freshRow &&
        (freshRow as { suppress_reply?: unknown }).suppress_reply === false &&
        (freshRow as { suppressing_run_ids?: unknown }).suppressing_run_ids === null
      ) {
        await requeueUnsuppressed();
        processed += 1;
        continue;
      }
      // Close atomically, only while the row is still suppressed. The
      // re-read above and an unconditional close are not atomic: the
      // webhook can unsuppress (stamping the decision final) between
      // them, and closing then leaves a final, ownerless suppressed row
      // that neither the reopen path nor the backstop would touch. The
      // predicate makes the close itself the check. Zero rows updated
      // means the decision flipped under us: hand the row back for a
      // normal reply instead. A close error leaves the row processing;
      // the stale reclaim requeues it and the decision is re-read then,
      // so the text is delayed, never swallowed.
      const { data: closedRows, error: closeErr } = await supabase
        .from("sms_inbound_jobs")
        .update({
          status: "done",
          last_error: "suppressed_by_ai_flow",
          updated_at: new Date().toISOString()
        })
        .eq("id", job.id)
        .eq("status", "processing")
        .eq("suppress_reply", true)
        .select("id");
      if (closeErr) {
        console.error("suppressed job close", closeErr);
        processed += 1;
        continue;
      }
      if (!Array.isArray(closedRows) || closedRows.length === 0) {
        await requeueUnsuppressed();
        processed += 1;
        continue;
      }
      await clearJobReplyCache(supabase, job.id);
      // The AiFlow owns the reply, but this is still a real inbound from a
      // contact. The normal reply path below denormalizes the sender and bumps
      // the customer-memory counters; since we return early here, do both now so
      // the message shows on the contact page and counts as an interaction.
      // Skip staff (an owner/employee text must never seed a customer profile),
      // suppressed jobs come from the customer path, but guard defensively.
      if (fromE164 && !job.staff_kind) {
        // Stamp the column for rows queued before the webhook started doing it.
        const { error: stampErr } = await supabase
          .from("sms_inbound_jobs")
          .update({ customer_e164: fromE164 })
          .eq("id", job.id)
          .is("customer_e164", null);
        if (stampErr) {
          console.error("suppressed customer_e164 stamp", stampErr);
        }
        const { error: memErr } = await supabase.rpc("record_customer_interaction", {
          p_business_id: job.business_id,
          p_customer_e164: fromE164,
          p_channel: "sms",
          p_display_name: null
        });
        if (memErr) {
          console.error("record_customer_interaction (suppressed sms)", memErr);
        }
        // Language: an AiFlow owning this turn is exactly when a lead answers
        // a flow's question, so their language must be recorded HERE too. Left
        // out, a Spanish reply captured by a flow kept the contact flagged
        // English and every later message stayed English. Best-effort by
        // contract; never blocks the suppressed path.
        await detectAndPersistCustomerLanguage({
          supabase,
          businessId: job.business_id,
          customerE164: fromE164,
          text: inboundPayloadText(payload),
          defaultLanguage: businessDefaultLang,
          supported: businessSupportedLangs
        });
      }
      await telemetryRecord(supabase, "sms_worker_suppressed_ai_flow", {
        job_id: job.id,
        business_id: job.business_id
      });
      processed += 1;
      continue;
    }


    // Third-party lead notifications are machine notices about a lead, not
    // the lead speaking. A suppressing AiFlow above may own intake; otherwise
    // the default coworker must not reply to the alert sender as the buyer.
    // The inbound still lands on the sender timeline for audit.
    if (!job.staff_kind && fromE164 && isLeadNotificationSms(userText)) {
      await supabase.rpc("complete_sms_inbound_job", {
        p_job_id: job.id,
        p_status: "done",
        p_telnyx_outbound_message_id: null,
        p_rowboat_conversation_id: null,
        p_last_error: "suppressed_lead_notification"
      });
      await clearJobReplyCache(supabase, job.id);
      const { error: stampErr } = await supabase
        .from("sms_inbound_jobs")
        .update({ customer_e164: fromE164 })
        .eq("id", job.id)
        .is("customer_e164", null);
      if (stampErr) console.error("lead notification customer_e164 stamp", stampErr);
      const { error: memErr } = await supabase.rpc("record_customer_interaction", {
        p_business_id: job.business_id,
        p_customer_e164: fromE164,
        p_channel: "sms",
        p_display_name: null
      });
      if (memErr) console.error("record_customer_interaction (lead notification sms)", memErr);
      await telemetryRecord(supabase, "sms_worker_suppressed_lead_notification", {
        job_id: job.id,
        business_id: job.business_id
      });
      await systemLog(supabase, {
        businessId: job.business_id,
        source: "sms_worker",
        level: "info",
        event: "sms_lead_notification_suppressed",
        message: `No reply sent to lead-notification sender ${fromE164}`,
        payload: { job_id: job.id, preview: userText.slice(0, 120) }
      });
      processed += 1;
      continue;
    }

    // The tapback and ack branches below both ask "what did we last say to
    // this person?". Memoized so a job pays for that lookup once, and only
    // when a branch actually needs it.
    let latestAssistantLoaded: { text: string | null } | null = null;
    const latestAssistantMessage = async (): Promise<string | null> => {
      latestAssistantLoaded ??= {
        text: await loadLatestAssistantMessage(supabase, job.business_id, fromE164)
      };
      return latestAssistantLoaded.text;
    };
    // Set when a reaction is answered instead of suppressed: the note rides
    // inside the user turn so the model knows what "❤️" is answering.
    let reactionNote: string | null = null;

    // Tapback (Liked/Loved/❤️ “…”) rendered over SMS: a reaction, not a
    // message. Answering one reads as bot noise (a Like answered with "Glad
    // to hear it!"; KYP 2026-07-20, and three hearts in a row each drawing a
    // fresh reply; KYP 2026-07-28), so the generated reply is suppressed
    // platform-wide EXCEPT when the reaction carries something the thread is
    // waiting on:
    //   removal  → always suppressed. Un-reacting is cleanup, never a "no".
    //   question → always answered. "Questioned"/❓ means "I don't follow".
    //   reaction → suppressed unless our last message asked a question, in
    //              which case the reaction IS the answer (👎 means no).
    // Runs AFTER the Safe-Mode/AiFlow gates (a paused tenant's owner forward
    // and a flow that consumed the text already happened) and BEFORE the
    // contact reply-mode branch. Customer jobs only, and only when the
    // inbound carries no photo (a photo with a tapback-shaped caption is a
    // real message). A suppressed tapback is still logged + counted below,
    // exactly like the contact-suppress branch.
    const inboundTapback: Tapback | null =
      !job.staff_kind && inboundImages.length === 0 ? parseTapback(userText) : null;
    if (inboundTapback) {
      const suppress =
        inboundTapback.kind === "removal" ||
        (inboundTapback.kind === "reaction" &&
          !assistantAwaitsAnswer(await latestAssistantMessage()));
      if (suppress) {
        await supabase.rpc("complete_sms_inbound_job", {
          p_job_id: job.id,
          p_status: "done",
          p_telnyx_outbound_message_id: null,
          p_rowboat_conversation_id: null,
          p_last_error: "suppressed_tapback"
        });
        await clearJobReplyCache(supabase, job.id);
        // Same bookkeeping as the other suppression branches: the tapback is
        // a real customer interaction, so stamp the sender and bump counters.
        const { error: stampErr } = await supabase
          .from("sms_inbound_jobs")
          .update({ customer_e164: fromE164 })
          .eq("id", job.id)
          .is("customer_e164", null);
        if (stampErr) {
          console.error("tapback customer_e164 stamp", stampErr);
        }
        const { error: memErr } = await supabase.rpc("record_customer_interaction", {
          p_business_id: job.business_id,
          p_customer_e164: fromE164,
          p_channel: "sms",
          p_display_name: null
        });
        if (memErr) {
          console.error("record_customer_interaction (tapback sms)", memErr);
        }
        await telemetryRecord(supabase, "sms_worker_suppressed_tapback", {
          job_id: job.id,
          business_id: job.business_id,
          kind: inboundTapback.kind
        });
        processed += 1;
        continue;
      }
      reactionNote = formatTapbackAnswerNote(inboundTapback);
    }

    // Bot-vs-bot loop guard (Amy Laidlaw, 2026-08-07): HomeLight's automated
    // number was saved as a customer contact, the coworker replied to its
    // robotic notice, HomeLight's "this phone number is not monitored"
    // auto-responder answered THAT, and the two machines thanked each other
    // every ~30s while each lap fired an urgent owner alert. A loop needs
    // both sides talking, so our side stops: an inbound worded like a
    // do-not-reply notice, repeating the sender's own recent text at
    // machine fidelity, or duplicating a text received seconds earlier
    // (transport duplicate; Amy Laidlaw, 2026-08-19) gets NO generated
    // reply. Customer jobs only, same position and bookkeeping as the
    // tapback branch above. The history lookup runs only when the cheap
    // wording check does not already decide, and a failed lookup fails open
    // to replying, like every other gate here. This is also the backstop for
    // the webhook's own duplicate guard, which misses when the two webhook
    // deliveries overlap (the earlier copy's row not yet inserted when the
    // later copy checks); by claim time both rows always exist.
    if (!job.staff_kind) {
      // Timing/identity ride along so the duplicate-delivery detector can
      // compare insert times; per-contact FIFO claiming means the earlier
      // copy's row always exists (and sorts earlier) by the time this runs.
      const incomingForVerdict = { text: userText, atMs: Date.parse(job.created_at), id: job.id };
      let loopVerdict = autoResponderVerdict([], incomingForVerdict);
      if (!loopVerdict.suppress) {
        try {
          // One query serves the slower detectors: the newest rows feed the
          // identical-repeat and duplicate-delivery checks, and the number
          // of rows that already carry a generated reply feeds the rate
          // breaker. Only the newest few rows are compared (a repeat loop
          // and a duplicate burst are always recent), but replies are
          // counted across the whole fetched window.
          const { data: recentRows } = await supabase
            .from("sms_inbound_jobs")
            .select("id, created_at, payload, assistant_reply_text")
            .eq("business_id", job.business_id)
            .eq("customer_e164", fromE164)
            .neq("id", job.id)
            .gte("created_at", new Date(Date.now() - 60 * 60 * 1000).toISOString())
            .is("deleted_at", null)
            .order("created_at", { ascending: false })
            .limit(40);
          const rows = (recentRows ?? []) as {
            id: string;
            created_at: string;
            payload: unknown;
            assistant_reply_text?: string | null;
          }[];
          const recentInbounds = rows.slice(0, 8).map((r) => {
            const env = r.payload as { data?: { payload?: Record<string, unknown> } };
            return {
              id: r.id,
              atMs: Date.parse(r.created_at),
              text: inboundPayloadText(env?.data?.payload ?? {})
            };
          });
          loopVerdict = autoResponderVerdict(recentInbounds, incomingForVerdict);
          // The circuit breaker: rate is the one signature a loop cannot
          // avoid. Catches bot-vs-bot loops where the OTHER side varies its
          // wording every lap, which slips both content detectors above.
          if (!loopVerdict.suppress) {
            const repliesInWindow = rows.filter(
              (r) => typeof r.assistant_reply_text === "string" && r.assistant_reply_text.length > 0
            ).length;
            if (isReplyFlood(repliesInWindow)) {
              loopVerdict = { suppress: true, reason: "reply_flood" };
            }
          }
        } catch (err) {
          console.error("auto-responder history lookup failed", err);
        }
      }
      if (loopVerdict.suppress) {
        await supabase.rpc("complete_sms_inbound_job", {
          p_job_id: job.id,
          p_status: "done",
          p_telnyx_outbound_message_id: null,
          p_rowboat_conversation_id: null,
          p_last_error: `suppressed_auto_responder:${loopVerdict.reason}`
        });
        await clearJobReplyCache(supabase, job.id);
        // The inbound is still a real message on the thread: stamp the
        // sender and bump counters so the dashboard shows what arrived even
        // though nothing was said back.
        const { error: stampErr } = await supabase
          .from("sms_inbound_jobs")
          .update({ customer_e164: fromE164 })
          .eq("id", job.id)
          .is("customer_e164", null);
        if (stampErr) {
          console.error("auto-responder customer_e164 stamp", stampErr);
        }
        const { error: memErr } = await supabase.rpc("record_customer_interaction", {
          p_business_id: job.business_id,
          p_customer_e164: fromE164,
          p_channel: "sms",
          p_display_name: null
        });
        if (memErr) {
          console.error("record_customer_interaction (auto-responder sms)", memErr);
        }
        await telemetryRecord(supabase, "sms_worker_suppressed_auto_responder", {
          job_id: job.id,
          business_id: job.business_id,
          reason: loopVerdict.reason
        });
        await systemLog(supabase, {
          businessId: job.business_id,
          source: "sms_worker",
          level: "warn",
          event: "sms_auto_responder_suppressed",
          message: `No reply sent to ${fromE164}: ${loopVerdict.reason}`,
          payload: { job_id: job.id, preview: userText.slice(0, 120) }
        });
        processed += 1;
        continue;
      }
    }

    // Bare acknowledgments ("Ok", "Okay 👍", "Thanks") get NO generated
    // reply, answering every closing filler reads as bot noise and burns a
    // metered SMS per turn (Truly, Jul 21 2026: four consecutive "Ok"s each
    // drew a fresh "Acknowledged!"). ONLY when the assistant's latest
    // message did not end in a question, an "Ok" answering "Does noon
    // work?" is an answer and still gets its confirmation turn, and only
    // when a prior assistant message EXISTS (a first-contact "Ok" is
    // ambiguous; reply as before). Lookup errors fail open to replying.
    // Same guards and bookkeeping as the tapback branch above.
    if (
      !job.staff_kind &&
      inboundImages.length === 0 &&
      isBareAcknowledgmentText(userText) &&
      assistantMessageStandsAlone(await latestAssistantMessage())
    ) {
      await supabase.rpc("complete_sms_inbound_job", {
        p_job_id: job.id,
        p_status: "done",
        p_telnyx_outbound_message_id: null,
        p_rowboat_conversation_id: null,
        p_last_error: "suppressed_ack"
      });
      await clearJobReplyCache(supabase, job.id);
      const { error: stampErr } = await supabase
        .from("sms_inbound_jobs")
        .update({ customer_e164: fromE164 })
        .eq("id", job.id)
        .is("customer_e164", null);
      if (stampErr) {
        console.error("ack customer_e164 stamp", stampErr);
      }
      const { error: memErr } = await supabase.rpc("record_customer_interaction", {
        p_business_id: job.business_id,
        p_customer_e164: fromE164,
        p_channel: "sms",
        p_display_name: null
      });
      if (memErr) {
        console.error("record_customer_interaction (ack sms)", memErr);
      }
      await telemetryRecord(supabase, "sms_worker_suppressed_ack", {
        job_id: job.id,
        business_id: job.business_id
      });
      processed += 1;
      continue;
    }

    // An emoji-only reply that survived the branch above is answering a
    // question we just asked ("Does noon work?" → "🙂‍↕️"), or is a thumbs
    // down, which is never swallowed. Either way the glyph alone does not
    // say which question it answers, and a meaningless one ("🐬") invites a
    // guess, so the same note the tapback branch attaches rides along.
    if (
      !reactionNote &&
      !job.staff_kind &&
      inboundImages.length === 0 &&
      isEmojiOnlyText(userText) &&
      assistantAwaitsAnswer(await latestAssistantMessage())
    ) {
      reactionNote = formatEmojiOnlyAnswerNote(userText);
    }

    // Per-contact reply mode (contacts.sms_reply_mode). Runs AFTER the AiFlow
    // suppress_reply branch so an AiFlow that owns the reply is untouched, and
    // only for customer jobs (staff texting keeps the internal assistant).
    //   suppress      → no default Coworker reply; the inbound is still logged
    //                   and still bumps the contact's interaction counters.
    //   forward_owner → additionally forward the text to the owner's cell with
    //                   "What would you like me to say?" and record a pending
    //                   prompt so the owner's reply is relayed to the customer
    //                   (telnyx-sms-inbound resolves it). Missing forward
    //                   config degrades to plain suppress, never a default
    //                   reply the owner asked us not to send.
    if (!job.staff_kind) {
      const { data: contactRow } = await supabase
        .from("contacts")
        .select("display_name, sms_reply_mode")
        .eq("business_id", job.business_id)
        .or(`customer_e164.eq.${fromE164},alias_e164s.cs.{${fromE164}}`)
        .maybeSingle();
      const replyMode = resolveSmsReplyMode(
        (contactRow as { sms_reply_mode?: unknown } | null)?.sms_reply_mode
      );
      if (replyMode !== "auto") {
        let forwarded = false;
        if (replyMode === "forward_owner") {
          const apiKey = Deno.env.get("TELNYX_API_KEY") ?? "";
          const { data: fwdRow } = await supabase
            .from("business_telnyx_settings")
            .select("forward_to_e164, telnyx_messaging_profile_id, telnyx_sms_from_e164")
            .eq("business_id", job.business_id)
            .maybeSingle();
          const fwd = fwdRow as
            | {
                forward_to_e164?: string | null;
                telnyx_messaging_profile_id?: string | null;
                telnyx_sms_from_e164?: string | null;
              }
            | null;
          const ownerCell = normalizeE164(fwd?.forward_to_e164 ?? "");
          const fwdProfile =
            (fwd?.telnyx_messaging_profile_id ?? "").trim() ||
            (Deno.env.get("TELNYX_MESSAGING_PROFILE_ID") ?? "");
          const fwdFrom =
            (fwd?.telnyx_sms_from_e164 ?? "").trim() ||
            (Deno.env.get("TELNYX_SMS_FROM_E164") ?? "");
          if (apiKey && fwdProfile && ownerCell) {
            // Prompt row FIRST, and the send is GATED on it existing: an
            // owner prompted without a prompt row would reply into the void,
            // or worse, the webhook would attach their text to a DIFFERENT
            // customer's newest pending prompt. Idempotent on inbound_job_id
            // (a worker retry re-hits the unique index → duplicate is fine).
            const { error: promptErr } = await supabase
              .from("sms_owner_reply_prompts")
              .insert({
                business_id: job.business_id,
                customer_e164: fromE164,
                inbound_job_id: job.id,
                inbound_text: userText.slice(0, 1000)
              });
            const promptFailed =
              Boolean(promptErr) && (promptErr as { code?: string }).code !== "23505";
            if (promptFailed) {
              console.error("sms_owner_reply_prompts insert", promptErr);
              // Transient DB failure: bounded retry WITHOUT texting the owner.
              if (job.attempt_count < MAX_ATTEMPTS) {
                await supabase
                  .from("sms_inbound_jobs")
                  .update({
                    status: "pending",
                    processing_started_at: null,
                    last_error: "contact_forward_owner:prompt_insert_failed",
                    updated_at: new Date().toISOString()
                  })
                  .eq("id", job.id);
                await telemetryRecord(supabase, "sms_worker_contact_forward_retry", {
                  job_id: job.id,
                  business_id: job.business_id,
                  stage: "prompt_insert"
                });
                processed += 1;
                continue;
              }
              // Out of retry budget: fall through and close the job out as
              // suppressed, no owner SMS without a routable prompt.
            } else {
              const customerLabel =
                (contactRow as { display_name?: string | null } | null)?.display_name?.trim() ||
                fromE164;
              const send = await sendQuotaReservedSms(supabase, job.business_id, {
                apiKey,
                messagingProfileId: fwdProfile,
                fromE164: fwdFrom,
                toE164: ownerCell,
                text: buildOwnerReplyPromptSms({ customerLabel, inboundText: userText }),
                // Keyed on the job so worker retries never double-text the owner.
                idempotencyKey: `${job.id}:owner-reply-prompt`
              }, { surface: "owner_reply_prompt" });
              if (!send.ok) {
                console.error(
                  "contact forward_owner send",
                  send.capped ? "monthly_sms_limit" : send.status,
                  send.body.slice(0, 300)
                );
                // Transient send failure: bounded retry like the Safe-Mode
                // forward path, so the owner doesn't silently miss the message.
                // A cap refusal never retries: it would re-hit the cap, so
                // it falls through to the orphan-prompt delete below.
                if (!send.capped && job.attempt_count < MAX_ATTEMPTS) {
                  await supabase
                    .from("sms_inbound_jobs")
                    .update({
                      status: "pending",
                      processing_started_at: null,
                      last_error: `contact_forward_owner:telnyx_${send.status}`.slice(0, 2000),
                      updated_at: new Date().toISOString()
                    })
                    .eq("id", job.id);
                  await telemetryRecord(supabase, "sms_worker_contact_forward_retry", {
                    job_id: job.id,
                    business_id: job.business_id,
                    stage: "telnyx_send",
                    status: send.status
                  });
                  processed += 1;
                  continue;
                }
                // Out of retry budget: the owner never received the prompt,
                // so the row must not stay routable, an unanswered orphan
                // would relay the owner's NEXT unrelated text to this
                // customer. Delete it, then close the job out as suppressed,
                // still no default reply.
                const { error: orphanErr } = await supabase
                  .from("sms_owner_reply_prompts")
                  .delete()
                  .eq("inbound_job_id", job.id)
                  .is("answered_at", null);
                if (orphanErr) {
                  console.error("contact forward_owner orphan prompt delete", orphanErr);
                }
              } else {
                forwarded = true;
              }
            }
          } else {
            await systemLog(supabase, {
              businessId: job.business_id,
              source: "sms_worker",
              level: "warn",
              event: "sms_contact_forward_unconfigured",
              message:
                "Contact is set to forward-to-owner but no forwarding number / Telnyx env is configured; suppressing only",
              payload: { job_id: job.id }
            });
          }
        }
        await supabase.rpc("complete_sms_inbound_job", {
          p_job_id: job.id,
          p_status: "done",
          p_telnyx_outbound_message_id: null,
          p_rowboat_conversation_id: null,
          p_last_error: forwarded ? "contact_forward_owner" : "suppressed_by_contact"
        });
        await clearJobReplyCache(supabase, job.id);
        // Same bookkeeping as the AiFlow-suppressed branch: the inbound is a
        // real customer message, so stamp the sender and bump the counters.
        const { error: stampErr } = await supabase
          .from("sms_inbound_jobs")
          .update({ customer_e164: fromE164 })
          .eq("id", job.id)
          .is("customer_e164", null);
        if (stampErr) {
          console.error("contact mode customer_e164 stamp", stampErr);
        }
        const { error: memErr } = await supabase.rpc("record_customer_interaction", {
          p_business_id: job.business_id,
          p_customer_e164: fromE164,
          p_channel: "sms",
          p_display_name: null
        });
        if (memErr) {
          console.error("record_customer_interaction (contact mode sms)", memErr);
        }
        await telemetryRecord(supabase, "sms_worker_contact_reply_mode", {
          job_id: job.id,
          business_id: job.business_id,
          mode: replyMode,
          forwarded
        });
        processed += 1;
        continue;
      }
    }

    const { data: cfg } = await supabase
      .from("business_configs")
      .select("rowboat_project_id, emoji_intensity, lead_follow_up_cadence")
      .eq("business_id", job.business_id)
      .maybeSingle();

    const rawProjectId = cfg?.rowboat_project_id as string | null | undefined;
    const emojiIntensityLine = SMS_EMOJI_INTENSITY_LINE(
      normalizeEmojiIntensity(
        (cfg as { emoji_intensity?: number | null } | null)?.emoji_intensity
      )
    );
    const projectId =
      rawProjectId && String(rawProjectId).length > 0 ? String(rawProjectId) : defaultProjectId;
    const bearer = await bearerFor(job.business_id);

    let rowboatLabel: string | null = null;
    let rowboatProject: string | null = null;
    try {
      rowboatLabel = tenantHostLabel(job.business_id);
      rowboatProject = rowboatProjectLabel(projectId);
    } catch {
      // An id that cannot go in a URL is the same as Rowboat not configured:
      // the job dead-letters below.
    }

    if (!projectId || !bearer || !rowboatLabel || !rowboatProject) {
      await supabase.rpc("complete_sms_inbound_job", {
        p_job_id: job.id,
        p_status: "dead_letter",
        p_telnyx_outbound_message_id: null,
        p_rowboat_conversation_id: null,
        p_last_error: "missing_rowboat_project_or_bearer"
      });
      await clearJobReplyCache(supabase, job.id);
      await systemLog(supabase, {
        businessId: job.business_id,
        source: "sms_worker",
        level: "error",
        event: "sms_rowboat_not_configured",
        message: "Inbound SMS dead-lettered: Rowboat project id / bearer missing",
        payload: { job_id: job.id }
      });
      processed += 1;
      continue;
    }

    const chatUrl = template
      .replace(/\{businessId\}/g, rowboatLabel)
      .replace(/\{projectId\}/g, rowboatProject);

    const { data: threadRow } = await supabase
      .from("sms_rowboat_threads")
      .select("rowboat_conversation_id, rowboat_state, brand")
      .eq("business_id", job.business_id)
      .eq("customer_e164", fromE164)
      .maybeSingle();

    const thread = threadRow as ThreadRow | null;

    // Resolved brand key for this turn (per-conversation brand
    // separation, PR 2). Set in the customer branch below and passed to
    // the continuation persist, so later turns re-resolve from the live
    // evidence with the stored brand as the sticky fallback.
    let conversationBrand: string | null = null;

    // Staff texts (owner/team) get the internal-assistant persona, never the
    // customer lead-intake script, and never a customer-memory profile.
    const isStaff = Boolean(job.staff_kind);
    // Whether this contact has an upcoming booking (booked or rescheduled)
    // right now, for the send-time presence guard. Set in the customer
    // branch from the booking fetch the preamble already made; a canceled
    // booking does not count (its line is non-null). Null on staff turns
    // and cached re-sends, where the guard fails open.
    let hasUpcomingBooking: boolean | null = null;

    // Always-injected prompt lines (identity / grounded actions /
    // booking pick / quality) live in _shared/sms_prompt_lines.ts so the
    // live-AI e2e suite regression-tests the EXACT production strings
    // (the Derek Schultz call-promise replay). Edit them there.
    const identityLine = SMS_IDENTITY_LINE;
    const groundedActionsLine = SMS_GROUNDED_ACTIONS_LINE;
    const conversationQualityLine = SMS_CONVERSATION_QUALITY_LINE;
    // Date awareness: without this the model cannot resolve "tomorrow at
    // 2pm" into the ISO times the calendar tools require. The clock is
    // the texter's own, pinned per audience in the branches below:
    // recipient turns use the contact zone, staff turns the team member
    // zone, each falling back through location to the business zone.
    // Until a branch pins it, the UTC line stands in.
    // Null only when no zone resolves anywhere. The model does not
    // notice a missing zone on its own, and the UTC date line is a
    // tool clock, not permission to name one.
    let knownZone: string | null = null;
    let dateLine = currentDateTimeLine(new Date());
    let unknownTimezoneLine: string | null = SMS_UNKNOWN_TIMEZONE_LINE;

    // Cached re-sends never start a Rowboat turn, so the mailbox lookup
    // would be pure latency. Staff and customer turns both get the line:
    // an owner texts "send this from Quinn's email" on the staff path.
    const cachedResend = (job.rowboat_reply_cached ?? "").trim().length > 0;
    const mailboxLine = cachedResend ? null : await fetchConnectedMailboxLine(job.business_id);

    let customerPreamble: string;
    // A knowledge document that forbids short booking links keeps calendly.com
    // raw on this reply. Staff turns and cached re-sends leave it false.
    let keepCalendlyRaw = false;
    let availabilityRescheduleUrl: string | null = null;
    let tenantInstructionText = "";
    let availabilityLeadLabel: string | null = null;
    let availabilityQuestionHandled = false;
    // Set only on customer turns: an automation just texted this contact and
    // no Rowboat thread exists yet, and/or the inbound is a reaction we let
    // through (see the block below).
    let flowAnswerNote: string | null = null;
    if (isStaff) {
      // Internal-assistant mode (mirrors the voice staff persona): the texter
      // is the owner or a team member, so help them like a colleague and skip
      // the customer playbook entirely.
      const staffName = job.staff_name?.trim();
      const role =
        job.staff_kind === "owner" ? "the business owner" : "a member of the team";
      // Staff clock: the texter's own roster zone when they are on the
      // team, else the business zone. Looked up by phone, the same match
      // the webhook used to classify this job as staff. The owner-operator
      // guard below uses this same clock.
      knownZone = resolveSmsTurnTimezone({
        isStaff: true,
        teamMemberTimezone: await fetchStaffMemberTimezone(
          supabase,
          job.business_id,
          fromE164
        ),
        locationTimezone: null,
        businessTimezone
      });
      dateLine = currentDateTimeLine(new Date(), knownZone);
      unknownTimezoneLine = knownZone ? null : SMS_UNKNOWN_TIMEZONE_LINE;
      const staffLines = [
        `You are texting with ${staffName ? `${staffName}, ` : ""}${role}. This person is NOT a customer or a lead.`,
        "Talk to them like a trusted colleague. Do NOT run the customer intake script: never ask them for their name, contact info, address, timeline, or budget, and never try to qualify them. If you know their name, use it.",
        "Help them as their internal assistant: answer questions about the business from what you know, help look something up, take a message for someone on the team, or help them schedule. Keep replies concise and natural for text.",
        // Staff are not customers, do not create or edit a customer profile
        // for their number.
        "Do NOT use the customer CRM tools (customer_lookup_by_phone, customer_set_display_name, customer_append_pinned_note, customer_set_birthday) on this texter.",
        identityLine,
        groundedActionsLine,
        // Staff compose outbound customer texts, so the no-phantom-visit
        // rule rides here too (KYP Ads / Maryam, 2026-11-26).
        SMS_NO_PHYSICAL_PRESENCE_LINE,
        // Staff compose outbound customer texts, so the no-unbacked-call
        // rule rides here too (Joseph Fellenz, 2026-12-03).
        SMS_NO_CALL_CLAIM_LINE,
        // Staff ask the assistant to compose outbound customer texts, so the
        // timezone rule applies here too (the Ayanna "3:00 PM" confirmation
        // was owner-initiated).
        SMS_TIMEZONE_LINE,
        ...(unknownTimezoneLine ? [unknownTimezoneLine] : []),
        // Staff-composed texts carry timing too, so the passed-window rule
        // rides here as well (Amy/Kolton, Jul 31 2026).
        SMS_TIME_HONESTY_LINE,
        // "Let me know when clients text back" flips the toggle instead of
        // becoming an empty promise (KYP, Jul 20 2026).
        SMS_STAFF_NOTIFICATION_SETTINGS_LINE,
        SMS_STAFF_CLAIM_LINE,
        emojiIntensityLine,
        NO_EM_DASH_PROMPT_LINE,
        US_SPELLING_PROMPT_LINE,
        dateLine
      ];
      if (mailboxLine) staffLines.push(mailboxLine);
      customerPreamble = staffLines.join("\n\n");
    } else {
      // Phase 3: customer memory preamble. Pulled from the cross-channel
      // rollup so SMS replies see the same context as voice + dashboard.
      // Cheap if the row doesn't exist (single indexed lookup); preamble
      // is null when there's no summary/pinned content yet, which keeps
      // first-contact SMS exactly as it was pre-Phase-3 (no empty
      // "Customer profile:" header in the prompt).
      // Alias-aware: a number merged into another profile (alias_e164s) must
      // resolve to the surviving row so the merged context follows the texter.
      const { data: memoryRow } = await supabase
        .from("contacts")
        .select(
          "customer_e164, display_name, timezone, summary_md, pinned_md, " +
            "total_interaction_count, last_channel, last_interaction_at, " +
            "preferred_language, language_source, tags, lead_source"
        )
        .eq("business_id", job.business_id)
        .or(`customer_e164.eq.${fromE164},alias_e164s.cs.{${fromE164}}`)
        .maybeSingle();
      // Detect + persist through the shared helper, reusing the contacts row
      // already read above (no second query). The suppressed branch calls the
      // same helper, so a flow-owned turn records language identically.
      // userText is the burst when several bubbles were joined, so a later
      // bubble is what the language detector sees.
      const { detected, threadLanguage: smsThreadLanguage } =
        await detectAndPersistCustomerLanguage({
          supabase,
          businessId: job.business_id,
          customerE164: fromE164,
          text: userText,
          defaultLanguage: businessDefaultLang,
          supported: businessSupportedLangs,
          state: contactLanguageStateFromRow(memoryRow)
        });
      const languageLine = customerLanguageLine({
        detected: detected.language,
        established: smsThreadLanguage,
        defaultLang: businessDefaultLang,
        supported: businessSupportedLangs
      });
      const memoryPreamble =
        memoryRow == null
          ? null
          : buildCustomerPreambleForEdge(memoryRow as unknown as EdgeCustomerMemoryRow);
      // Recipient clock: the texter's own contact zone when one is on
      // file, falling back through location to the business zone. The
      // booking line and the availability guard below use this same
      // clock, so "tomorrow" means the same day everywhere on the turn.
      const contactRow = memoryRow as { timezone?: unknown } | null;
      const contactTimezone =
        typeof contactRow?.timezone === "string" ? contactRow.timezone : null;
      const displayName = (memoryRow as { display_name?: unknown } | null)?.display_name;
      availabilityLeadLabel =
        typeof displayName === "string" && displayName.trim() ? displayName.trim() : fromE164;
      knownZone = resolveSmsTurnTimezone({
        isStaff: false,
        contactTimezone,
        locationTimezone: null,
        businessTimezone
      });
      dateLine = currentDateTimeLine(new Date(), knownZone);
      unknownTimezoneLine = knownZone ? null : SMS_UNKNOWN_TIMEZONE_LINE;
      // Booking-status line: the texter's booking-provider state (upcoming
      // booking, reschedule, recent cancel) so the model can answer "was my
      // reschedule received?" honestly instead of denying what it can't see.
      // Best-effort; null when the tenant has no calendar or the lookup
      // refused, which keeps the preamble byte-identical to pre-feature.
      // Skipped entirely on cached re-sends (Telnyx retries), no Rowboat
      // turn runs there, so the preamble is never used and the platform
      // round-trip would be pure added latency.
      const booking = cachedResend
        ? { line: null, rescheduleUrl: null, status: null }
        : await fetchContactBookingLine(job.business_id, fromE164, knownZone);
      if (!cachedResend) {
        // "unknown" (the lookup failed) maps back to null, so the guard
        // call below passes undefined and fails open (brief 3, fix 4).
        hasUpcomingBooking = hasUpcomingBookingFromStatus(booking.status) ?? null;
      }
      availabilityRescheduleUrl = booking.rescheduleUrl;
      const bookingStatus = booking.line ? `Booking status: ${booking.line}` : null;
      // Knowledge document and soul win over a memory escalation line on
      // this turn, even before the next vault sync rewrites Rowboat's
      // stored instructions. Fail open: a config read error leaves the
      // preamble without the extra line.
      let handlingLine: string | null = null;
      if (!cachedResend) {
        try {
          const handlingConfig = await supabase
            .from("business_configs")
            .select("identity_md, soul_md")
            .eq("business_id", job.business_id)
            .maybeSingle();
          const handlingRow = handlingConfig.data as { identity_md?: unknown; soul_md?: unknown } | null;
          if (!handlingConfig.error && handlingRow) {
            const identityMd = typeof handlingRow.identity_md === "string" ? handlingRow.identity_md : "";
            const soulMd = typeof handlingRow.soul_md === "string" ? handlingRow.soul_md : "";
            // Only when this text is about moving or dropping a booking.
            // An unrelated message must not be told to send a link or to
            // mark the turn as fully handled. userText is the joined burst,
            // so a later bubble is part of the ask.
            handlingLine = inboundAsksToChangeBooking(userText)
              ? directHandlingTurnLine({
                  identityMd,
                  specificInstruction: soulMd,
                  rescheduleUrl: booking.rescheduleUrl,
                  inboundText: userText
                })
              : null;
            tenantInstructionText = `${identityMd}\n${soulMd}`;
            keepCalendlyRaw = schedulingLinksStayRaw(tenantInstructionText);
          }
        } catch (handlingErr) {
          console.error("direct handling line", handlingErr);
        }
      }
      // Brand attribution (per-conversation brand separation, PR 2):
      // resolve which brand this conversation belongs to and inject
      // that brand's sections into the preamble, so Rowboat answers
      // with the right brand's facts. The stored Rowboat instructions
      // are brand-free (guard line), so without this injection a
      // Fillrate-tagged texter would get the hand-off line instead of
      // Fillrate's facts. Best-effort: any read failure leaves the
      // preamble without the extra block and the turn proceeds
      // brand-free (fail-closed, never a leak). Skipped on cached
      // re-sends (no Rowboat turn runs there).
      let brandInjection: string | null = null;
      if (!cachedResend) {
        try {
          const [brandConfigRes, businessConfigRes] = await Promise.all([
            supabase
              .from("businesses")
              .select("brand_config")
              .eq("id", job.business_id)
              .maybeSingle(),
            supabase
              .from("business_configs")
              .select("identity_md, soul_md")
              .eq("business_id", job.business_id)
              .maybeSingle()
          ]);
          const config = parseBrandConfig(
            (brandConfigRes.data as { brand_config?: unknown } | null)?.brand_config ?? null
          );
          const businessConfigRow = businessConfigRes.data as {
            identity_md?: unknown;
            soul_md?: unknown;
          } | null;
          const identityMd =
            typeof businessConfigRow?.identity_md === "string" ? businessConfigRow.identity_md : "";
          const soulMd =
            typeof businessConfigRow?.soul_md === "string" ? businessConfigRow.soul_md : "";
          if (!tenantInstructionText) tenantInstructionText = `${identityMd}\n${soulMd}`;
          const toRaw = telnyxMessagingPhoneString(payload, "to");
          const inboundNumber = toRaw ? normalizeE164(toRaw) : null;
          const contactRow = memoryRow as { tags?: unknown; lead_source?: unknown } | null;
          const contactTags = Array.isArray(contactRow?.tags)
            ? contactRow.tags.filter((t): t is string => typeof t === "string")
            : null;
          const contactLeadSource =
            typeof contactRow?.lead_source === "string" ? contactRow.lead_source : null;
          conversationBrand = resolveConversationBrand({
            config,
            contactTags,
            contactLeadSource,
            inboundNumber,
            storedBrand: thread?.brand ?? null
          });
          brandInjection = buildSmsBrandInjection({
            config,
            identityMd,
            soulMd,
            brand: conversationBrand
          });
        } catch (brandErr) {
          console.error("sms brand injection", brandErr);
          conversationBrand = null;
          brandInjection = null;
        }
      }
      // Sales mode is null for every tenant who leaves the toggle off, so
      // the preamble stays byte-identical. Skipped on cached re-sends for
      // the same reason as the booking line.
      const salesMode = cachedResend ? null : await fetchSalesModePrompt(job.business_id);
      // Signup next step: the link the business saved on its lead follow-up
      // cadence, so a lead asking what the business does gets an answer
      // that points at signup instead of nowhere. Null when none is saved,
      // so the preamble stays byte-identical; skipped on cached re-sends.
      const cadenceSignupUrl = (() => {
        const raw = (cfg as { lead_follow_up_cadence?: unknown } | null)
          ?.lead_follow_up_cadence;
        if (!raw || typeof raw !== "object") return "";
        const url = (raw as { signupUrl?: unknown }).signupUrl;
        return typeof url === "string" ? url.trim() : "";
      })();
      const signupLine = cachedResend ? null : signupNextStepLine(cadenceSignupUrl);
      // Agent-invocable flows discovery ("Automations you may start"), the
      // visibility half of the start_aiflow_for_contact gate. Null (and a
      // byte-identical preamble) for every tenant with no flagged flows;
      // skipped on cached re-sends for the same reason as the booking line.
      const agentFlowsBlock = cachedResend
        ? null
        : await agentInvocableFlowsBlock(supabase, job.business_id);
      // AiFlow context bridge: when an automation recently handled this
      // texter (asked them a question, collected their details), the model
      // must continue THAT conversation, not restart intake. Production
      // showed the post-flow turn asking a lead for their phone number,
      // over SMS (Truly Insurance, 2026-07-11). Best-effort: null on any
      // failure, and the reply proceeds with plain memory context.
      const flowDetail = await loadFlowRunContextDetailed(supabase, job.business_id, fromE164);
      const flowContext = flowDetail.block;
      // Fresh-thread anchor: on a conversation Rowboat hasn't rooted yet, a
      // small model can ignore the system-preamble automation context, the
      // 2026-07-14 Truly turn answered a bare "July 23, 2026" with "I need
      // more context" while the renewal question sat in its system prompt.
      // Anchoring the LAST automated message adjacent to the user turn
      // (inside the user message, see sms_rowboat.ts) fixes that reliably,
      // so it is applied whenever a flow recently texted this contact and
      // no continuation exists. Continued threads skip it: Rowboat already
      // replays the real history there.
      const lastFlowRaw =
        flowDetail.recentMessages[flowDetail.recentMessages.length - 1] ?? "";
      // The anchor quotes a text the lead already got. Rewrite the vendor
      // name here too: a message sent before this mapping still says it.
      // A business with a display-name override sees its own spelling.
      const leadSourceOverrides = await readLeadSourceDisplayNames(supabase, job.business_id);
      const lastFlowSpoken = applyLeadFacingSourceNames(lastFlowRaw, leadSourceOverrides);
      const lastFlowMessage = lastFlowSpoken.text;
      const freshThread = !thread?.rowboat_conversation_id?.trim();
      // A reaction we let through rides next to the user turn for the same
      // reason the flow anchor does: "❤️" on its own tells the model nothing
      // about which question it answers. Both notes can apply at once (a
      // flow asked the question, the texter answered it with an emoji), so
      // they are joined rather than one winning.
      const notes = [
        freshThread && lastFlowMessage ? formatFlowAnswerNote(lastFlowMessage) : null,
        reactionNote,
        multiPartBurst ? SMS_BURST_ANSWER_NOTE : null
      ].filter((n): n is string => Boolean(n));
      flowAnswerNote = notes.length > 0 ? notes.join(" ") : null;
      // Cross-channel timeline, FRESH THREADS ONLY: a conversation Rowboat
      // hasn't rooted yet starts with zero history, and mid-conversation
      // the rolling summary (contacts.summary_md) is typically still empty
      // (the summarize sweep runs later), which is exactly the window the
      // 2026-07-14 Truly turn fell into. The merged timeline (SMS both
      // directions INCLUDING flow-suppressed inbounds + recent call
      // summaries) covers it raw. Continued threads skip it: Rowboat holds
      // its own SMS history there, and re-sending it every turn would bloat
      // the prompt and contradict the server-side thread; cross-channel
      // recency stays reachable there through customer_lookup_by_phone.
      const contactTimeline = freshThread
        ? await loadContactTimeline(supabase, job.business_id, fromE164, {
            excludeInboundJobId: job.id
          })
        : null;
      // Owner-written texts are not in Rowboat's history. Continued threads
      // skip the full timeline, so this short block is what keeps a manual
      // correction visible on the next lead reply. Cached re-sends never
      // start a model turn.
      const ownerManualParts =
        cachedResend || !fromE164
          ? { block: null, userTurnNote: null }
          : await loadOwnerManualPromptParts(supabase, job.business_id, fromE164);
      const ownerManualContext = ownerManualParts.block;
      if (ownerManualParts.userTurnNote) {
        flowAnswerNote = [flowAnswerNote, ownerManualParts.userTurnNote].filter(Boolean).join(" ");
      }
      // The texter's E.164 is ALWAYS stated, even on first contact with no
      // memory row: the Rowboat tool webhook (/api/rowboat/tool-call) has no
      // caller context, so the customer tools require an explicit `phone`
      // argument, without this line the model has nothing to pass and every
      // tool call fails validation.
      const phoneLine =
        `Current texter phone: ${fromE164}. When calling customer tools ` +
        `(customer_lookup_by_phone, customer_set_display_name, ` +
        `customer_append_pinned_note, customer_set_birthday), pass this exact value as the phone ` +
        `argument unless the texter explicitly refers to a different number. ` +
        `When the texter tells you their birthday, save it with customer_set_birthday ` +
        `(month and day alone is enough) so birthday automations can fire; it never ` +
        `overwrites a different birthday already on file, so read the result message ` +
        `and never claim you changed or corrected one unless it says it was stored. ` +
        `Do not volunteer a birthday a lookup returned.`;
      const dateAndPhoneLines = [identityLine, groundedActionsLine, SMS_NO_PHYSICAL_PRESENCE_LINE, SMS_NO_CALL_CLAIM_LINE, SMS_BOOKING_PICK_LINE, conversationQualityLine, SMS_TIMEZONE_LINE, unknownTimezoneLine, SMS_TIME_HONESTY_LINE, emojiIntensityLine, NO_EM_DASH_PROMPT_LINE, US_SPELLING_PROMPT_LINE, dateLine, phoneLine, languageLine]
        .filter(Boolean)
        .join("\n\n");
      customerPreamble = [dateAndPhoneLines, salesMode, signupLine, memoryPreamble, bookingStatus, handlingLine, agentFlowsBlock, contactTimeline, ownerManualContext, flowContext, mailboxLine, brandInjection]
        .filter((part): part is string => Boolean(part))
        .join("\n\n");
      // The whole customer preamble is what the model uses to write back to
      // the lead (flow vars, memory, timeline). Staff chat above keeps the
      // internal vendor name. The never-say line is appended after the
      // rewrite so the instruction itself is not rewritten.
      const preambleSpoken = applyLeadFacingSourceNames(customerPreamble, leadSourceOverrides);
      const sourceInstruction = leadSourceSpeechInstruction([
        ...preambleSpoken.mentions,
        ...lastFlowSpoken.mentions
      ]);
      customerPreamble =
        preambleSpoken.text + (sourceInstruction ? `\n\n${sourceInstruction}` : "");
      // Decision-engine capture (PRD Ch. 6): ask the model to end its reply
      // with a machine-read reasoning trailer. splitReplyReasoning strips it
      // before caching/sending, so the customer never sees it. Customer path
      // only, staff chat is internal and needs no lead-facing rationale.
      customerPreamble += REASONING_PROMPT_INSTRUCTION;
    }

    // A reply that just went out, or one still cached on an in-flight job,
    // has to be in the prompt. Rowboat's own history does not include a
    // send that has not been accepted yet, and a stateful thread still
    // paraphrased the signup link on the Tom Granata burst.
    if (!isStaff && !cachedResend) {
      recentReplies = await loadRecentOutboundReplies(
        supabase,
        job.business_id,
        fromE164,
        job.id
      );
      const recentBlock = formatRecentReplyBlock(recentReplies);
      if (recentBlock) customerPreamble += `\n\n${recentBlock}`;
    }

    // Inbound MMS photo → stored edit source. Only when the reply path is
    // actually about to run (download + store cost nothing on suppressed
    // jobs, which return before reaching here). Best-effort, but the model
    // is ALWAYS told a photo arrived, so an edit request after a capture
    // failure gets an honest "please resend" instead of a hallucinated edit.
    if (inboundImages.length > 0) {
      const imageRef = await storeInboundImageForEditing(
        supabase,
        job.business_id,
        inboundImages[0]
      );
      customerPreamble += imageRef
        ? `\n\nThe texter attached a photo to this message. Its image reference is ` +
          `"${imageRef}". If they ask you to edit it, restyle it, or create an image ` +
          `based on it, call generate_image with inputImageRef set to exactly that ` +
          `value (and their request as the prompt). Do not mention the reference ` +
          `string itself to the texter.`
        : `\n\nThe texter attached a photo to this message, but it could not be ` +
          `processed. If they ask you to edit it or do anything with it, do NOT call ` +
          `generate_image, apologize and ask them to send the photo again.`;
    }

    let convId: string | undefined;
    let reply = (job.rowboat_reply_cached ?? "").trim();
    // Set when this owner turn is answered by Rowboat because the platform
    // engine did not finish it. The preamble and the reply are then held to
    // "passed on", and the text is queued for the next platform turn.
    let ownerFallback = false;
    // Short links minted for THIS attempt's fresh reply (empty on cached
    // re-sends, their links were minted when the reply was first cached).
    // Non-delivery terminal paths delete these so no live /s/<code> redirect
    // survives for a reply nobody received; a cached re-send that later
    // dead-letters can leak its earlier attempt's rows (codes aren't in
    // memory anymore), which is harmless, the redirect target is real.
    let shortenedLinks: ShortenedLink[] = [];

    try {
      // Owner-operator turn: the OWNER texting their own line gets the
      // platform engine with the full operator tool surface (send_sms,
      // calendar, list/run AiFlows), the Rowboat staff persona below has
      // none of those (its tool webhook can't tell who's texting). Any
      // failure falls straight through to the Rowboat staff path, so a
      // platform hiccup never silences the owner.
      if (!reply && job.staff_kind === "owner") {
        // Cache the flat over-budget reply BEFORE the send path can run,
        // same contract as the Rowboat branch below: a Telnyx-send retry
        // must re-deliver the CACHED reply, never re-run the turn. A
        // failed write throws (the catch below retries or dead-letters):
        // the flat reply is idempotent and no tools committed on any
        // over-cap path, so the retry re-caches and sends exactly once.
        // Sending without the cache would risk a double-SMS on retry.
        const cacheOwnerOverCapReply = async (): Promise<void> => {
          const { error: overCapCacheErr } = await supabase
            .from("sms_inbound_jobs")
            .update({
              rowboat_reply_cached: OWNER_SMS_OVER_CAP_MESSAGE,
              customer_e164: fromE164,
              updated_at: new Date().toISOString()
            })
            .eq("id", job.id);
          if (overCapCacheErr) {
            console.error("owner over-cap reply cache", overCapCacheErr);
            throw new Error(
              `owner_over_cap_reply_cache_failed: ${overCapCacheErr.message}`
            );
          }
        };
        // Flat over-budget reply for owner turns: the flat line IS the
        // reply. No queue, no "passed on": keep the existing thread binding
        // untouched, like the operator-reply path below. Cache it before
        // the send path runs, so a Telnyx-send retry re-delivers the
        // cached flat line instead of re-running the turn.
        const replyOwnerFlatLine = async (): Promise<void> => {
          reply = OWNER_SMS_OVER_CAP_MESSAGE;
          convId = thread?.rowboat_conversation_id?.trim() || undefined;
          await cacheOwnerOverCapReply();
          await telemetryRecord(supabase, "sms_owner_over_cap_flat_reply", {
            job_id: job.id,
            business_id: job.business_id
          });
        };
        // Over-cap detection point: fire the once-per-period chat_spend
        // owner alert with the tenant's over-cap choice attached. The
        // meter's fuse only trips on a Gemini spend write that crosses
        // the cap, and after the cap is crossed all turns go local
        // ($0, unmetered), so no further metered write ever trips it;
        // detection points like this one are what tell the owner the
        // budget is used up. Dedupe (mark_usage_cap_alert) makes this
        // safe to call from every detection point.
        const fireOwnerChatSpendCapAlert = async (
          periodStart: string | null,
          behavior: OverCapBehavior
        ): Promise<void> => {
          if (!periodStart) return;
          await sendCapAlertOnce(supabase, {
            businessId: job.business_id,
            kind: "chat_spend",
            periodKey: periodStart,
            notifyUrl: `${supabaseUrl}/functions/v1/notifications`,
            bearer: serviceKey,
            payload: { surface: "sms", over_cap_behavior: behavior }
          });
        };
        const disposition = ownerOperatorRetryDisposition(job.last_error);
        if (disposition === "fallback") {
          // A later claim. The platform already gave up, or a detached turn
          // died with the inflight marker still set. Do not run the engine
          // again: a second run could repeat a tool that already committed.
          ownerFallback = true;
          await queueOwnerFallbackAsk(supabase, {
            businessId: job.business_id,
            jobId: job.id,
            ownerE164: fromE164,
            askText: userText
          });
        } else if (disposition === "over_cap") {
          // A later claim of a job the detached platform turn already
          // refused on the shared AI budget. Pause keeps the flat
          // over-budget line. Local leaves the reply unset so the turn
          // falls through to the `if (!reply)` gate below, which re-reads
          // the cap, fires the alert, and gates the turn before the
          // Rowboat block, where the local model may answer simple turns
          // only (complex asks still get the flat line, never a local
          // turn, which is what produced the nonsense replies BA Fitness
          // got Nov 13-14).
          const behavior = await resolveOverCapBehavior(supabase, job.business_id);
          if (behavior === "pause") {
            await replyOwnerFlatLine();
            const cap = await resolveSmsChatCap(supabase, job.business_id, {
              capMicros: capMicrosForTier(businessTier, CHAT_SPEND_CAP_MICROS, CHAT_SPEND_CAP_MICROS_STARTER),
              enabled: SMS_CHAT_SPEND_METERING_ENABLED
            });
            await fireOwnerChatSpendCapAlert(cap.periodStart, behavior);
          }
        } else if (disposition === "run") {
          const operator = await callOwnerOperatorTurn({
            supabase,
            businessId: job.business_id,
            jobId: job.id,
            ownerE164: fromE164,
            ownerName: job.staff_name?.trim() || null,
            text: userText,
            knownZone
          });
          if (operator.kind === "accepted") {
            // The platform still owns the job. The next claim sends the
            // cached reply, or answers with the fallback if the turn died.
            await telemetryRecord(supabase, "sms_owner_operator_deferred", {
              job_id: job.id,
              business_id: job.business_id
            });
            processed += 1;
            continue;
          }
          if (operator.kind === "reply") {
            const operatorReply = (await guardSmsReply({
              businessId: job.business_id,
              reply: operator.reply,
              customerText: await customerTextForAvailability(
                supabase,
                job.business_id,
                fromE164,
                job.id,
                operator.reply,
                userText
              ),
              timezone: knownZone,
              audience: "owner"
            })).reply;
            // Cache BEFORE the send path can run (same contract as the Rowboat
          // branch below): a Telnyx-send retry must re-deliver the CACHED
          // reply, never re-invoke the operator turn, that turn may have
          // committed tools (send_sms, run_aiflow) that a re-run would
          // duplicate. Unlike the Rowboat branch, a failed cache write here
          // must NOT throw-and-retry (the retry would re-run those committed
          // tools) and must NOT fall back to Rowboat (a different engine's
          // reply could contradict actions that really happened), the job
          // dead-letters with a loud log instead. The owner's next text gets
          // honest context regardless: committed sends are in the outbound
          // log, which the operator turn's transcript replays.
            const { error: opCacheErr } = await supabase
              .from("sms_inbound_jobs")
              .update({
                rowboat_reply_cached: operatorReply,
                customer_e164: fromE164,
                updated_at: new Date().toISOString()
              })
              .eq("id", job.id);
            if (opCacheErr) {
              console.error("owner operator reply cache", opCacheErr);
              await supabase.rpc("complete_sms_inbound_job", {
                p_job_id: job.id,
                p_status: "dead_letter",
                p_telnyx_outbound_message_id: null,
                p_rowboat_conversation_id: thread?.rowboat_conversation_id?.trim() || null,
                p_last_error: "owner_operator_cache_failed"
              });
              await systemLog(supabase, {
                businessId: job.business_id,
                source: "sms_worker",
                level: "error",
                event: "sms_owner_operator_cache_failed",
                message:
                  "Owner-operator turn completed (tools may have committed) but the reply cache write failed, job dead-lettered instead of retrying, so committed actions are never re-run. The owner got no reply this turn.",
                payload: { job_id: job.id }
              });
              processed += 1;
              continue;
            }
            reply = operatorReply;
            // No Rowboat call this turn, keep any existing thread binding
            // untouched for the customer-path turns that still use it.
            convId = thread?.rowboat_conversation_id?.trim() || undefined;
            await telemetryRecord(supabase, "sms_owner_operator_turn", {
              job_id: job.id,
              business_id: job.business_id
            });
          } else if (
            operator.reason === "request_failed" &&
            (await platformStillOwnsJob(supabase, job.id))
          ) {
            // The abort landed after the route had already accepted the turn,
            // including a turn that already finished and cleared its inflight
            // marker. Rowboat here would answer beside the cached platform reply.
            await telemetryRecord(supabase, "sms_owner_operator_deferred", {
              job_id: job.id,
              business_id: job.business_id
            });
            processed += 1;
            continue;
          } else if (operator.reason === "over_cap") {
            // The platform already decided this turn: the shared AI budget
            // is used up. Pause keeps the flat over-budget line. Local
            // leaves the reply unset so the turn falls through to the
            // `if (!reply)` gate below, which re-reads the cap, fires the
            // alert, and gates the turn before the Rowboat block.
            const behavior = await resolveOverCapBehavior(supabase, job.business_id);
            if (behavior === "pause") {
              await replyOwnerFlatLine();
              const cap = await resolveSmsChatCap(supabase, job.business_id, {
                capMicros: capMicrosForTier(businessTier, CHAT_SPEND_CAP_MICROS, CHAT_SPEND_CAP_MICROS_STARTER),
                enabled: SMS_CHAT_SPEND_METERING_ENABLED
              });
              await fireOwnerChatSpendCapAlert(cap.periodStart, behavior);
            }
          } else if (shouldQueueOwnerFallback(operator.reason)) {
            ownerFallback = true;
            await queueOwnerFallbackAsk(supabase, {
              businessId: job.business_id,
              jobId: job.id,
              ownerE164: fromE164,
              askText: userText
            });
          }
        }
        // The operator turn failed (http_error, bad_payload, or a
        // request_failed the platform did not own) while the shared AI
        // budget is used up. Pause answers with the flat line, never the
        // local model. Local answers simple turns on the local model in
        // the Rowboat block below and gives complex asks the flat line,
        // so a complex owner ask never reaches the local model. A queued
        // fallback ask (if any) stays queued for the next platform turn;
        // the flat line is the reply for this one. The cap is read again
        // in the Rowboat block for turns that fall through under cap, one
        // extra read per owner fall-through turn.
        if (!reply) {
          const ownerCap = await resolveSmsChatCap(supabase, job.business_id, {
            capMicros: capMicrosForTier(businessTier, CHAT_SPEND_CAP_MICROS, CHAT_SPEND_CAP_MICROS_STARTER),
            enabled: SMS_CHAT_SPEND_METERING_ENABLED
          });
          if (ownerCap.overCap) {
            const behavior = await resolveOverCapBehavior(supabase, job.business_id);
            await fireOwnerChatSpendCapAlert(ownerCap.periodStart, behavior);
            if (behavior === "pause") {
              await replyOwnerFlatLine();
            } else if (classifyLocalTurn(userText) === "complex") {
              // Local may only answer simple turns; a complex owner ask
              // gets the flat line instead of a local turn.
              await replyOwnerFlatLine();
            }
            // Simple + local: reply stays unset and the turn falls through
            // to the Rowboat block (CoworkerLocal), where the output
            // filter is the backstop on the local reply.
          }
        }
        // Over-cap owner turns in pause mode, and complex over-cap owner
        // turns in local mode, no longer reach the Rowboat block: the
        // shapes above answer with the flat budget line. Only a genuine
        // platform failure while UNDER cap, or a simple over-cap owner
        // turn in local mode, still falls through to the Rowboat staff
        // persona below, with the ask queued and the "passed on" honesty
        // preamble.
      }

      if (!reply) {
        const existingConv = thread?.rowboat_conversation_id?.trim() ?? null;

        // Shared spend-cap decision for this turn. Under cap → Gemini
        // (`Coworker`), stateful resume of the bound thread, metered. Over cap →
        // local Qwen (`CoworkerLocal`), forced stateless so Rowboat honors the
        // startAgent override (it ignores startAgent when a conversationId is
        // supplied), $0 and not metered. Fails open to Gemini on any read error.
        const cap = await resolveSmsChatCap(supabase, job.business_id, {
          capMicros: capMicrosForTier(businessTier, CHAT_SPEND_CAP_MICROS, CHAT_SPEND_CAP_MICROS_STARTER),
          enabled: SMS_CHAT_SPEND_METERING_ENABLED
        });
        const turnPlan = pickSmsTurn({
          overCap: cap.overCap,
          geminiAgent: SMS_CHAT_GEMINI_AGENT,
          // kvm1 hardware has no local Ollama model, so there is no
          // CoworkerLocal to degrade to, over-cap turns must refuse. Keyed
          // on the explicit vps_size pin only: a null pin = legacy kvm2/kvm8
          // box that does have the local model.
          localAgent: tenantHasLocalModel(businessVpsSize)
            ? SMS_CHAT_LOCAL_AGENT
            : null
        });

        // Over-cap behavior routing (PR #2291 rework). The behavior is only
        // read once the cap is actually hit, so under-cap turns pay no
        // extra read. Owner turns reaching here were already vetted by the
        // owner block above (pause, and complex asks in local mode, get
        // the flat line there); the staff shapes below only fire when the
        // two cap reads disagree, so an owner turn never silently runs
        // local in pause mode.
        let overCapBehavior: OverCapBehavior | null = null;
        // True when this turn's reply is already the flat over-budget line
        // and no Rowboat call may run. The Rowboat call below is replaced
        // with a stub result carrying that reply, so the shared cache/send
        // tail still runs.
        let skipRowboatCall = false;
        // The canned reply the stub carries: the owner flat line, or the
        // customer handoff line for a complex ask in local mode.
        let skipRowboatReply = OWNER_SMS_OVER_CAP_MESSAGE;
        // Set when the turn must end with no reply at all: same outcome as
        // the turnPlan.refuse branch below, with a reason naming the cause.
        let suppressReason: string | null = null;
        if (cap.overCap) {
          overCapBehavior = await resolveOverCapBehavior(supabase, job.business_id);
          if (cap.periodStart) {
            await sendCapAlertOnce(supabase, {
              businessId: job.business_id,
              kind: "chat_spend",
              periodKey: cap.periodStart,
              notifyUrl: `${supabaseUrl}/functions/v1/notifications`,
              bearer: serviceKey,
              payload: { surface: "sms", over_cap_behavior: overCapBehavior }
            });
          }
          if (overCapBehavior === "pause") {
            if (isStaff) {
              reply = OWNER_SMS_OVER_CAP_MESSAGE;
              convId = existingConv ?? undefined;
              skipRowboatCall = true;
              await telemetryRecord(supabase, "sms_owner_over_cap_flat_reply", {
                job_id: job.id,
                business_id: job.business_id
              });
            } else {
              // Pause: no AI-generated reply on any channel, not even local.
              suppressReason = "suppressed_over_ai_budget_paused";
            }
          } else if (isStaff && (turnPlan.refuse || classifyLocalTurn(userText) === "complex")) {
            // Local may only answer simple turns, and only where a local
            // model exists (kvm1 hardware has none). Either way the owner
            // gets the flat line, never silence and never a local turn.
            reply = OWNER_SMS_OVER_CAP_MESSAGE;
            convId = existingConv ?? undefined;
            skipRowboatCall = true;
            await telemetryRecord(supabase, "sms_owner_over_cap_flat_reply", {
              job_id: job.id,
              business_id: job.business_id
            });
          } else if (!isStaff && (turnPlan.refuse || classifyLocalTurn(userText) === "complex")) {
            // A complex customer ask never runs the local model, and on a
            // no-local host (turnPlan.refuse) even a simple ask cannot: the
            // customer gets the handoff line once per conversation per cap
            // period, then silence on later turns. The owner got
            // the once-per-period alert from the detection point above.
            if (
              await localHandoffAlreadySent(supabase, job.business_id, fromE164, cap.periodStart)
            ) {
              suppressReason = "suppressed_over_ai_budget_local_complex";
            } else {
              reply = LOCAL_HANDOFF_LINE;
              skipRowboatReply = LOCAL_HANDOFF_LINE;
              skipRowboatCall = true;
              await telemetryRecord(supabase, "sms_chat_spend_over_cap_local_handoff", {
                job_id: job.id,
                business_id: job.business_id
              });
            }
          }
        }

        if ((turnPlan.refuse || suppressReason) && !skipRowboatCall) {
          // Over cap with no local fallback, or a turn the over-cap
          // behavior suppresses outright (pause mode, or a complex ask in
          // local mode after the once-per-period handoff already went
          // out): complete the job WITHOUT an AI reply. Silence toward
          // the customer is deliberate here, the handoff line already
          // promised the follow-up once this period. The owner got the
          // once-per-period alert from the detection point above (the
          // meter's fuse only trips on a metered Gemini write, which
          // never happens once turns go local); log per-message so the
          // volume of suppressed texts is visible in the tenant's logs.
          const refuseReason = suppressReason ?? "suppressed_over_ai_budget_no_local";
          await supabase.rpc("complete_sms_inbound_job", {
            p_job_id: job.id,
            p_status: "done",
            p_telnyx_outbound_message_id: null,
            p_rowboat_conversation_id: existingConv,
            p_last_error: refuseReason
          });
          await clearJobReplyCache(supabase, job.id);
          const { error: refuseStampErr } = await supabase
            .from("sms_inbound_jobs")
            .update({ customer_e164: fromE164 })
            .eq("id", job.id)
            .is("customer_e164", null);
          if (refuseStampErr) {
            console.error("over-cap refuse customer_e164 stamp", refuseStampErr);
          }
          const { error: refuseMemErr } = await supabase.rpc("record_customer_interaction", {
            p_business_id: job.business_id,
            p_customer_e164: fromE164,
            p_channel: "sms",
            p_display_name: null
          });
          if (refuseMemErr) {
            console.error("record_customer_interaction (over-cap refuse)", refuseMemErr);
          }
          await telemetryRecord(supabase, "sms_chat_spend_over_cap_refused", {
            job_id: job.id,
            business_id: job.business_id,
            over_cap_behavior: overCapBehavior ?? "local",
            reason: refuseReason
          });
          await systemLog(supabase, {
            businessId: job.business_id,
            source: "sms_worker",
            level: "warn",
            event: "sms_reply_suppressed_over_ai_budget",
            message:
              refuseReason === "suppressed_over_ai_budget_paused"
                ? "Inbound SMS got no AI reply: monthly AI budget used up and this business pauses AI replies while over budget"
                : refuseReason === "suppressed_over_ai_budget_local_complex"
                  ? "Inbound SMS got no AI reply: monthly AI budget used up and the free local model only answers simple messages"
                  : "Inbound SMS got no AI reply: monthly AI budget used up and this plan's hardware has no local fallback model",
            payload: { job_id: job.id }
          });
          processed += 1;
          continue;
        }

        // Continuation turns get a fallback transcript: if the stateless
        // retry fires, the freshly-rooted conversation continues the thread
        // instead of restarting intake (2026-07-13 incident). Loaded only
        // when a continuation exists, a fresh thread has no history to lose.
        const statelessContextExtra =
          !turnPlan.stateless && existingConv
            ? await loadRecentSmsTranscript(supabase, job.business_id, fromE164, job.id)
            : null;

        // One reading, used for both clamps below, so they cannot disagree.
        const modelBudgetMs = smsInboundModelBudgetMs(
          Date.now() - jobStartedAt,
          ROWBOAT_RETRY_BUDGET_MS
        );
        if (ownerFallback) {
          customerPreamble += `\n\n${OWNER_SMS_FALLBACK_PREAMBLE}`;
        }
        // Flat-line turns (owner turn in pause mode, or a complex owner
        // ask in local mode) and the customer handoff turn never run a
        // model call: the stub carries the canned reply through the shared
        // reply processing below (guard, cache, send) untouched, and the
        // stateless branch keeps the stored Gemini-bound thread intact.
        const parsed: StatelessFallbackResult = skipRowboatCall
          ? {
              reply: skipRowboatReply,
              conversationId: existingConv ?? undefined,
              state: undefined,
              hasStateKey: false,
              retriedStateless: false
            }
          : await callSmsRowboatWithStatelessFallback({
          chatUrl,
          bearer,
          userText,
          // Over cap we drop the continuation so the local-agent override takes
          // effect; under cap we resume the (Gemini-bound) thread as before.
          conversationId: turnPlan.stateless ? null : existingConv,
          state: turnPlan.stateless ? null : (thread?.rowboat_state ?? null),
          startAgent: turnPlan.startAgent,
          // BOTH numbers are clamped to what is left of this job.
          //
          // budgetMs alone is not enough: it bounds the combined wall time,
          // but callSmsRowboatWithStatelessFallback only derives the RETRY's
          // timeout from it. The first /chat attempt runs on timeoutMs as
          // given, so leaving that at a flat ROWBOAT_CHAT_TIMEOUT_MS would let
          // a job that already spent 75s on an owner turn add another 60s and
          // land back over the 150s Edge ceiling.
          //
          // A fresh job is unaffected: it reaches this line in milliseconds,
          // so the clamps are no-ops and the customer path keeps the 60s
          // attempt and 80s combined budget it has today.
          timeoutMs: Math.min(ROWBOAT_CHAT_TIMEOUT_MS, modelBudgetMs),
          budgetMs: modelBudgetMs,
          customerPreamble,
          statelessContextExtra,
          // Fresh-thread anchor for a contact an automation just texted,
          // the last automated message rides INSIDE the user turn so a
          // small model can't miss it (2026-07-14 Truly incident).
          userTurnNote: flowAnswerNote,
          // A 5xx is usually a transient upstream (Gemini) outage, not a
          // stale continuation, early attempts surface it to the job-level
          // retry, which re-runs STATEFUL with the thread intact. Only after
          // repeated failures do we allow the history-dropping stateless
          // reset, as the last resort before dead-letter.
          allowStatelessOnServerErrors: job.attempt_count >= STATELESS_5XX_MIN_ATTEMPT
        });
        // Strip the reasoning trailer BEFORE anything caches or sends the
        // reply, the trailer is for the ai_reply_reasoning record only.
        const split = splitReplyReasoning(parsed.reply);
        reply = ownerFallback && !skipRowboatCall ? coerceOwnerFallbackReply(split.reply) : split.reply;
        if (!reply.trim()) {
          // Trailer-only completion. For any ordinary inbound this stays a
          // failed turn: throw, retry, then dead-letter and escalate
          // (PR #845). The one exception is an inbound burst that is itself
          // only an explicit "do not reply" request. The empty draw is the
          // model agreeing, so close the job the way a suppressed ack does:
          // done, no send, no retry, no dead letter, no "reply yourself"
          // page. Earlier turns keep their own team notifications. This is
          // not STOP, and it does not run before the model call: a non-empty
          // reply to the same words still goes out on the normal path.
          if (!isStaff && !ownerFallback && customerAskedNoReply(userText)) {
            // The model call already advanced the Rowboat thread. Persist
            // that continuation before closing, the same write a sent reply
            // does, or the next inbound resumes a stale or missing id.
            const noReplyConvId = await persistSmsRowboatContinuation({
              supabase,
              businessId: job.business_id,
              customerE164: fromE164,
              keepExistingThread: turnPlan.stateless,
              parsed,
              existingConversationId: existingConv,
              existingState: thread?.rowboat_state ?? null,
              brand: conversationBrand
            });
            await supabase.rpc("complete_sms_inbound_job", {
              p_job_id: job.id,
              p_status: "done",
              p_telnyx_outbound_message_id: null,
              p_rowboat_conversation_id: noReplyConvId ?? null,
              p_last_error: CUSTOMER_ASKED_NO_REPLY_REASON
            });
            await clearJobReplyCache(supabase, job.id);
            const { error: noReplyStampErr } = await supabase
              .from("sms_inbound_jobs")
              .update({ customer_e164: fromE164 })
              .eq("id", job.id)
              .is("customer_e164", null);
            if (noReplyStampErr) {
              console.error("no-reply customer_e164 stamp", noReplyStampErr);
            }
            const { error: noReplyMemErr } = await supabase.rpc("record_customer_interaction", {
              p_business_id: job.business_id,
              p_customer_e164: fromE164,
              p_channel: "sms",
              p_display_name: null
            });
            if (noReplyMemErr) {
              console.error("record_customer_interaction (no-reply sms)", noReplyMemErr);
            }
            await telemetryRecord(supabase, "sms_inbound_no_reply", {
              job_id: job.id,
              business_id: job.business_id,
              reason: CUSTOMER_ASKED_NO_REPLY_REASON
            });
            await systemLog(supabase, {
              businessId: job.business_id,
              source: "sms_worker",
              level: "info",
              event: "sms_inbound_no_reply",
              message: `No reply sent to ${fromE164}: the customer asked not to be answered`,
              payload: {
                job_id: job.id,
                reason: CUSTOMER_ASKED_NO_REPLY_REASON,
                preview: userText.slice(0, 120)
              }
            });
            processed += 1;
            continue;
          }
          // Degenerate turn: the model answered with ONLY the trailer. Treat
          // it like an empty assistant reply (throw, retry, dead-letter)
          // rather than caching or sending an empty SMS.
          throw new Error("rowboat_empty_assistant_after_reasoning_strip");
        }
        // Before short links, so a confirmation is judged on the model's
        // own URL and a rewrite's booking page still gets shortened.
        // Prior texter lines cover a follow-up ("that link won't book")
        // that no longer repeats the clock from the earlier ask.
        const guardedReply = await guardSmsReply({
          businessId: job.business_id,
          reply,
          customerText: await customerTextForAvailability(
            supabase,
            job.business_id,
            fromE164,
            job.id,
            reply,
            userText
          ),
          timezone: knownZone,
          // Only a lead turn carries the lead's number: on a staff turn
          // or the owner fallback, fromE164 is the texter's own number,
          // and the guard must not look bookings up against it.
          customerPhone: smsGuardCustomerPhone({ isStaff, ownerFallback, fromE164 }),
          audience: smsGuardAudience({ isStaff, ownerFallback }),
          rescheduleUrl: isStaff || ownerFallback ? null : availabilityRescheduleUrl,
          tenantInstructionText: isStaff || ownerFallback ? null : tenantInstructionText,
          leadLabel: isStaff || ownerFallback ? null : availabilityLeadLabel,
          alertSinceIso: job.created_at
        });
        reply = guardedReply.reply;
        availabilityQuestionHandled = Boolean(guardedReply.availabilityQuestionOutcome);
        if (guardedReply.suppressReply && !isStaff && !ownerFallback) {
          const suppressedConvId = await persistSmsRowboatContinuation({
            supabase,
            businessId: job.business_id,
            customerE164: fromE164,
            keepExistingThread: turnPlan.stateless,
            parsed,
            existingConversationId: existingConv,
            existingState: thread?.rowboat_state ?? null,
            brand: conversationBrand
          });
          await supabase.rpc("complete_sms_inbound_job", {
            p_job_id: job.id,
            p_status: "done",
            p_telnyx_outbound_message_id: null,
            p_rowboat_conversation_id: suppressedConvId ?? null,
            p_last_error: "tenant_no_auto_reply_availability_question"
          });
          await clearJobReplyCache(supabase, job.id);
          const { error: suppressedStampErr } = await supabase
            .from("sms_inbound_jobs")
            .update({ customer_e164: fromE164 })
            .eq("id", job.id)
            .is("customer_e164", null);
          if (suppressedStampErr) {
            console.error("tenant no-auto-reply customer_e164 stamp", suppressedStampErr);
          }
          const { error: suppressedMemErr } = await supabase.rpc("record_customer_interaction", {
            p_business_id: job.business_id,
            p_customer_e164: fromE164,
            p_channel: "sms",
            p_display_name: null
          });
          if (suppressedMemErr) {
            console.error("record_customer_interaction (tenant no-auto-reply sms)", suppressedMemErr);
          }
          await telemetryRecord(supabase, "sms_inbound_no_reply", {
            job_id: job.id,
            business_id: job.business_id,
            reason: "tenant_no_auto_reply_availability_question"
          });
          await systemLog(supabase, {
            businessId: job.business_id,
            source: "sms_worker",
            level: "info",
            event: "sms_inbound_no_reply",
            message: `No reply sent to ${fromE164}: tenant instructions forbid automatic replies`,
            payload: {
              job_id: job.id,
              reason: "tenant_no_auto_reply_availability_question",
              preview: userText.slice(0, 120)
            }
          });
          processed += 1;
          continue;
        }
        // Tracked short links, AI-reply surface: rewrite long URLs in the
        // customer-facing reply to /s/<code> redirects BEFORE the reply is
        // cached, the cache is what a Telnyx retry re-delivers, so the
        // shortened text and its link rows stay identical across attempts.
        // Without this, one thread mixed raw booking URLs (AI replies) with
        // tracked short links (AiFlow texts) and AI-reply clicks were
        // invisible to the flow-funnel analytics (KYP, Jul 20 2026). Staff
        // and owner turns keep raw URLs, tracking is for lead engagement.
        // Strictly fail-safe: any trouble leaves the original URL in place.
        if (!isStaff) {
          const replySmsShortening = await resolveSmsShorteningSettings(supabase, job.business_id);
          const shortened = await shortenSmsBodyUrls(supabase, {
            businessId: job.business_id,
            text: reply,
            source: "sms_auto_reply",
            baseUrl: Deno.env.get("NEXT_PUBLIC_APP_URL"),
            toE164: fromE164,
            shorteningEnabled: replySmsShortening.shorteningEnabled,
            neverShortenDomains: keepCalendlyRaw
              ? [...replySmsShortening.neverShortenDomains, "calendly.com"]
              : replySmsShortening.neverShortenDomains
          });
          reply = shortened.text;
          shortenedLinks = shortened.links;
        }
        // Output filter for over-cap local turns (PR #2291 rework): the
        // local model has no tools, so a reply carrying tool-call syntax,
        // code blocks, JSON, a "[Customer]" echo, or a write claim is
        // rejected BEFORE anything persists or sends it. A rejected
        // customer reply is swapped for the handoff line once per
        // conversation per cap period, then silence on later filtered
        // turns; the turn never falls back to Gemini, which would meter
        // spend past the cap. Owners get the flat line.
        if (cap.overCap && overCapBehavior === "local" && !localReplyPassesFilter(reply)) {
          if (isStaff) {
            reply = OWNER_SMS_OVER_CAP_MESSAGE;
            await telemetryRecord(supabase, "sms_owner_over_cap_flat_reply", {
              job_id: job.id,
              business_id: job.business_id
            });
          } else if (
            await localHandoffAlreadySent(supabase, job.business_id, fromE164, cap.periodStart)
          ) {
            await deleteShortLinks(supabase, shortenedLinks);
            shortenedLinks = [];
            await supabase.rpc("complete_sms_inbound_job", {
              p_job_id: job.id,
              p_status: "done",
              p_telnyx_outbound_message_id: null,
              p_rowboat_conversation_id: existingConv,
              p_last_error: "suppressed_over_ai_budget_local_filter"
            });
            await clearJobReplyCache(supabase, job.id);
            // A suppressed turn is still a real inbound from a contact:
            // stamp the sender and bump the interaction counters like the
            // other over-cap suppression path, or the message is omitted
            // from per-customer SMS history and interaction tracking.
            const { error: filteredStampErr } = await supabase
              .from("sms_inbound_jobs")
              .update({ customer_e164: fromE164 })
              .eq("id", job.id)
              .is("customer_e164", null);
            if (filteredStampErr) {
              console.error("local filtered customer_e164 stamp", filteredStampErr);
            }
            const { error: filteredMemErr } = await supabase.rpc("record_customer_interaction", {
              p_business_id: job.business_id,
              p_customer_e164: fromE164,
              p_channel: "sms",
              p_display_name: null
            });
            if (filteredMemErr) {
              console.error("record_customer_interaction (local filtered sms)", filteredMemErr);
            }
            await telemetryRecord(supabase, "sms_chat_spend_over_cap_local_filtered", {
              job_id: job.id,
              business_id: job.business_id
            });
            await systemLog(supabase, {
              businessId: job.business_id,
              source: "sms_worker",
              level: "warn",
              event: "sms_local_reply_filtered_over_ai_budget",
              message: "Local-model SMS reply failed the output filter, so no reply was sent",
              payload: { job_id: job.id }
            });
            processed += 1;
            continue;
          } else {
            // First filtered turn this period: the rejected reply is
            // discarded (its short links die with it) and the handoff
            // line takes its place down the normal send tail.
            await deleteShortLinks(supabase, shortenedLinks);
            shortenedLinks = [];
            await telemetryRecord(supabase, "sms_chat_spend_over_cap_local_filtered", {
              job_id: job.id,
              business_id: job.business_id
            });
            await telemetryRecord(supabase, "sms_chat_spend_over_cap_local_handoff", {
              job_id: job.id,
              business_id: job.business_id
            });
            reply = LOCAL_HANDOFF_LINE;
          }
        }
        // Persist the decision record best-effort: a failure here (or a model
        // that ignored the trailer instruction) never touches the reply path.
        if (!isStaff && split.reasoning) {
          // The EFFECTIVE decision: the model's handoff flag OR the
          // deterministic human-request intent (Truly 2026-07-20: six
          // "speak to a representative" turns all came back handoff:false,
          // the model judged its schedule-a-call offer to have handled the
          // request, and the escalation never fired).
          const escalate =
            shouldEscalateToHuman(split.reasoning) && !availabilityQuestionHandled;
          const { error: reasoningErr } = await supabase.from("ai_reply_reasoning").insert({
            business_id: job.business_id,
            contact_e164: fromE164,
            channel: "sms",
            inbound_preview: userText.slice(0, 300),
            reply_preview: reply.slice(0, 300),
            intent: split.reasoning.intent,
            rationale: split.reasoning.rationale,
            escalated: escalate,
            model: turnPlan.stateless ? "local" : "gemini"
          });
          if (reasoningErr) console.error("ai_reply_reasoning insert", reasoningErr);
          // Needs-human escalation: a person must take this over (handoff
          // semantics exclude routine bookings). Tags the contact
          // "Needs Human", fires the tag hooks, and pages the owner,
          // once per open escalation (the tag is the open/closed state).
          // Best-effort: never touches the reply that already carries the
          // model's own "someone will follow up" text.
          if (escalate) {
            await escalateToHuman(supabase, {
              businessId: job.business_id,
              contactE164: fromE164,
              reason: split.reasoning.rationale,
              intent: split.reasoning.intent,
              inboundPreview: userText.slice(0, 300),
              notifyUrl: `${supabaseUrl}/functions/v1/notifications`,
              bearer: serviceKey
            });
          }
        } else if (!isStaff && reply !== LOCAL_HANDOFF_LINE) {
          // The trailer instruction is in EVERY customer preamble, so its
          // absence means the model disregarded the system prompt this turn,
          // the loudest early signal of a context-blind reply (the
          // 2026-07-14 Truly incident turn had exactly this signature and
          // it went unnoticed). The handoff line is canned, not model
          // output, so it never carries a trailer and is exempt here.
          // Best-effort telemetry + warn log so a dashboard/alert can
          // watch the rate; never touches the reply.
          await telemetryRecord(supabase, "sms_reply_reasoning_missing", {
            job_id: job.id,
            business_id: job.business_id,
            model: turnPlan.stateless ? "local" : "gemini",
            fresh_thread: !existingConv
          });
          await systemLog(supabase, {
            businessId: job.business_id,
            source: "sms_worker",
            level: "warn",
            event: "sms_reply_reasoning_missing",
            message:
              "AI reply arrived without the reasoning trailer, the model likely " +
              "ignored the system preamble this turn (context-blind reply risk)",
            payload: { job_id: job.id, reply_preview: reply.slice(0, 200) }
          });
        }

        if (cap.overCap && overCapBehavior === "local") {
          await telemetryRecord(supabase, "sms_chat_spend_over_cap_local", {
            job_id: job.id,
            business_id: job.business_id,
            over_cap_behavior: overCapBehavior
          });
        }

        // Same continuation write as a no-reply completion above. An
        // over-cap local turn keeps the stored Gemini thread. A stateless
        // retry that returns no fresh id clears the stale row (PR #74).
        convId = await persistSmsRowboatContinuation({
          supabase,
          businessId: job.business_id,
          customerE164: fromE164,
          keepExistingThread: turnPlan.stateless,
          parsed,
          existingConversationId: existingConv,
          existingState: thread?.rowboat_state ?? null,
          brand: conversationBrand
        });

        // A later run that only paraphrases a reply already sent, or one
        // still cached on an in-flight job, must not go out. Checked on the
        // text we would send (after shortening) and before that text is
        // cached, so a Telnyx retry cannot deliver it later.
        if (!isStaff && shouldDropRedundantReply(userText, reply, recentReplies)) {
          await deleteShortLinks(supabase, shortenedLinks);
          shortenedLinks = [];
          await supabase.rpc("complete_sms_inbound_job", {
            p_job_id: job.id,
            p_status: "done",
            p_telnyx_outbound_message_id: null,
            p_rowboat_conversation_id: convId ?? null,
            p_last_error: "suppressed_redundant_reply"
          });
          await clearJobReplyCache(supabase, job.id);
          const { error: redundantMemErr } = await supabase.rpc("record_customer_interaction", {
            p_business_id: job.business_id,
            p_customer_e164: fromE164,
            p_channel: "sms",
            p_display_name: null
          });
          if (redundantMemErr) {
            console.error("record_customer_interaction (redundant sms)", redundantMemErr);
          }
          await telemetryRecord(supabase, "sms_worker_suppressed_redundant_reply", {
            job_id: job.id,
            business_id: job.business_id
          });
          await systemLog(supabase, {
            businessId: job.business_id,
            source: "sms_worker",
            level: "info",
            event: "sms_reply_suppressed_redundant",
            message: `No second reply sent to ${fromE164}: a reply covering this text was already sent or is in flight`,
            payload: { job_id: job.id, preview: userText.slice(0, 120) }
          });
          processed += 1;
          continue;
        }

        // Denormalize the normalized customer E.164 onto the job row
        // so the customers page (Phase 4) + nightly cross-channel
        // summarizer (Phase 2 batch) can query per-customer SMS
        // history without scanning the JSONB payload. Bundled into
        // the same UPDATE as rowboat_reply_cached to avoid an extra
        // round-trip per job.
        //
        // Model spend is NO LONGER metered here: the llm-router sidecar meters
        // the exact billed tokens for every Gemini turn (owner chat / SMS /
        // summarizers) and POSTs them to /api/internal/meter-gemini-spend. This
        // worker only READS that shared spend (resolveSmsChatCap) to route
        // Gemini→local once the period cap is hit.
        const cachePatch: Record<string, unknown> = {
          rowboat_reply_cached: reply,
          customer_e164: fromE164,
          updated_at: new Date().toISOString()
        };
        const { error: cacheErr } = await supabase
          .from("sms_inbound_jobs")
          .update(cachePatch)
          .eq("id", job.id);
        if (cacheErr) {
          // Caching the reply is a PREREQUISITE for sending: the cached reply is
          // what lets a Telnyx-send retry re-deliver without re-running Rowboat.
          // If we can't persist it, abort the turn (→ catch → retry/dead-letter)
          // instead of sending. Sending now would risk a double-SMS on retry,
          // with no cached reply the retry re-runs Rowboat and sends again.
          // Aborting keeps it simple and correct: the retry re-runs, re-caches,
          // and sends exactly once. Cache failures are a rare DB-write error, so
          // the wasted re-run is acceptable.
          console.error("rowboat_reply_cached", cacheErr);
          throw new Error(`rowboat_reply_cache_failed: ${cacheErr.message}`);
        }

        // Phase 3 write side: bump the customer memory counters in a
        // single round trip. The summarizer is NOT invoked here,
        // post-interaction summarization runs from the nightly cron
        // sweep (Phase 2 batch) so it never preempts the live SMS
        // path. Owner-confirmed gating: 3-interaction threshold +
        // 30s debounce + low-priority queue.
        // Skipped for staff: an owner/employee text must never create or bump
        // a customer profile for their own number.
        if (!isStaff) {
          const { error: memErr } = await supabase.rpc("record_customer_interaction", {
            p_business_id: job.business_id,
            p_customer_e164: fromE164,
            p_channel: "sms",
            p_display_name: null
          });
          if (memErr) {
            // Memory tracking is best-effort, a degraded customer page
            // is acceptable; failing the SMS reply because we couldn't
            // bump a counter is not.
            console.error("record_customer_interaction (sms)", memErr);
          }
        }

        if (parsed.retriedStateless) {
          await telemetryRecord(supabase, "sms_worker_rowboat_stateless_retry", {
            job_id: job.id,
            business_id: job.business_id
          });
        }

        // Model spend is metered by the llm-router sidecar
        // (→ /api/internal/meter-gemini-spend), not here. This worker only
        // routes Gemini→local via resolveSmsChatCap above, and fires the
        // once-per-period chat_spend owner alert at its over-cap detection
        // points (the meter's fuse only trips on a metered Gemini write).
      } else {
        convId = thread?.rowboat_conversation_id;
        // Cached-reply re-send (Telnyx retry, or a crash after caching): the
        // turn already ran; nothing to meter here either (the llm-router meters
        // the real Gemini turn when it runs).
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const deadLetter = job.attempt_count >= MAX_ATTEMPTS;
      // Links minted this attempt are orphaned either way: the only throw
      // AFTER shortening is a failed reply-cache write, so no cached text
      // references these codes and a retry re-runs Rowboat + re-shortens.
      await deleteShortLinks(supabase, shortenedLinks);
      if (deadLetter) {
        await supabase.rpc("complete_sms_inbound_job", {
          p_job_id: job.id,
          p_status: "dead_letter",
          p_telnyx_outbound_message_id: null,
          p_rowboat_conversation_id: null,
          p_last_error: msg.slice(0, 2000)
        });
        await clearJobReplyCache(supabase, job.id);
      } else {
        await supabase
          .from("sms_inbound_jobs")
          .update({
            status: "pending",
            processing_started_at: null,
            last_error: msg.slice(0, 2000),
            updated_at: new Date().toISOString()
          })
          .eq("id", job.id);
      }
      // The Rowboat turn (→ llm-router → Gemini/Ollama) failed: this is THE
      // "client texted the AI and got silence" diagnostic.
      await systemLog(supabase, {
        businessId: job.business_id,
        source: "sms_worker",
        level: deadLetter ? "error" : "warn",
        event: deadLetter ? "sms_rowboat_dead_letter" : "sms_rowboat_retry",
        message: msg,
        payload: { job_id: job.id, attempt: job.attempt_count, max_attempts: MAX_ATTEMPTS }
      });
      // A dead-lettered customer message means SILENCE: the texter asked
      // something and will never get an answer unless a human steps in. Page
      // the owner through the needs-human pipeline (tag + notification, with
      // its own open-state dedupe), a system-log row nobody watches is not
      // an acceptable end state for a real conversation.
      if (deadLetter && !isStaff) {
        await escalateToHuman(supabase, {
          businessId: job.business_id,
          contactE164: fromE164,
          reason:
            "Their text never got a reply, the AI reply failed repeatedly and gave up. Reply to them yourself.",
          intent: "no_reply_sent",
          inboundPreview: userText.slice(0, 300),
          notifyUrl: `${supabaseUrl}/functions/v1/notifications`,
          bearer: serviceKey
        });
      }
      processed += 1;
      continue;
    }

    const apiKey = Deno.env.get("TELNYX_API_KEY") ?? "";
    const baseProf = Deno.env.get("TELNYX_MESSAGING_PROFILE_ID") ?? "";
    let platformFrom = Deno.env.get("TELNYX_SMS_FROM_E164") ?? "";

    const { data: tset } = await supabase
      .from("business_telnyx_settings")
      .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
      .eq("business_id", job.business_id)
      .maybeSingle();

    const messagingProfileId =
      (tset?.telnyx_messaging_profile_id as string | null)?.length
        ? String(tset?.telnyx_messaging_profile_id)
        : baseProf;

    const rawPlatformFrom = tset?.telnyx_sms_from_e164 as string | null | undefined;
    if (rawPlatformFrom && String(rawPlatformFrom).length) {
      platformFrom = String(rawPlatformFrom);
    }

    if (!apiKey || !messagingProfileId) {
      await supabase.rpc("complete_sms_inbound_job", {
        p_job_id: job.id,
        p_status: "dead_letter",
        p_telnyx_outbound_message_id: null,
        p_rowboat_conversation_id: convId ?? null,
        p_last_error: "missing_telnyx_messaging_env"
      });
      await clearJobReplyCache(supabase, job.id);
      // The reply (and its tracked links) will never be delivered.
      await deleteShortLinks(supabase, shortenedLinks);
      await systemLog(supabase, {
        businessId: job.business_id,
        source: "sms_worker",
        level: "error",
        event: "sms_telnyx_not_configured",
        message: "Reply dead-lettered: Telnyx API key / messaging profile missing",
        payload: { job_id: job.id }
      });
      processed += 1;
      continue;
    }

    // CTIA opt-out gate at send time (defense in depth: enqueue path also gates, but if
    // an opt-out lands after enqueue we must still suppress the outbound reply here).
    const { data: optedRaw, error: optLookErr } = await supabase.rpc("sms_is_opted_out", {
      p_business_id: job.business_id,
      p_sender_e164: fromE164
    });
    if (optLookErr) {
      console.error("sms_is_opted_out", optLookErr);
    } else if (optedRaw === true) {
      await supabase.rpc("complete_sms_inbound_job", {
        p_job_id: job.id,
        p_status: "done",
        p_telnyx_outbound_message_id: null,
        p_rowboat_conversation_id: convId ?? null,
        p_last_error: "suppressed_opt_out"
      });
      await clearJobReplyCache(supabase, job.id);
      // Suppressed reply → its tracked links must not stay live.
      await deleteShortLinks(supabase, shortenedLinks);
      await telemetryRecord(supabase, "sms_worker_suppressed_opt_out", {
        job_id: job.id,
        business_id: job.business_id
      });
      processed += 1;
      continue;
    }

    // Atomically reserve the send's billable units (row-locked monthly cap +
    // pre-increment). This replaces the previous check_sms_monthly_limit →
    // send → meter pattern, which was TOCTOU: two workers could each see
    // "allowed" simultaneously and both blow through the cap.
    // try_reserve_sms_outbound_slot holds a row lock on businesses.
    //
    // Units are computed on the longest leg this send can actually put on
    // the wire: the RCS path's SMS-fallback leg carries up to 3,072 chars
    // (and Telnyx picks the delivered channel per handset after accept),
    // while the plain path slices to 1,600. Resolving the RCS agent here,
    // before the reserve, keeps the metered bound and the sent payload in
    // agreement; the resolution is read-only and fail-safe (null → plain).
    // RCS never applies to an international customer: the agent identity
    // and its SMS-fallback leg are domestic; international replies go plain
    // SMS through the P2P gateway.
    const rcsAgentIdForUnits =
      platformFrom && !isInternationalSmsDestination(smsDestinationCountry(fromE164))
        ? await resolveRcsAgentId(supabase, job.business_id, businessTier)
        : null;
    // Encoding-normalize the reply BEFORE it is metered, so the units the
    // tenant is charged describe the bytes that actually go on the wire.
    //
    // The AiFlow sender has always run its bodies through gsmSafeSmsText; this
    // path never did, so anything the model wrote went to Telnyx verbatim. A
    // single non-GSM character re-encodes the whole message as UCS-2 and cuts
    // the per-segment budget from 153 characters to 67, and the model reaches
    // for curly apostrophes and em dashes on its own. Now that it can quote a
    // scheduled reminder time back to the customer, it also emits the U+202F
    // that `Intl.DateTimeFormat` puts before AM/PM, the character that cost the
    // fleet 834 segments in three months on the AiFlow side alone.
    //
    // gsmSafeSmsText applies no length policy (that stays with the slices
    // below) and keeps emoji intact up to 670 characters, so a normal reply is
    // unchanged apart from its encoding. Measured over all 525 replies sent
    // since Jun 1 2026: zero of them change beyond punctuation, which is the
    // point, this is a guard on a path that had none.
    // Pricing and claims the knowledge document forbids must not leave the
    // building, including a cached reply that was generated before the
    // document was corrected. Customer turns only. A lookup failure leaves
    // the reply unchanged.
    if (!isStaff && reply.trim()) {
      try {
        const identityRead = await supabase
          .from("business_configs")
          .select("identity_md")
          .eq("business_id", job.business_id)
          .maybeSingle();
        const identityValue = (identityRead.data as { identity_md?: unknown } | null)?.identity_md;
        const identityMd = !identityRead.error && typeof identityValue === "string" ? identityValue : "";
        reply = guardLeadPricingReply(reply, identityMd);
      } catch (guardErr) {
        console.error("lead pricing guard", guardErr);
      }
    }
    reply = gsmSafeSmsText(reply);
    if (!isStaff) {
      // The guard only checks for a presence claim when no booking
      // exists, so the owner and team first names are only fetched when
      // no booking is known: a named person ("Brian is heading over",
      // "Amy will call you") is a claim only when the name belongs to
      // the business (brief 3, fix 1). Best-effort; a lookup miss leaves
      // the generic person subjects. Unknown booking state counts as no
      // booking known, so the names are fetched then too (a call claim
      // with an unknown booking still needs its name checked).
      const personNames =
        hasUpcomingBooking !== true
          ? await fetchTeamFirstNames(supabase, job.business_id)
          : undefined;
      // The model may have booked during this turn
      // (calendar_book_appointment), so the pre-turn booking read is
      // stale: when the reply claims a visit or a call and the pre-turn
      // read said no booking, re-read once before refusing, so the
      // confirmation of a booking made moments ago is sent (brief 4,
      // fix 2). Gated on the claim itself, so the common no-booking turn
      // pays no second round-trip; a re-read that fails leaves the guard
      // off (undefined). Skipped on cached re-sends, where the guard
      // already fails open.
      let effectiveBooking = hasUpcomingBooking;
      if (
        effectiveBooking === false &&
        !cachedResend &&
        (smsBodyPhysicalPresenceClaim(reply, { personNames }) ||
          smsBodyCallClaim(reply, { personNames }))
      ) {
        const fresh = await fetchContactBookingLine(job.business_id, fromE164, knownZone);
        effectiveBooking = hasUpcomingBookingFromStatus(fresh.status) ?? null;
      }
      const guarded = await guardLeadOutboundSms(supabase, {
        businessId: job.business_id,
        toE164: fromE164,
        body: reply,
        hasUpcomingBooking: effectiveBooking ?? undefined,
        // The lead's own request this turn backs a call claim about
        // them (lupe c7AYxbn): a first-time "I'll call you at 3pm" has
        // no agreed-callback to-do yet, because reportAgreedCallback
        // only runs after delivery. userText is the inbound message
        // this reply answers. The Joseph case ("No response?") asks
        // for no call, so it still has no backing and stays refused.
        leadAskedForCallThisTurn: leadAskedForCall(userText),
        conversationActive: true,
        personNames,
        emailSentThisTurn: emailSendClaimReason(reply)
          ? await (async () => {
              const mentioned = emailsMentioned(`${userText}\n${reply}`);
              return assistantEmailSentSince(
                supabase,
                job.business_id,
                jobStartedAt,
                mentioned.length > 0 ? mentioned : undefined
              );
            })()
          : undefined
      });
      if (!guarded.ok) {
        const isPresenceClaim = guarded.reason === "physical_presence_claim";
        const isCallClaim = guarded.reason === "call_claim";
        console.warn(
          isPresenceClaim
            ? "sms reply claimed a physical visit and was not sent"
            : isCallClaim
              ? "sms reply claimed a call with no backing and was not sent"
              : "sms reply looks cut off and was not sent",
          job.id,
          guarded.reason
        );
        await clearJobReplyCache(supabase, job.id);
        await deleteShortLinks(supabase, shortenedLinks);
        const deadLetter = job.attempt_count >= MAX_ATTEMPTS;
        const detail = isPresenceClaim
          ? "physical_presence_claim"
          : isCallClaim
            ? "call_claim"
            : `incomplete_sms:${guarded.reason}`;
        if (deadLetter) {
          await supabase.rpc("complete_sms_inbound_job", {
            p_job_id: job.id,
            p_status: "dead_letter",
            p_telnyx_outbound_message_id: null,
            p_rowboat_conversation_id: convId ?? null,
            p_last_error: detail
          });
        } else {
          await supabase
            .from("sms_inbound_jobs")
            .update({
              status: "pending",
              processing_started_at: null,
              last_error: detail,
              updated_at: new Date().toISOString()
            })
            .eq("id", job.id);
        }
        await systemLog(supabase, {
          businessId: job.business_id,
          source: "sms_worker",
          level: "warn",
          event: isPresenceClaim
            ? "sms_reply_presence_claim"
            : isCallClaim
              ? "sms_reply_call_claim"
              : "sms_reply_incomplete",
          message: isPresenceClaim
            ? `Reply not sent: it claimed someone is on the way with no upcoming booking. ${deadLetter ? "Gave up and asked the owner to answer." : "Cleared the cached reply so the next attempt writes a new one."}`
            : isCallClaim
              ? `Reply not sent: it claimed someone called, is calling, or will call with no call record or scheduled task backing it. ${deadLetter ? "Gave up and asked the owner to answer." : "Cleared the cached reply so the next attempt writes a new one."}`
              : `Reply not sent: it looks cut off (${guarded.reason}). ${deadLetter ? "Gave up and asked the owner to answer." : "Cleared the cached reply so the next attempt writes a new one."}`,
          payload: { job_id: job.id, attempt: job.attempt_count, reason: guarded.reason }
        });
        if (deadLetter) {
          await escalateToHuman(supabase, {
            businessId: job.business_id,
            contactE164: fromE164,
            reason: isPresenceClaim
              ? "Their text never got a reply, the AI answer claimed someone from the business is on the way and was not sent. Reply to them yourself."
              : isCallClaim
                ? "Their text never got a reply, the AI answer claimed someone from the business called or will call and was not sent. Reply to them yourself."
                : "Their text never got a reply, the AI answer was cut off and was not sent. Reply to them yourself.",
            intent: "no_reply_sent",
            inboundPreview: userText.slice(0, 300),
            notifyUrl: `${supabaseUrl}/functions/v1/notifications`,
            bearer: serviceKey
          });
        }
        processed += 1;
        continue;
      }
      reply = gsmSafeSmsText(guarded.text);
    } else {
      const incomplete = smsBodyIncompleteReason(reply);
      if (incomplete) {
        console.warn("staff sms reply looks cut off and was not sent", job.id, incomplete);
        await clearJobReplyCache(supabase, job.id);
        await deleteShortLinks(supabase, shortenedLinks);
        const detail = `incomplete_sms:${incomplete}`;
        // An owner turn can commit tools (send a text, start a flow) before
        // this reply is cached. Clearing the cache and putting the job back
        // to pending makes the next claim run that turn again. Dead-letter
        // it, the same choice as a failed cache write. A teammate reply has
        // no operator tools, so that one still retries until the attempt cap.
        if (job.staff_kind === "owner") {
          await supabase.rpc("complete_sms_inbound_job", {
            p_job_id: job.id,
            p_status: "dead_letter",
            p_telnyx_outbound_message_id: null,
            p_rowboat_conversation_id: convId ?? null,
            p_last_error: detail
          });
          await systemLog(supabase, {
            businessId: job.business_id,
            source: "sms_worker",
            level: "warn",
            event: "sms_reply_incomplete",
            message: `Owner reply not sent: it looks cut off (${incomplete}). The turn was not run again, because tools from the first turn may already have committed.`,
            payload: { job_id: job.id, attempt: job.attempt_count, reason: incomplete, staff_kind: "owner" }
          });
          processed += 1;
          continue;
        }
        const deadLetter = job.attempt_count >= MAX_ATTEMPTS;
        if (deadLetter) {
          await supabase.rpc("complete_sms_inbound_job", {
            p_job_id: job.id,
            p_status: "dead_letter",
            p_telnyx_outbound_message_id: null,
            p_rowboat_conversation_id: convId ?? null,
            p_last_error: detail
          });
        } else {
          await supabase
            .from("sms_inbound_jobs")
            .update({
              status: "pending",
              processing_started_at: null,
              last_error: detail,
              updated_at: new Date().toISOString()
            })
            .eq("id", job.id);
        }
        await systemLog(supabase, {
          businessId: job.business_id,
          source: "sms_worker",
          level: "warn",
          event: "sms_reply_incomplete",
          message: `Staff reply not sent: it looks cut off (${incomplete}).`,
          payload: { job_id: job.id, attempt: job.attempt_count, reason: incomplete }
        });
        processed += 1;
        continue;
      }
    }
    // The length cap cuts the end of the text. Peel a trailing opt-out
    // sentence off first so the slice cannot take the STOP line with it.
    const smsCap = rcsAgentIdForUnits ? 3072 : 1600;
    const meteredReply = capSmsBody(reply, smsCap);
    const replyUnits =
      smsTextUnits(meteredReply) * smsDestinationMultiplier(smsDestinationCountry(fromE164));
    const { data: reserveRaw, error: reserveErr } = await supabase.rpc(
      "try_reserve_sms_outbound_slot",
      { p_business_id: job.business_id, p_text_units: replyUnits, p_destination_e164: fromE164 }
    );
    if (reserveErr) {
      console.error("try_reserve_sms_outbound_slot", reserveErr);
      await supabase.rpc("complete_sms_inbound_job", {
        p_job_id: job.id,
        p_status: "dead_letter",
        p_telnyx_outbound_message_id: null,
        p_rowboat_conversation_id: convId ?? null,
        p_last_error: `sms_reserve:${reserveErr.message}`.slice(0, 2000)
      });
      await clearJobReplyCache(supabase, job.id);
      await deleteShortLinks(supabase, shortenedLinks);
      processed += 1;
      continue;
    }
    let reserve = reserveRaw as {
      ok?: boolean;
      reason?: string;
      source?: string;
      window_start?: string | null;
      charge_id?: string | null;
    } | null;
    if (!reserve?.ok && reserve?.reason === "monthly_sms_limit") {
      const recovered = await retrySmsReserveAfterAutoReload({
        businessId: job.business_id,
        textUnits: replyUnits,
        destinationE164: fromE164,
        rpc: (fn, args) => supabase.rpc(fn, args),
        appUrl: Deno.env.get("NEXT_PUBLIC_APP_URL") ?? "",
        bearer: Deno.env.get("INTERNAL_CRON_SECRET") ?? ""
      });
      if (recovered?.ok) reserve = recovered;
    }
    if (!reserve?.ok) {
      // Strict cap: no auto-reply here (customer sees silence). The owner gets
      // a one-time urgent alert per period so silence isn't the only signal.
      await supabase.rpc("complete_sms_inbound_job", {
        p_job_id: job.id,
        p_status: "dead_letter",
        p_telnyx_outbound_message_id: null,
        p_rowboat_conversation_id: convId ?? null,
        p_last_error: reserve?.reason ?? "monthly_sms_limit"
      });
      await clearJobReplyCache(supabase, job.id);
      await deleteShortLinks(supabase, shortenedLinks);
      await systemLog(supabase, {
        businessId: job.business_id,
        source: "sms_worker",
        level: "warn",
        event: "sms_quota_exhausted",
        message: `Reply suppressed: ${reserve?.reason ?? "monthly_sms_limit"} (customer sees silence)`,
        payload: { job_id: job.id }
      });
      if (reserve?.reason === "monthly_sms_limit") {
        await sendCapAlertOnce(supabase, {
          businessId: job.business_id,
          kind: "sms_monthly",
          periodKey: smsCapPeriodKey(reserve?.window_start),
          notifyUrl: `${supabaseUrl}/functions/v1/notifications`,
          bearer: serviceKey,
          payload: { surface: "sms_worker", job_id: job.id }
        });
      }
      processed += 1;
      continue;
    }

    const releaseReservedSlot = async (): Promise<void> => {
      const { error: relErr } = await supabase.rpc("release_sms_outbound_slot", {
        p_business_id: job.business_id,
        // A bonus-sourced reserve consumed purchased texts; give them back when
        // the Telnyx send failed after the reserve.
        p_refund_bonus: reserve.source === "bonus" || reserve.source === "split",
        p_text_units: replyUnits,
        ...(typeof reserve.charge_id === "string" ? { p_charge_id: reserve.charge_id } : {})
      });
      if (relErr) console.error("release_sms_outbound_slot", relErr);
    };

    const msgBody: Record<string, unknown> = {
      to: fromE164,
      text: capSmsBody(reply, 1600),
      messaging_profile_id: messagingProfileId
    };
    // International customers get replies from the P2P gateway (their
    // conversation lives there; A2P long codes cannot reach them).
    const replyFrom = resolveInternationalFrom(fromE164, platformFrom || null);
    if (replyFrom) msgBody.from = replyFrom;
    const idem = job.outbound_idempotency_key;
    if (idem) {
      msgBody.tags = [`${NCW_IDEM_TAG_PREFIX}${idem}`];
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    };
    if (idem) headers["Idempotency-Key"] = idem;

    // RCS-first for eligible tenants (Enterprise, approved + enabled agent):
    // verified-brand reply with Telnyx-side SMS fallback from the tenant's
    // existing number. Resolved once above the quota reserve so the metered
    // units match the leg actually sent; requires a concrete from-number for
    // the fallback leg.
    const rcsAgentId = rcsAgentIdForUnits;
    let replyChannel: "sms" | "rcs" = "sms";
    // Hoisted so the catch-side reconciliation can reuse a message id from a
    // send that SUCCEEDED before a later step (e.g. the completion RPC) threw.
    // This is the only recovery path for RCS sends: tag-based recovery below
    // searches /v2/messages by the ncw_idem tag, which RCS requests don't carry.
    let mid = "";

    try {
      let sentViaRcs = false;
      if (rcsAgentId) {
        const rcsRes = await fetch(`${TELNYX_API_BASE}/v2/messages/rcs`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            agent_id: rcsAgentId,
            to: fromE164,
            messaging_profile_id: messagingProfileId,
            type: "RCS",
            // Full body over RCS (no 160/1600 segmenting); only the plain-text
            // fallback leg is capped, Telnyx limits fallback text to 3072,
            // matching sendTelnyxRcsWithFallback in telnyx_sms_compliance.ts.
            agent_message: { content_message: { text: reply } },
            sms_fallback: { from: platformFrom, text: capSmsBody(reply, 3072) }
          })
        });
        if (rcsRes.ok) {
          const rcsJson = (await rcsRes.json()) as { data?: { id?: string } };
          const rcsMid = rcsJson.data?.id ?? "";
          if (rcsMid) {
            mid = rcsMid;
            sentViaRcs = true;
            replyChannel = "rcs";
          } else {
            // 2xx without a message id means Telnyx did not durably create the
            // message, without an id the send can't be reconciled or tracked,
            // so treat it like a rejection and deliver over plain SMS.
            console.warn("rcs reply accepted but returned no message id, falling back to sms");
          }
        } else {
          // RCS API rejection (agent revoked, destination not routable, …):
          // fall through to plain SMS so the customer never loses a reply to
          // channel plumbing. The idempotency key is safe to reuse, the
          // rejected RCS request created no message.
          console.warn(
            `rcs reply rejected (${rcsRes.status}), falling back to sms:`,
            (await rcsRes.text()).slice(0, 200)
          );
        }
      }
      if (!sentViaRcs) {
        const smsRes = await fetch(`${TELNYX_API_BASE}/v2/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify(msgBody)
        });
        if (!smsRes.ok) {
          throw new Error(`telnyx_sms_${smsRes.status}_${(await smsRes.text()).slice(0, 200)}`);
        }
        const smsJson = (await smsRes.json()) as { data?: { id?: string } };
        mid = smsJson.data?.id ?? "";
      }
      // Slot was already metered during try_reserve_sms_outbound_slot, so call the
      // no-metering completion RPC to avoid double-counting the outbound.
      const { error: doneErr } = await supabase.rpc("complete_sms_inbound_job_done", {
        p_job_id: job.id,
        p_business_id: job.business_id,
        p_telnyx_outbound_message_id: mid || null,
        p_rowboat_conversation_id: convId ?? null
      });
      if (doneErr) {
        throw new Error(`done:${doneErr.message}`);
      }
      // Delivered: persist the durable reply for dashboard history and clear
      // the transient retry buffer in one update.
      await finalizeDeliveredReply(supabase, job.id, reply, replyChannel);
      await reportAgreedCallback({
        businessId: job.business_id,
        contactE164: fromE164,
        reply,
        leadText: userText,
        jobId: job.id,
        isStaff
      });
      await telemetryRecord(supabase, "sms_inbound_worker_sent", {
        job_id: job.id,
        business_id: job.business_id
      });
      await systemLog(supabase, {
        businessId: job.business_id,
        source: "sms_worker",
        level: "info",
        event: "sms_reply_sent",
        message: "Inbound SMS answered (Rowboat reply delivered via Telnyx)",
        payload: { job_id: job.id, telnyx_message_id: mid || null, channel: replyChannel }
      });
    } catch (e) {
      // Prefer the in-scope message id (covers RCS + SMS sends that succeeded
      // before a later step threw); fall back to tag-based recovery, which can
      // only find plain-SMS sends carrying the ncw_idem tag.
      const recovered = mid || (idem ? await telnyxTryRecoverOutboundMessageId(apiKey, idem) : null);
      if (recovered) {
        await telemetryRecord(supabase, "sms_outbound_reconciled_after_error", {
          job_id: job.id,
          business_id: job.business_id
        });
        const { error: recErr } = await supabase.rpc("complete_sms_inbound_job_done", {
          p_job_id: job.id,
          p_business_id: job.business_id,
          p_telnyx_outbound_message_id: recovered,
          p_rowboat_conversation_id: convId ?? null
        });
        if (!recErr) {
          // Reconciled: the outbound DID go out, so keep the metered slot
          // and persist the durable reply for dashboard history. replyChannel
          // is already correct: "rcs" only when the RCS send itself succeeded.
          await finalizeDeliveredReply(supabase, job.id, reply, replyChannel);
          await reportAgreedCallback({
            businessId: job.business_id,
            contactE164: fromE164,
            reply,
            leadText: userText,
            jobId: job.id,
            isStaff
          });
          await systemLog(supabase, {
            businessId: job.business_id,
            source: "sms_worker",
            level: "info",
            event: "sms_reply_sent",
            message:
              "Inbound SMS answered (Telnyx send reconciled via idempotency key)",
            payload: { job_id: job.id, telnyx_message_id: recovered, reconciled: true }
          });
          processed += 1;
          continue;
        }
        console.error("complete_sms_inbound_job_done after reconcile", recErr);
      }
      // Release the pre-incremented slot so a failed (and non-reconciled) send does not
      // consume monthly quota. Done BEFORE status update so a retry can re-reserve cleanly.
      await releaseReservedSlot();
      const msg = e instanceof Error ? e.message : String(e);
      const deadLetter = job.attempt_count >= MAX_ATTEMPTS;
      if (deadLetter) {
        await supabase.rpc("complete_sms_inbound_job", {
          p_job_id: job.id,
          p_status: "dead_letter",
          p_telnyx_outbound_message_id: null,
          p_rowboat_conversation_id: convId ?? null,
          p_last_error: msg.slice(0, 2000)
        });
        await clearJobReplyCache(supabase, job.id);
        // Retries exhausted, the shortened reply is never going out.
        // (Transient failures below keep the links: the cached shortened
        // text is exactly what the retry re-delivers.)
        await deleteShortLinks(supabase, shortenedLinks);
      } else {
        await supabase
          .from("sms_inbound_jobs")
          .update({
            status: "pending",
            processing_started_at: null,
            last_error: msg.slice(0, 2000),
            updated_at: new Date().toISOString()
          })
          .eq("id", job.id);
      }
      await systemLog(supabase, {
        businessId: job.business_id,
        source: "sms_worker",
        level: deadLetter ? "error" : "warn",
        event: deadLetter ? "sms_telnyx_send_dead_letter" : "sms_telnyx_send_retry",
        message: msg,
        payload: { job_id: job.id, attempt: job.attempt_count, max_attempts: MAX_ATTEMPTS }
      });
      // Same silence rule as the Rowboat dead letter above: the reply was
      // composed but never delivered, and retries are exhausted, page the
      // owner so a human answers the texter.
      if (deadLetter && !isStaff) {
        await escalateToHuman(supabase, {
          businessId: job.business_id,
          contactE164: fromE164,
          reason:
            "Their text never got a reply, the answer was written but could not be delivered after repeated attempts. Reply to them yourself.",
          intent: "no_reply_sent",
          inboundPreview: userText.slice(0, 300),
          notifyUrl: `${supabaseUrl}/functions/v1/notifications`,
          bearer: serviceKey
        });
      }
    }
    processed += 1;
  }

  // Hand back every row this run claimed but never touched. Without this they
  // sit at 'processing' and block their contact's queue (claim_sms_inbound_jobs
  // will not claim a newer job for a contact that already has one in flight)
  // until the stale-claim recovery sweep resets them, and each recovery burns
  // one of the job's MAX_ATTEMPTS retries. The RPC restores attempt_count, so a
  // deferral is free: the next tick is 30s away.
  let deferred = 0;
  if (deferredIds.length > 0) {
    const { data: released, error: releaseErr } = await supabase.rpc(
      "release_sms_inbound_jobs",
      { p_ids: deferredIds }
    );
    if (releaseErr) {
      console.error("release_sms_inbound_jobs", releaseErr);
    } else {
      deferred = typeof released === "number" ? released : deferredIds.length;
    }
    // Anything the RPC did not release is still sitting at 'processing', so it
    // keeps blocking its contact's queue until stale-claim recovery. That is a
    // materially worse outcome than a clean deferral and it must not be logged
    // as one: a release failure is an error with its own event, not a warn
    // saying the jobs went back to the queue.
    const stranded = deferredIds.length - deferred;
    await systemLog(supabase, {
      businessId: null,
      source: "sms_worker",
      level: stranded > 0 ? "error" : "warn",
      event: stranded > 0 ? "sms_inbound_batch_release_failed" : "sms_inbound_batch_deferred",
      message:
        stranded > 0
          ? `Inbound SMS batch ran out of wall-clock budget and ${stranded} job(s) could NOT be returned to the queue: they stay 'processing' and block their contact until stale-claim recovery`
          : `Inbound SMS batch ran out of wall-clock budget: ${deferred} job(s) returned to the queue for the next tick`,
      payload: { claimed: list.length, processed, requested: deferredIds.length, deferred, stranded }
    });
  }

  const stranded = deferredIds.length - deferred;
  await telemetryRecord(supabase, "sms_inbound_worker_batch", {
    claimed: list.length,
    processed,
    deferred,
    stranded
  });

  return new Response(
    JSON.stringify({
      ok: true,
      claimed: list.length,
      processed,
      deferred,
      stranded,
      backstop
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" }
    }
  );
});
