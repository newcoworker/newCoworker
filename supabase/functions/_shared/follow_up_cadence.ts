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
 */
import { greetingFirstName } from "./greeting_name.ts";
import { smsQuietDecision } from "./ai_flows/quiet_hours.ts";
import { FLOW_TIMEZONE_LAST_RESORT } from "./flow_timezone_fallback.ts";
import { emailIlikePattern } from "./contact_key.ts";
import { edgeIsVpsReadMode, edgeReadMovedRows } from "./residency.ts";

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

export type CadenceChannel = "sms" | "email";

export type CadenceTouch = {
  delayMinutes: number;
  channel: CadenceChannel;
  smsBody: string;
  emailSubject: string;
  emailBody: string;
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
};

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
};

export type CadenceDecision =
  | {
      action: "done";
      reason: "connected" | "human_replied" | "opted_out" | "no_channel" | "complete";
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
    lastEmailMs: null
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
};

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
 * Returns the found row's channel and id so the caller can record it as
 * the trigger when it stamps a new pause from this reply.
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
  if (dial) {
    // The trigger row is excluded by id: it may have been inserted after
    // the pause was stamped, so its created_at alone cannot tell it from
    // a genuinely new reply. Without a recorded trigger the time cutoff
    // above is the only guard.
    let smsQuery = supabase
      .from("sms_inbound_jobs")
      .select("id")
      .eq("business_id", businessId)
      .eq("customer_e164", dial)
      .gt("created_at", sinceIso);
    if (trigger.sms) smsQuery = smsQuery.neq("id", trigger.sms);
    const { data, error } = await smsQuery.limit(1);
    if (error) throw new Error(`follow-up reply lookup: ${error.message}`);
    const row = ((data ?? []) as Array<{ id?: unknown }>)[0];
    if (row && typeof row.id === "string" && row.id) return { channel: "sms", id: row.id };
  }
  if (email) {
    // email_log is purged from central for a vps tenant. A reply weeks into
    // this series only exists on their box. A box failure throws so the run
    // retries instead of texting someone who already answered.
    if (await edgeIsVpsReadMode(supabase, businessId)) {
      const rows = await edgeReadMovedRows<{ id: string }>(supabase, businessId, {
        table: "email_log",
        columns: ["id"],
        filters: [
          { column: "business_id", op: "eq", value: businessId },
          { column: "direction", op: "eq", value: "inbound" },
          { column: "from_email", op: "ilike", value: emailIlikePattern(email) },
          { column: "created_at", op: "gt", value: sinceIso },
          ...(trigger.email
            ? [{ column: "id", op: "neq" as const, value: trigger.email }]
            : [])
        ],
        limit: 1
      });
      const row = rows[0];
      if (row && typeof row.id === "string" && row.id) return { channel: "email", id: row.id };
    } else {
      let emailQuery = supabase
        .from("email_log")
        .select("id")
        .eq("business_id", businessId)
        .eq("direction", "inbound")
        .ilike("from_email", emailIlikePattern(email))
        .gt("created_at", sinceIso);
      if (trigger.email) emailQuery = emailQuery.neq("id", trigger.email);
      const { data, error } = await emailQuery.limit(1);
      if (error) throw new Error(`follow-up email reply lookup: ${error.message}`);
      const row = ((data ?? []) as Array<{ id?: unknown }>)[0];
      if (row && typeof row.id === "string" && row.id) return { channel: "email", id: row.id };
    }
  }
  return null;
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
  return {
    index: readNonNeg(vars, stateKey(stepId, "index")),
    anchorMs: readNonNeg(vars, stateKey(stepId, "anchor")),
    openingEmailSent: open === "1" || open === 1,
    smsCount: readNonNeg(vars, stateKey(stepId, "sms_count")),
    lastSmsMs: smsRaw === undefined || smsRaw === null || smsRaw === "" || lastSms <= 0 ? null : lastSms,
    lastEmailMs:
      emailRaw === undefined || emailRaw === null || emailRaw === "" || lastEmail <= 0
        ? null
        : lastEmail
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
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t);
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

export function decideFollowUp(input: {
  cadence: LeadFollowUpCadence;
  state: CadenceRuntimeState;
  facts: CadenceFacts;
}): CadenceDecision {
  const { cadence, facts } = input;
  const state: CadenceRuntimeState = { ...input.state };
  if (facts.connected) return { action: "done", reason: "connected", state };
  if (facts.optedOut) return { action: "done", reason: "opted_out", state };
  if (!facts.hasPhone && !facts.hasEmail) return { action: "done", reason: "no_channel", state };

  // A live response pause beats the reply check below: the reply that
  // caused this pause must defer the sequence, not end it. The pause end
  // is pushed out of quiet hours, so the resume never lands overnight.
  if (facts.nowMs < facts.pausedUntilMs) {
    return defer("paused", pushOutOfQuiet(cadence, facts.pausedUntilMs), state);
  }
  if (facts.humanReplied) return { action: "done", reason: "human_replied", state };

  if (!state.anchorMs) state.anchorMs = facts.nowMs;
  const quiet = quietResumeAt(cadence, facts.nowMs);
  if (quiet !== null) return defer("quiet", quiet, state);

  if (!facts.hasPhone && cadence.openingEmail && !state.openingEmailSent) {
    const hold = emailHold(state, facts.nowMs);
    if (hold.blocked) return defer("gap", pushOutOfQuiet(cadence, hold.readyAt), state);
    return {
      action: "send_email",
      subject: fillName(cadence.openingEmail.subject, facts.leadName),
      body: fillName(cadence.openingEmail.body, facts.leadName),
      state: { ...state, openingEmailSent: true, lastEmailMs: facts.nowMs }
    };
  }

  if (state.index >= cadence.touches.length) return { action: "done", reason: "complete", state };
  const touch = cadence.touches[state.index];
  const dueAt = state.anchorMs + touch.delayMinutes * 60_000;
  if (facts.nowMs < dueAt) return defer("next_touch", pushOutOfQuiet(cadence, dueAt), state);

  let channel: CadenceChannel = touch.channel === "sms"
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
    else if (facts.hasEmail && email.readyAt < sms.readyAt) {
      return defer("gap", pushOutOfQuiet(cadence, email.readyAt), state);
    } else {
      return defer("gap", pushOutOfQuiet(cadence, sms.readyAt), state);
    }
  } else if (channel === "email" && email.blocked) {
    if (facts.hasPhone && !sms.blocked) channel = "sms";
    else if (facts.hasPhone && sms.readyAt < email.readyAt) {
      return defer("gap", pushOutOfQuiet(cadence, sms.readyAt), state);
    } else {
      return defer("gap", pushOutOfQuiet(cadence, email.readyAt), state);
    }
  }

  const next: CadenceRuntimeState = {
    ...state,
    index: state.index + 1,
    smsCount: channel === "sms" ? state.smsCount + 1 : state.smsCount,
    lastSmsMs: channel === "sms" ? facts.nowMs : state.lastSmsMs,
    lastEmailMs: channel === "email" ? facts.nowMs : state.lastEmailMs
  };
  if (channel === "sms") {
    return { action: "send_sms", body: fillName(touch.smsBody, facts.leadName), state: next };
  }
  return {
    action: "send_email",
    subject: fillName(touch.emailSubject, facts.leadName),
    body: fillName(touch.emailBody, facts.leadName),
    state: next
  };
}

/**
 * Suffix for the provider idempotency key of this send. A retry of the same
 * touch reuses it. The next touch, and the opening email, get their own.
 */
export function cadenceIdempotencySuffix(
  prior: CadenceRuntimeState,
  decision: Extract<CadenceDecision, { action: "send_sms" | "send_email" }>
): string {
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
