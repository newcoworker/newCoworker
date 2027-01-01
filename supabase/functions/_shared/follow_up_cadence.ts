/**
 * Per-business lead follow-up cadence.
 *
 * One flow step parks itself and wakes for each touch (same deferral as
 * sleep and quiet hours). The schedule is data: a business saves it on
 * business_configs.lead_follow_up_cadence, and the step reads that row.
 * Null means the built-in first week, never another tenant's copy.
 *
 * A2P / quiet-hours rules live here so the editor, the API, and the worker
 * reject the same shapes. Delays are minutes from the moment the step first
 * runs. Gaps may only stay flat or grow, so a schedule cannot get more
 * frequent later.
 *
 * Nurture mode (`mode: "nurture"`) replaces the finite touch list with a
 * rotating message pool that repeats until a stop condition: the goal is
 * reached (a booking, a claim, or a stop tag such as Booked or Listed),
 * the lead opts out or is do-not-contact, never_auto_follow_up is set, the
 * latest reply reads as not interested, or the owner removes the nurture
 * tag. A plain reply pauses for the pause days and then resumes at the
 * next pool message. The touch caps are lifted only in nurture mode.
 */
import { greetingFirstName } from "./greeting_name.ts";
import { smsQuietDecision } from "./ai_flows/quiet_hours.ts";
import { FLOW_TIMEZONE_LAST_RESORT } from "./flow_timezone_fallback.ts";
import { emailIlikePattern } from "./contact_key.ts";
import { edgeIsVpsReadMode, edgeReadMovedRows } from "./residency.ts";
import { inboundSmsBody, isStopKeyword } from "./telnyx_sms_compliance.ts";
import { isTapbackText } from "./sms_tapback.ts";
import { isPlausibleEmail } from "./email_shape.ts";

export const FIRST_WEEK_DELAYS = [180, 1440, 2880, 4320, 5760, 7200, 8640, 10080] as const;

/** 24 touches after the flow's own opening text. About 17 weeks, gaps widen. */
export const DECAY_DELAYS = [
  180, 1440, 2880, 4320, 5760, 7200, 8640, 10080, 12960, 15840, 20160, 24480, 30240, 36000,
  43200, 50400, 60480, 70560, 80640, 90720, 110880, 131040, 151200, 171360
] as const;

const MAX_TOUCHES = 30;
const MAX_GAP_MINUTES = 14 * 24 * 60;
const MIN_SMS_GAP_MS = 20 * 60 * 60 * 1000;
const MIN_EMAIL_GAP_MS = 12 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAY0_MIN = 60;
const DAY0_MAX = 8 * 60;
const EARLIEST_RESUME_MIN = 8 * 60;
const LATEST_SEND_MIN = 21 * 60;

/** Days a reply pauses a nurture series when the flow sets no pause days. */
export const NURTURE_DEFAULT_PAUSE_DAYS = 5;
/** Minutes from the anchor to the first nurture message (inside the day-0 window). */
export const NURTURE_FIRST_DELAY_MINUTES = 180;
export const NURTURE_MIN_INTERVAL_DAYS = 7;
export const NURTURE_MAX_INTERVAL_DAYS = 90;
export const NURTURE_MIN_POOL = 2;
export const NURTURE_MAX_POOL = 30;
/** Stop tags when a nurture schedule names none: a booking or a listing. */
export const NURTURE_DEFAULT_STOP_TAGS = ["Booked", "Listed"] as const;

export type CadenceChannel = "sms" | "email";

export type CadenceTouch = {
  delayMinutes: number;
  channel: CadenceChannel;
  smsBody: string;
  emailSubject: string;
  emailBody: string;
};

/** One message in a nurture pool. Same shape as a touch, minus the delay. */
export type NurtureMessage = {
  channel: CadenceChannel;
  smsBody: string;
  emailSubject: string;
  emailBody: string;
};

export type NurtureConfig = {
  /** Days between nurture messages, 7 to 90. */
  intervalDays: number;
  /**
   * Rotating pool, at least 2 messages with distinct SMS bodies, so no two
   * consecutive sends repeat. The pool is read on every wake, so an owner
   * edit applies to the next message.
   */
  messages: NurtureMessage[];
  /**
   * Tags whose presence on the contact means the goal was reached.
   * Defaults to Booked and Listed when empty or absent.
   */
  stopTags?: string[];
  /**
   * Tag whose removal by the owner ends nurture. When absent, no
   * tag-removal check runs.
   */
  nurtureTag?: string;
  /** Days a reply pauses nurture, default 5. A flow pauseOnResponse wins. */
  pauseDays?: number;
};

export type CadenceQuietHours = {
  timezone: string;
  noSendAfter: string;
  resumeAt: string;
};

export type LeadFollowUpCadence = {
  version: 1;
  preset: "first_week" | "decay_until_stop";
  quietHours: CadenceQuietHours;
  /** A text already went out at the anchor when the lead has a phone. */
  smsAtAnchor: boolean;
  openingEmail: { subject: string; body: string } | null;
  touches: CadenceTouch[];
  senderFirstName?: string;
  signupUrl?: string;
  onboardingUrl?: string;
  /**
   * Absent means the finite touch list. "nurture" repeats the message pool
   * until a stop condition; touches must then be empty.
   */
  mode?: "nurture";
  /** Required when mode is nurture. */
  nurture?: NurtureConfig;
};

/** True when this schedule repeats its message pool until a stop condition. */
export function isNurtureCadence(cadence: LeadFollowUpCadence): boolean {
  return cadence.mode === "nurture" && cadence.nurture !== undefined;
}

/** Effective stop tags for a nurture schedule (defaults when none are set). */
export function nurtureStopTags(cadence: LeadFollowUpCadence): string[] {
  const configured = cadence.nurture?.stopTags?.filter(
    (t) => typeof t === "string" && t.trim().length > 0
  );
  return configured !== undefined && configured.length > 0
    ? configured
    : [...NURTURE_DEFAULT_STOP_TAGS];
}

/**
 * The configured stop tag a contact carries, if any, in configured
 * spelling. Null when no stop tag matches: the conversion came from a
 * booking, a claim, or an owner change instead. The portal write-back
 * names this tag in its note rather than calling the conversion a claim.
 */
export function matchedNurtureStopTag(
  cadence: LeadFollowUpCadence,
  tags: readonly string[] | null | undefined
): string | null {
  if (!tags) return null;
  for (const tag of nurtureStopTags(cadence)) {
    if (tagsContain(tags, tag)) return tag;
  }
  return null;
}

export type CadenceBuildInput = {
  preset: "first_week" | "decay_until_stop";
  brand: string;
  senderFirstName: string;
  signupUrl: string;
  onboardingUrl: string;
  quietHours: CadenceQuietHours;
  /** Token written into the copy. Default lead_first_name. */
  nameVar?: string;
};

export type CadenceRuntimeState = {
  index: number;
  /** 0 until the step has run once. */
  anchorMs: number;
  openingEmailSent: boolean;
  smsCount: number;
  lastSmsMs: number | null;
  lastEmailMs: number | null;
  /**
   * Nurture only: messages sent so far, also the pool position
   * (rotation % pool length). Stays 0 on a finite schedule.
   */
  rotation: number;
  /**
   * Nurture only: owner_employee_id seen when nurture first read the
   * contact ("" = none then). Null until the first successful read, so a
   * contact the worker could not read yet never counts as unowned.
   */
  nurtureOwner: string | null;
  /**
   * Nurture only: key of the last nurture message sent (channel plus
   * bodies), so a pool edit that shifts the rotation cannot resend it.
   * Null until the first nurture send.
   */
  lastNurtureMessage: string | null;
  /**
   * Nurture only: whether the nurture tag was present when nurture first
   * read the contact. Null until the first successful read, or when no
   * nurture tag is configured.
   */
  nurtureTagPresent: boolean | null;
};

export type CadenceFacts = {
  nowMs: number;
  hasPhone: boolean;
  hasEmail: boolean;
  connected: boolean;
  humanReplied: boolean;
  optedOut: boolean;
  leadName: string;
  /**
   * UTC millis the response pause ends, 0 when no pause is active. While
   * now is before it, the cadence defers instead of sending or ending on
   * the reply that caused the pause.
   */
  pausedUntilMs: number;
  /** Nurture only: the lead already has an upcoming booking (precheck). */
  booked?: boolean;
  /**
   * Nurture only: tags on the contact row, null when the row could not be
   * read. Absent means the contact checks are skipped this wake.
   */
  contactTags?: string[] | null;
  /**
   * Nurture only: owner_employee_id on the contact row ("" when none),
   * null when the row could not be read.
   */
  contactOwner?: string | null;
  /**
   * Nurture only: every non-empty owner_employee_id across the matched
   * contact rows, in row-preference order (the exact-e164 row first,
   * then by id). Null when the rows could not be read. An owner change
   * counts only when the entry owner is no longer among these.
   */
  contactOwners?: string[] | null;
  /** Nurture only: contacts.never_auto_follow_up. */
  neverAutoFollowUp?: boolean;
  /** Nurture only: the latest reply since the anchor reads as not interested. */
  notInterested?: boolean;
  /**
   * Nurture only: contacts.marketing_unsubscribed_at is set on the lead.
   * Email touches are skipped while it is set.
   */
  marketingUnsubscribed?: boolean;
  /**
   * Nurture only: days a reply pauses the series (flow pauseOnResponse,
   * else the cadence's pauseDays, else the nurture default). Null outside
   * nurture mode.
   */
  pauseDays?: number | null;
  /**
   * Nurture only: created_at of the reply behind humanReplied, as UTC
   * millis, 0 when the reply carries none or junk. The decision measures
   * the pause from the reply, never from the wake: a late wake (nurture
   * interval longer than the pause) goes ahead and sends instead of
   * deferring again.
   */
  humanReplyAtMs?: number;
};

export type CadenceDoneReason =
  | "connected"
  | "human_replied"
  | "opted_out"
  | "no_channel"
  | "complete"
  | "converted"
  | "not_interested"
  | "never_auto_follow_up"
  | "nurture_tag_removed";

export type CadenceDecision =
  | {
      action: "done";
      reason: CadenceDoneReason;
      state: CadenceRuntimeState;
    }
  | {
      action: "defer";
      reason: "quiet" | "gap" | "next_touch" | "paused";
      resumeAtMs: number;
      state: CadenceRuntimeState;
    }
  | { action: "send_sms"; body: string; state: CadenceRuntimeState }
  | { action: "send_email"; subject: string; body: string; state: CadenceRuntimeState };

export function emptyCadenceState(): CadenceRuntimeState {
  return {
    index: 0,
    anchorMs: 0,
    openingEmailSent: false,
    smsCount: 0,
    lastSmsMs: null,
    lastEmailMs: null,
    rotation: 0,
    nurtureOwner: null,
    nurtureTagPresent: null,
    lastNurtureMessage: null
  };
}

/** One day in millis, the unit pauseOnResponse days are measured in. */
export const RESPONSE_PAUSE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Run-level response pause, written by the inbound path when a lead replies
 * on a pauseOnResponse flow and read by the cadence step. One var for the
 * whole run (not per step): the reply pauses the sequence, whichever step
 * the run is parked on. Value is the UTC millis the pause ends; 0 or absent
 * means no pause. A later reply overwrites it with a later end, so a reply
 * during the pause extends it. Kept after expiry as the high-water mark:
 * replies before the pause started are the ones that already caused a
 * pause, so they must not end the series as a human reply when the run
 * resumes. A reply during the pause is new, so the run that wakes at the
 * pause end re-reads from the pause start.
 */
export const RESPONSE_PAUSE_VAR = "__fu_response_paused_until";

/** UTC millis the run's response pause ends, 0 when no pause is recorded. */
export function readResponsePauseMs(vars: Record<string, unknown>): number {
  return readNonNeg(vars, RESPONSE_PAUSE_VAR);
}

/** Record the UTC millis a response pause ends. */
export function writeResponsePauseMs(vars: Record<string, unknown>, untilMs: number): void {
  vars[RESPONSE_PAUSE_VAR] = String(Math.max(0, Math.floor(untilMs)));
}

/** UTC millis a pause of `days` days starting at `nowMs` ends. */
export function responsePauseUntilMs(nowMs: number, days: number): number {
  return nowMs + days * RESPONSE_PAUSE_DAY_MS;
}

/**
 * Wait-for-reply sequence pause (Item E round 2), deliberately a DISTINCT
 * var from RESPONSE_PAUSE_VAR. An explicit pauseOnResponse parks the whole
 * run (earliest_claim_at pushed to the pause end) exactly as before. The
 * default wait-sequence pause must not: the reply resumes the run at once
 * and every non-lead-facing authored step (branch, classify, extract,
 * notify_owner, notify_team, update_contact, upsert_customer, goal, tags,
 * wait_for_reply) keeps running immediately, so an HQ Demo/Webchat reply
 * alert or a KYP closing update_contact/goal never waits out the pause.
 * Only a lead-facing send reached before the pause end is held: the worker
 * reparks the run right before that step until this instant and resumes
 * there, re-checking the step gates. Value is the UTC millis the hold
 * ends; 0 or absent means no hold. A later substantive reply overwrites
 * it with a later end, so a reply during the hold extends it.
 */
export const WAIT_SEQUENCE_PAUSE_VAR = "__fu_wait_sequence_paused_until";

/**
 * The lead whose reply stamped the wait-sequence pause: an E.164 phone on
 * the SMS path, a lowercased email on the email path. The worker counts a
 * send to this identity as lead-facing even when the run never extracted
 * lead_phone / lead_email, so a nudge addressed straight to the replier
 * cannot slip the hold for lack of an extracted var.
 */
export const WAIT_SEQUENCE_PAUSE_LEAD_VAR = "__fu_wait_sequence_pause_lead";

/**
 * Marker the worker sets when it reparks a run right before a held
 * lead-facing step, value the UTC millis it parked until. The inbound
 * extension reads it (with the claim instant) to tell a run held before a
 * lead send, whose earliest_claim_at must move with an extended pause,
 * from a run merely queued between nudges or parked on a later wait,
 * whose claim must not move or its non-lead steps would wait too. The
 * worker clears it on every claim, so it only ever describes the current
 * repark.
 */
export const WAIT_SEQUENCE_HOLD_VAR = "__fu_wait_sequence_held_until";

/** UTC millis the wait-sequence hold ends, 0 when no hold is recorded. */
export function readWaitSequencePauseMs(vars: Record<string, unknown>): number {
  return readNonNeg(vars, WAIT_SEQUENCE_PAUSE_VAR);
}

/** Days a substantive reply pauses a wait-for-reply follow-up sequence. */
export const WAIT_SEQUENCE_PAUSE_DAYS = 5;

/**
 * Is this inbound text a substantive reply, the kind that pauses a
 * wait-for-reply sequence? Reactions, opt-out keywords (the sequence ends
 * on those instead), and letter-free answers ("1", an emoji) are not: a
 * digit answer belongs to the authored branch logic right away. An
 * unknown body (a caller that cannot pass one) counts as substantive, so
 * the pause is never skipped for lack of plumbing.
 */
export function isSubstantiveReplyText(bodyText?: string | null): boolean {
  if (bodyText === undefined || bodyText === null) return true;
  const text = bodyText.trim();
  if (!text) return false;
  if (isTapbackText(text)) return false;
  if (isStopKeyword(text.toUpperCase())) return false;
  return /\p{L}/u.test(text);
}

/**
 * The pause a cadence step must honor, from whichever stamp the run
 * carries: an explicit pauseOnResponse / nurture pause
 * (RESPONSE_PAUSE_VAR) or a wait-sequence hold
 * (WAIT_SEQUENCE_PAUSE_VAR), the later end winning. The reply cutoff is
 * the later pause start, so the reply that opened either pause stays
 * excluded from the human-replied check (its recorded trigger id is the
 * other exclusion) and a held cadence resumes after the hold instead of
 * ending the series as human_replied. A reply during the hold is after
 * the cutoff, so it still counts and can extend the pause.
 */
export function cadenceRecordedPause(
  vars: Record<string, unknown>,
  pauseDays: number | null
): { pausedUntilMs: number; replyCutoffMs: number } {
  const explicitUntilMs = readResponsePauseMs(vars);
  const waitUntilMs = readWaitSequencePauseMs(vars);
  return {
    pausedUntilMs: Math.max(explicitUntilMs, waitUntilMs),
    replyCutoffMs: Math.max(
      responsePauseStartedAtMs(explicitUntilMs, pauseDays),
      waitUntilMs > 0 ? waitUntilMs - WAIT_SEQUENCE_PAUSE_DAYS * RESPONSE_PAUSE_DAY_MS : 0
    )
  };
}

/**
 * Step types a wait-sequence pause can hold, when the step actually
 * reaches the lead: the authored sends and AI calls to the lead. Every
 * other step type runs immediately, wait_for_reply included (a later wait
 * parks on the lead's next reply as authored; the hold applies to the
 * first lead-facing send after it). outbound_call / voice_transfer /
 * ring_handoff are voice-flow steps, never batch-run steps, so they do
 * not appear here; place_ai_call is the batch AI call to the lead.
 */
export const WAIT_SEQUENCE_HOLD_STEP_TYPES: ReadonlySet<string> = new Set([
  "send_sms",
  "send_whatsapp",
  "send_email",
  "reply_to_comment",
  "share_document",
  "place_ai_call",
  "warm_call",
  "follow_up_cadence"
]);

/**
 * The wait-sequence hold decision for one step about to run: the UTC
 * millis to repark until, or null when the step runs now. A step holds
 * only when every leg agrees: a pause is still running, the step type is
 * a lead-facing send type, its own `when` gate is met (a send skipped by
 * its gate holds nothing, so the steps after it still run), and the
 * resolved recipient is the lead (a teammate / owner send is internal).
 * At or after the pause end nothing holds, so the held step sends on the
 * resume claim and its gates are re-checked then, not frozen at repark.
 */
export function waitSequenceLeadHoldUntilMs(
  vars: Record<string, unknown>,
  step: { nowMs: number; stepType: string; whenMet: boolean; leadFacing: boolean }
): number | null {
  if (!step.whenMet || !step.leadFacing) return null;
  if (!WAIT_SEQUENCE_HOLD_STEP_TYPES.has(step.stepType)) return null;
  const untilMs = readWaitSequencePauseMs(vars);
  return untilMs > step.nowMs ? untilMs : null;
}

/**
 * Where the worker backstop stamps a reply pause from. Nurture measures
 * the pause from the reply itself: a late wake (nurture interval longer
 * than the pause) must not stretch it, so a wake past the pause goes
 * ahead and sends. A finite pauseOnResponse flow stamps from the wake
 * instead, matching the inbound pause write: the pause is a grace period
 * the run applies when it notices the reply, so a late wake still defers
 * for the full pause instead of ending the series as human_replied at
 * once. A reply with no usable created_at falls back to the wake either
 * way.
 */
export function responsePauseStampFromMs(
  nurture: boolean,
  replyCreatedAtMs: number,
  nowMs: number
): number {
  if (!nurture) return nowMs;
  return replyCreatedAtMs > 0 ? replyCreatedAtMs : nowMs;
}

/** Run var holding the inbound row that caused the recorded pause, as JSON. */
export const RESPONSE_PAUSE_TRIGGER_VAR = "__fu_response_pause_trigger";

/**
 * The inbound row that caused the recorded pause, one id per channel.
 * Recorded on the run when the pause is stamped (inbound path or the
 * worker backstop), so the backstop can exclude exactly that message when
 * it looks for a reply during the pause. A row id never changes, so the
 * exclusion holds no matter when the row itself was inserted; the time
 * cutoff in responsePauseStartedAtMs is only the fallback for pauses
 * recorded before this var existed.
 */
export type ResponsePauseTrigger = {
  sms?: string;
  email?: string;
};

/** An inbound reply the backstop found since the reply cutoff. */
export type FoundHumanReply = {
  channel: "sms" | "email";
  id: string;
  /** The row's created_at as UTC millis, 0 when it carries none or junk. */
  createdAtMs: number;
};

/** created_at as UTC millis, 0 when the row carries none or junk. */
function replyCreatedAtMs(raw: unknown): number {
  if (typeof raw !== "string" || !raw) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

/** The recorded pause trigger, {} when none is recorded or it is junk. */
export function readResponsePauseTrigger(vars: Record<string, unknown>): ResponsePauseTrigger {
  const raw = vars[RESPONSE_PAUSE_TRIGGER_VAR];
  if (typeof raw !== "string" || !raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: ResponsePauseTrigger = {};
    const sms = (parsed as { sms?: unknown }).sms;
    const email = (parsed as { email?: unknown }).email;
    if (typeof sms === "string" && sms) out.sms = sms;
    if (typeof email === "string" && email) out.email = email;
    return out;
  } catch {
    return {};
  }
}

/**
 * Record the inbound row that caused the pause, keeping the other
 * channel's trigger (one pause, one trigger per channel; a later reply on
 * the other channel extends the same pause with its own trigger).
 */
export function writeResponsePauseTrigger(
  vars: Record<string, unknown>,
  channel: "sms" | "email",
  id: string
): void {
  if (!id) return;
  const next = readResponsePauseTrigger(vars);
  next[channel] = id;
  vars[RESPONSE_PAUSE_TRIGGER_VAR] = JSON.stringify(next);
}

// Minimal structural client (matches the _shared convention): only the query
// shapes this module uses, so both the edge runtime client and test fakes fit.
// deno-lint-ignore no-explicit-any
type AnyClient = any;

/**
 * The newest inbound reply from this lead since `anchorMs`, if any. The
 * reply that opened the recorded pause is excluded by its row id (the
 * pause trigger recorded on the run): its row may have been inserted after
 * the pause was stamped, so a created_at cutoff alone cannot tell it from
 * a genuinely new reply. Without a recorded trigger the time cutoff is the
 * only guard, and a late insert still counts (the pre-trigger behavior).
 * Both channels are read, newest first, and the later reply wins; on a
 * tie the SMS wins, matching the not-interested classifier. An unordered
 * limit(1) used to return whichever row the store handed back first, so
 * an old reply could stand in for a fresh one and nurture could send
 * right after the lead answered.
 * Returns the found row's channel, id, and created_at so the caller can
 * record it as the trigger and stamp a new pause from the reply itself
 * when it stamps a new pause from this reply.
 */
export async function followUpHumanReplied(
  supabase: AnyClient,
  businessId: string,
  dial: string | null,
  email: string,
  anchorMs: number,
  trigger: ResponsePauseTrigger = {}
): Promise<FoundHumanReply | null> {
  const sinceIso = new Date(anchorMs).toISOString();
  let sms: FoundHumanReply | null = null;
  if (dial) {
    // The trigger row is excluded by id: it may have been inserted after
    // the pause was stamped, so its created_at alone cannot tell it from
    // a genuinely new reply. Without a recorded trigger the time cutoff
    // above is the only guard.
    let smsQuery = supabase
      .from("sms_inbound_jobs")
      .select("id,created_at")
      .eq("business_id", businessId)
      .eq("customer_e164", dial)
      .gt("created_at", sinceIso);
    if (trigger.sms) smsQuery = smsQuery.neq("id", trigger.sms);
    const { data, error } = await smsQuery.order("created_at", { ascending: false }).limit(1);
    if (error) throw new Error(`follow-up reply lookup: ${error.message}`);
    const row = ((data ?? []) as Array<{ id?: unknown; created_at?: unknown }>)[0];
    if (row && typeof row.id === "string" && row.id) {
      sms = { channel: "sms", id: row.id, createdAtMs: replyCreatedAtMs(row.created_at) };
    }
  }
  let emailReply: FoundHumanReply | null = null;
  if (email) {
    // email_log is purged from central for a vps tenant. A reply weeks into
    // this series only exists on their box. A box failure throws so the run
    // retries instead of texting someone who already answered.
    if (await edgeIsVpsReadMode(supabase, businessId)) {
      const rows = await edgeReadMovedRows<{ id: string; created_at?: string }>(supabase, businessId, {
        table: "email_log",
        columns: ["id", "created_at"],
        filters: [
          { column: "business_id", op: "eq", value: businessId },
          { column: "direction", op: "eq", value: "inbound" },
          { column: "from_email", op: "ilike", value: emailIlikePattern(email) },
          { column: "created_at", op: "gt", value: sinceIso },
          ...(trigger.email
            ? [{ column: "id", op: "neq" as const, value: trigger.email }]
            : [])
        ],
        order: [{ column: "created_at", ascending: false }],
        limit: 1
      });
      const row = rows[0];
      if (row && typeof row.id === "string" && row.id) {
        emailReply = { channel: "email", id: row.id, createdAtMs: replyCreatedAtMs(row.created_at) };
      }
    } else {
      let emailQuery = supabase
        .from("email_log")
        .select("id,created_at")
        .eq("business_id", businessId)
        .eq("direction", "inbound")
        .ilike("from_email", emailIlikePattern(email))
        .gt("created_at", sinceIso);
      if (trigger.email) emailQuery = emailQuery.neq("id", trigger.email);
      const { data, error } = await emailQuery.order("created_at", { ascending: false }).limit(1);
      if (error) throw new Error(`follow-up email reply lookup: ${error.message}`);
      const row = ((data ?? []) as Array<{ id?: unknown; created_at?: unknown }>)[0];
      if (row && typeof row.id === "string" && row.id) {
        emailReply = { channel: "email", id: row.id, createdAtMs: replyCreatedAtMs(row.created_at) };
      }
    }
  }
  // Only the newer reply counts; on a tie the SMS wins.
  if (sms && emailReply) return sms.createdAtMs >= emailReply.createdAtMs ? sms : emailReply;
  return sms ?? emailReply;
}

/** A wait-sequence hold re-derived from the lead's latest substantive reply. */
export type WaitSequenceReplyHold = {
  /** UTC millis the hold ends: the reply plus the pause days. */
  untilMs: number;
  channel: "sms" | "email";
  /** The inbound row that opened the hold, recorded as the pause trigger. */
  id: string;
  replyAtMs: number;
  /** The identity that replied: an E.164 phone or a lowercased email. */
  leadIdentity: string;
};

/**
 * The worker backstop for a lost wait-sequence stamp (round 3). The
 * inbound stamp is a revision-gated write on a parked run: a wait reply
 * requeues the run and the worker can claim it before the stamp lands,
 * and a reply that arrives while the run is executing is never seen by
 * the parked-run lookup at all. Either way the stamped var is missing or
 * stale, so right before a lead-facing send the worker re-reads the
 * lead's latest substantive reply and holds when it is inside the pause
 * window. Only replies after `sinceMs` count (the caller passes the run
 * creation instant, so the reply that triggered the run never holds its
 * opening send) and only inside the window, so an expired hold never
 * re-holds. Digit and tapback replies after a substantive one do not
 * clear it: the scan walks newest first to the newest substantive reply
 * on each channel and the later channel wins, SMS on a tie. Email reads
 * follow the residency split, and a read failure throws so the run
 * retries instead of sending the canned nudge past a reply it could not
 * see.
 */
export async function followUpWaitSequenceReplyHold(
  supabase: AnyClient,
  businessId: string,
  dial: string | null,
  email: string,
  sinceMs: number,
  nowMs: number
): Promise<WaitSequenceReplyHold | null> {
  const cutoffMs = Math.max(
    sinceMs,
    nowMs - WAIT_SEQUENCE_PAUSE_DAYS * RESPONSE_PAUSE_DAY_MS
  );
  const sinceIso = new Date(cutoffMs).toISOString();
  let sms: WaitSequenceReplyHold | null = null;
  if (dial) {
    const { data, error } = await supabase
      .from("sms_inbound_jobs")
      .select("id,created_at,payload")
      .eq("business_id", businessId)
      .eq("customer_e164", dial)
      .gt("created_at", sinceIso)
      .order("created_at", { ascending: false })
      .limit(25);
    if (error) throw new Error(`wait-sequence reply lookup: ${error.message}`);
    for (const row of (data ?? []) as Array<{
      id?: unknown;
      created_at?: unknown;
      payload?: unknown;
    }>) {
      const replyAtMs = replyCreatedAtMs(row.created_at);
      if (typeof row.id !== "string" || !row.id || replyAtMs <= cutoffMs) continue;
      const envelope = row.payload as { data?: { payload?: Record<string, unknown> } } | null;
      const inner =
        envelope?.data?.payload ?? (row.payload as Record<string, unknown> | undefined);
      if (!inner || !isSubstantiveReplyText(inboundSmsBody(inner))) continue;
      sms = {
        untilMs: replyAtMs + WAIT_SEQUENCE_PAUSE_DAYS * RESPONSE_PAUSE_DAY_MS,
        channel: "sms",
        id: row.id,
        replyAtMs,
        leadIdentity: dial
      };
      break;
    }
  }
  let emailHold: WaitSequenceReplyHold | null = null;
  if (email) {
    let rows: Array<{ id?: unknown; created_at?: unknown; body_preview?: unknown }>;
    if (await edgeIsVpsReadMode(supabase, businessId)) {
      rows = await edgeReadMovedRows(supabase, businessId, {
        table: "email_log",
        columns: ["id", "created_at", "body_preview"],
        filters: [
          { column: "business_id", op: "eq", value: businessId },
          { column: "direction", op: "eq", value: "inbound" },
          { column: "from_email", op: "ilike", value: emailIlikePattern(email) },
          { column: "created_at", op: "gt", value: sinceIso }
        ],
        order: [{ column: "created_at", ascending: false }],
        limit: 25
      });
    } else {
      const { data, error } = await supabase
        .from("email_log")
        .select("id,created_at,body_preview")
        .eq("business_id", businessId)
        .eq("direction", "inbound")
        .ilike("from_email", emailIlikePattern(email))
        .gt("created_at", sinceIso)
        .order("created_at", { ascending: false })
        .limit(25);
      if (error) throw new Error(`wait-sequence email reply lookup: ${error.message}`);
      rows = (data ?? []) as typeof rows;
    }
    for (const row of rows) {
      const replyAtMs = replyCreatedAtMs(row.created_at);
      if (typeof row.id !== "string" || !row.id || replyAtMs <= cutoffMs) continue;
      const body = typeof row.body_preview === "string" ? row.body_preview : "";
      if (!isSubstantiveReplyText(topReplyText(body))) continue;
      emailHold = {
        untilMs: replyAtMs + WAIT_SEQUENCE_PAUSE_DAYS * RESPONSE_PAUSE_DAY_MS,
        channel: "email",
        id: row.id,
        replyAtMs,
        leadIdentity: email.trim().toLowerCase()
      };
      break;
    }
  }
  if (sms && emailHold) return sms.replyAtMs >= emailHold.replyAtMs ? sms : emailHold;
  return sms ?? emailHold;
}

/**
 * The latest inbound reply since the anchor, SMS or email, read as an
 * explicit not-interested. Only the newer reply counts: a refusal followed
 * by a re-engagement is not a refusal anymore, and a re-engagement followed
 * by a refusal still is. The two channels are compared by created_at; on a
 * tie the SMS wins. The SMS body is unwrapped the same way the contact
 * timeline does (payload.data.payload), and the email body is the log
 * preview (first ~500 chars, enough to classify). Throws on a read failure
 * so the run retries instead of texting someone who already said no.
 */
export async function followUpLatestReplyNotInterested(
  supabase: AnyClient,
  businessId: string,
  dial: string | null,
  email: string,
  anchorMs: number
): Promise<boolean> {
  const sinceIso = new Date(anchorMs).toISOString();
  let sms: { text: string; createdAtMs: number } | null = null;
  if (dial) {
    const { data, error } = await supabase
      .from("sms_inbound_jobs")
      .select("payload,created_at")
      .eq("business_id", businessId)
      .eq("customer_e164", dial)
      .gt("created_at", sinceIso)
      .order("created_at", { ascending: false })
      .limit(1);
    if (error) throw new Error(`follow-up reply text lookup: ${error.message}`);
    const row = ((data ?? []) as Array<{ payload?: unknown; created_at?: unknown }>)[0];
    const envelope = row?.payload as { data?: { payload?: Record<string, unknown> } } | null;
    const inner = envelope?.data?.payload ?? (row?.payload as Record<string, unknown> | undefined);
    if (inner) {
      sms = { text: inboundSmsBody(inner), createdAtMs: replyCreatedAtMs(row?.created_at) };
    }
  }
  let emailReply: { text: string; createdAtMs: number } | null = null;
  if (email) {
    const preview = await followUpLatestInboundEmailPreview(supabase, businessId, email, sinceIso);
    // The preview quotes our own footer ("You can unsubscribe here"), so
    // classify only what the lead typed above the quoted history.
    if (preview.body) {
      emailReply = { text: topReplyText(preview.body), createdAtMs: preview.createdAtMs };
    }
  }
  // Only the newer reply classifies; on a tie the SMS wins.
  const latest =
    sms && emailReply
      ? sms.createdAtMs >= emailReply.createdAtMs
        ? sms
        : emailReply
      : sms ?? emailReply;
  if (!latest) return false;
  return classifyCadenceReply(latest.text) === "not_interested";
}

/**
 * Latest inbound email body preview since an instant, plus its created_at:
 * "" and 0 when none. Same residency split as the reply check: email_log
 * lives on the box for a vps tenant, and a box failure throws so the run
 * retries.
 */
export async function followUpLatestInboundEmailPreview(
  supabase: AnyClient,
  businessId: string,
  email: string,
  sinceIso: string
): Promise<{ body: string; createdAtMs: number }> {
  if (await edgeIsVpsReadMode(supabase, businessId)) {
    const rows = await edgeReadMovedRows<{ body_preview: string | null; created_at?: string }>(
      supabase,
      businessId,
      {
        table: "email_log",
        columns: ["body_preview", "created_at"],
        filters: [
          { column: "business_id", op: "eq", value: businessId },
          { column: "direction", op: "eq", value: "inbound" },
          { column: "from_email", op: "ilike", value: emailIlikePattern(email) },
          { column: "created_at", op: "gt", value: sinceIso }
        ],
        order: [{ column: "created_at", ascending: false }],
        limit: 1
      }
    );
    const row = rows[0];
    return { body: row?.body_preview ?? "", createdAtMs: replyCreatedAtMs(row?.created_at) };
  }
  const { data, error } = await supabase
    .from("email_log")
    .select("body_preview,created_at")
    .eq("business_id", businessId)
    .eq("direction", "inbound")
    .ilike("from_email", emailIlikePattern(email))
    .gt("created_at", sinceIso)
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw new Error(`follow-up email reply lookup: ${error.message}`);
  const row = ((data ?? []) as Array<{ body_preview?: string | null; created_at?: unknown }>)[0];
  return { body: row?.body_preview ?? "", createdAtMs: replyCreatedAtMs(row?.created_at) };
}

/**
 * UTC millis the recorded response pause started, 0 when no pause is
 * recorded or the days are invalid. The pause end minus its length is the
 * start: the inbound write stamps the end from the reply's arrival, so a
 * reply that arrived during the pause falls after the start. The reply
 * that opened the pause is excluded by its recorded trigger id (see
 * followUpHumanReplied); this cutoff is the fallback for pauses recorded
 * before a trigger was kept, where the opening reply was inserted just
 * before the inbound write ran and falls before the start.
 */
export function responsePauseStartedAtMs(
  recordedPauseUntilMs: number,
  pauseDays: number | null
): number {
  if (!recordedPauseUntilMs || pauseDays === null) return 0;
  return recordedPauseUntilMs - pauseDays * RESPONSE_PAUSE_DAY_MS;
}

/**
 * Validated pause days from a flow options object, or null when the option
 * is unset or malformed. The schema caps days at 1..30 at save time; a row
 * that predates the option (or was written by hand) must never pause.
 */
export function pauseOnResponseDays(options: unknown): number | null {
  const raw = (options as { pauseOnResponse?: unknown } | null | undefined)?.pauseOnResponse;
  if (!raw || typeof raw !== "object") return null;
  const days = (raw as { days?: unknown }).days;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 30) return null;
  return days;
}

/**
 * Days a reply pauses a nurture cadence: a flow pauseOnResponse wins,
 * then the cadence's own pauseDays, then the 5-day default. The worker
 * and the decision layer must agree, or the pause the worker stamps and
 * the pause the decision defers on disagree. The cadence value is
 * validated to 1..30 by cadenceProblems before a cadence reaches here,
 * so no re-check is needed.
 */
export function nurturePauseDays(
  cadence: LeadFollowUpCadence,
  flowPauseDays: number | null | undefined
): number {
  return flowPauseDays ?? cadence.nurture?.pauseDays ?? NURTURE_DEFAULT_PAUSE_DAYS;
}

function stateKey(stepId: string, suffix: string): string {
  return `__fu_${stepId}_${suffix}`;
}

function readNonNeg(vars: Record<string, unknown>, key: string): number {
  const raw = vars[key];
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

export function readCadenceState(
  vars: Record<string, unknown>,
  stepId: string
): CadenceRuntimeState {
  const open = vars[stateKey(stepId, "open_email")];
  const lastSms = readNonNeg(vars, stateKey(stepId, "last_sms"));
  const lastEmail = readNonNeg(vars, stateKey(stepId, "last_email"));
  const smsRaw = vars[stateKey(stepId, "last_sms")];
  const emailRaw = vars[stateKey(stepId, "last_email")];
  const ownerRaw = vars[stateKey(stepId, "nurture_owner")];
  const tagRaw = vars[stateKey(stepId, "nurture_tag")];
  const lastMsgRaw = vars[stateKey(stepId, "last_nurture_message")];
  return {
    index: readNonNeg(vars, stateKey(stepId, "index")),
    anchorMs: readNonNeg(vars, stateKey(stepId, "anchor")),
    openingEmailSent: open === "1" || open === 1,
    smsCount: readNonNeg(vars, stateKey(stepId, "sms_count")),
    lastSmsMs: smsRaw === undefined || smsRaw === null || smsRaw === "" || lastSms <= 0 ? null : lastSms,
    lastEmailMs:
      emailRaw === undefined || emailRaw === null || emailRaw === "" || lastEmail <= 0
        ? null
        : lastEmail,
    rotation: readNonNeg(vars, stateKey(stepId, "rotation")),
    nurtureOwner:
      ownerRaw === undefined || ownerRaw === null
        ? null
        : typeof ownerRaw === "string"
          ? ownerRaw
          : String(ownerRaw),
    nurtureTagPresent:
      tagRaw === "1" || tagRaw === 1 ? true : tagRaw === "0" || tagRaw === 0 ? false : null,
    lastNurtureMessage:
      lastMsgRaw === undefined || lastMsgRaw === null || lastMsgRaw === ""
        ? null
        : String(lastMsgRaw)
  };
}

export function writeCadenceState(
  vars: Record<string, string>,
  stepId: string,
  state: CadenceRuntimeState
): void {
  vars[stateKey(stepId, "index")] = String(state.index);
  vars[stateKey(stepId, "anchor")] = String(state.anchorMs);
  vars[stateKey(stepId, "open_email")] = state.openingEmailSent ? "1" : "0";
  vars[stateKey(stepId, "sms_count")] = String(state.smsCount);
  vars[stateKey(stepId, "rotation")] = String(state.rotation);
  if (state.nurtureOwner === null) delete vars[stateKey(stepId, "nurture_owner")];
  else vars[stateKey(stepId, "nurture_owner")] = state.nurtureOwner;
  if (state.nurtureTagPresent === null) delete vars[stateKey(stepId, "nurture_tag")];
  else vars[stateKey(stepId, "nurture_tag")] = state.nurtureTagPresent ? "1" : "0";
  if (state.lastNurtureMessage === null) delete vars[stateKey(stepId, "last_nurture_message")];
  else vars[stateKey(stepId, "last_nurture_message")] = state.lastNurtureMessage;
  if (state.lastSmsMs) vars[stateKey(stepId, "last_sms")] = String(state.lastSmsMs);
  else delete vars[stateKey(stepId, "last_sms")];
  if (state.lastEmailMs) vars[stateKey(stepId, "last_email")] = String(state.lastEmailMs);
  else delete vars[stateKey(stepId, "last_email")];
}

export function usablePhone(raw: string): boolean {
  const t = raw.trim();
  if (!t || t.toLowerCase() === "none") return false;
  const digits = t.replace(/[^\d]/g, "");
  return digits.length >= 8 && digits.length <= 15;
}

export function usableEmail(raw: string): boolean {
  const t = raw.trim().toLowerCase();
  if (!t || t === "none") return false;
  return isPlausibleEmail(t);
}

function clockMinutes(hhmm: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

function copyProblems(label: string, text: string, kind: "sms" | "email" | "subject"): string[] {
  const out: string[] = [];
  if (text.includes("\u2014") || text.includes("\u2013")) {
    out.push(`${label} uses a dash the house style forbids`);
  }
  if (/enquir/i.test(text)) out.push(`${label} uses the British spelling enquiry`);
  if (/ai receptionist/i.test(text)) out.push(`${label} calls the product an AI receptionist`);
  if (/(?:\+?\d[\d\s().-]{8,}\d)/.test(text)) out.push(`${label} contains a phone number`);
  // The STOP / ALTO line is not stored in the text. guardLeadOutboundSms
  // adds it on the first outbound in the thread and leaves it off later ones.
  if (kind === "email" && !/say stop/i.test(text)) {
    out.push(`${label} must tell the person to say stop`);
  }
  return out;
}

function isTouch(value: unknown): value is CadenceTouch {
  if (!value || typeof value !== "object") return false;
  const t = value as CadenceTouch;
  return (
    typeof t.delayMinutes === "number" &&
    (t.channel === "sms" || t.channel === "email") &&
    typeof t.smsBody === "string" &&
    typeof t.emailSubject === "string" &&
    typeof t.emailBody === "string"
  );
}

function isNurtureMessage(value: unknown): value is NurtureMessage {
  if (!value || typeof value !== "object") return false;
  const m = value as NurtureMessage;
  return (
    (m.channel === "sms" || m.channel === "email") &&
    typeof m.smsBody === "string" &&
    typeof m.emailSubject === "string" &&
    typeof m.emailBody === "string"
  );
}

/**
 * Problems in a nurture schedule. The touch caps are lifted here: a pool
 * that repeats has no gap to cap and no touch count to bound.
 */
function nurtureProblems(row: Partial<LeadFollowUpCadence>): string[] {
  const errors: string[] = [];
  const n = row.nurture;
  if (!n || typeof n !== "object") {
    errors.push("A nurture schedule needs its interval and message pool.");
    return errors;
  }
  if (
    typeof n.intervalDays !== "number" ||
    !Number.isInteger(n.intervalDays) ||
    n.intervalDays < NURTURE_MIN_INTERVAL_DAYS ||
    n.intervalDays > NURTURE_MAX_INTERVAL_DAYS
  ) {
    errors.push(
      `Nurture interval must be ${NURTURE_MIN_INTERVAL_DAYS} to ${NURTURE_MAX_INTERVAL_DAYS} days.`
    );
  }
  if (!Array.isArray(n.messages) || n.messages.length < NURTURE_MIN_POOL) {
    errors.push(`A nurture pool needs at least ${NURTURE_MIN_POOL} messages to rotate.`);
    return errors;
  }
  if (n.messages.length > NURTURE_MAX_POOL) {
    errors.push(`A nurture pool cannot have more than ${NURTURE_MAX_POOL} messages.`);
    return errors;
  }
  const seenSms = new Set<string>();
  for (let i = 0; i < n.messages.length; i += 1) {
    const message = n.messages[i];
    if (!isNurtureMessage(message)) {
      errors.push(`Nurture message ${i + 1} is missing a channel or copy.`);
      continue;
    }
    errors.push(...copyProblems(`Nurture message ${i + 1} text`, message.smsBody, "sms"));
    if (!message.emailSubject.trim()) {
      errors.push(`Nurture message ${i + 1} email needs a subject.`);
    }
    errors.push(...copyProblems(`Nurture message ${i + 1} email`, message.emailSubject, "subject"));
    errors.push(...copyProblems(`Nurture message ${i + 1} email`, message.emailBody, "email"));
    const smsKey = message.smsBody.trim();
    if (seenSms.has(smsKey)) {
      errors.push(`Nurture message ${i + 1} repeats an earlier text; the pool must not repeat.`);
    }
    seenSms.add(smsKey);
  }
  if (n.stopTags !== undefined) {
    if (
      !Array.isArray(n.stopTags) ||
      n.stopTags.some((t) => typeof t !== "string" || !t.trim())
    ) {
      errors.push("Nurture stop tags must be tag names.");
    } else if (n.stopTags.length > MAX_TOUCHES) {
      errors.push(`Nurture stop tags cannot exceed ${MAX_TOUCHES}.`);
    }
  }
  if (n.nurtureTag !== undefined && (typeof n.nurtureTag !== "string" || !n.nurtureTag.trim())) {
    errors.push("Nurture tag must be a tag name.");
  }
  if (
    n.pauseDays !== undefined &&
    (typeof n.pauseDays !== "number" ||
      !Number.isInteger(n.pauseDays) ||
      n.pauseDays < 1 ||
      n.pauseDays > 30)
  ) {
    errors.push("Nurture pause days must be 1 to 30.");
  }
  return errors;
}

/**
 * Problems that make a stored schedule illegal. Empty means it may be saved
 * and sent. Shape errors come first so a broken row does not throw.
 */
export function cadenceProblems(value: unknown): string[] {
  if (!value || typeof value !== "object") return ["Schedule must be an object."];
  const row = value as Partial<LeadFollowUpCadence>;
  const errors: string[] = [];
  if (row.version !== 1) errors.push("Schedule version must be 1.");
  if (row.preset !== "first_week" && row.preset !== "decay_until_stop") {
    errors.push("Schedule preset must be first week or keep following up.");
  }
  if (row.mode !== undefined && row.mode !== "nurture") {
    errors.push("Schedule mode must be nurture when set.");
  }
  const quiet = row.quietHours;
  if (!quiet || typeof quiet !== "object") {
    errors.push("Schedule needs quiet hours.");
  } else {
    if (typeof quiet.timezone !== "string" || !quiet.timezone.trim()) {
      errors.push("Quiet hours need a timezone.");
    }
    const resume = clockMinutes(typeof quiet.resumeAt === "string" ? quiet.resumeAt : "");
    const stop = clockMinutes(typeof quiet.noSendAfter === "string" ? quiet.noSendAfter : "");
    if (resume === null) errors.push("Quiet hours resume time must be HH:MM.");
    if (stop === null) errors.push("Quiet hours last-send time must be HH:MM.");
    if (resume !== null && resume < EARLIEST_RESUME_MIN) {
      errors.push("Quiet hours must resume at 08:00 or later.");
    }
    if (stop !== null && stop > LATEST_SEND_MIN) {
      errors.push("Quiet hours must stop sending by 21:00.");
    }
    if (resume !== null && stop !== null && stop <= resume) {
      errors.push("Quiet hours must cover the night, with the last send after the morning resume.");
    }
  }
  if (typeof row.smsAtAnchor !== "boolean") {
    errors.push("Schedule must say whether a text already went out.");
  }
  if (row.openingEmail === undefined) {
    errors.push("Schedule needs an opening email or null.");
  } else if (row.openingEmail !== null) {
    if (
      typeof row.openingEmail !== "object" ||
      typeof row.openingEmail.subject !== "string" ||
      !row.openingEmail.subject.trim() ||
      typeof row.openingEmail.body !== "string"
    ) {
      errors.push("Opening email needs a subject and a body.");
    } else {
      errors.push(...copyProblems("Opening email", row.openingEmail.subject, "subject"));
      errors.push(...copyProblems("Opening email", row.openingEmail.body, "email"));
    }
  }
  if (row.mode === "nurture") {
    if (!Array.isArray(row.touches)) {
      errors.push("Schedule needs a touch list.");
      return errors;
    }
    if (row.touches.length !== 0) {
      errors.push("A nurture schedule repeats its message pool; it takes no fixed touches.");
    }
    errors.push(...nurtureProblems(row));
    return errors;
  }
  if (!Array.isArray(row.touches) || row.touches.length === 0) {
    errors.push("Schedule needs at least one touch.");
    return errors;
  }
  if (row.touches.length > MAX_TOUCHES) {
    errors.push(`Schedule cannot have more than ${MAX_TOUCHES} touches.`);
    return errors;
  }
  const touches: CadenceTouch[] = [];
  for (let i = 0; i < row.touches.length; i += 1) {
    const touch = row.touches[i];
    if (!isTouch(touch)) {
      errors.push(`Touch ${i + 1} is missing a delay, a channel, or copy.`);
      continue;
    }
    if (!Number.isInteger(touch.delayMinutes) || touch.delayMinutes < 1) {
      errors.push(`Touch ${i + 1} delay must be a whole number of minutes.`);
    }
    errors.push(...copyProblems(`Touch ${i + 1} text`, touch.smsBody, "sms"));
    if (!touch.emailSubject.trim()) errors.push(`Touch ${i + 1} email needs a subject.`);
    errors.push(...copyProblems(`Touch ${i + 1} email`, touch.emailSubject, "subject"));
    errors.push(...copyProblems(`Touch ${i + 1} email`, touch.emailBody, "email"));
    touches.push(touch);
  }
  if (touches.length !== row.touches.length) return errors;

  let prev = 0;
  const gaps: number[] = [];
  for (let i = 0; i < touches.length; i += 1) {
    const delay = touches[i].delayMinutes;
    if (delay <= prev) {
      errors.push("Each touch must be later than the one before it.");
      break;
    }
    const gap = delay - prev;
    if (gap > MAX_GAP_MINUTES) {
      errors.push("No gap can be longer than 14 days.");
    }
    gaps.push(gap);
    prev = delay;
  }
  for (let i = 1; i < gaps.length; i += 1) {
    if (gaps[i] < gaps[i - 1]) {
      errors.push("The schedule cannot get more frequent later.");
      break;
    }
  }

  if (row.smsAtAnchor === true || row.smsAtAnchor === false) {
    let lastSms: number | null = row.smsAtAnchor ? 0 : null;
    let smsCount = 0;
    let lastEmail: number | null = null;
    for (const touch of touches) {
      if (touch.channel === "sms") {
        const day0 =
          row.smsAtAnchor === true &&
          smsCount === 0 &&
          touch.delayMinutes >= DAY0_MIN &&
          touch.delayMinutes <= DAY0_MAX;
        if (lastSms !== null && !day0 && touch.delayMinutes - lastSms < MIN_SMS_GAP_MS / 60000) {
          errors.push("Texts must be at least 20 hours apart after the first day.");
        }
        const sent = (row.smsAtAnchor ? 1 : 0) + smsCount;
        if (!day0 && sent >= 2 && touch.delayMinutes < 24 * 60) {
          errors.push("At most two texts in the first 24 hours.");
        }
        lastSms = touch.delayMinutes;
        smsCount += 1;
      } else if (lastEmail !== null && touch.delayMinutes - lastEmail < MIN_EMAIL_GAP_MS / 60000) {
        errors.push("Emails must be at least 12 hours apart.");
      } else {
        lastEmail = touch.delayMinutes;
      }
    }
  }
  return errors;
}

export function parseLeadFollowUpCadence(value: unknown): LeadFollowUpCadence | null {
  if (cadenceProblems(value).length > 0) return null;
  return value as LeadFollowUpCadence;
}

function nameToken(nameVar: string | undefined): string {
  return `{{vars.${nameVar && nameVar.trim() ? nameVar.trim() : "lead_first_name"}}}`;
}

function fillName(text: string, leadName: string): string {
  const trimmed = leadName.trim();
  const safe = !trimmed || trimmed.toLowerCase() === "none" ? "there" : trimmed.replace(/[{}]/g, "");
  return text.replaceAll("{{vars.lead_first_name}}", safe).replaceAll(/\{\{vars\.[a-zA-Z0-9_]+\}\}/g, safe);
}

type CopyPair = { sms: string; subject: string; email: string };

function resolvedLink(
  family: "signup" | "onboard",
  signupUrl: string,
  onboardingUrl: string
): { family: "signup" | "onboard"; link: string } {
  const signup = signupUrl.trim();
  const onboard = onboardingUrl.trim();
  if (family === "signup" && signup) return { family: "signup", link: signup };
  if (family === "onboard" && onboard) return { family: "onboard", link: onboard };
  if (signup) return { family: "signup", link: signup };
  if (onboard) return { family: "onboard", link: onboard };
  return { family, link: "" };
}

function sentences(input: {
  sender: string;
  brand: string;
  name: string;
  signupUrl: string;
  onboardingUrl: string;
  family: "signup" | "onboard";
  variant: 0 | 1;
}): CopyPair {
  const { sender, brand, name, variant } = input;
  const picked = resolvedLink(input.family, input.signupUrl, input.onboardingUrl);
  const family = picked.family;
  const link = picked.link;
  const stopMail = "Reply to this email and say stop, and I will not contact you again.";
  if (!link) {
    const sms =
      variant === 0
        ? `Hi ${name}, it's ${sender} from ${brand}. Reply here when you are ready and I will help you get started.`
        : `Hi ${name}, ${sender} at ${brand} again. Reply here whenever you want to get started.`;
    return {
      sms,
      subject: `A note from ${brand}`,
      email: `Hi ${name},\n\nIt's ${sender} from ${brand}. Reply to this email when you are ready and I will help you get started.\n\n${stopMail}`
    };
  }
  if (family === "signup") {
    const sms =
      variant === 0
        ? `Hi ${name}, it's ${sender} from ${brand}. You can create your account and sign up here: ${link}`
        : `Hi ${name}, ${sender} at ${brand} again. Signup takes a few minutes whenever you are ready: ${link}`;
    const subject = variant === 0 ? `Create your ${brand} account` : `Your ${brand} signup link`;
    return {
      sms,
      subject,
      email: `Hi ${name},\n\nIt's ${sender} from ${brand}. You can finish signing up here:\n${link}\n\n${stopMail}`
    };
  }
  const sms =
    variant === 0
      ? `Hi ${name}, it's ${sender} from ${brand}. The onboarding questionnaire is the fastest way to get your AI coworker set up: ${link}`
      : `Hi ${name}, still glad you asked about ${brand}. Start the onboarding questionnaire here: ${link}`;
  const subject = variant === 0 ? `Your ${brand} onboarding link` : `Ready to set up your AI coworker?`;
  return {
    sms,
    subject,
    email: `Hi ${name},\n\nIt's ${sender} from ${brand}. You can finish onboarding here:\n${link}\n\n${stopMail}`
  };
}

export function buildLeadFollowUpCadence(input: CadenceBuildInput): LeadFollowUpCadence {
  const brand = input.brand.trim() || "us";
  const sender = input.senderFirstName.trim() || brand;
  const name = nameToken(input.nameVar);
  const delays = input.preset === "decay_until_stop" ? DECAY_DELAYS : FIRST_WEEK_DELAYS;
  const opening = sentences({
    sender,
    brand,
    name,
    signupUrl: input.signupUrl,
    onboardingUrl: input.onboardingUrl,
    family: input.onboardingUrl.trim() ? "onboard" : "signup",
    variant: 0
  });
  const touches: CadenceTouch[] = delays.map((delayMinutes, i) => {
    const family = i % 4 < 2 ? "signup" : "onboard";
    const variant: 0 | 1 = Math.floor(i / 4) % 2 === 0 ? 0 : 1;
    const copy = sentences({
      sender,
      brand,
      name,
      signupUrl: input.signupUrl,
      onboardingUrl: input.onboardingUrl,
      family,
      variant
    });
    return {
      delayMinutes,
      channel: i % 2 === 0 ? "sms" : "email",
      smsBody: copy.sms,
      emailSubject: copy.subject,
      emailBody: copy.email
    };
  });
  return {
    version: 1,
    preset: input.preset,
    quietHours: input.quietHours,
    smsAtAnchor: true,
    openingEmail: { subject: opening.subject, body: opening.email },
    touches,
    senderFirstName: sender,
    signupUrl: input.signupUrl.trim(),
    onboardingUrl: input.onboardingUrl.trim()
  };
}

export function defaultFirstWeekCadence(input: {
  timezone: string;
  brand: string;
}): LeadFollowUpCadence {
  return buildLeadFollowUpCadence({
    preset: "first_week",
    brand: input.brand,
    senderFirstName: "",
    signupUrl: "",
    onboardingUrl: "",
    quietHours: {
      timezone: input.timezone.trim() || FLOW_TIMEZONE_LAST_RESORT,
      resumeAt: "08:00",
      noSendAfter: "20:00"
    }
  });
}

function quietResumeAt(cadence: LeadFollowUpCadence, atMs: number): number | null {
  const decision = smsQuietDecision(atMs, cadence.quietHours);
  return decision.allowed ? null : decision.resumeAtMs;
}

function pushOutOfQuiet(cadence: LeadFollowUpCadence, atMs: number): number {
  return quietResumeAt(cadence, atMs) ?? atMs;
}

function smsHold(
  cadence: LeadFollowUpCadence,
  state: CadenceRuntimeState,
  facts: CadenceFacts,
  touch: CadenceTouch
): { blocked: boolean; readyAt: number } {
  const day0 =
    cadence.smsAtAnchor &&
    facts.hasPhone &&
    state.smsCount === 0 &&
    touch.delayMinutes >= DAY0_MIN &&
    touch.delayMinutes <= DAY0_MAX;
  const prior =
    state.lastSmsMs ??
    (cadence.smsAtAnchor && facts.hasPhone && state.smsCount === 0 ? state.anchorMs : null);
  let ready = facts.nowMs;
  let blocked = false;
  if (prior !== null && !day0 && facts.nowMs - prior < MIN_SMS_GAP_MS) {
    blocked = true;
    ready = prior + MIN_SMS_GAP_MS;
  }
  const sent = (cadence.smsAtAnchor && facts.hasPhone ? 1 : 0) + state.smsCount;
  const windowEnd = state.anchorMs + DAY_MS;
  if (!day0 && sent >= 2 && facts.nowMs < windowEnd) {
    blocked = true;
    ready = Math.max(ready, windowEnd);
  }
  return { blocked, readyAt: ready };
}

function emailHold(state: CadenceRuntimeState, nowMs: number): { blocked: boolean; readyAt: number } {
  if (state.lastEmailMs === null) return { blocked: false, readyAt: nowMs };
  const readyAt = state.lastEmailMs + MIN_EMAIL_GAP_MS;
  if (nowMs < readyAt) return { blocked: true, readyAt };
  return { blocked: false, readyAt: nowMs };
}

function defer(
  reason: "quiet" | "gap" | "next_touch" | "paused",
  resumeAtMs: number,
  state: CadenceRuntimeState
): CadenceDecision {
  return { action: "defer", reason, resumeAtMs, state };
}

/**
 * Refusal phrases that end a nurture series. Deliberately narrow: a bare
 * "not interested" ends it, but a question or a "but tell me about ..."
 * continuation does not, and neither does a deferral ("call me in 6
 * months", "not right now", "not at this time", "not looking"). A
 * STOP-style opt-out is also a refusal here, though the opt-out
 * check ends the series first. Keep the list short and anchored: the whole
 * message must BE the refusal, or start with it and carry no continuation.
 * "no me interesa" lives here, not in the opt-out list: it is a refusal,
 * so a time qualifier ("por ahora") keeps it going instead of ending it.
 * "not now" is a refusal too, so a permanent word next to it ("not now
 * or ever") ends the series while plain "not now" keeps going.
 */
const REFUSAL_PHRASES = [
  "not interested",
  "not interest",
  "im not interested",
  "i am not interested",
  "no interest",
  "no thanks",
  "no thank you",
  "please remove me",
  "remove me",
  "take me off your list",
  "take me off",
  "do not contact me",
  "dont contact me",
  "stop contacting me",
  "leave me alone",
  "send me nothing",
  "dont send me anything",
  "please dont send me anything",
  "send me no more",
  "send me nada",
  "not for me",
  "unsubscribe",
  "stop",
  "no me interesa",
  "no me interesan",
  "mandame nada",
  "no me mandes nada",
  "no me mandes nada mas",
  // Bare only: findRefusal only lets this through as the whole reply
  // or with a "mas" / "por favor" / "gracias" tail.
  "no mandes nada",
  "not now"
] as const;

/**
 * Hard opt-out patterns that end the series wherever they appear in the
 * message. Checked before the keep-going words, so a deferral word
 * ("maybe", "until", "yet") cannot rescue an explicit opt-out. Whole words
 * only, and the object must mean the lead themselves: "stop texting my
 * wife" and "do not contact my tenant" are not opt-outs, and neither is
 * "take me off the waitlist" (the list must be ours). "unsubscribe" is
 * not a pattern here: it needs its object and its mood checked, so
 * hasUnsubscribeOptOut handles it. A match preceded directly by
 * dont, do not, never or nunca does not count: "please dont stop texting
 * me" is asking us to continue. Neither does one preceded by those words
 * plus "ever" ("dont ever stop texting me"), unless the match itself
 * starts with "do not" or "dont": "Never, ever, do not contact me" is an
 * opt-out, the "ever" there intensifies the refusal instead of negating
 * it. "remove me from" is not a pattern here:
 * it needs its object checked, so hasRemoveMeOptOut handles it.
 */
const OPT_OUT_PATTERNS: readonly RegExp[] = [
  // A verb list is one refusal: "stop calling, texting and emailing
  // me" refuses every channel listed, not just the first. The cleanup
  // strips commas, so a comma between verbs is a bare space here.
  /\bstop (texting|txting|txt|contacting|messaging|emailing|calling|sending)(( and | or | )(texting|txting|txt|contacting|messaging|emailing|calling|sending))* (me|us|this number)\b/g,
  /\bstop sending (me |us )?(texts|messages|emails)\b/g,
  /\b(do not|dont) send (me |us )?(anymore |any more |no more )?(texts|messages|emails)\b/g,
  /\bquit (texting|calling|messaging|contacting) (me|us)\b/g,
  /\bdej(a|en) de (escribirme|llamarme|contactarme|mandarme mensajes)\b/g,
  /\b(do not|dont) (contact|text|call|message|email) (me|us)\b/g,
  // A joined list of channels is one refusal: "do not call, text or
  // email me" and "dont call or text me" refuse every channel listed,
  // not just the first.
  /\b(do not|dont|never) ((text|call|email|message|contact)(ing)?( or| and)? ?)+(me|us)\b/g,
  // "no me vuelvas a escribir" (do not write to me again), and the
  // same refusal with "nunca" or "jamas" in front: "jamas me vuelvas
  // a escribir" ends the series too.
  /\b(no|nunca|jamas) (me )?vuelva[ns]? a (escribir|llamar|contactar)(me)?\b/g,
  // An imperative followed by never is a refusal, not a redirect:
  // "llamame nunca" means never call me.
  /\b(llamame|escribeme|mandame) (nunca|jamas|never)\b/g,
  // Choosing another agent ends the series only as a plain
  // first-person statement: see hasAnotherAgentOptOut. A negated,
  // hedged, questioned, third-person or time-limited mention
  // ("we're NOT going with another agent", "my neighbor went with
  // another agent") is a pause, not an end, so the bare pattern
  // cannot live in this list.
  /\btake me off (your|this|the) list\b/g,
  /\bleave me alone\b/g,
  /\bno me contacte[ns]?\b/g,
  /\bno me escriba[ns]?\b/g,
  /\bno me llame[ns]?\b/g,
  /\bno me (manden|mandes|envien|envies) (mas )?mensajes\b/g,
  /\bdej[ae]nme en paz\b/g,
  /\b(quitame|borrame|sacame|quitenme|saquenme|borrenme) de (la|su|esta|tu) lista\b/g,
  /\bno quiero (mas )?(recibir )?mensajes\b/g,
  /\bno quiero que me (contacten|escriban|llamen)\b/g
];

/**
 * Opt-outs that use "never". The negation check cannot cancel these: the
 * word itself is the refusal, so "Never, ever, do not contact me" is an
 * opt-out even though "never" sits just before it. "nunca mas" is the
 * same refusal in the second person: "nunca mas me escribas" ends the
 * series, while bare "nunca me escribas hasta enero" still pauses
 * (the "hasta" redirect fires there). "jamas" reads the same way:
 * "jamas me escribas" ends the series, while bare "jamas me escribas
 * hasta enero" still pauses, because a bare "jamas" that leads the
 * message is just the negator of the verb (see hasRedirectWidener);
 * the same token after the verb ("no me escribas jamas") does widen
 * the refusal. The pattern covers "jamas mas" too, mirroring "nunca
 * mas".
 */
const NEVER_OPT_OUT_PATTERNS: readonly RegExp[] = [
  /\b(never( ever)?|dont ever|do not ever) (text|contact|call|message|email) (me|us)( again)?\b/,
  /\b(nunca|jamas)( mas)? me (llamen|escriban|contacten|llames|escribas|contactes)\b/
];

/** True when the words after "from" name our own list, texts, contacts or mailing, or "this". */
function isOurListObject(object: string): boolean {
  return /^(?:(your|this|the|our) (list|texts|contacts|mailing)|this)\b/.test(object);
}

/** True when the rest after "take me off" names our list. */
function isOurListRest(rest: string): boolean {
  return (
    rest === "your list" ||
    rest === "this list" ||
    rest === "the list" ||
    rest.startsWith("your list ") ||
    rest.startsWith("this list ") ||
    rest.startsWith("the list ")
  );
}

/** True when an opt-out match is negated by the word directly before it. */
function isNegatedOptOut(cleaned: string, matchIndex: number): boolean {
  const before = cleaned.slice(0, matchIndex).trim();
  if (!before) return false;
  const words = before.split(" ");
  const last = words[words.length - 1];
  if (last === "dont" || last === "never" || last === "nunca") return true;
  if (words.length >= 2 && words[words.length - 2] === "do" && last === "not") return true;
  // "dont ever stop texting me" asks us to continue: "ever" between the
  // negator and the stop verb does not break the negation. But the match
  // itself may start with a negation ("do not contact me"), and then the
  // "ever" intensifies the refusal instead of negating it ("Never, ever,
  // do not contact me" is an opt-out), so the "ever" rule does not apply
  // to a match that starts with "do not" or "dont".
  if (/(?:^| )(dont|never|nunca|do not) ever$/.test(before)) {
    return !/^(do not|dont)\b/.test(cleaned.slice(matchIndex));
  }
  return false;
}

/**
 * Polite sign-off words and phrases, one shared list. Every place
 * that treats a tail as "only sign-offs" uses this list, so a new
 * spelling lands everywhere at once: isOnlyPoliteWords (the tail
 * after an opt-out), CLOCK_TIME_SIGN_OFF (the tail after a clock
 * time) and hasBareStopOptOut (the tail after a bare "stop"). The
 * longer phrases come first so the alternation prefers them over
 * their prefixes ("thanks for everything" over "thanks", "muchas
 * gracias" over "gracias"). Each unit is one word or a fixed
 * phrase, so "thanksgiving" never reads as a sign-off.
 */
const POLITE_SIGN_OFF_UNITS = [
  "thanks for everything",
  "thank you for everything",
  "thanks so much",
  "thank you",
  "thanks",
  "gracias por todo",
  "muchas gracias",
  "gracias",
  "por favor",
  "have a good day",
  "take care",
  "please",
  "pls",
  "ok",
  "now",
  "already",
  "it",
  "bendiciones",
  "bye",
  "goodbye",
  "adios",
  "thx",
  "ty",
  "thankyou",
  "cheers",
  "saludos"
] as const;
const POLITE_SIGN_OFF_PATTERN = POLITE_SIGN_OFF_UNITS.join("|");
const ONLY_POLITE_WORDS = new RegExp(`^(?:${POLITE_SIGN_OFF_PATTERN})(?: (?:${POLITE_SIGN_OFF_PATTERN}))*$`);

/**
 * True when the rest after an opt-out match is empty or only polite
 * words. "remove my number please" is still an opt-out; "remove my
 * number from the listing" is about the listing, not us. A polite
 * unit is one word, or one of the multi-word sign-offs in
 * POLITE_SIGN_OFF_UNITS.
 */
function isOnlyPoliteWords(rest: string): boolean {
  const trimmed = rest.trim();
  if (!trimmed) return true;
  return ONLY_POLITE_WORDS.test(trimmed);
}

/**
 * True when the reply redirects instead of opting out: another channel,
 * another time, another topic, or another person. A redirect pauses the
 * series; it never ends it. A redirect counts only on a positive ask:
 * "instead" (but not "instead of"), "(text|call|email) is better" or
 * "better to (text|call|email)", "mejor" with a channel/time/place word
 * after it (but not "mejor por favor"), "escribeme / llamame / mandame"
 * (optionally with a message or email, but not when followed by nunca /
 * jamas / never), "tan tarde", "antes de las <time>", "despues de las
 * <time>", "after/before" a
 * clock time (never a number followed by a count noun like messages or
 * times, and "after 2 or 3 times" counts the word after the second
 * number), "at work" right after a channel verb, "about <topic>"
 * followed by an ask (i want, send me, show me, interested in, but not
 * bare "only" and not an ask about stopping or being left alone),
 * "until / till / til" plus a time, "just (text|call|email)" or
 * "(text|call|email) only", "i prefer (texts|calls|emails)", "use
 * (my|this) number" with a number, a positive channel verdict after a
 * verb list ("texting me is fine", "texting me works"), a channel plus
 * a weekday, a channel plus later today / tonight / this morning /
 * afternoon / evening, or a requested channel that is not one of the
 * refused channels ("dont email me, text me", "message me on
 * whatsapp"). A joined list of channels after a
 * negator is one refusal, so "dont text me or call me" does not
 * redirect. Bare cue words never count: "about houses", "I feel better
 * already", and "ya te dije antes" are not redirects. The imperative
 * "escribeme" (write me) is a different word from the infinitive
 * "escribirme" (to write to me) in "deja de escribirme", so the stop
 * verb never trips the redirect. A channel request inside a negated
 * span does not count, and a permanent word ("ever", "any day",
 * "again", ...) makes the weekday and today forms part of the
 * refusal instead of a redirect. The time forms ("tan tarde",
 * "antes de las", "despues de las", "hasta", "after/before",
 * "until") follow one precedence rule instead (see
 * hasRedirectWidener): the redirect wins only when the time is a
 * real clock time and no never/ever token appears outside a leading
 * negator in that time clause. A
 * bare leading "nunca" or "jamas" is just the negator of the verb,
 * so "nunca me llamen antes de las 9" still pauses, while a token
 * after the verb or the time ("no me escribas jamas", "despues de
 * las 8 ni nunca") widens the refusal. A number followed by a count
 * noun ("despues de las 3 semanas", "after 2 warnings") is not a
 * clock time at all (see isClockTimeAfter). "just / only / i prefer"
 * count only with a redirect-only tail, "use" only with 7 or more
 * digits, "mejor por" only with a channel and "mejor en" only with
 * "la (manana|tarde|noche)" or "otro momento", and "after/before" a
 * number only with a clock-time continuation. When "contact" or
 * "message" is refused, every channel is refused.
 */
/** Channel words a negated span can list: verbs and their -ing forms. */
const NEGATED_CHANNEL_WORDS = new Set([
  "text", "texting", "txt", "txting",
  "call", "calling",
  "email", "emailing",
  "message", "messaging",
  "contact", "contacting"
]);

/**
 * Channels the reply refuses outright: the channel list after a negator
 * (dont / do not / never / stop) plus channels. A bare channel keeps
 * the list open until its object ("me"/"us") lands, and after the
 * object only "or"/"and" can extend it, so "dont email me, text me"
 * refuses only email while "dont text me or call me" refuses both.
 * "-ing" verbs fold to their base form ("texting" counts as "text").
 * "do not" folds into one negator token before the scan.
 */
function negatedChannels(cleaned: string): Set<string> {
  const refused = new Set<string>();
  const rawWords = cleaned.split(" ");
  const words: string[] = [];
  for (let i = 0; i < rawWords.length; i++) {
    if (rawWords[i] === "do" && rawWords[i + 1] === "not") {
      words.push("dont");
      i++;
    } else {
      words.push(rawWords[i]);
    }
  }
  const isNegator = (word: string): boolean =>
    word === "dont" || word === "never" || word === "stop";
  for (let i = 0; i < words.length; i++) {
    if (!isNegator(words[i])) continue;
    let k = i + 1;
    let hasObject = false;
    let afterJoiner = false;
    while (k < words.length) {
      const word = words[k];
      if (NEGATED_CHANNEL_WORDS.has(word)) {
        if (hasObject && !afterJoiner) break;
        refused.add(word.replace(/ing$/, ""));
        k++;
        afterJoiner = false;
        continue;
      }
      if ((word === "me" || word === "us") && !hasObject) {
        hasObject = true;
        k++;
        continue;
      }
      if (word === "or" || word === "and") {
        k++;
        afterJoiner = true;
        continue;
      }
      if (word === "again") {
        k++;
        continue;
      }
      break;
    }
  }
  return refused;
}

/**
 * True when the rest after a redirect cue ("just text", "text only",
 * "i prefer texts") is only "me", "instead", or polite words.
 * "just text my wife", "my email only is for work" and "i prefer
 * texts from humans" carry a different object, so they do not count.
 */
function isOnlyRedirectTail(rest: string): boolean {
  const trimmed = rest.trim();
  if (!trimmed) return true;
  return /^(me|instead|please|pls|thanks|thank you|ok|now|already|it)( (me|instead|please|pls|thanks|thank you|ok|now|already|it))*$/.test(trimmed);
}

/** True when any match of the cue pattern has a redirect-only tail. */
function hasCueWithRedirectTail(cleaned: string, pattern: RegExp): boolean {
  for (const match of cleaned.matchAll(pattern)) {
    if (isOnlyRedirectTail(cleaned.slice(match.index + match[0].length))) return true;
  }
  return false;
}

/**
 * True when "use" is followed by a number of 7 or more digits
 * (spaces and dashes allowed): "use 602-555-1234" is a redirect,
 * "use 911" is not a phone number.
 */
function hasUseNumberRedirect(cleaned: string): boolean {
  for (const match of cleaned.matchAll(/\buse ((my|this) number )?([\d][\d -]*)/g)) {
    const digits = match[3].replace(/[^0-9]/g, "");
    if (digits.length >= 7) return true;
  }
  return false;
}

/**
 * Words that cannot be a count noun after a clock-time number: a
 * number followed by one of these ("call after 5 today", "after 5
 * please") is still a clock time. Anything else after the number
 * ("after 3 requests", "after 9 calls", "after 2 warnings") is a
 * count noun, so the number is not a clock time. "ni" and "o" are
 * the Spanish "nor" and "or", the same conjunctions as "or" and
 * "and", so "despues de las 8 ni nunca" still names a time; the
 * widener, not the clock guard, is what defeats that redirect.
 */
const NON_NOUN_AFTER_TIME = new Set([
  "already", "please", "pls", "thanks", "today", "tomorrow", "tonight",
  "later", "sharp", "ish", "onwards", "onward", "or", "and", "now",
  "then", "again", "still", "yet", "just", "only", "even", "right",
  "am", "pm", "ni", "o"
]);

/** Joiner words between two numbers in a time ("after 2 or 3", "las 8 o 9"). */
const TIME_JOINER_WORDS = new Set(["or", "and", "to", "o", "ni"]);

/**
 * Count nouns that mean a number counts something, not a time, in
 * either language: "despues de las 3 semanas", "after 2 warnings".
 * The guard below also rejects any other noun after the number (the
 * non-noun allowlist decides), so this list names the count nouns
 * the rule calls out rather than being the only check.
 */
const COUNT_NOUNS_AFTER_TIME = new Set([
  "semanas", "veces", "mensajes", "dias", "horas", "meses", "anos",
  "minutos", "llamadas",
  "weeks", "times", "messages", "days", "hours", "months", "years",
  "minutes", "calls"
]);

/**
 * Polite sign-off phrases that can follow a clock-time number: the
 * number still names a time ("after 5, thanks for everything",
 * "after 5, gracias por todo", "after 5, bye", "after 5, muchas
 * gracias"). Built from the one shared POLITE_SIGN_OFF_UNITS list,
 * so a goodbye spelling never has to be a follow word. Detected as
 * a phrase before the word check in isClockTimeAfter, so any tail
 * made only of goodbye words is a clock-time continuation. Each
 * phrase must end the text or be followed by a space, so
 * "thanksgiving" never reads as a sign-off.
 */
const CLOCK_TIME_SIGN_OFF = new RegExp(`^(?:${POLITE_SIGN_OFF_PATTERN})(?: |$)`);

/**
 * True when the text after a clock-time number is a clock-time
 * continuation, so the number names a time. One guard, shared by
 * the English after/before gate and the Spanish antes/despues
 * gates. A number counts as a clock time only when it is at the
 * end, or followed by am/pm, "o clock", "de la manana/tarde/noche",
 * "y media", ":MM", a non-noun word, or a polite sign-off; never
 * when a count noun follows. ":MM" reads as a bare number here because the cleanup
 * strips the colon ("after 5:30" cleans to "after 5 30"), so a
 * number after the number is the minutes.
 */
function isClockTimeAfter(after: string): boolean {
  // "o clock" has a space: the cleanup strips the apostrophe from
  // "o'clock", so both read as "o clock" here.
  if (/^ ?o'? ?clock\b/.test(after)) return true;
  const trimmed = after.trim();
  if (!trimmed) return true;
  // A polite sign-off after the number is a clock-time continuation,
  // not a count noun: a refusal limited to a time is a contact time
  // window, so "after 5, thank you" and "despues de las 8, gracias
  // por todo" still pause.
  if (CLOCK_TIME_SIGN_OFF.test(trimmed)) return true;
  const words = trimmed.split(" ");
  // "de la manana/tarde/noche" and "y media" are clock
  // continuations: "despues de las 8 de la manana", "las 8 y media".
  if (/^(de la (manana|tarde|noche)|y media)\b/.test(trimmed)) return true;
  // "after 2 or 3 times": the joiner joins two numbers, so skip it
  // and the next number, then check what follows. Nothing after the
  // second number is still a clock time ("call after 5 or 6"); a
  // count noun is not. A two-word joiner ("and or", "or to") counts
  // the same way, so skip up to two joiner words before the second
  // number.
  let skip = 0;
  while (skip < 2 && TIME_JOINER_WORDS.has(words[skip])) skip++;
  if (skip > 0 && /^\d+$/.test(words[skip] ?? "")) {
    const rest = words.slice(skip + 1).join(" ");
    if (!rest) return true;
    // A tail made only of goodbye words is a clock-time continuation
    // here too ("after 5 or 6, muchas gracias").
    if (isOnlyPoliteWords(rest)) return true;
    const first = rest.split(" ")[0];
    if (COUNT_NOUNS_AFTER_TIME.has(first)) return false;
    return NON_NOUN_AFTER_TIME.has(first);
  }
  // A bare number after the number is the minutes (":MM" after
  // cleanup): "after 5:30" cleans to "after 5 30".
  if (/^\d+$/.test(words[0])) return true;
  if (COUNT_NOUNS_AFTER_TIME.has(words[0])) return false;
  return NON_NOUN_AFTER_TIME.has(words[0]);
}

/**
 * True when any match of a numbered time pattern is followed by a
 * real clock time (see isClockTimeAfter). The English after/before
 * gate and the Spanish antes/despues gates all call this one
 * function, so the clock-time rule is the same in both languages.
 */
function hasClockTimeRedirect(cleaned: string, pattern: RegExp): boolean {
  for (const match of cleaned.matchAll(pattern)) {
    if (isClockTimeAfter(cleaned.slice(match.index + match[0].length))) return true;
  }
  return false;
}

/**
 * The precedence rule for time redirects, in one place. True when a
 * never/ever token widens the refusal into an opt-out: the token
 * appears outside a leading negator. A bare "nunca", "jamas" or
 * "never" that leads the message as the negator of the verb ("nunca
 * me llamen antes de las 9", "Jamás me escribas hasta enero") stays
 * a plain negator and does not widen, so it is stripped before the
 * check. "nunca mas" and "jamas mas" always widen, even at the
 * start ("nunca mas me escribas hasta enero" ends the series), so
 * the strip never takes a token followed by "mas". A token after the
 * verb ("no me escribas jamas"), after the time ("despues de las 8
 * ni nunca"), or anywhere else widens. "ever", "again", "forever",
 * "any day", "anytime", "at all", "para siempre" and "ni hasta"
 * widen wherever they appear. hasWidener and every time gate
 * (antes, despues, hasta, tan tarde, after, before, until) call this
 * one function; there are no per-pattern exceptions.
 */
function hasRedirectWidener(cleaned: string): boolean {
  // A leading greeting and "please" / "por favor" are softeners, not
  // part of the refusal: "Please never text me after 8pm" and "Por
  // favor nunca me llamen antes de las 9" use "never" / "nunca" as
  // the negator of the verb, so they are stripped with the leading
  // negator below and do not widen. The greeting list matches the
  // one classifyCadenceReply strips.
  const withoutLeadingSoftener = cleaned.replace(
    /^(?:(?:hi|hello|hey|hola|good morning|good afternoon|good evening|buenos dias|buenas tardes|buenas noches) )?(?:please |por favor )?/,
    ""
  );
  const withoutLeadingNegator = withoutLeadingSoftener.replace(/^(nunca|jamas|never)(?! mas)\b ?/, "");
  return /\b(ever|any( other)? day|anytime|at all|forever|again|nunca mas|jamas mas|para siempre|ni hasta|ni nunca|ni jamas|nunca|jamas|never)\b/.test(withoutLeadingNegator);
}

/**
 * True when "send me" (or "keep sending", "sigue mandandome",
 * "mandame") fires a redirect in this clause. A "send me" or
 * "mandame" that asks for nothing is a refusal, not a redirect:
 * "send me nothing", "send me anything", "send me no more",
 * "send me nada", "mandame nada". So is one that sits after a
 * negator in the same clause: "please dont ever send me anything
 * again". The negator check runs per clause (split on the raw text,
 * like the another-agent rule) so a negator in an earlier clause
 * ("Dont text me, send me listings") still lets the later clause
 * redirect. Without raw text the whole input is one clause. The
 * immediately-before negator ("do not send me") stays in the cue
 * pattern itself.
 */
const SEND_ME_NOTHING_AFTER = /^(nothing|anything|no more|nada)\b/;
const SEND_ME_CLAUSE_NEGATOR = /\b(not|dont|never|no)\b/;

function hasSendMeRedirect(cleaned: string, raw?: string): boolean {
  const clauses =
    raw === undefined
      ? [cleaned]
      : raw
          .split(ANOTHER_AGENT_CLAUSE_SPLIT)
          .map((clause) => cleanCadenceText(clause))
          .filter((clause) => clause.length > 0);
  for (const clause of clauses) {
    for (const match of clause.matchAll(
      /(?<!\b(?:do not|dont|never|no)\s)(?:keep sending|send me|sigue mandandome|mandame)\b/g
    )) {
      const cue = match[0];
      /* c8 ignore next -- matchAll always sets index on its matches */
      const at = match.index ?? 0;
      // "mandame nada" asks for nothing, like "send me nothing": the
      // nothing check covers both cues, not just "send me".
      if (cue === "send me" || cue === "mandame") {
        if (SEND_ME_NOTHING_AFTER.test(clause.slice(at + cue.length).trimStart())) continue;
      }
      if (cue === "send me") {
        if (SEND_ME_CLAUSE_NEGATOR.test(clause.slice(0, at))) continue;
      }
      return true;
    }
  }
  return false;
}

function hasRedirect(cleaned: string, raw?: string): boolean {
  const padded = ` ${cleaned} `;
  // The refused set is shared by the weekday / today checks and the
  // final requested-channel check below. A permanent word makes the
  // weekday and today forms part of the refusal instead of a
  // redirect: "Never text me on Monday or any other day" ends the
  // series, while "Text me on Saturday instead" pauses it. "never"
  // itself is not in the list: the word boundary keeps "ever" from
  // matching inside it. The until form is gated by the widener, not
  // the permanent word (see the until gate below).
  const refused = negatedChannels(cleaned);
  const hasPermanentWord = /\b(ever|any( other)? day|anytime|at all|forever|again|nunca|jamas)\b/.test(cleaned);
  // The precedence rule lives in hasRedirectWidener: a never/ever
  // token outside a leading negator widens the refusal, so the time
  // redirects below do not win. A bare leading "nunca"/"jamas" is
  // just the negator of the verb, so "nunca me llamen antes de las
  // 9" and "Jamás me escribas hasta enero" still pause.
  const hasWidener = hasRedirectWidener(cleaned);
  if (/\binstead\b(?! of\b)/.test(cleaned)) return true;
  if (/\b(text|call|email) is better\b/.test(cleaned)) return true;
  if (/\bbetter to (text|call|email)\b/.test(cleaned)) return true;
  // A positive channel verdict after a comma-stripped verb list is a
  // redirect, not a refusal: "Stop calling, texting me is fine" and
  // "stop emailing, texting me works" pause the series. The bare verb
  // list without a verdict ("stop calling, texting and emailing me")
  // is still an opt-out.
  if (/\b(texting|text|texts|emailing|email|emails|calling|calls?)( me)? (is|are) (fine|ok|okay|good|better|best)\b/.test(cleaned)) return true;
  if (/\b(texting|emailing|calling)( me)? works\b/.test(cleaned)) return true;
  // "mejor por" counts only with a channel, "mejor en" only with
  // "la (manana|tarde|noche)" or "otro momento": "mejor por mi
  // salud" and "mejor en otra vida" are refusals, not redirects.
  if (/\bmejor\b[ ,]*(llamame|escribeme|manana|despues)\b/.test(cleaned)) return true;
  if (/\bmejor por (whatsapp|correo|email|mensaje|texto|telefono)\b/.test(cleaned)) return true;
  if (/\bmejor en (la (manana|tarde|noche)|otro momento)\b/.test(cleaned)) return true;
  // "mandame nada" and "mandame nada mas" ask for nothing, so the
  // redirect is blocked by nada as well as nunca / jamas / never.
  if (/\b(escribeme|llamame|mandame)( (un )?(mensaje|correo))?\b(?!\s+(nunca|jamas|never|nada mas|nada)\b)/.test(cleaned)) return true;
  // A positive request to keep the listings coming is a redirect:
  // "we went with another agent but keep sending me listings" and
  // "vamos con otro agente, pero sigue mandandome casas" pause the
  // series instead of ending it. A negated request ("do not send me
  // any more texts") is a refusal, not a redirect, so a negator just
  // before the request blocks this branch. A "send me" that asks for
  // nothing, or that sits after a negator in its clause, is a refusal
  // too (see hasSendMeRedirect).
  if (hasSendMeRedirect(cleaned, raw)) return true;
  if (!hasWidener && padded.includes(" tan tarde ")) return true;
  if (!hasWidener && hasClockTimeRedirect(cleaned, /\bantes de la[s]? \d+\b/g)) return true;
  if (!hasWidener && hasClockTimeRedirect(cleaned, /\bdespues de la[s]? \d+\b/g)) return true;
  // After/before a clock time counts, never a number followed by a
  // count noun (see isClockTimeAfter). The widener gates both forms:
  // "Never text me again after 2 warnings" is a refusal, "call after
  // 5" is a pause, and "Don't text me after 8 or ever" is a refusal.
  if (
    !hasWidener &&
    /\b(after|before) (\d+(am|pm)|morning|afternoon|evening|night|tomorrow|work|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(cleaned)
  ) {
    return true;
  }
  if (!hasWidener && hasClockTimeRedirect(cleaned, /\b(after|before) (\d+)\b/g)) return true;
  if (/\b(texting|text|calling|call|emailing|email|messaging|message|contacting|contact)( (me|us))? at work\b/.test(cleaned)) return true;
  const aboutMatch = /\babout\b/.exec(cleaned);
  if (aboutMatch) {
    const afterAbout = cleaned.slice(aboutMatch.index + "about".length);
    const stopAsk = /\b(i want you to stop|left alone|want out|nothing)\b/.test(afterAbout);
    if (!stopAsk) {
      const positive = afterAbout.replace(/\b(not|no) interested in\b/g, "");
      if (/\b(i want|show me|interested in)\b/.test(positive)) return true;
      if (hasSendMeRedirect(positive)) return true;
    }
  }
  // "until" is the English "hasta": the same widener gates it, so a
  // bare leading "nunca"/"jamas" is just the negator of the verb and
  // "nunca me escribas, until January" pauses like "nunca me
  // escribas hasta enero", while a widener ends the series.
  if (
    !hasWidener &&
    /\b(until|till|til) (after\b|january|february|march|april|may|june|july|august|september|october|november|december|spring|summer|fall|autumn|winter|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next (week|month|year)|later|\d+(am|pm))\b/.test(cleaned)
  ) {
    return true;
  }
  // "hasta" plus a month, a time word, a weekday, or a week is a
  // pause: "No me escribas hasta enero" keeps going. The widener
  // gates it: "nunca mas me escribas hasta enero" ends the series.
  if (!hasWidener && /\bhasta (enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre|manana|despues|el (lunes|martes|miercoles|jueves|viernes|sabado|domingo)|la semana|la proxima semana)\b/.test(cleaned)) return true;
  if (hasCueWithRedirectTail(cleaned, /\bjust (text|call|email)\b/g)) return true;
  if (hasCueWithRedirectTail(cleaned, /\b(text|call|email) only\b/g)) return true;
  if (hasCueWithRedirectTail(cleaned, /\bi prefer (texts|calls|emails)\b/g)) return true;
  if (hasUseNumberRedirect(cleaned)) return true;
  // A weekday or today request counts only when its channel is not
  // one of the refused channels and no permanent word is present:
  // "Never text me on Monday" ends the series, while "Stop texting
  // me, call me Monday" pauses it.
  if (!hasPermanentWord) {
    for (const match of cleaned.matchAll(/\b(text|call|email)( me)?( on)? (monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/g)) {
      if (!refused.has(match[1])) return true;
    }
    for (const match of cleaned.matchAll(/\b(text|call|email)( me)? (later )?(today|tonight|this (morning|afternoon|evening))\b/g)) {
      if (!refused.has(match[1])) return true;
    }
  }
  // A requested channel counts only when it is not one of the refused
  // channels: "dont email me, text me" redirects, "dont text me or
  // call me" does not. When "contact" or "message" is refused, every
  // channel is refused: "Dont text me. Email me if you must, but
  // honestly never contact me again" is an opt-out, not a redirect.
  if (refused.size > 0 && !refused.has("contact") && !refused.has("message")) {
    for (const req of cleaned.matchAll(/\b(text|call|email) me\b/g)) {
      if (refused.has(req[1])) continue;
      return true;
    }
    // "message me on whatsapp" is a requested channel too: "Dont
    // text me, message me on whatsapp" pauses.
    if (/\bmessage me on whatsapp\b/.test(cleaned)) return true;
  }
  return false;
}

/**
 * True when "remove me" is an opt-out. Bare it always is ("remove me
 * now"), and with "from" it is one only when the object is our list,
 * texts, contacts or mailing, or "this": "remove me from the showing on
 * Saturday" is about a showing, not us.
 */
function hasRemoveMeOptOut(cleaned: string): boolean {
  const match = /\bremove me\b/.exec(cleaned);
  if (!match) return false;
  if (isNegatedOptOut(cleaned, match.index)) return false;
  const after = cleaned.slice(match.index + match[0].length);
  if (after.startsWith(" from ")) return isOurListObject(after.slice(" from ".length));
  return true;
}

/**
 * The reply cleanup, shared by classifyCadenceReply and the
 * another-agent clause split: fold accents, lowercase, strip
 * apostrophes, and turn every other non-alphanumeric into a space.
 * The question mark and the inverted question mark are erased here,
 * so the another-agent rule checks them on the raw text.
 */
function cleanCadenceText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['\u2019]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A time limit or redirect after a "going with another agent"
 * statement cancels it: "going with another agent for now, maybe
 * next year", "we went with another broker last time, now we want
 * you", "fuimos con otra agente por ahora, quizas el proximo ano".
 * A refusal after it ("stop texting me", "remove me") is not a
 * limit or a redirect, so the statement still ends the series. A
 * backward-looking time reference is not a limit either: "signed
 * with another realtor last week" and "went with another agent
 * yesterday" say when it happened, so they end the series. In the
 * "last time" example the cancellation comes from "now we want
 * you", not from "last time" itself.
 */
const ANOTHER_AGENT_AFTER_BLOCKER =
  /\b(for now|for the time being|for a while|temporarily|next year|next week|next month|tomorrow|por ahora|el proximo ano|proximo ano|la proxima vez|maybe|might|quizas|tal vez|want you|want us|call me|text me|reach out)\b/;

/**
 * A "send me" request that asks for nothing is a refusal, not a
 * redirect: "send me nothing", "send me no more", "send me anything
 * else", "send me nada". The redirect check reads "send me" alone
 * and would otherwise treat the refusal as a request for more
 * listings, pausing a series the lead just ended.
 */
const ANOTHER_AGENT_SEND_NOTHING =
  /\bsend me (nothing|no more|anything else|nada)\b/;

/**
 * Clause boundaries for the another-agent rule: the words but, pero,
 * though and aunque, plus commas and sentence ends. The split runs on
 * the raw text, because cleanup erases the commas and periods: "my
 * neighbor went with another agent, we went with another agent" is
 * one clause after cleanup, two before it.
 */
const ANOTHER_AGENT_CLAUSE_SPLIT =
  /\b(?:but|pero|though|aunque)\b|[,.!?;:]/i;

/**
 * A softener that can lead a clause before the subject: a greeting,
 * sorry, honestly, or a sign-off unit. "it" is left out: it is a
 * pronoun, not a lead-in, so "it went with another agent" stays
 * third person and does not match.
 */
const ANOTHER_AGENT_LEAD_PATTERN = [
  "hi",
  "hello",
  "hey",
  "hola",
  "good morning",
  "good afternoon",
  "good evening",
  "buenos dias",
  "buenas tardes",
  "buenas noches",
  "sorry",
  "honestly",
  ...POLITE_SIGN_OFF_UNITS.filter((unit) => unit !== "it")
].join("|");

/**
 * One declarative first-person another-agent clause, anchored at the
 * clause start: an optional softener lead, an optional first-person
 * subject (I, I'm, we've, we, my wife and I, nosotros), up to three
 * helper words or phrases, a go, sign, hire or choose verb, with or
 * con, another, a different, other or otro, and agent, realtor,
 * broker, agente or corredor. Hired, chose, chosen and picked take
 * an optional with: "we hired a different realtor" and "we chose
 * another agent" choose an agent with no preposition. A question, conditional, hedge or
 * negation cannot start a clause this rule matches, because none of
 * those words is a softener, a subject or a helper: "did we go",
 * "why are we going", "if we go", "maybe we went", "not we went",
 * "si nos vamos" and "no nos vamos" all fail the anchored match.
 * The Spanish verbs are first-person plural by conjugation, so they
 * carry their own subject: "Ya firmamos con otro agente" ends the
 * series with no explicit subject, and so does "went with another
 * realtor, remove me".
 */
const ANOTHER_AGENT_CLAUSE_MATCH = new RegExp(
  `^(?:(?:${ANOTHER_AGENT_LEAD_PATTERN}) )*` +
    `(?:(?:my \\w+ and i|i|im|ive|we|were|weve|nosotros) )?` +
    `(?:(?:are going to|going to|decided to|ended up|are|have|ve|already|just|finally|was|were|had|been|decidimos|ya) ){0,3}` +
    `(?:(?:go|going|went|gone|sign|signed|hire|(?:nos )?(?:quedamos|fuimos|vamos|firmamos|irnos|ir)) (?:with|con) |(?:hired|chose|chosen|picked) (?:(?:with|con) )?)` +
    `(?:another|a different|other|otro|otra) (?:agent|realtor|broker|agente|corredor)\\b`
);

/**
 * True when choosing another agent ends the series: a plain
 * first-person statement, in any tense and either language, in one
 * clause. "Thanks for everything, we're going with another agent"
 * and "nos fuimos con otro agente, gracias" end it; a negated,
 * hedged, questioned, third-person or time-limited mention only
 * pauses, and a later clause with an explicit positive redirect
 * ("we went with another agent but keep sending me listings")
 * pauses too. The redirect check runs on the text after the match:
 * the rest of the clause, then every later clause.
 */
function hasAnotherAgentOptOut(raw: string): boolean {
  // The question mark lives in the raw text: cleanup strips it, so
  // the cleaned text never has one. A leading inverted question
  // mark cancels the same way.
  if (raw.includes("?") || raw.includes("¿")) return false;
  const clauses = raw
    .split(ANOTHER_AGENT_CLAUSE_SPLIT)
    .map((clause) => cleanCadenceText(clause))
    .filter((clause) => clause.length > 0);
  for (let i = 0; i < clauses.length; i++) {
    const clause = clauses[i];
    const match = ANOTHER_AGENT_CLAUSE_MATCH.exec(clause);
    if (!match) continue;
    const after = `${clause.slice(match[0].length)} ${clauses.slice(i + 1).join(" ")}`;
    if (ANOTHER_AGENT_AFTER_BLOCKER.test(after)) continue;
    // A "send me nothing" tail is a refusal, not a redirect: the
    // redirect check reads "send me" alone, so exempt the tail that
    // asks for nothing (nothing, no more, anything else, nada).
    if (hasRedirect(after) && !ANOTHER_AGENT_SEND_NOTHING.test(after)) continue;
    return true;
  }
  return false;
}

/**
 * True when a bare "stop" is the whole message. This runs inside
 * hasOptOut so it beats the keep-going check in classifyCadenceReply:
 * "stop now" is an opt-out even though "now" is a keep-going word.
 * A leading ok / enough / "im done" / just is allowed, and so is
 * "stop all (messages|texts)". A polite sign-off after it ("stop,
 * thanks for everything", "stop, bye") is still a stop: the trailing
 * words are the one shared POLITE_SIGN_OFF_UNITS list. "stop by
 * Saturday" is not a stop at all, and "dont stop" never reaches here
 * because it does not start with "stop" or a listed leading word.
 */
const BARE_STOP_OPT_OUT = new RegExp(
  `^(?:(ok|enough|just|please|im done) )?stop(?: (all( (messages|texts))?|${POLITE_SIGN_OFF_PATTERN}))*$`
);

function hasBareStopOptOut(cleaned: string): boolean {
  return BARE_STOP_OPT_OUT.test(cleaned);
}

/**
 * True when "stop <verb>" has no object or only polite words after the
 * verb: "stop texting", "please stop texting", "enough, stop texting".
 * "stop texting my wife" is about someone else, and "stop texting me"
 * is already covered by the with-object patterns, so the rest after
 * the verb must be empty or polite words. Negated ("dont stop
 * texting") asks us to continue.
 */
function hasBareStopVerbOptOut(cleaned: string): boolean {
  for (const match of cleaned.matchAll(/\bstop (texting|txting|txt|contacting|messaging|emailing|calling|sending)\b/g)) {
    if (isNegatedOptOut(cleaned, match.index)) continue;
    let rest = cleaned.slice(match.index + match[0].length);
    // "stop texting and calling" is the same refusal as "stop texting":
    // a chain of verbs joined by and/or is still about us.
    rest = rest.replace(/^( (and|or) (texting|txting|txt|contacting|messaging|emailing|calling|sending))+/, "");
    if (isOnlyPoliteWords(rest)) return true;
  }
  return false;
}

/**
 * True when "stop (sending) these/the texts/messages" has only polite
 * words after it: "stop these texts", "stop sending the messages
 * please", and bare "stop sending these". "stop the messages from
 * John" is about John, not us, and so is "stop sending these to John".
 */
function hasStopMessagesOptOut(cleaned: string): boolean {
  for (const match of cleaned.matchAll(/\bstop (sending )?(these( (texts|messages))?|the (texts|messages))\b/g)) {
    if (isNegatedOptOut(cleaned, match.index)) continue;
    if (isOnlyPoliteWords(cleaned.slice(match.index + match[0].length))) return true;
  }
  return false;
}

/**
 * True when "lose / delete / remove my number" is an instruction to us:
 * the whole message, with polite words, or "from your list" / "from
 * your contacts". "remove my number from the listing" is about the
 * listing, not us. Negated ("dont remove my number") asks us to keep it.
 */
function hasRemoveNumberOptOut(cleaned: string): boolean {
  for (const match of cleaned.matchAll(/\b(lose|delete|remove) (my|this) number\b/g)) {
    if (isNegatedOptOut(cleaned, match.index)) continue;
    const after = cleaned.slice(match.index + match[0].length);
    if (isOnlyPoliteWords(after)) return true;
    if (/^ from (your list|your contacts)\b/.test(after)) return true;
  }
  return false;
}

/**
 * True when "no more (texts|messages|calls|emails)" is an opt-out: the
 * whole message, with polite words, or "from you". A time word ("No
 * more texts today") or "from <someone else>" ("No more messages from
 * the other agent please") makes it a pause, not an end. "after this"
 * and "after today" mean "from now on", not a clock time, so "No more
 * texts after today" ends the series while "No more texts after 5,
 * bye" still pauses. No negation check: a negator would have to sit
 * directly before "no more" ("dont no more texts"), which no real
 * reply does, and the realistic double-negative form ("dont send no
 * more texts") is not caught by the directly-before rule anyway.
 */
function hasNoMoreOptOut(cleaned: string): boolean {
  for (const match of cleaned.matchAll(/\bno more (texts|messages|calls|emails)\b/g)) {
    const after = cleaned.slice(match.index + match[0].length);
    // "after this" and "after today" mean "from now on": the rest
    // after the phrase must be only polite words.
    const fromNowOn = /^ after (this|today)\b/.exec(after);
    if (fromNowOn && isOnlyPoliteWords(after.slice(fromNowOn[0].length))) return true;
    if (/\b(today|tonight|tomorrow|this week|this month|next week)\b/.test(after)) continue;
    if (isOnlyPoliteWords(after)) return true;
    if (/^ from you\b/.test(after)) return true;
  }
  return false;
}

/**
 * True when "no mas (mensajes|textos|llamadas)" is an opt-out: the
 * whole message, or with only polite words after it. "no mas mensajes
 * de Juan" is about Juan, not us. "despues de hoy" and "despues de
 * esto" mean "from now on", so "No mas mensajes despues de hoy"
 * ends the series.
 */
function hasNoMasOptOut(cleaned: string): boolean {
  for (const match of cleaned.matchAll(/\bno mas (mensajes|textos|llamadas)\b/g)) {
    const after = cleaned.slice(match.index + match[0].length);
    const fromNowOn = /^ despues de (hoy|esto)\b/.exec(after);
    if (fromNowOn && isOnlyPoliteWords(after.slice(fromNowOn[0].length))) return true;
    if (isOnlyPoliteWords(after)) return true;
  }
  return false;
}

/**
 * True when "unsubscribe" is an instruction to us: bare, "unsubscribe
 * me", or "unsubscribe from" our own list, texts, contacts or mailing.
 * A question about how to unsubscribe ("how do I unsubscribe?") asks
 * how; it does not tell us to stop. A past-tense mention ("I didn't
 * unsubscribe") reports the past; it does not tell us to stop either.
 * "unsubscribe from Zillow alerts" is about someone else's list.
 */
function hasUnsubscribeOptOut(cleaned: string): boolean {
  const match = /\bunsubscribe\b/.exec(cleaned);
  if (!match) return false;
  if (isNegatedOptOut(cleaned, match.index)) return false;
  const before = cleaned.slice(0, match.index).trim();
  // "how do I unsubscribe?" asks how; "how to unsubscribe?" the same.
  if (/how (to|(do|can|could|would) (i|we|you))$/.test(before)) return false;
  // "I didn't unsubscribe" / "I did not unsubscribe" mention the past.
  if (/(didnt|did not)$/.test(before)) return false;
  const after = cleaned.slice(match.index + match[0].length);
  if (after.startsWith(" from ")) return isOurListObject(after.slice(" from ".length));
  return true;
}

/**
 * True when "opt out", "optout", "opt me out" or "opt us out" is an
 * instruction to us. Mirrors hasUnsubscribeOptOut: a question about how
 * to opt out ("how do I opt out?") asks how; it does not tell us to
 * stop. A past-tense mention ("I didn't opt out") reports the past; it
 * does not tell us to stop either. "I opted out" never matches: the
 * past tense is its own word. "opt out of" counts only for our own
 * list, texts, messages or emails: "opt out of the HOA" is about the
 * HOA, not us.
 */
function hasOptOutOptOut(cleaned: string): boolean {
  const match = /\bopt(?: ?out| (?:me|us) out)\b/.exec(cleaned);
  if (!match) return false;
  if (isNegatedOptOut(cleaned, match.index)) return false;
  const before = cleaned.slice(0, match.index).trim();
  // "how do I opt out?" asks how; "how to opt out?" the same.
  if (/how (to|(do|can|could|would) (i|we|you))$/.test(before)) return false;
  // "I didn't opt out" / "I did not opt out" mention the past.
  if (/(didnt|did not)$/.test(before)) return false;
  const after = cleaned.slice(match.index + match[0].length);
  if (after.startsWith(" of ")) {
    return /^ of (your|these|this|the) (texts|messages|list|emails)\b/.test(after);
  }
  return isOnlyPoliteWords(after);
}

/**
 * True when a hard opt-out pattern matches somewhere in the cleaned
 * text. Errors are not symmetric: reading an opt-out as other keeps
 * texting someone who said stop, while reading a redirect as
 * not_interested only ends a nurture series. So an opt-out wins over a
 * redirect, unless the reply also carries an explicit positive request
 * for a different channel or time (hasRedirect), which makes it a
 * redirect instead. The raw text rides along for the one check the
 * cleanup would erase: a question mark in the another-agent rule.
 */
function hasOptOut(cleaned: string, raw: string): boolean {
  // An another-agent statement ends the series even when an earlier
  // clause redirects ("send me listings, but we went with another
  // agent"): the redirect belongs to the earlier clause, not to the
  // statement. hasAnotherAgentOptOut checks the text after its own
  // match for a later redirect, so a redirect before the statement
  // never cancels it.
  if (hasAnotherAgentOptOut(raw)) return true;
  if (!hasHardOptOut(cleaned, raw)) return false;
  if (hasRedirect(cleaned, raw)) return false;
  return true;
}

/** The opt-out checks, without the redirect rule: see hasOptOut. */
function hasHardOptOut(cleaned: string, raw: string): boolean {
  for (const pattern of NEVER_OPT_OUT_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.exec(cleaned)) return true;
  }
  if (hasBareStopOptOut(cleaned)) return true;
  if (hasBareStopVerbOptOut(cleaned)) return true;
  if (hasStopMessagesOptOut(cleaned)) return true;
  if (hasRemoveMeOptOut(cleaned)) return true;
  if (hasRemoveNumberOptOut(cleaned)) return true;
  if (hasNoMoreOptOut(cleaned)) return true;
  if (hasNoMasOptOut(cleaned)) return true;
  if (hasUnsubscribeOptOut(cleaned)) return true;
  if (hasOptOutOptOut(cleaned)) return true;
  // Every match counts, not just the first: a negated first opt-out
  // ("dont ever stop texting me") must not hide a later real one
  // ("actually stop texting me").
  for (const pattern of OPT_OUT_PATTERNS) {
    for (const match of cleaned.matchAll(pattern)) {
      if (!isNegatedOptOut(cleaned, match.index)) return true;
    }
  }
  return false;
}

/**
 * Short refusals that count only when they are the whole message. "Pass
 * on this one" and "nah, call me later" are deferrals, not refusals.
 */
const WHOLE_MESSAGE_REFUSALS = ["pass", "nope", "nah"] as const;

/**
 * Words that mean the lead is deferring, not refusing: a reply carrying
 * one keeps the series going (it pauses on the reply, it does not end).
 * English and Spanish, single words; multi-word phrases live in
 * KEEP_GOING_PHRASES. The older season and hedge words ("until", "yet",
 * "maybe", "spring") stay: "not interested until spring" still pauses.
 */
const KEEP_GOING_WORDS = [
  "until",
  "yet",
  "maybe",
  "now",
  "spring",
  "summer",
  "fall",
  "autumn",
  "winter",
  "today",
  "currently",
  "ahora",
  "todavia",
  "despues",
  "quizas"
] as const;

/** Multi-word deferrals: "right now", "at the moment", "por ahora". */
const KEEP_GOING_PHRASES = [
  "right now",
  "at the moment",
  "at this time",
  "this year",
  "for now",
  "maybe later",
  "not yet",
  "por ahora",
  "tal vez"
] as const;

/**
 * Words that make a refusal permanent, wherever they appear in it:
 * "not now or ever" ends the series while plain "not now" keeps going.
 * Multi-word phrases live in PERMANENT_PHRASES below: "in the future"
 * is permanent the same way, so "not interested now or in the future"
 * ends the series even though "now" alone keeps it going.
 */
const PERMANENT_WORDS = ["ever", "never", "forever", "nunca", "jamas"] as const;

/** Phrases that make a refusal permanent, wherever they appear in it. */
const PERMANENT_PHRASES = ["in the future"] as const;

/** Words after a refusal phrase that mean the lead is still engaging. */
const REFUSAL_CONTINUATIONS = [
  "but",
  "however",
  "what about",
  "what",
  "when",
  "how",
  "tell me",
  "instead",
  "call me",
  "text me",
  "reach out",
  "sounds good",
  "later",
  "in 6 months",
  "in six months",
  "next year"
] as const;

/**
 * The refusal phrase at the start of the message, if any, with the words
 * after it. The guards keep over-matches out: a bare "stop" counts only
 * as the whole message, with only polite/closing words after it, or
 * followed by a refusal ("stop, not interested"); "take me off" only for
 * our list, "remove me from" only for our list, texts, contacts or
 * mailing, or "this", and "unsubscribe from" never matches here at all:
 * our-list cases end the series through the opt-out check, and other
 * lists are not about us.
 */
function findRefusal(body: string): { phrase: string; rest: string } | null {
  if ((WHOLE_MESSAGE_REFUSALS as readonly string[]).includes(body)) {
    return { phrase: body, rest: "" };
  }
  // A bare "stop" counts when the rest is only polite/closing words:
  // "stop please", "please stop", "stop it", "stop now", "stop all
  // messages". "stop by the office" is a visit, and "stop texting my
  // wife" is not about us.
  if (/^(please )?stop( (all( (messages|texts))?|it|now|already|please|pls|thanks|thank you|ok))*$/.test(body)) {
    return { phrase: "stop", rest: "" };
  }
  for (const phrase of REFUSAL_PHRASES) {
    if (body !== phrase && !body.startsWith(`${phrase} `)) continue;
    const rest = body === phrase ? "" : body.slice(phrase.length + 1);
    // A bare "stop" counts only as the whole message or the polite
    // pattern above, unless a refusal follows it: "stop, not interested"
    // is a refusal, while "stop by the office" is a visit and "stop
    // texting my wife" is not about us.
    if (phrase === "stop" && rest !== "") {
      const followedByRefusal = REFUSAL_PHRASES.some(
        (p) => p !== "stop" && (rest === p || rest.startsWith(`${p} `))
      );
      if (!followedByRefusal) continue;
    }
    // "Take me off" counts only for our list, never a waitlist.
    if (phrase === "take me off" && rest !== "" && !isOurListRest(rest)) continue;
    // "Remove me from" counts only when the object is ours.
    if (
      phrase === "remove me" &&
      rest.startsWith("from ") &&
      !isOurListObject(rest.slice("from ".length))
    ) {
      continue;
    }
    // "unsubscribe" counts only bare or as "unsubscribe me".
    if (phrase === "unsubscribe" && rest.startsWith("from ")) continue;
    // "No mandes nada" refuses only as a bare refusal: the whole
    // message, or followed by "mas", "por favor", "gracias" or
    // punctuation (cleanup already strips punctuation, so a bare
    // "no mandes nada" with a comma after it reads as the whole
    // message here). Any other trailing text stays other: "no mandes
    // nada a mi esposa" is about someone else, "no mandes nada
    // hasta enero" is a time limit, not a refusal.
    if (
      phrase === "no mandes nada" &&
      rest !== "" &&
      rest !== "mas" &&
      rest !== "por favor" &&
      rest !== "gracias"
    ) {
      continue;
    }
    // Continuations match whole words only: "how" inside "showings"
    // and "what" inside "somewhat" are not continuations, so the
    // refusal stands. A real whole-word "how" still continues.
    if (
      REFUSAL_CONTINUATIONS.some((word) =>
        new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(rest)
      )
    ) {
      continue;
    }
    return { phrase, rest };
  }
  return null;
}

/** True when a permanent word appears anywhere in the message. */
function hasPermanentWord(body: string): boolean {
  const words = new Set(body.split(" "));
  return PERMANENT_WORDS.some((word) => words.has(word));
}

/** True when a permanent phrase appears anywhere in the message. */
function hasPermanentPhrase(body: string): boolean {
  const padded = ` ${body} `;
  return PERMANENT_PHRASES.some((phrase) => padded.includes(` ${phrase} `));
}

/** True when the message carries a keep-going time phrase. */
function hasKeepGoingTime(body: string): boolean {
  const words = new Set(body.split(" "));
  if (KEEP_GOING_WORDS.some((word) => words.has(word))) return true;
  const padded = ` ${body} `;
  return KEEP_GOING_PHRASES.some((phrase) => padded.includes(` ${phrase} `));
}

/**
 * Does this reply read as an explicit not-interested? Pure and
 * deterministic: no model call on the send path. One explicit, ordered
 * classifier: (1) opt-out, (2) permanent refusal, (3) time-qualified
 * refusal, which keeps going, (4) plain refusal, (5) everything else.
 * The hard opt-out check runs first, so a question that asks to be
 * removed ("Can you remove me from your list?") still ends the series;
 * any other question mark means the lead is asking something, not
 * refusing. Apostrophes are stripped and accents folded before cleanup
 * so "I'm", "Don't" and "Déjenme" read as "im", "dont" and "dejenme".
 */
export function classifyCadenceReply(text: string): "not_interested" | "other" {
  if (!text || !text.trim()) return "other";
  const cleaned = cleanCadenceText(text);
  if (!cleaned) return "other";
  // (1) A hard opt-out ends the series wherever it appears, even next to
  // a deferral word ("unsubscribe until further notice") or a question
  // mark ("Why do you keep texting? Stop texting me").
  if (hasOptOut(cleaned, text)) return "not_interested";
  if (text.includes("?")) return "other";
  // A bare greeting in front ("hi, not interested") is not part of the
  // refusal. Only the greeting word is stripped, never a following word,
  // so "hi not interested" still reads as a refusal. A name after the
  // greeting ("Hi Brian, STOP") is not part of the refusal either, but
  // stripping it can eat a refusal word ("hi not interested" would
  // leave "interested"), so the name-stripped body is a third candidate
  // tried only after the greeting-only strip, never for findRefusal.
  const noGreeting = cleaned.replace(/^(hi|hello|hey) /, "");
  const candidates = noGreeting === cleaned ? [cleaned] : [cleaned, noGreeting];
  const noGreetingName = cleaned.replace(
    /^(hi|hello|hey|hola|good morning|good afternoon|good evening|buenos dias|buenas tardes|buenas noches)( [a-z]+)? /,
    ""
  );
  if (noGreetingName !== cleaned && noGreetingName !== noGreeting) candidates.push(noGreetingName);
  for (const body of candidates) {
    const refusal = findRefusal(body);
    if (!refusal) continue;
    // (2) A permanent word or phrase anywhere in a refusal ends the
    // series, and is checked before the keep-going time phrases.
    if (hasPermanentWord(body) || hasPermanentPhrase(body)) return "not_interested";
    // A bare "stop" on the greeting-stripped body is an opt-out, not a
    // deferral: "Hello, stop now" ends the series even though "now" is
    // a keep-going word. hasOptOut already catches the ungreeted form.
    if (hasBareStopOptOut(body)) return "not_interested";
    // (3) A refusal with a time qualifier is a timing objection: the
    // series keeps going. Deliberate: "not interested right now" pauses
    // instead of ending, while bare "not interested" ends it.
    if (hasKeepGoingTime(body)) return "other";
    // (4) A plain refusal ends the series.
    return "not_interested";
  }
  // (5) Everything else keeps going.
  return "other";
}

/** Quote markers the common clients insert above the history they append. */
const QUOTE_MARKERS = [
  /^>/,
  /^-{2,}\s*original message/i,
  /^on\b.*\bwrote:\s*$/i,
  /^from:\s/i,
  /^sent from my /i
];

/**
 * What the person actually typed: everything above the quoted history.
 * Lockstep mirror of topReplyText in src/lib/outreach/compliance.ts,
 * which the Deno workers cannot import. The email preview is flattened
 * to one line by some clients, so a quoted footer on the same line is
 * also cut at an inline "On ... wrote:".
 *
 * This is load-bearing rather than tidy. Our own pitch footer says "You
 * can unsubscribe here", so a reply that quotes the thread carries the
 * word "unsubscribe" in its body. Matching the whole body would read a
 * warm reply as an opt-out and end the nurture series by mistake.
 */
export function topReplyText(body: string): string {
  const kept: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (QUOTE_MARKERS.some((re) => re.test(trimmed))) break;
    kept.push(line);
  }
  const top = kept.join("\n");
  // Only a real quote header counts: "on" must be followed by a weekday,
  // a month, or a numeric date before "wrote:". "I am on the fence ...
  // my husband wrote:" is the lead's own sentence, not a quote header,
  // so it stays whole.
  const inlineQuote = top.match(
    /\bon\s+(?:(?:mon|tue|wed|thu|fri|sat|sun)\w*|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*|\d{1,2})\b.{0,200}?\bwrote:/i
  );
  if (inlineQuote && inlineQuote.index !== undefined) {
    return top.slice(0, inlineQuote.index).trimEnd();
  }
  return top.trimEnd();
}

function tagsContain(tags: readonly string[], tag: string): boolean {
  const want = tag.trim().toLowerCase();
  return tags.some((t) => typeof t === "string" && t.trim().toLowerCase() === want);
}

/**
 * Order nurture contact rows so the row whose customer_e164 equals the
 * dial number comes first, then the rest by id ascending. A phone can be
 * the primary number on one row and an alias on another; the primary row
 * is the one the owner and stop checks read first, and id order keeps
 * the rest deterministic instead of whatever the query returned. With
 * no dial number (an email-only lookup) the rows just come back by id.
 */
export function orderNurtureContactRows<T extends { id: number | string; customer_e164?: string | null }>(
  rows: readonly T[],
  dial: string | null
): T[] {
  return [...rows].sort((a, b) => {
    const aExact = dial !== null && a.customer_e164 === dial ? 0 : 1;
    const bExact = dial !== null && b.customer_e164 === dial ? 0 : 1;
    if (aExact !== bExact) return aExact - bExact;
    if (typeof a.id === "number" && typeof b.id === "number") return a.id - b.id;
    const aId = String(a.id);
    const bId = String(b.id);
    // No equal-id branch: ids are unique (uuids in prod), so two rows
    // never compare equal here; a tie would mean a duplicate row.
    return aId < bId ? -1 : 1;
  });
}

/**
 * The nurture stop the facts point at, or null when the series continues.
 * Runs before the pause check: a conversion or a refusal ends the series
 * even while a reply pause is active. The owner/tag snapshot in state is
 * the entry observation, so a lead who already had an owner, or never had
 * the nurture tag, is never ended on the first wake for it.
 */
function nurtureStopReason(
  cadence: LeadFollowUpCadence,
  state: CadenceRuntimeState,
  facts: CadenceFacts
): CadenceDoneReason | null {
  if (facts.booked === true) return "converted";
  if (facts.contactTags !== null && facts.contactTags !== undefined) {
    for (const tag of nurtureStopTags(cadence)) {
      if (tagsContain(facts.contactTags, tag)) return "converted";
    }
  }
  // An owner change counts only when the owner recorded at entry is no
  // longer among the current owners: with duplicate contact rows the
  // entry owner can still own one of them even after the preferred
  // row's owner changes. When the facts carry no owner set, fall back
  // to the single-owner comparison. An empty set means no owner on any
  // row, which is not a change.
  if (
    state.nurtureOwner !== null &&
    facts.contactOwners !== null &&
    facts.contactOwners !== undefined
  ) {
    if (facts.contactOwners.length > 0 && !facts.contactOwners.includes(state.nurtureOwner)) {
      return "converted";
    }
  } else if (
    state.nurtureOwner !== null &&
    facts.contactOwner !== null &&
    facts.contactOwner !== undefined &&
    facts.contactOwner !== "" &&
    facts.contactOwner !== state.nurtureOwner
  ) {
    return "converted";
  }
  if (facts.notInterested === true) return "not_interested";
  if (facts.neverAutoFollowUp === true) return "never_auto_follow_up";
  const nurtureTag = cadence.nurture?.nurtureTag?.trim();
  if (
    nurtureTag &&
    state.nurtureTagPresent === true &&
    facts.contactTags !== null &&
    facts.contactTags !== undefined &&
    !tagsContain(facts.contactTags, nurtureTag)
  ) {
    return "nurture_tag_removed";
  }
  return null;
}

/**
 * First nurture observation of the contact, stamped into state so later
 * wakes can tell a change (an owner appearing, a tag disappearing) from
 * the state the lead enrolled in. Only stamps what was actually read: a
 * wake that could not read the contact leaves the snapshot alone.
 */
function stampNurtureSnapshot(
  cadence: LeadFollowUpCadence,
  state: CadenceRuntimeState,
  facts: CadenceFacts
): CadenceRuntimeState {
  if (facts.contactTags === null || facts.contactTags === undefined) return state;
  const next = { ...state };
  if (next.nurtureOwner === null) {
    next.nurtureOwner = facts.contactOwner ?? "";
  }
  const nurtureTag = cadence.nurture?.nurtureTag?.trim();
  if (nurtureTag && next.nurtureTagPresent === null) {
    next.nurtureTagPresent = tagsContain(facts.contactTags, nurtureTag);
  }
  return next;
}

/**
 * Which channel this touch goes out on, honoring the per-channel minimum
 * gaps, or the earliest time either channel frees up. Shared by the finite
 * schedule and the nurture pool so the A2P rules cannot drift apart.
 */
type ChannelPick = { channel: CadenceChannel } | { deferAtMs: number };

function pickSendChannel(
  cadence: LeadFollowUpCadence,
  state: CadenceRuntimeState,
  facts: CadenceFacts,
  touch: CadenceTouch
): ChannelPick {
  let channel: CadenceChannel =
    touch.channel === "sms"
      ? facts.hasPhone
        ? "sms"
        : "email"
      : facts.hasEmail
        ? "email"
        : "sms";
  const sms = smsHold(cadence, state, facts, touch);
  const email = emailHold(state, facts.nowMs);
  if (channel === "sms" && sms.blocked) {
    if (facts.hasEmail && !email.blocked) channel = "email";
    else if (facts.hasEmail && email.readyAt < sms.readyAt) return { deferAtMs: email.readyAt };
    else return { deferAtMs: sms.readyAt };
  }
  if (channel === "email" && email.blocked) {
    if (facts.hasPhone && !sms.blocked) channel = "sms";
    else if (facts.hasPhone && sms.readyAt < email.readyAt) return { deferAtMs: sms.readyAt };
    else return { deferAtMs: email.readyAt };
  }
  return { channel };
}

function sendDecision(
  state: CadenceRuntimeState,
  facts: CadenceFacts,
  touch: CadenceTouch,
  channel: CadenceChannel
): CadenceDecision {
  if (channel === "sms") {
    return { action: "send_sms", body: fillName(touch.smsBody, facts.leadName), state };
  }
  return {
    action: "send_email",
    subject: fillName(touch.emailSubject, facts.leadName),
    body: fillName(touch.emailBody, facts.leadName),
    state
  };
}

/**
 * Stable key for one nurture message (channel plus bodies), so a pool
 * edit that shifts the rotation cannot resend the message that just
 * went out. NurtureMessage has no id, so the text itself is the key.
 */
function nurtureMessageKey(message: NurtureMessage): string {
  const text = [message.channel, message.smsBody, message.emailSubject, message.emailBody].join("\n");
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

/**
 * One nurture message: the pool rotates by `rotation`, so consecutive sends
 * never repeat while the pool holds at least two distinct texts. The first
 * message is due three hours after the anchor (the day-0 window, like the
 * first touch of the finite schedule); later ones land one interval after
 * the previous send. A flow edit that reorders or shrinks the pool applies
 * to the next message, and the rotation keeps counting, so the run never
 * restarts or resends. When the edit shifts the rotation onto the message
 * that just went out, the pick steps forward to the first message that
 * differs from it instead of sending a repeat.
 */
function decideNurtureSend(
  cadence: LeadFollowUpCadence,
  state: CadenceRuntimeState,
  facts: CadenceFacts
): CadenceDecision {
  const pool = cadence.nurture?.messages ?? [];
  if (pool.length === 0) return { action: "done", reason: "complete", state };
  let message = pool[state.rotation % pool.length];
  if (
    pool.length > 1 &&
    state.lastNurtureMessage &&
    nurtureMessageKey(message) === state.lastNurtureMessage
  ) {
    for (let step = 1; step < pool.length; step += 1) {
      const candidate = pool[(state.rotation + step) % pool.length];
      if (nurtureMessageKey(candidate) !== state.lastNurtureMessage) {
        message = candidate;
        break;
      }
    }
  }
  const lastTouchMs = Math.max(state.lastSmsMs ?? 0, state.lastEmailMs ?? 0, state.anchorMs);
  const intervalMs =
    (cadence.nurture?.intervalDays ?? NURTURE_MIN_INTERVAL_DAYS) * DAY_MS;
  const dueAt =
    state.rotation === 0
      ? state.anchorMs + NURTURE_FIRST_DELAY_MINUTES * 60_000
      : lastTouchMs + intervalMs;
  if (facts.nowMs < dueAt) return defer("next_touch", pushOutOfQuiet(cadence, dueAt), state);
  const touch: CadenceTouch = {
    delayMinutes: Math.max(1, Math.round((dueAt - state.anchorMs) / 60_000)),
    channel: message.channel,
    smsBody: message.smsBody,
    emailSubject: message.emailSubject,
    emailBody: message.emailBody
  };
  const pick = pickSendChannel(cadence, state, facts, touch);
  if ("deferAtMs" in pick) return defer("gap", pushOutOfQuiet(cadence, pick.deferAtMs), state);
  const next: CadenceRuntimeState = {
    ...state,
    rotation: state.rotation + 1,
    smsCount: pick.channel === "sms" ? state.smsCount + 1 : state.smsCount,
    lastSmsMs: pick.channel === "sms" ? facts.nowMs : state.lastSmsMs,
    lastEmailMs: pick.channel === "email" ? facts.nowMs : state.lastEmailMs,
    lastNurtureMessage: nurtureMessageKey(message)
  };
  return sendDecision(next, facts, touch, pick.channel);
}

export function decideFollowUp(input: {
  cadence: LeadFollowUpCadence;
  state: CadenceRuntimeState;
  facts: CadenceFacts;
}): CadenceDecision {
  const { cadence, facts } = input;
  let state: CadenceRuntimeState = { ...input.state };
  const nurture = isNurtureCadence(cadence);
  if (nurture) state = stampNurtureSnapshot(cadence, state, facts);
  if (facts.connected) return { action: "done", reason: "connected", state };
  if (facts.optedOut) return { action: "done", reason: "opted_out", state };
  // A marketing unsubscribe takes email out of the series: email touches
  // fall back to SMS, and an email-only lead has no channel left. The
  // pause and reply checks above still see the real facts.
  const sendFacts: CadenceFacts =
    facts.marketingUnsubscribed === true ? { ...facts, hasEmail: false } : facts;
  if (!sendFacts.hasPhone && !sendFacts.hasEmail) {
    return { action: "done", reason: "no_channel", state };
  }

  // Nurture stops beat the pause below: a conversion or a refusal ends the
  // series even while a reply pause is active.
  if (nurture) {
    const stop = nurtureStopReason(cadence, state, facts);
    if (stop !== null) return { action: "done", reason: stop, state };
  }

  // A live response pause beats the reply check below: the reply that
  // caused this pause must defer the sequence, not end it. The pause end
  // is pushed out of quiet hours, so the resume never lands overnight.
  if (facts.nowMs < facts.pausedUntilMs) {
    return defer("paused", pushOutOfQuiet(cadence, facts.pausedUntilMs), state);
  }
  if (facts.humanReplied) {
    if (nurture) {
      // A plain reply pauses nurture instead of ending it. The pause is
      // measured from the reply itself, not from this wake: when the
      // nurture interval is longer than the pause, the wake lands after
      // the pause already ended, and deferring again from the wake
      // would stretch it. A late wake goes ahead and sends. The worker
      // stamps the pause var too, so a reply during the pause extends it
      // and the inbound path parks the run; this is the backstop when the
      // var was never stamped. A reply with no usable created_at falls
      // back to this wake, matching the worker's backstop.
      const days = nurturePauseDays(cadence, facts.pauseDays);
      const replyAtMs = facts.humanReplyAtMs ?? 0;
      const pauseEndMs =
        replyAtMs > 0 ? replyAtMs + days * DAY_MS : facts.nowMs + days * DAY_MS;
      if (pauseEndMs > facts.nowMs) {
        return defer("paused", pushOutOfQuiet(cadence, pauseEndMs), state);
      }
      // The reply-anchored pause already ended: fall through and send.
    } else {
      return { action: "done", reason: "human_replied", state };
    }
  }

  if (!state.anchorMs) state.anchorMs = facts.nowMs;
  const quiet = quietResumeAt(cadence, facts.nowMs);
  if (quiet !== null) return defer("quiet", quiet, state);

  if (!sendFacts.hasPhone && cadence.openingEmail && !state.openingEmailSent) {
    const hold = emailHold(state, facts.nowMs);
    if (hold.blocked) return defer("gap", pushOutOfQuiet(cadence, hold.readyAt), state);
    return {
      action: "send_email",
      subject: fillName(cadence.openingEmail.subject, facts.leadName),
      body: fillName(cadence.openingEmail.body, facts.leadName),
      state: { ...state, openingEmailSent: true, lastEmailMs: facts.nowMs }
    };
  }

  if (nurture) return decideNurtureSend(cadence, state, sendFacts);

  if (state.index >= cadence.touches.length) return { action: "done", reason: "complete", state };
  const touch = cadence.touches[state.index];
  const dueAt = state.anchorMs + touch.delayMinutes * 60_000;
  if (facts.nowMs < dueAt) return defer("next_touch", pushOutOfQuiet(cadence, dueAt), state);

  const pick = pickSendChannel(cadence, state, sendFacts, touch);
  if ("deferAtMs" in pick) return defer("gap", pushOutOfQuiet(cadence, pick.deferAtMs), state);

  const next: CadenceRuntimeState = {
    ...state,
    index: state.index + 1,
    smsCount: pick.channel === "sms" ? state.smsCount + 1 : state.smsCount,
    lastSmsMs: pick.channel === "sms" ? facts.nowMs : state.lastSmsMs,
    lastEmailMs: pick.channel === "email" ? facts.nowMs : state.lastEmailMs
  };
  return sendDecision(next, sendFacts, touch, pick.channel);
}

/**
 * Does this send enter nurture? Only the first pool message does: the
 * opening email leaves nurture alone (it does not advance rotation), and
 * later pool messages are already inside nurture. Three monthly sends
 * therefore emit exactly one entered transition.
 */
export function nurtureEnteredOnSend(
  prior: CadenceRuntimeState,
  settled: CadenceRuntimeState
): boolean {
  return prior.rotation === 0 && settled.rotation > prior.rotation;
}

/**
 * Suffix for the provider idempotency key of this send. A retry of the same
 * touch reuses it. The next touch, and the opening email, get their own. A
 * nurture send keys off its rotation instead: the touch index never moves
 * in nurture mode, so reusing it would dedupe distinct pool messages
 * against each other.
 */
export function cadenceIdempotencySuffix(
  prior: CadenceRuntimeState,
  decision: Extract<CadenceDecision, { action: "send_sms" | "send_email" }>
): string {
  if (decision.state.rotation !== prior.rotation) return `n${prior.rotation}`;
  const opening =
    decision.action === "send_email" &&
    !prior.openingEmailSent &&
    decision.state.openingEmailSent &&
    decision.state.index === prior.index;
  return opening ? "open" : `t${prior.index}`;
}

/**
 * Name to put in the greeting. The step's name var wins when it is a
 * person. When it is empty, "none", or a business-style label, use the
 * greeting first name of the full name so "Ada Lane" is not greeted as
 * "there" and "A & A" / "Top Choice Roofing" are.
 */
export function cadenceGreetingName(primary: string, fullName: string): string {
  const direct = primary.trim().replace(/[{}]/g, "");
  if (direct && direct.toLowerCase() !== "none") {
    const greeted = greetingFirstName(direct);
    if (greeted) return greeted;
  }
  const full = fullName.trim().replace(/[{}]/g, "");
  if (!full || full.toLowerCase() === "none") return "";
  return greetingFirstName(full);
}

export type CadenceSendStatus = "sent" | "opted_out" | "skipped" | "failed";

/**
 * What to do after one touch is attempted. A failed send does not advance, so
 * the retry sends the same touch. Opt-out ends the series. A skip (bad
 * address) advances. If the next touch is also due immediately, wait a minute
 * and do not apply that second touch's counters yet.
 */
export function continueAfterCadenceSend(input: {
  cadence: LeadFollowUpCadence;
  sentState: CadenceRuntimeState;
  facts: CadenceFacts;
  status: CadenceSendStatus;
}):
  | { kind: "retry" }
  | { kind: "finish"; reason: string; state: CadenceRuntimeState }
  | {
      kind: "defer";
      reason: "quiet" | "gap" | "next_touch" | "burst" | "paused";
      resumeAtMs: number;
      state: CadenceRuntimeState;
    } {
  if (input.status === "failed") return { kind: "retry" };
  if (input.status === "opted_out") {
    return { kind: "finish", reason: "opted_out", state: input.sentState };
  }
  const next = decideFollowUp({
    cadence: input.cadence,
    state: input.sentState,
    facts: input.facts
  });
  if (next.action === "done") {
    return { kind: "finish", reason: next.reason, state: next.state };
  }
  if (next.action === "send_sms" || next.action === "send_email") {
    return {
      kind: "defer",
      reason: "burst",
      resumeAtMs: input.facts.nowMs + 60_000,
      state: input.sentState
    };
  }
  return {
    kind: "defer",
    reason: next.reason,
    resumeAtMs: next.resumeAtMs,
    state: next.state
  };
}
