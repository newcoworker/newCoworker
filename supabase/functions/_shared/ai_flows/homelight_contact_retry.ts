/**
 * HomeLight contact details: keep trying the portal and the referral email.
 *
 * Ronald P H. (Queen Creek 85142, referral 15525971, run 9106ac0e, Oct 26
 * 2026). The claim was confirmed and the owner arrival text went out. The
 * step that reopens the referrals row and reads Contact Details then timed
 * out at 10s while HomeLight was 404ing `_buildManifest.js`. The run
 * dead-lettered, so the team never got a phone, email, or street.
 *
 * The renderer reloads and falls back to the referral URL inside one
 * request. This module is the longer loop: website and email, exponential
 * backoff, 30 minutes total. Whichever source first has phone, email, and
 * a street wins, and the flow's normal team alert goes out with those
 * details. Nothing is texted while the retries are still running. If the
 * window ends with the contact still incomplete, the miss is a system
 * error for operators only. No owner or team alert, and no "still trying"
 * text. The run is deferred, not failed, so it stays resumable.
 */

import {
  isCoarsePostalAddress,
  isEmptyExtracted,
  mergeExtractedValue,
  realSellerPhone
} from "./referral_identity.ts";

/** Thirty minutes, wall clock from the first miss. Named so the cutoff is one place. */
export const HOMELIGHT_CONTACT_RETRY_WINDOW_MS = 30 * 60 * 1000;

/** First wait after a miss. Each later wait doubles until the cap. */
export const HOMELIGHT_CONTACT_RETRY_BASE_MS = 30_000;

/** A single wait never sits longer than this. The window is still 30 minutes. */
export const HOMELIGHT_CONTACT_RETRY_MAX_DELAY_MS = 8 * 60 * 1000;

export const HOMELIGHT_CONTACT_RETRY_STARTED_VAR = "__hl_contact_retry_started_at";
export const HOMELIGHT_CONTACT_RETRY_ATTEMPT_VAR = "__hl_contact_retry_attempt";
/** Set when the window ended without phone, email, and a street. Skips the details texts. */
export const HOMELIGHT_CONTACT_MISSING_VAR = "contact_details_missing";

const CONTACT_FIELD_NAMES = ["lead_phone", "lead_email", "lead_address"] as const;

export type ContactFacts = {
  complete: boolean;
  phone: string;
  email: string;
  address: string;
};

export type ContactRetryDecision =
  | { kind: "deliver"; source: "website" | "email" }
  | {
      kind: "retry";
      delayMs: number;
      attempt: number;
      startedAtMs: number;
      resumeAtMs: number;
    }
  | { kind: "exhausted"; startedAtMs: number };

type StepLike = {
  id?: string;
  type?: string;
  auth?: { integrationLabel?: string };
  actions?: Array<{ kind?: string; target?: string }>;
  fields?: Array<{ name?: string }>;
  lookbackMinutes?: number;
  connectionId?: string;
  steps?: StepLike[];
  branches?: Array<{ steps?: StepLike[] }>;
  else?: StepLike[];
};

/** HomeLight's referrals list row. Lockstep with `isReferralsRowTarget` in actions.mjs. */
export function isReferralsRowTarget(target: string | null | undefined): boolean {
  return typeof target === "string" && target.includes("referralsList-row");
}

/**
 * Direct referral URL. The list row is the normal open. This is the fallback
 * when that click never becomes actionable. Lockstep with actions.mjs.
 */
export function referralDetailUrl(referralId: string | null | undefined): string {
  const id = String(referralId ?? "").trim();
  if (!/^\d{4,12}$/.test(id)) return "";
  return `https://agent.homelight.com/referrals/page/1?referralId=${id}`;
}

/** Ronald P H. Amy already contacted him. The resume script must refuse this run. */
export const HOMELIGHT_CONTACT_HANDLED_RUN_PREFIX = "9106ac0e";

export function refusesHandledHomeLightRun(runId: string): boolean {
  return runId.trim().toLowerCase().startsWith(HOMELIGHT_CONTACT_HANDLED_RUN_PREFIX);
}

export function runIdBounds(input: string): { eq?: string; gte?: string; lte?: string } | null {
  const id = input.trim().toLowerCase();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
    return { eq: id };
  }
  if (/^[0-9a-f]{8}$/.test(id)) {
    return {
      gte: `${id}-0000-0000-0000-000000000000`,
      lte: `${id}-ffff-ffff-ffff-ffffffffffff`
    };
  }
  return null;
}

/** The Contact Details browse: referrals row, then the Contact Details control. */
export function isHomeLightContactDetailsStep(step: StepLike | null | undefined): boolean {
  if (!step || step.type !== "browse_action") return false;
  const actions = step.actions ?? [];
  const row = actions.some(
    (action) => action.kind === "click_selector" && isReferralsRowTarget(action.target)
  );
  const details = actions.some(
    (action) =>
      action.kind === "click_text" &&
      typeof action.target === "string" &&
      action.target.trim().toLowerCase() === "contact details"
  );
  return row && details;
}

/** The team and owner texts that follow a Contact Details read. */
export function isHomeLightDetailsNotify(step: { id?: string; type?: string } | null | undefined): boolean {
  if (!step) return false;
  if (step.type !== "notify_owner" && step.type !== "notify_lead_owner") return false;
  const id = step.id ?? "";
  return id.startsWith("details_owner_") || id.startsWith("details_team_");
}

function walkSteps(steps: unknown, visit: (step: StepLike) => void): void {
  if (!Array.isArray(steps)) return;
  for (const raw of steps) {
    if (!raw || typeof raw !== "object") continue;
    const step = raw as StepLike;
    visit(step);
    for (const arm of step.branches ?? []) walkSteps(arm?.steps, visit);
    walkSteps(step.else, visit);
    if (step.type !== "branch") walkSteps(step.steps, visit);
  }
}

export function findHomeLightContactEmailStep(definition: { steps?: unknown } | null | undefined): StepLike | null {
  let best: StepLike | null = null;
  let bestScore = 0;
  let bestLookback = -1;
  walkSteps(definition?.steps, (step) => {
    if (step.type !== "email_extract" || typeof step.connectionId !== "string" || !step.connectionId) {
      return;
    }
    const names = new Set((step.fields ?? []).map((field) => field.name));
    let score = 0;
    for (const name of CONTACT_FIELD_NAMES) if (names.has(name)) score += 1;
    if (score === 0) return;
    const lookback = typeof step.lookbackMinutes === "number" ? step.lookbackMinutes : 0;
    if (score > bestScore || (score === bestScore && lookback > bestLookback)) {
      best = step;
      bestScore = score;
      bestLookback = lookback;
    }
  });
  return best;
}

export function flowHasDetailsNotify(definition: { steps?: unknown } | null | undefined): boolean {
  let found = false;
  walkSteps(definition?.steps, (step) => {
    if (isHomeLightDetailsNotify(step)) found = true;
  });
  return found;
}

function realEmail(value: unknown): string {
  if (typeof value !== "string" || isEmptyExtracted(value)) return "";
  const email = value.trim();
  const at = email.indexOf("@");
  if (at <= 0 || at !== email.lastIndexOf("@") || !email.slice(at + 1).includes(".")) return "";
  return email;
}

function realStreet(value: unknown): string {
  if (typeof value !== "string" || isEmptyExtracted(value)) return "";
  const address = value.trim();
  if (isCoarsePostalAddress(address)) return "";
  return address;
}

/** Phone, email, and a street. A city and ZIP alone is not enough. */
export function contactDetailsComplete(vars: Record<string, unknown> | null | undefined): ContactFacts {
  const phone = realSellerPhone(vars);
  const email = realEmail(vars?.lead_email);
  const address = realStreet(vars?.lead_address);
  return {
    complete: phone.length > 0 && email.length > 0 && address.length > 0,
    phone,
    email,
    address
  };
}

const ABSORB_FIELDS = ["lead_phone", "lead_email", "lead_address"] as const;

/**
 * Copy a phone, email, and street from an email read into the run vars.
 * A real street replaces a city and ZIP. An empty or "none" value does not
 * wipe a value the run already has. The contact-details step calls this on
 * the email step's result so the completeness check can pass in that same step.
 */
export function absorbHomeLightContactFacts(
  vars: Record<string, unknown>,
  found: Record<string, unknown> | null | undefined
): void {
  if (!found) return;
  for (const name of ABSORB_FIELDS) {
    const incoming = found[name];
    if (typeof incoming !== "string") continue;
    vars[name] = mergeExtractedValue(name, vars[name], incoming, false);
  }
}

function loggedFact(value: unknown): string {
  if (typeof value !== "string" || isEmptyExtracted(value)) return "";
  return value.trim();
}

/**
 * The exhausted log printed a phone, an email, and a street, but the
 * completeness check still failed. That means the check is wrong: a city
 * and ZIP is not this case, because that address is coarse on purpose.
 */
export function contactExhaustedDespitePresentFacts(
  vars: Record<string, unknown> | null | undefined
): boolean {
  const bag = vars ?? {};
  const phone = loggedFact(bag.lead_phone);
  const email = loggedFact(bag.lead_email);
  const address = loggedFact(bag.lead_address);
  if (!phone || !email || !address) return false;
  if (!/\d/.test(phone)) return false;
  if (!email.includes("@") || !email.slice(email.indexOf("@") + 1).includes(".")) return false;
  if (isCoarsePostalAddress(address)) return false;
  return !contactDetailsComplete(bag).complete;
}

function logFact(vars: Record<string, unknown>, key: string): string {
  const value = vars[key];
  if (typeof value !== "string" || isEmptyExtracted(value)) return "none";
  return value.trim();
}

/**
 * Operator log when the window ends without phone, email, and a street.
 * This is a system error. It is not an owner or team text, so the last
 * website error (selector and all) stays here.
 */
export function homeLightContactExhaustedLog(args: {
  vars: Record<string, unknown> | null | undefined;
  websiteError?: string;
  attempt: number;
}): string {
  const vars = args.vars ?? {};
  const minutes = HOMELIGHT_CONTACT_RETRY_WINDOW_MS / 60_000;
  const lines = [
    `HomeLight contact details were still missing after ${minutes} minutes.`,
    `Attempts: ${args.attempt}.`,
    `Name: ${logFact(vars, "lead_first_name")}. Phone: ${logFact(vars, "lead_phone")}. Email: ${logFact(vars, "lead_email")}. Address: ${logFact(vars, "lead_address")}.`,
    `Portal: ${logFact(vars, "leadUrl")}.`,
    "No owner or team alert was sent.",
    args.websiteError ? `Last website error: ${args.websiteError}` : ""
  ];
  return lines.filter(Boolean).join(" ");
}

/**
 * The normal team alert goes out only when a source delivered the contact.
 * A retry and an exhausted window send nothing to the owner or the team.
 */
export function contactRetrySendsOwnerAlert(decision: ContactRetryDecision): boolean {
  return decision.kind === "deliver";
}

/** Delay for the attempt we are about to park. Attempt 0 waits the base. */
export function contactRetryDelayMs(attempt: number): number {
  const n = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  const shifted = n >= 16 ? HOMELIGHT_CONTACT_RETRY_MAX_DELAY_MS : HOMELIGHT_CONTACT_RETRY_BASE_MS * 2 ** n;
  return Math.min(HOMELIGHT_CONTACT_RETRY_MAX_DELAY_MS, shifted);
}

export function readContactRetryState(
  vars: Record<string, unknown> | null | undefined,
  _nowMs: number
): { startedAtMs: number | null; attempt: number } {
  const raw = vars?.[HOMELIGHT_CONTACT_RETRY_STARTED_VAR];
  const startedAtMs = typeof raw === "string" ? Date.parse(raw) : NaN;
  const attemptRaw = vars?.[HOMELIGHT_CONTACT_RETRY_ATTEMPT_VAR];
  const attempt =
    typeof attemptRaw === "number"
      ? attemptRaw
      : typeof attemptRaw === "string" && attemptRaw.trim()
        ? Number(attemptRaw)
        : 0;
  return {
    startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null,
    attempt: Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0
  };
}

/**
 * A spend-cap refusal is the one website failure that must not sit in the
 * window: another pass would spend again. Every other miss, including a
 * login failure and a row timeout, falls through to email and the backoff.
 *
 * The thrown text is SpendCapError from geminiJsonForPrompt, wrapped as
 * `browse_action:` or `email_extract:`: "the shared AI budget for this
 * billing period is used up". The warn log "Shared AI spend cap reached"
 * is not that error, so matching "spend cap" never fires.
 */
export function contactBrowseFailureIsTerminal(error: string): boolean {
  return /shared AI budget/i.test(error) && /used up/i.test(error);
}

export function decideHomeLightContactRetry(input: {
  nowMs: number;
  startedAtMs: number | null;
  attempt: number;
  websiteComplete: boolean;
  emailComplete: boolean;
}): ContactRetryDecision {
  if (input.websiteComplete) return { kind: "deliver", source: "website" };
  if (input.emailComplete) return { kind: "deliver", source: "email" };
  const startedAtMs = input.startedAtMs ?? input.nowMs;
  const elapsed = input.nowMs - startedAtMs;
  if (elapsed >= HOMELIGHT_CONTACT_RETRY_WINDOW_MS) {
    return { kind: "exhausted", startedAtMs };
  }
  const remaining = HOMELIGHT_CONTACT_RETRY_WINDOW_MS - elapsed;
  const delayMs = Math.min(contactRetryDelayMs(input.attempt), remaining);
  return {
    kind: "retry",
    delayMs,
    attempt: (Number.isFinite(input.attempt) && input.attempt > 0 ? Math.floor(input.attempt) : 0) + 1,
    startedAtMs,
    resumeAtMs: input.nowMs + delayMs
  };
}

/**
 * Later attempts open the referral URL directly and skip the list row, so an
 * older renderer that ignores `referralId` still navigates there.
 */
export function contactBrowseRequest<T extends { kind: string; target: string }>(args: {
  url: string;
  actions: T[];
  attempt: number;
  referralId: string;
}): { url: string; actions: T[]; referralId: string } {
  const detail = referralDetailUrl(args.referralId);
  if (args.attempt <= 0 || !detail) {
    return { url: args.url, actions: args.actions, referralId: args.referralId };
  }
  const actions = args.actions.filter((action) => {
    if (action.kind === "click_selector" && isReferralsRowTarget(action.target)) return false;
    if (action.kind === "click_selector" && action.target.includes("navbar")) return false;
    return true;
  });
  const kept =
    actions.length > 0
      ? actions
      : ([{ kind: "click_text", target: "Contact Details", value: "" }] as unknown as T[]);
  return { url: detail, actions: kept, referralId: args.referralId };
}

/**
 * A failed run whose current step is the Contact Details row open can be
 * queued again at that same step. Anything else stays put: resuming a claim
 * click would redo the claim.
 */
export function classifyHomeLightContactResume(input: {
  status: string;
  step: StepLike | null;
}): { action: "resume" | "skip" | "refuse"; reason: string } {
  if (input.status === "queued" || input.status === "running") {
    return { action: "skip", reason: `already ${input.status}` };
  }
  if (input.status === "done" || input.status === "canceled") {
    return { action: "skip", reason: `already ${input.status}` };
  }
  if (input.status !== "failed") {
    return { action: "refuse", reason: `status is ${input.status}` };
  }
  if (!input.step || !isHomeLightContactDetailsStep(input.step)) {
    return {
      action: "refuse",
      reason: "current step is not the HomeLight contact details row open"
    };
  }
  return {
    action: "resume",
    reason: `requeue at the contact details step ${input.step.id ?? ""}`.trim()
  };
}
