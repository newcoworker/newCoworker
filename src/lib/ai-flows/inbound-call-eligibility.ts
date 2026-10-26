/**
 * Who an inbound call may follow up with, once the transcript is saved.
 *
 * The capture tool only enrolls a contact it just created and tagged
 * "Voice Capture". A caller the AI never captured, or whose contact row the
 * call record already created, never reached that trigger. Call-end
 * enrollment is the other door. These rules decide which door, if either,
 * is allowed to text them.
 *
 * Pure on purpose: the database reads live in inbound-call-completed.ts.
 */

import { isPlaceholderLeadName } from "../../../supabase/functions/_shared/ai_flows/engine";

/** A caller turn shorter than this is not a conversation worth texting about. */
const MIN_ENROLL_DURATION_SECONDS = 10;

/**
 * A call at least this long with no caller words is a hung line, not a lead.
 * The owner hears about it. The caller does not get a text.
 */
const SILENT_ALERT_DURATION_SECONDS = 30;

/** Same phone, same flow, not again until this many days have passed. */
const DEFAULT_REENROLL_AFTER_DAYS = 60;

/** Tag the capture tool already stamps, so CRM views keep one origin label. */
export const VOICE_CAPTURE_TAG = "Voice Capture";

/**
 * Exactly-once per call. The phone is the identity (`inbound-call:+1...`);
 * the transcript id lets a later call enroll after the window without
 * colliding with the unique (flow, dedupe_key) index.
 */
export function inboundCallDedupeKey(e164: string, transcriptId: string): string {
  return `inbound-call:${e164}:${transcriptId}`;
}

const FILLER_TOKENS = new Set([
  "uh",
  "um",
  "uhh",
  "umm",
  "hmm",
  "hm",
  "mm",
  "mmm",
  "ah",
  "ahh",
  "er",
  "err",
  "oh",
  "huh",
  "mhm"
]);

/**
 * True when a caller turn contains a real word, not punctuation, a bracketed
 * silence marker, or a filler ("uh", "hmm").
 *
 * A single letter ("I", "a") is not enough: transcription noise produces
 * those constantly. Two letters ("hi", "no", "ok") is the floor.
 */
function callerTurnHasRealWords(text: string): boolean {
  const withoutMarkers = text.replace(/\[[^\]]*\]/g, " ");
  const tokens = withoutMarkers.toLowerCase().match(/\p{L}{2,}/gu) ?? [];
  return tokens.some((token) => !FILLER_TOKENS.has(token));
}

export function silentInboundCallSummary(e164: string, durationSeconds: number): string {
  const rounded = Math.round(durationSeconds);
  const seconds = Number.isFinite(rounded) ? Math.max(0, rounded) : 0;
  return `A call from ${e164} lasted ${seconds} seconds and the caller never spoke. No follow-up text was sent.`;
}

export function callDurationSeconds(startedAt: string, endedAt: string | null): number | null {
  const start = Date.parse(startedAt);
  const end = endedAt ? Date.parse(endedAt) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return (end - start) / 1000;
}

export type InboundCallExclusions = {
  staff: boolean;
  businessNumber: boolean;
  otherTenantOwner: boolean;
  outreachProspect: boolean;
  optedOut: boolean;
  doNotContact: boolean;
  neverAutoFollowUp: boolean;
  /** A read failed. Do not text: an unknown opt-out is not a green light. */
  checkFailed: boolean;
};

const NO_EXCLUSIONS: InboundCallExclusions = {
  staff: false,
  businessNumber: false,
  otherTenantOwner: false,
  outreachProspect: false,
  optedOut: false,
  doNotContact: false,
  neverAutoFollowUp: false,
  checkFailed: false
};

export type InboundCallFacts = {
  direction: string | null;
  status: string;
  callKind: string | null;
  durationSeconds: number | null;
  callerTurns: string[];
  callerE164: string | null;
};

export type InboundCallDecision =
  | { action: "enroll" }
  | { action: "alert_owner" }
  | { action: "skip"; reason: string };

const EXCLUSION_ORDER: Array<[keyof InboundCallExclusions, string]> = [
  ["checkFailed", "exclusion_check_failed"],
  ["staff", "staff"],
  ["businessNumber", "business_number"],
  ["otherTenantOwner", "other_tenant_owner"],
  ["outreachProspect", "outreach_prospect"],
  ["optedOut", "opted_out"],
  ["doNotContact", "do_not_contact"],
  ["neverAutoFollowUp", "never_auto_follow_up"]
];

/**
 * Enroll, alert the owner, or skip.
 *
 * Words win over the silent-call alert: a 40 second call where the caller
 * said "hello" is a follow-up, not a hung line. Exclusions apply to both
 * outcomes, so a silent call from the owner does not page the owner.
 */
export function assessInboundCallFollowup(
  facts: InboundCallFacts,
  exclusions: InboundCallExclusions = NO_EXCLUSIONS
): InboundCallDecision {
  const kind = facts.callKind ?? "ai";
  if (facts.status !== "completed" || facts.direction !== "inbound" || kind !== "ai") {
    return { action: "skip", reason: "not_inbound_completed" };
  }
  const phone = (facts.callerE164 ?? "").trim();
  if (!phone.startsWith("+")) return { action: "skip", reason: "no_caller_phone" };

  for (const [flag, reason] of EXCLUSION_ORDER) {
    if (exclusions[flag]) return { action: "skip", reason };
  }

  const spoke = facts.callerTurns.some(callerTurnHasRealWords);
  const duration = facts.durationSeconds;
  if (duration === null) return { action: "skip", reason: "unknown_duration" };
  if (spoke && duration >= MIN_ENROLL_DURATION_SECONDS) return { action: "enroll" };
  if (!spoke && duration >= SILENT_ALERT_DURATION_SECONDS) return { action: "alert_owner" };
  return { action: "skip", reason: "not_eligible" };
}

/**
 * Days before the same phone may enroll in this flow again.
 * `allowReentry: false` is forever (null). A missing window is 60 days.
 * A non-positive or non-numeric window falls back to the default rather
 * than enrolling on every call.
 */
export function reenrollWindowMs(
  reenrollAfterDays: unknown,
  allowReentry: unknown
): number | null {
  if (allowReentry === false) return null;
  const days =
    typeof reenrollAfterDays === "number" &&
    Number.isInteger(reenrollAfterDays) &&
    reenrollAfterDays >= 1
      ? reenrollAfterDays
      : DEFAULT_REENROLL_AFTER_DAYS;
  return days * 24 * 60 * 60 * 1000;
}

export function priorRunBlocksReenroll(
  priorCreatedAtMs: number,
  nowMs: number,
  windowMs: number | null
): boolean {
  if (!Number.isFinite(priorCreatedAtMs)) return false;
  if (windowMs === null) return true;
  return nowMs - priorCreatedAtMs < windowMs;
}

/**
 * The contact_created + "Voice Capture" door. A recent run of a flow that
 * watches that tag is the same follow-up, so the call-end door stays shut.
 */
export function flowWatchesVoiceCapture(definition: unknown): boolean {
  if (!definition || typeof definition !== "object") return false;
  const def = definition as {
    trigger?: { channel?: unknown; conditions?: unknown };
    triggers?: unknown;
  };
  const list = [def.trigger, ...(Array.isArray(def.triggers) ? def.triggers : [])];
  return list.some((trig) => {
    if (!trig || typeof trig !== "object") return false;
    const t = trig as { channel?: unknown; conditions?: unknown };
    if (t.channel !== "contact_created" || !Array.isArray(t.conditions)) return false;
    return t.conditions.some((cond) => {
      if (!cond || typeof cond !== "object") return false;
      const c = cond as { type?: unknown; value?: unknown };
      return (
        c.type === "contains" &&
        typeof c.value === "string" &&
        c.value.trim().toLowerCase() === VOICE_CAPTURE_TAG.toLowerCase()
      );
    });
  });
}

/**
 * Event text extract_text and trigger conditions read. A missing or
 * placeholder name is omitted entirely, so the greeting collapses to
 * "Hi, thanks" instead of "Hi there".
 */
function inboundCallEventText(input: {
  e164: string;
  name?: string | null;
  email?: string | null;
  tags?: string[];
  durationSeconds: number;
}): string {
  const name = input.name?.trim() ?? "";
  const realName = name && !isPlaceholderLeadName(name) ? name : "";
  const tags = input.tags ?? [];
  const lines = [
    "event: inbound_call_completed",
    realName ? `name: ${realName}` : "",
    `phone: ${input.e164}`,
    input.email?.trim() ? `email: ${input.email.trim()}` : "",
    tags.length > 0 ? `tags: ${tags.join(", ")}` : "",
    `duration_seconds: ${Math.round(input.durationSeconds)}`
  ];
  return lines.filter((line) => line.length > 0).join("\n");
}

export function inboundCallTriggerScope(input: {
  e164: string;
  name?: string | null;
  email?: string | null;
  tags?: string[];
  durationSeconds: number;
}): Record<string, unknown> {
  const text = inboundCallEventText(input);
  const nameLine = text.split("\n").find((line) => line.startsWith("name: "));
  const name = nameLine ? nameLine.slice("name: ".length) : "";
  return {
    channel: "inbound_call_completed",
    windowText: text,
    url: "",
    from: input.e164,
    contact_name: name,
    contact_email: input.email?.trim() ?? ""
  };
}
