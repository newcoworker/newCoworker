/**
 * Warm call: offer the owner a live bridge to a new lead.
 *
 * A `warm_call` step texts the owner "Reply 1 and I'll call you, then
 * connect {first}", parks on the same `routing.offered` claim match as
 * `route_to_team`, and on "1" dials the owner from the business number.
 * Once the owner answers, the lead is dialed with that same caller ID and
 * the two legs are joined with /actions/bridge. A timeout continues the
 * flow (the booking text still goes out) and leaves the offer
 * late-claimable for 24 hours, the same window as a team lead claim. A
 * "1" inside that window, measured from the offer end, dials the owner
 * and then the lead. The 5-minute response window is only the live
 * countdown. The AI listens muted: no tools, no greeting, no recording,
 * no consent line, no calling-hours window.
 *
 * Pure. The worker, the originate function, and call-end all call these
 * helpers so the wording and the hangup decisions cannot drift.
 */

import {
  resolveAdminAlertConfig,
  sendAdminAlertEmail,
  type AdminAlertEnv,
  type AdminAlertFetch
} from "../admin_alert_email.ts";
import { greetingFirstName } from "../greeting_name.ts";
import { NO_EM_DASH_PROMPT_LINE, US_SPELLING_PROMPT_LINE } from "../sms_prompt_lines.ts";
import { smsBodyIncompleteReason, stripTrailingOptOutFooter } from "../sms_outbound_guard.ts";
import { truncateAtWord } from "../text_truncate.ts";
import { CALL_REASON } from "./call_outcome_meta.ts";
import { capacityRetryPlan } from "./capacity_retry.ts";
import { stampOfferEnded } from "./late_claim.ts";
import type { OfferRouting } from "./routing.ts";

/** Minutes the owner has to reply "1" when the step omits responseMinutes. */
export const WARM_CALL_DEFAULT_RESPONSE_MINUTES = 5;

/** Outcome var when the step omits saveAs. */
export const WARM_CALL_DEFAULT_SAVE_AS = "warm_call_outcome";

/** How long the run parks while the two legs are in flight (ms). */
export const WARM_CALL_PARK_MS = 45 * 60_000;

/** Ring the owner this long before treating the leg as no-answer. */
const WARM_CALL_OWNER_RING_SECS = 30;

/**
 * Ring the lead long enough for a carrier mailbox to pick up. A pure
 * ring-out (no mailbox) is the rare case; the common "didn't answer" is
 * the mailbox answering, which we bridge so the owner can speak.
 */
const WARM_CALL_LEAD_RING_SECS = 45;

const WARM_CALL_OUTCOMES = [
  "no_phone",
  "no_reply",
  "declined",
  "owner_no_answer",
  "connected",
  "lead_no_answer",
  "failed",
  "tier_blocked"
] as const;

export type WarmCallOutcome = (typeof WARM_CALL_OUTCOMES)[number];

/**
 * Outcomes after which the flow's own booking text should still go out.
 * lead_no_answer is in this set: the personal follow-up (a ring-out note,
 * or a first-person rewrite of the voicemail) never carries a booking link,
 * so the flow's gated send_sms is the one link. connected stays out: the
 * owner and the lead already talked.
 */
const CONTINUES = new Set<WarmCallOutcome>([
  "no_phone",
  "no_reply",
  "declined",
  "owner_no_answer",
  "lead_no_answer",
  "failed",
  "tier_blocked"
]);

/** Companion var a later step gates on: "yes" means send the booking text. */
export function warmCallContinueVar(saveAs: string): string {
  return `${saveAs}_continue`;
}

export function warmCallContinues(outcome: WarmCallOutcome): "yes" | "no" {
  return CONTINUES.has(outcome) ? "yes" : "no";
}

/** Greeting first name, or "" when the label is missing or not a person. */
export function warmCallFirstName(raw: string | null | undefined): string {
  return greetingFirstName(raw);
}

/**
 * First word of a business name, even when the whole label is not a person.
 * The stored-name guard compares against this, so "Acme" is still dropped
 * when the business is "Acme Solutions".
 */
function businessFirstWord(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed.split(/\s+/, 1).join("").replace(/^[^\p{L}\p{M}]+|[^\p{L}\p{M}]+$/gu, "");
}

/** Outcome var plus the companion a later booking text gates on. */
export function warmCallProducedVars(saveAs: string | undefined): [string, string] {
  const name = (saveAs ?? "").trim() || WARM_CALL_DEFAULT_SAVE_AS;
  return [name, warmCallContinueVar(name)];
}

/**
 * The offer SMS body, without the `[AiFlow]` prefix the owner-send path
 * adds. `{first}` is the lead's first name.
 */
export function warmCallOfferBody(leadFirst: string): string {
  const who = leadFirst.trim() || "this lead";
  return `Reply 1 and I'll call you, then connect ${who}.`;
}

/**
 * Words that, appended to the business name, make the whole thing the
 * organisation rather than a person: "Harbor Realty" + "Team".
 */
const ORG_SUFFIX_WORDS = new Set([
  "team",
  "group",
  "hq",
  "staff",
  "crew",
  "co",
  "company",
  "llc",
  "inc",
  "ltd",
  "agency",
  "partners",
  "associates"
]);

/**
 * A person's first name, or "" when the string is an organisation.
 *
 * A profile named "Harbor Realty Team" against a business called
 * "Harbor Realty" is the organisation, not a person named Harbor.
 * A business named exactly after a person ("Amy Laidlaw" / "Amy Laidlaw")
 * stays a person: equality is not an organisation. A collective suffix on
 * the business name is.
 */
export function warmCallPersonFirstName(
  raw: string | null | undefined,
  businessName: string | null | undefined
): string {
  const name = (raw ?? "").trim();
  if (!name) return "";
  const folded = name.toLowerCase();
  const business = (businessName ?? "").trim().toLowerCase();
  if (business && folded.startsWith(business)) {
    const rest = folded.slice(business.length).split(/[^a-z0-9]+/).filter(Boolean);
    if (rest.length > 0 && rest.every((word) => ORG_SUFFIX_WORDS.has(word))) return "";
  }
  return warmCallFirstName(name);
}

/**
 * Who the lead text is from. The roster member we actually dialed wins
 * (HQ dials Brian, not the "Harbor Realty Team" profile). Then the profile
 * name, through the organisation rules. A stored one-word first name that
 * is only the business's first word ("Harbor") is the old bug, so it is
 * dropped. A stored name that is not that word is kept.
 */
export function resolveWarmCallOwnerFirst(args: {
  rosterName?: string | null;
  ownerName?: string | null;
  businessName?: string | null;
  storedFirst?: string | null;
}): string {
  const business = args.businessName ?? "";
  const fromRoster = warmCallPersonFirstName(args.rosterName, business);
  if (fromRoster) return fromRoster;
  const fromProfile = warmCallPersonFirstName(args.ownerName, business);
  if (fromProfile) return fromProfile;
  const stored = warmCallFirstName(args.storedFirst);
  const bizFirst = businessFirstWord(business);
  if (stored && bizFirst && stored.toLowerCase() === bizFirst.toLowerCase()) return "";
  return stored;
}

/**
 * Short text when there is no voicemail to rewrite: a ring-out, or a
 * summary that says nothing was discussed. No booking link. The flow's
 * own text is the one link.
 */
export function warmCallMissedLeadText(args: {
  leadFirst: string;
  ownerFirst: string;
  businessName: string;
}): string {
  const lead = args.leadFirst.trim();
  const owner = args.ownerFirst.trim();
  const business = args.businessName.trim();
  const hello = lead ? `Hi ${lead}` : "Hi";
  if (owner && business) {
    return `${hello}, ${owner} from ${business} here, just tried you. Call or text me back anytime.`;
  }
  if (owner) {
    return `${hello}, ${owner} here, just tried you. Call or text me back anytime.`;
  }
  const who = business || "our team";
  return `${hello}, it's ${who}, just tried you. Call or text me back anytime.`;
}

/**
 * The text stored on the warm-call session for a missed lead. bookingUrl
 * is accepted so callers that already pass it keep compiling. It is not
 * written into the body: this note never carries a link.
 */
export function warmCallFollowUpBody(args: {
  leadFirst: string;
  ownerFirst: string;
  businessName: string;
  bookingUrl: string;
}): string {
  void args.bookingUrl;
  return warmCallMissedLeadText(args);
}

/** Phrases that mean the summary has no conversation to rewrite. */
const EMPTY_SUMMARY_PHRASE =
  /nothing (was )?discussed|reached voicemail|rang out|no answer|nobody (picked up|answered)|did not connect|didn't connect|no conversation/gi;

/**
 * True when a warm-call summary has something the owner actually said,
 * beyond "reached voicemail, nothing discussed".
 */
export function warmCallSummaryHasSubstance(summary: string | null | undefined): boolean {
  const text = (summary ?? "").trim();
  if (!text) return false;
  const leftover = text
    .replace(EMPTY_SUMMARY_PHRASE, " ")
    .replace(/[^a-z0-9']+/gi, " ")
    .trim();
  return leftover.length > 0;
}

/** Cap for the rewritten lead text, before the opt-out line is added. */
export const WARM_CALL_LEAD_TEXT_MAX = 300;

/**
 * Output budget for the lead rewrite. Gemini 3 counts hidden thinking
 * against maxOutputTokens. On 2026-11-08 and 2026-11-11 a "low" level with
 * a 400 cap billed 396 output tokens and cut the SMS mid-sentence. Minimal
 * thinking leaves the budget for the two sentences this prompt asks for.
 */
export const WARM_CALL_LEAD_REWRITE_MAX_OUTPUT_TOKENS = 1024;
export const WARM_CALL_LEAD_REWRITE_THINKING_LEVEL = "minimal" as const;

const LEAD_TEXT_URL = /https?:\/\/|www\.|\b[a-z0-9.-]+\.[a-z]{2,}\/\S+/i;
const LEAD_TEXT_THIRD_PERSON = /\b(he|him|his|she|her|they|them|himself|herself)\b/i;
// "Brian explained" is someone else narrating the owner. A capital name
// followed by a speaking verb is that pattern. "I explained" and "We said"
// stay, and so does "and asked", which is the owner continuing a sentence.
const LEAD_TEXT_THIRD_VERB =
  /\b(?!I\b|We\b)[A-Z][\p{L}'.-]*\s+(explained|said|asked|called|told|mentioned)\b/u;

/**
 * Prompt that turns the owner-facing call summary into a first-person
 * text from the owner to the lead. Facts stay inside the summary.
 */
export function warmCallLeadFollowUpPrompt(args: {
  summary: string;
  leadFirst: string;
  ownerFirst: string;
  businessName: string;
}): string {
  const lead = args.leadFirst.trim();
  const owner = args.ownerFirst.trim() || "the owner";
  const business = args.businessName.trim() || "the business";
  const greeting = lead
    ? `Greet ${lead} by first name.`
    : "Do not invent a first name. Start with Hi,";
  return [
    "Rewrite the call summary below into ONE short text message.",
    `The sender is ${owner} from ${business}, writing to the lead in the first person.`,
    "Use I, me, and my. Never he, him, his, she, her, they, or them.",
    "Do not write the owner's name as if someone else is describing them (no \"Brian explained\" or \"Brian said\").",
    greeting,
    "Use only facts that appear in the summary. Do not invent prices, promises, or details.",
    "Do not include a booking link, a URL, or a phone number that is not in the summary.",
    "Do not add an opt-out line. The system adds that.",
    "Keep it under 280 characters, warm, and plain. One or two sentences.",
    "End by inviting them to call or text back.",
    NO_EM_DASH_PROMPT_LINE,
    US_SPELLING_PROMPT_LINE,
    "",
    "Summary:",
    args.summary.trim()
  ].join("\n");
}

/**
 * Accept a model rewrite, or null when it breaks the rules (third person,
 * a URL, empty). A trailing opt-out line is removed so the sender adds
 * exactly one. Over-long text is cut on a word boundary.
 */
export function acceptWarmCallLeadFollowUp(raw: string | null | undefined): string | null {
  let text = stripTrailingOptOutFooter(raw ?? "");
  if (!text) return null;
  if (LEAD_TEXT_URL.test(text)) return null;
  if (LEAD_TEXT_THIRD_PERSON.test(text)) return null;
  if (LEAD_TEXT_THIRD_VERB.test(text)) return null;
  if (text.length > WARM_CALL_LEAD_TEXT_MAX) {
    text = truncateAtWord(text, WARM_CALL_LEAD_TEXT_MAX).trim();
  }
  // A cut-off sentence is not a text. The sender falls back to the generic note.
  if (smsBodyIncompleteReason(text)) return null;
  return text;
}

export type WarmCallQuietHours = {
  timezone: string;
  noSendAfter: string;
  resumeAt: string;
};

function readSendSmsQuiet(step: Record<string, unknown>): WarmCallQuietHours | null {
  const raw = step.quietHours;
  if (!raw || typeof raw !== "object") return null;
  const quiet = raw as Record<string, unknown>;
  const timezone = typeof quiet.timezone === "string" ? quiet.timezone.trim() : "";
  const noSendAfter = typeof quiet.noSendAfter === "string" ? quiet.noSendAfter.trim() : "";
  const resumeAt = typeof quiet.resumeAt === "string" ? quiet.resumeAt.trim() : "";
  if (!timezone || !noSendAfter || !resumeAt) return null;
  return { timezone, noSendAfter, resumeAt };
}

function whenVarName(step: Record<string, unknown>): string {
  const when = step.when;
  if (!when || typeof when !== "object") return "";
  const name = (when as { var?: unknown }).var;
  return typeof name === "string" ? name : "";
}

/**
 * Quiet hours for the personal follow-up: the flow's send_sms window.
 * A step gated on *_continue wins (that is the booking text's window).
 * Otherwise the first send_sms window. None means send now.
 */
export function warmCallQuietHoursFromDefinition(definition: unknown): WarmCallQuietHours | null {
  let preferred: WarmCallQuietHours | null = null;
  let first: WarmCallQuietHours | null = null;
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const step = node as Record<string, unknown>;
    if (step.type === "send_sms") {
      const quiet = readSendSmsQuiet(step);
      if (quiet) {
        if (!first) first = quiet;
        if (!preferred && whenVarName(step).endsWith("_continue")) preferred = quiet;
      }
    }
    if ("steps" in step) visit(step.steps);
    if ("else" in step) visit(step.else);
    if ("branches" in step) visit(step.branches);
  };
  if (definition && typeof definition === "object") {
    visit((definition as { steps?: unknown }).steps);
  }
  return preferred ?? first;
}

/** Drop URLs so this personal note cannot become a second booking link. */
export function stripWarmCallLeadUrls(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\bwww\.\S+/gi, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([,.!?])/g, "$1")
    .trim();
}

/** Enabled booking page → absolute /book URL. Anything else is "". */
export function warmCallBookingUrl(
  origin: string | null | undefined,
  page: { enabled?: boolean | null; slug?: string | null; token?: string | null } | null
): string {
  if (!page || page.enabled !== true) return "";
  const key = (page.slug ?? "").trim() || (page.token ?? "").trim();
  const site = (origin ?? "").trim().replace(/\/$/, "");
  if (!key || !site) return "";
  return `${site}/book/${key}`;
}

/**
 * System instruction for the muted Gemini session. The model hears both
 * legs and its audio is dropped (`modelAudioMuted`); this line is why it
 * does not try to talk, greet, or hang up.
 */
const WARM_CALL_LISTEN_INSTRUCTION =
  "You are listening to a phone call between the business owner and a lead. " +
  "Stay completely silent. Do not speak. Do not greet anyone. Do not end the call. " +
  NO_EM_DASH_PROMPT_LINE;

type WarmCallRole = "owner" | "lead";

export type WarmCallSession = {
  role: WarmCallRole;
  /** Owner leg call_control_id. Set on both sessions so the lead leg can bridge back. */
  owner_leg_id: string;
  lead_e164: string;
  lead_first: string;
  owner_first: string;
  owner_e164: string;
  business_name: string;
  booking_url: string;
  follow_up_body: string;
  listen_only: true;
  flow_run: {
    run_id: string;
    save_as: string;
    marker: string;
    step_index: number;
  };
};

/** What call-end should do when a warm-call leg hangs up. */
type WarmCallHangupDecision = {
  /** Null when this hangup must not resume (the other leg owns the outcome). */
  resume: WarmCallOutcome | null;
  sendFollowUp: boolean;
  /** Hang the owner leg up. Only the lead's ring-out does this. */
  hangupOwner: boolean;
  /** Hang the still-ringing lead leg up so it cannot join a dead owner line. */
  hangupLead: boolean;
};

/**
 * Hangup policy.
 *
 * - Owner never answered: the flow continues, no follow-up (the booking
 *   step still runs).
 * - Owner answered, then hung up before the bridge, and the lead was
 *   already dialed: drop that lead leg and let its hangup record the
 *   outcome. Do not leave it ringing into a dead line.
 * - Lead rang out: text the follow-up, hang the owner up.
 * - Bridged mailbox: text the follow-up.
 * - Owner hangs up a bridged call before a mailbox stamp: do not call it
 *   a live conversation. The lead leg's hangup decides, after call-end
 *   has re-read the stamp.
 * - Lead leg of a bridged call with no mailbox stamp: a live conversation.
 */
export function decideWarmCallHangup(input: {
  role: WarmCallRole;
  answered: boolean;
  machine: boolean;
  bridged: boolean;
  /** True when this hangup is the owner leg and a lead leg was already dialed. */
  leadDialed: boolean;
  /**
   * The OWNER session itself was stamped as a mailbox. A lead-leg mailbox
   * stamp copied onto this hangup is `machine`, not this flag: the owner
   * just left a message and the missed-lead text still has to go out.
   */
  ownerMachine?: boolean;
}): WarmCallHangupDecision {
  if (input.role === "owner" && input.ownerMachine === true) {
    // The owner's mailbox picked up. That is not a conversation. Drop the
    // lead if it was already dialed, and let the flow's hello text go out.
    return {
      resume: "owner_no_answer",
      sendFollowUp: false,
      hangupOwner: false,
      hangupLead: input.leadDialed
    };
  }
  if (input.role === "owner" && !input.answered) {
    return { resume: "owner_no_answer", sendFollowUp: false, hangupOwner: false, hangupLead: false };
  }
  if (input.role === "owner" && !input.bridged) {
    if (input.leadDialed) {
      return { resume: null, sendFollowUp: false, hangupOwner: false, hangupLead: true };
    }
    return { resume: "owner_no_answer", sendFollowUp: false, hangupOwner: false, hangupLead: false };
  }
  if (!input.answered) {
    return { resume: "lead_no_answer", sendFollowUp: true, hangupOwner: true, hangupLead: false };
  }
  if (input.machine) {
    return { resume: "lead_no_answer", sendFollowUp: true, hangupOwner: false, hangupLead: false };
  }
  if (input.role === "owner") {
    return { resume: null, sendFollowUp: false, hangupOwner: false, hangupLead: false };
  }
  return { resume: "connected", sendFollowUp: false, hangupOwner: false, hangupLead: false };
}

/**
 * A machine verdict on the LEAD leg must not hang that leg up: the owner
 * is being bridged into the mailbox so they can leave the message live.
 * Every other AMD consumer keeps today's hang-up.
 */
export function warmCallKeepsMachineLeg(role: WarmCallRole | null): boolean {
  return role === "lead";
}

/** What to do when the owner leg is answered. */
type WarmCallOwnerAnswer = {
  startListenStream: true;
  streamTrack: "both_tracks";
  dialLead: true;
};

export function warmCallOnOwnerAnswer(): WarmCallOwnerAnswer {
  return { startListenStream: true, streamTrack: "both_tracks", dialLead: true };
}

/** Bridge on any lead answer, person or mailbox. Never transfer. */
export function warmCallOnLeadAnswer(): { action: "bridge"; endpoint: "/actions/bridge" } {
  return { action: "bridge", endpoint: "/actions/bridge" };
}

export function warmCallMarker(stepId: string): string {
  return `__warm_${stepId}`;
}

/** Last inbound events the warm-call step consumes instead of re-offering. */
function warmCallParkEvent(
  lastEvent: string | undefined
): "claim" | "timeout" | "decline" | "offer" {
  if (lastEvent === "claim") return "claim";
  if (lastEvent === "timeout") return "timeout";
  if (lastEvent === "reject" || lastEvent === "unclaim") return "decline";
  return "offer";
}

/**
 * What the worker does when it enters a warm_call step. Marker means the
 * step already finished (set only on a terminal outcome, never on the
 * offer park, or a re-entry would skip the claim).
 */
type WarmCallStepDecision =
  | { kind: "done" }
  | { kind: "finish"; outcome: WarmCallOutcome }
  | {
      kind: "offer";
      ownerE164: string;
      body: string;
      responseMinutes: number;
      respondByMs: number;
    }
  | { kind: "dial" };

export function decideWarmCallStep(input: {
  markerSet: boolean;
  lastEvent: string | undefined;
  leadPhone: string;
  tierAllowed: boolean;
  ownerE164: string;
  responseMinutes: number;
  offerBody: string;
}): WarmCallStepDecision {
  if (input.markerSet) return { kind: "done" };
  const event = warmCallParkEvent(input.lastEvent);
  if (event === "timeout") return { kind: "finish", outcome: "no_reply" };
  if (event === "decline") return { kind: "finish", outcome: "declined" };
  const leadPhone = input.leadPhone.trim();
  const ownerE164 = input.ownerE164.trim();
  if (event === "claim") {
    if (!leadPhone) return { kind: "finish", outcome: "no_phone" };
    if (!ownerE164) return { kind: "finish", outcome: "failed" };
    return { kind: "dial" };
  }
  if (!leadPhone) return { kind: "finish", outcome: "no_phone" };
  if (!input.tierAllowed) return { kind: "finish", outcome: "tier_blocked" };
  if (!ownerE164) return { kind: "finish", outcome: "failed" };
  const minutes = Math.min(1440, Math.max(1, Math.round(input.responseMinutes)));
  return {
    kind: "offer",
    ownerE164,
    body: input.offerBody.trim() || warmCallOfferBody(""),
    responseMinutes: minutes,
    respondByMs: minutes * 60_000
  };
}

/**
 * Routing stamps for the owner offer. Never sets owner_direct (that makes
 * "1" an ack). A lead label is kept so the claim confirmation can name
 * the person after the 5-minute window lapses.
 */
export function warmCallOfferRouting(
  ownerE164: string,
  leadLabel?: string
): {
  offered: string;
  offered_name: string;
  first_to_claim: false;
  warm_call: true;
  warm_call_lead?: string;
} {
  const lead = (leadLabel ?? "").trim();
  return {
    offered: ownerE164,
    offered_name: "Owner",
    first_to_claim: false,
    warm_call: true,
    ...(lead ? { warm_call_lead: lead } : {})
  };
}

/**
 * The 5-minute window closed and the flow is continuing (booking text).
 * Keep the rewind target and the fact that this owner was offered, so a
 * "1" inside the 24-hour claim window still dials. offered itself is
 * cleared: the live matcher must not treat the lapsed window as live.
 */
export function keepWarmCallClaimable(routing: OfferRouting, nowMs: number): void {
  const offered = typeof routing.offered === "string" ? routing.offered : "";
  if (offered) {
    const log = Array.isArray(routing.offered_log) ? routing.offered_log : [];
    if (!log.includes(offered)) routing.offered_log = [...log, offered];
  }
  stampOfferEnded(routing, nowMs);
  delete routing.offered;
  delete routing.offered_name;
  delete routing.last_event;
}

/**
 * How the worker enters a warm_call step.
 * "dial": the owner just claimed, including after the timeout marker.
 * "end": the late-claim call already finished, so later steps must not run
 * again (the booking text went out when the 5-minute window closed).
 * "skip": the step already finished on a path that should continue.
 * "decide": first entry, or a timeout/decline the step itself consumes.
 */
export function warmCallEntry(input: {
  markerSet: boolean;
  lastEvent: string | undefined;
  lateClaim: boolean;
}): "dial" | "end" | "skip" | "decide" {
  if (input.lastEvent === "claim") return "dial";
  if (input.markerSet && input.lateClaim) return "end";
  if (input.markerSet) return "skip";
  return "decide";
}

export type WarmCallDialRequest = {
  ownerE164: string;
  leadE164: string;
  leadFirst: string;
  ownerFirst: string;
  businessName: string;
  bookingUrl: string;
  followUpBody: string;
  runId: string;
  saveAs: string;
  marker: string;
  stepIndex: number;
};

function optString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Originate payload for the owner leg. Null when a required field is missing. */
export function parseWarmCallDialRequest(raw: unknown): WarmCallDialRequest | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const ownerE164 = optString(o.ownerE164).trim();
  const leadE164 = optString(o.leadE164).trim();
  const runId = optString(o.runId).trim();
  if (!ownerE164 || !leadE164 || !runId) return null;
  const stepIndex = o.stepIndex;
  if (typeof stepIndex !== "number" || !Number.isFinite(stepIndex) || stepIndex < 0) return null;
  const saveAs = optString(o.saveAs).trim() || WARM_CALL_DEFAULT_SAVE_AS;
  const marker = optString(o.marker).trim() || warmCallMarker("step");
  return {
    ownerE164,
    leadE164,
    leadFirst: optString(o.leadFirst),
    ownerFirst: optString(o.ownerFirst),
    businessName: optString(o.businessName),
    bookingUrl: optString(o.bookingUrl),
    followUpBody: optString(o.followUpBody),
    runId,
    saveAs,
    marker,
    stepIndex
  };
}

const WARM_CALL_STRING_KEYS = [
  "owner_leg_id",
  "lead_e164",
  "lead_first",
  "owner_first",
  "owner_e164",
  "business_name",
  "booking_url",
  "follow_up_body"
] as const;

/** Read a warm_call session off voice_handoff_sessions.context. */
export function readWarmCallSession(context: unknown): WarmCallSession | null {
  if (!context || typeof context !== "object") return null;
  const raw = (context as { warm_call?: unknown }).warm_call;
  if (!raw || typeof raw !== "object") return null;
  const w = raw as Record<string, unknown>;
  if (w.role !== "owner" && w.role !== "lead") return null;
  const strings: Record<string, string> = {};
  for (const key of WARM_CALL_STRING_KEYS) {
    const value = w[key];
    if (typeof value !== "string") return null;
    strings[key] = value;
  }
  if (!strings.owner_leg_id) return null;
  const flow = w.flow_run;
  if (!flow || typeof flow !== "object") return null;
  const fr = flow as Record<string, unknown>;
  const runId = optString(fr.run_id).trim();
  if (!runId) return null;
  const stepIndex = fr.step_index;
  return {
    role: w.role,
    owner_leg_id: strings.owner_leg_id,
    lead_e164: strings.lead_e164,
    lead_first: strings.lead_first,
    owner_first: strings.owner_first,
    owner_e164: strings.owner_e164,
    business_name: strings.business_name,
    booking_url: strings.booking_url,
    follow_up_body: strings.follow_up_body,
    listen_only: true,
    flow_run: {
      run_id: runId,
      save_as: optString(fr.save_as).trim() || WARM_CALL_DEFAULT_SAVE_AS,
      marker: optString(fr.marker).trim() || warmCallMarker("step"),
      step_index: typeof stepIndex === "number" && Number.isFinite(stepIndex) ? stepIndex : 0
    }
  };
}

export function warmCallOwnerContext(session: WarmCallSession): Record<string, unknown> {
  return { outbound: true, listen_only: true, warm_call: { ...session, listen_only: true } };
}

export function warmCallLegFlags(context: unknown): {
  leadDialed: boolean;
  bridged: boolean;
  machine: boolean;
  screening: boolean;
  human: boolean;
} {
  if (!context || typeof context !== "object") {
    return { leadDialed: false, bridged: false, machine: false, screening: false, human: false };
  }
  const c = context as Record<string, unknown>;
  return {
    leadDialed: c.lead_dialed === true,
    bridged: c.bridged === true,
    machine: c.machine_detected === true,
    screening: c.ios_screening === true,
    human: c.warm_party === "human"
  };
}

/**
 * AMD on the lead leg. Never a hang-up: the owner is being bridged into
 * the mailbox. Screening clears a provisional machine stamp (a person is
 * deciding). A beep or a machine verdict stamps and leaves the leg up.
 */
export function warmCallLeadAmd(input: {
  screening: boolean;
  greeting: "machine_resolved" | "screening_person" | "noted" | null;
  verdict: "machine" | "human" | "not_sure" | "unknown" | null;
}): "stamp" | "clear" | "ignore" {
  if (input.screening || input.greeting === "screening_person") return "clear";
  if (input.greeting === "machine_resolved" || input.verdict === "machine") return "stamp";
  return "ignore";
}

/**
 * Owner leg: detect a mailbox and hang up. A voicemail pickup is not the
 * owner. No consent line and no recording.
 */
export function warmCallOwnerDial(): {
  timeoutSecs: number;
  answeringMachineDetection: "premium";
} {
  return { timeoutSecs: WARM_CALL_OWNER_RING_SECS, answeringMachineDetection: "premium" };
}

/** Lead leg: long enough for a mailbox, AMD on so the follow-up knows. */
export function warmCallLeadDial(): {
  timeoutSecs: number;
  answeringMachineDetection: "premium_ios_call_screening_detection";
} {
  return {
    timeoutSecs: WARM_CALL_LEAD_RING_SECS,
    answeringMachineDetection: "premium_ios_call_screening_detection"
  };
}

/**
 * telnyxSendSms reports an HTTP rejection as `{ ok: false }`. It does not
 * throw. A rejected personal follow-up must release its claim so the other
 * hangup webhook can try once.
 */
export function warmFollowUpLanded(result: { ok: boolean } | null | undefined): boolean {
  return result?.ok === true;
}

export function warmCallFollowUpIdempotencyKey(runId: string): string {
  const safe = runId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 200);
  return `warm-followup-${safe || "run"}`;
}

export function warmCallSummaryIdempotencyKey(transcriptId: string): string {
  const safe = transcriptId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 200);
  return `warm-summary-${safe || "call"}`;
}

/**
 * Two people on the line, not an assistant and a caller. The mixed audio
 * may label both speakers as Caller.
 */
export const WARM_CALL_SUMMARY_INSTRUCTION =
  "You summarize one phone call between a business owner and a lead. " +
  "Neither person is an AI assistant.\n\n" +
  'Return STRICT JSON: {"summary": string, "sentiment": "positive"|"neutral"|"negative"|"mixed"}.\n\n' +
  "summary: 1-3 plain sentences a busy owner can skim: who the lead is (if stated), " +
  "what they wanted, what was agreed, and any follow-up still owed. " +
  "The transcript may label both people as Caller, because both voices share one line. " +
  "Do not call either of them an assistant. No preamble, no speculation beyond the transcript.\n\n" +
  NO_EM_DASH_PROMPT_LINE;

export function warmCallSummaryNote(summary: string, leadFirst: string): string {
  const body = summary.trim();
  if (!body) return "";
  const who = leadFirst.trim();
  return who ? `Warm call with ${who}. ${body}` : `Warm call. ${body}`;
}

export function warmCallOwnerSummaryText(summary: string): string {
  return summary.trim();
}

/**
 * Short parenthetical for the owner's failure text.
 * Capacity (the Oct 20 busy-line incident) reads as "line busy".
 */
export function warmCallFailurePhrase(errorCode: string | undefined, reason: string | undefined): string {
  const code = (errorCode ?? "").trim().toLowerCase();
  const why = (reason ?? "").trim().toLowerCase();
  if (
    code === "capacity" ||
    why === "concurrent_limit" ||
    why === "platform_capacity" ||
    why === "carrier_channel_limit"
  ) {
    return "line busy";
  }
  if (code === "budget" || why === "quota_exhausted") return "out of call minutes";
  return "couldn't connect";
}

/** Owner text when the warm call cannot be placed. A later "1" dials again. */
export function warmCallPlaceFailureText(leadLabel: string, phrase: string): string {
  const who = leadLabel.trim() || "this lead";
  const why = phrase.trim() || "couldn't connect";
  return `Couldn't call you about ${who} (${why}). Reply 1 to retry.`;
}

/**
 * Owner text when the rolling dial cap, not a failed dial, ends the call.
 * No reply-1 invitation: the cap is temporary and the call never failed
 * to connect, so the retry text would misstate what happened.
 */
function warmCallDialCapNotice(leadLabel: string): string {
  const who = leadLabel.trim() || "this lead";
  return `Couldn't call you about ${who} (already tried them several times today).`;
}

/** Who hears that the call did not go out: the person who replied, else the dial target. */
export function warmCallFailureRecipient(replyFrom: unknown, ownerE164: unknown): string {
  const reply = typeof replyFrom === "string" ? replyFrom.trim() : "";
  if (reply) return reply;
  return typeof ownerE164 === "string" ? ownerE164.trim() : "";
}

/** Telnyx Idempotency-Key charset is [A-Za-z0-9_-]. Generation distinguishes a later retry. */
export function warmCallFailureIdempotencyKey(runId: string, generation: number): string {
  const id = runId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80) || "run";
  const gen = Number.isFinite(generation) && generation > 0 ? Math.floor(generation) : 1;
  return `warm-fail-${id}-${gen}`;
}

/**
 * Post-dial failure notice. Keyed by the owner leg so a webhook retry of the
 * same attempt dedupes, and a later Reply 1 (a new leg, or the worker's
 * numeric generation) is not swallowed by warm-fail-{run}-1.
 */
export function warmCallFailureLegIdempotencyKey(runId: string, legId: string): string {
  const id = runId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80) || "run";
  const leg = legId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80) || "leg";
  return `warm-fail-${id}-leg-${leg}`;
}

/** Next notice number. Garbage and non-positive stored values start at 1. */
export function warmCallFailureGeneration(stored: unknown): number {
  const n = typeof stored === "number" ? stored : Number(stored);
  const prev = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  return prev + 1;
}

export type WarmCallDialAttempt = {
  ok: boolean;
  retryable: boolean;
  errorCode?: string;
  reason?: string;
};

export type WarmCallDialFailurePlan =
  | {
      kind: "retry";
      delayMs: number;
      retriesSoFar: number;
      reason: string;
      errorCode: string;
    }
  | {
      kind: "skip";
      reason: string;
      errorCode: string;
    }
  | {
      kind: "stop";
      reason: string;
      errorCode: string;
      notice: string;
    };

/**
 * What the warm-call step does when originate refuses.
 * Capacity and budget with dialed:false (retryable) use capacityRetryPlan,
 * the same 2, 5, 12 minute backoff as place_ai_call. Anything else, and a
 * plan that has given up, stops and tells the owner to reply 1.
 *
 * A guard refusal is not an originate refusal: the call never went out.
 * Consent blocks (opt-out, do-not-contact) and a permanently unreachable
 * number skip outright, and the rolling dial cap defers on the same backoff
 * instead of failing. Only a real dial failure gets the "couldn't connect,
 * reply 1 to retry" owner text.
 */
export function decideWarmCallDialFailure(
  attempt: WarmCallDialAttempt,
  args: { retriesSoFar: number; leadLabel: string; rand?: () => number }
): WarmCallDialFailurePlan | null {
  if (attempt.ok) return null;
  const errorCode = (attempt.errorCode ?? "").trim();
  const reason = (attempt.reason ?? "").trim() || errorCode || "dial_failed";
  // A guard refusal is not a dial failure: the call never went out. A
  // consent block and a permanently unreachable number are skipped
  // outright, never retried and never texted "reply 1 to retry".
  if (
    reason === CALL_REASON.OPTED_OUT ||
    reason === CALL_REASON.DO_NOT_CONTACT ||
    reason === CALL_REASON.NUMBER_NOT_REACHABLE
  ) {
    return { kind: "skip", reason, errorCode };
  }
  // The rolling dial cap is transient: defer on the same backoff as a
  // capacity refusal, and re-check the guard on resume. Once the backoff
  // is exhausted the step stops, but the owner hears the true reason, not
  // "couldn't connect, reply 1 to retry": the cap is not a dial failure.
  if (reason === CALL_REASON.DIAL_CAP) {
    const plan = capacityRetryPlan(args.retriesSoFar, args.rand);
    if (plan.kind === "defer") {
      return {
        kind: "retry",
        delayMs: plan.delayMs,
        retriesSoFar: plan.retriesSoFar,
        reason,
        errorCode
      };
    }
    return { kind: "stop", reason, errorCode, notice: warmCallDialCapNotice(args.leadLabel) };
  }
  const notice = warmCallPlaceFailureText(args.leadLabel, warmCallFailurePhrase(errorCode, reason));
  if (attempt.retryable && (errorCode === "capacity" || errorCode === "budget")) {
    const plan = capacityRetryPlan(args.retriesSoFar, args.rand);
    if (plan.kind === "defer") {
      return {
        kind: "retry",
        delayMs: plan.delayMs,
        retriesSoFar: plan.retriesSoFar,
        reason,
        errorCode
      };
    }
  }
  return { kind: "stop", reason, errorCode, notice };
}

function warmCallFailedAlertMessage(args: {
  businessId: string;
  runId: string;
  leadLabel: string;
  reason: string;
  errorCode: string;
}): { subject: string; text: string } {
  const who = args.leadLabel.trim() || "a lead";
  const reason = args.reason.trim() || "unknown";
  const code = args.errorCode.trim() || "unknown";
  return {
    subject: `Warm call failed: ${who}`,
    text: [
      "A warm call could not be placed.",
      `Lead: ${who}`,
      `Business: ${args.businessId.trim() || "unknown"}`,
      `Run: ${args.runId.trim() || "unknown"}`,
      `Reason: ${reason}`,
      `Code: ${code}`
    ].join("\n")
  };
}

export type WarmCallFailedAlertResult = "sent" | "unconfigured" | "post_failed";

/** Platform admin email when a warm call ends failed. */
export async function alertWarmCallFailed(
  env: AdminAlertEnv,
  fetchImpl: AdminAlertFetch,
  args: {
    businessId: string;
    runId: string;
    leadLabel: string;
    reason: string;
    errorCode: string;
  }
): Promise<WarmCallFailedAlertResult> {
  const config = resolveAdminAlertConfig(env);
  if (!config) return "unconfigured";
  const result = await sendAdminAlertEmail(fetchImpl, config, warmCallFailedAlertMessage(args));
  return result === "sent" ? "sent" : "post_failed";
}

/**
 * A failed warm call must stay claimable. The successful dial deletes
 * step_index, which is why a second "1" used to miss. Put it back, keep
 * warm_call set, and stamp the offer end once so the reply is a late claim.
 */
function warmCallFailedReopenRouting(
  routing: Record<string, unknown> | null | undefined,
  stepIndex: number | null | undefined,
  nowMs: number
): Record<string, unknown> | null {
  if (typeof stepIndex !== "number" || !Number.isFinite(stepIndex) || stepIndex < 0) return null;
  const next: Record<string, unknown> = routing && !Array.isArray(routing) ? { ...routing } : {};
  next.step_index = stepIndex;
  next.warm_call = true;
  if (typeof next.offer_ended_at_ms !== "number") next.offer_ended_at_ms = nowMs;
  return next;
}

// deno-lint-ignore no-explicit-any
type AnyClient = any;

/**
 * Resume a run parked on the warm call (status awaiting_call). First writer
 * wins. Writes the outcome and the continue companion, not the place_ai_call
 * transferred/answered/no_answer tokens.
 */
export async function resumeWarmCallRun(
  supabase: AnyClient,
  link: WarmCallSession["flow_run"] | null | undefined,
  outcome: WarmCallOutcome,
  opts?: { continue?: "yes" | "no" }
): Promise<boolean> {
  const runId = typeof link?.run_id === "string" ? link.run_id.trim() : "";
  if (!runId) return false;
  const saveAs = link?.save_as?.trim() || WARM_CALL_DEFAULT_SAVE_AS;
  const marker = link?.marker?.trim() || warmCallMarker("step");
  try {
    const { data, error } = await supabase
      .from("ai_flow_runs")
      .select("id, status, context, revision")
      .eq("id", runId)
      .maybeSingle();
    if (error || !data) {
      if (error) console.error("warm_call: run lookup", error);
      return false;
    }
    const run = data as {
      id: string;
      status: string;
      context: Record<string, unknown> | null;
      revision: number;
    };
    if (run.status !== "awaiting_call") return false;
    const waiting = (run.context?.waiting_call ?? {}) as { step_index?: unknown };
    if (
      typeof link?.step_index === "number" &&
      typeof waiting.step_index === "number" &&
      waiting.step_index !== link.step_index
    ) {
      return false;
    }
    const prevVars =
      run.context?.vars && typeof run.context.vars === "object"
        ? (run.context.vars as Record<string, unknown>)
        : {};
    const prevRouting =
      run.context?.routing && typeof run.context.routing === "object"
        ? (run.context.routing as Record<string, unknown>)
        : null;
    const reopen =
      outcome === "failed"
        ? warmCallFailedReopenRouting(prevRouting, link?.step_index, Date.now())
        : null;
    const nextContext = {
      ...(run.context ?? {}),
      vars: {
        ...prevVars,
        [saveAs]: outcome,
        [warmCallContinueVar(saveAs)]: opts?.continue ?? warmCallContinues(outcome),
        [marker]: "1"
      },
      waiting_call: {
        ...((run.context?.waiting_call as Record<string, unknown>) ?? {}),
        result: outcome
      },
      ...(reopen ? { routing: reopen } : {})
    };
    const { data: updated, error: updErr } = await supabase
      .from("ai_flow_runs")
      .update({
        status: "queued",
        respond_by_at: null,
        claimed_at: null,
        context: nextContext,
        updated_at: new Date().toISOString()
      })
      .eq("id", run.id)
      .eq("revision", run.revision)
      .eq("status", "awaiting_call")
      .select("id");
    if (updErr) {
      console.error("warm_call: run resume", updErr);
      return false;
    }
    return ((updated ?? []) as unknown[]).length > 0;
  } catch (e) {
    console.error("warm_call: resume threw", e);
    return false;
  }
}
