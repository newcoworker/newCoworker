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
  leadNoticeVar,
  mergeExtractedValue,
  realSellerPhone,
  TEAM_PHONE_SLOT
} from "./referral_identity.ts";
import { HOMELIGHT_CLAIM_CONFIRMED, HOMELIGHT_PORTAL_CONFIRMED_VAR } from "./homelight_claim.ts";
import {
  timeWindowDecision,
  type FlowTimeWindowConfig
} from "./quiet_hours.ts";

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
/** Stamped when the late-delivery hook has sent the owner and team texts once. */
export const HOMELIGHT_LATE_DETAILS_SENT_VAR = "__hl_late_details_sent";
/** What an offer or reminder prints for a contact field HomeLight has not sent yet. */
export const HOMELIGHT_CONTACT_PENDING_TEXT = "pending from HomeLight";
/**
 * The Contact Details click's alternates on attempts 1 and later. The
 * portal shows Contact Details, then Copy Contact Info with Email, Phone,
 * and the Contact card; when the panel button is gone, either of these
 * opens the same contact. Lockstep with the render service's clickContactCard
 * ("Contact card" label) and clickAttemptTargets (tries alternates in order).
 */
export const HOMELIGHT_CONTACT_DETAILS_ALTERNATES = [
  "Copy Contact Info",
  "Contact card"
] as const;
/** The referral email comes from a homelight.com sender. */
export const HOMELIGHT_CONTACT_EMAIL_FROM = "homelight.com";

/**
 * Whether a sender filter names the homelight.com host. A filter that only
 * contains those letters inside a different host (nothomelight.com,
 * homelight.com.evil.example) does not count. Parsed as a host so the check
 * is the domain, not a substring of a URL.
 */
function senderFilterIsHomeLight(fromContains: string | null | undefined): boolean {
  const raw = String(fromContains ?? "").trim();
  if (!raw) return false;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
  let host = "";
  try {
    host = new URL(withScheme).hostname.toLowerCase();
  } catch {
    return false;
  }
  const labels = host.split(".");
  if (labels.length < 2) return false;
  return labels.slice(-2).join(".") === HOMELIGHT_CONTACT_EMAIL_FROM;
}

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
 * The referrals list row click for a lead's first name. Lockstep with the
 * flow definition's referralRowSelector (amy-homelight-portal-note-definition):
 * the row is found by the client name it shows.
 */
export function referralRowTarget(firstName: string | null | undefined): string {
  const name = String(firstName ?? "").trim();
  if (!name) return "";
  const escaped = name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `[data-test="referralsList-row"]:has([data-test="referralsList-rowClientName"]:has-text("${escaped}"))`;
}

/**
 * The Contact Details browse: referrals row, then the Contact Details control.
 * Also true for a bare action list: a row click plus a Contact Details click.
 */
export function isHomeLightContactBrowseActions(
  actions: Array<{ kind?: string; target?: string }> | null | undefined
): boolean {
  const list = actions ?? [];
  const row = list.some(
    (action) => action?.kind === "click_selector" && isReferralsRowTarget(action?.target)
  );
  const details = list.some(
    (action) =>
      action?.kind === "click_text" &&
      typeof action?.target === "string" &&
      action.target.trim().toLowerCase() === "contact details"
  );
  return row && details;
}

/**
 * A street-like line, ported from the render service's looksLikeStreet
 * (actions.mjs). A house number plus a street name is a street; a price, a
 * ZIP and state, or a city alone is not. A 5-digit house number must stay,
 * so only a trailing ZIP is stripped.
 */
export function looksLikeStreetLine(line: string | null | undefined): boolean {
  const trimmed = String(line ?? "").trim();
  if (!trimmed || trimmed.includes("@") || trimmed.startsWith("$")) return false;
  if (/^\d{5}(?:-\d{4})?\s+[A-Za-z]{2}$/.test(trimmed)) return false;
  const withoutZip = trimmed.replace(/,?\s*\b(?:[A-Z]{2}\s+)?\d{5}(?:-\d{4})?\s*$/i, "").trim();
  if (!/\d/.test(withoutZip)) return false;
  return /\d{1,6}\s+[A-Za-z]/.test(withoutZip);
}

/**
 * A city or state/ZIP line ends the target row: the row layout is client
 * name, then street, then city and ZIP, so once the city line shows up no
 * street follows in this row. A line with a comma followed by a two-letter
 * state, a two-letter state followed by a 5-digit ZIP, or a bare ZIP line.
 * A ZIP-and-state line ("85205 AZ") is not one: the real street after it
 * still wins. Guessing client names is not how this stops: any name shape
 * (a capital inside a word, an apostrophe, all caps, one word, lowercase
 * particles) reads as a name, so the city line is the boundary instead.
 */
function looksLikeCityStateZipLine(line: string): boolean {
  const trimmed = line.trim();
  if (/^\d{5}(?:-\d{4})?$/.test(trimmed)) return true;
  if (/,\s*[A-Za-z]{2}\b/.test(trimmed)) return true;
  if (/\b[A-Za-z]{2}\s+\d{5}(?:-\d{4})?\b/.test(trimmed)) return true;
  return false;
}

/**
 * The full street from the lead's row on the Referrals list page text. The
 * row shows the client name, then the street, then city and ZIP; the
 * Contact Details panel may not show the street at all, so the row is the
 * fallback. Returns "" when the row or the street is not there.
 */
export function homeLightListRowStreet(
  pageText: string | null | undefined,
  firstName: string | null | undefined
): string {
  const name = String(firstName ?? "").trim();
  if (!name) return "";
  const lines = String(pageText ?? "").split(/\n/);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const nameRe = new RegExp(`\\b${escaped}\\b`, "i");
  for (let i = 0; i < lines.length; i++) {
    if (!nameRe.test(lines[i])) continue;
    for (let j = i + 1; j < lines.length && j <= i + 4; j++) {
      const candidate = lines[j].trim();
      if (!candidate) continue;
      if (looksLikeStreetLine(candidate)) return candidate;
      if (nameRe.test(candidate)) break;
      // The scan stays inside the target row: the first city or state/ZIP
      // line ends it, so a row without a street never takes the next
      // client's street. Status or action lines ("Selling",
      // "Contact referral") are not city lines, so the scan walks past
      // them and still finds a street after one.
      if (looksLikeCityStateZipLine(candidate)) break;
    }
    return "";
  }
  return "";
}
/** Lowercase and single-spaced, so a stored street matches inside a fuller row. */
function comparableAddress(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * True when `fuller` is the stored address plus more: the same address, or
 * the stored address followed by a separator (a comma or a space) and more
 * of the address. A different street that merely starts with the same
 * digits ("1123 Main St" vs "123 Main St") does not count.
 */
function isClearlyFullerAddress(fuller: string, shorter: string): boolean {
  const f = comparableAddress(fuller);
  const s = comparableAddress(shorter);
  return f === s || f.startsWith(`${s},`) || f.startsWith(`${s} `);
}

/**
 * What the list-row street writes to lead_address. The row is a fallback
 * for a panel or email value the run already has, so it only wins when it
 * improves the stored address: the stored value is empty or a coarse
 * city/ZIP, or the row is clearly fuller (it contains the stored address
 * plus more). A fuller stored address is never replaced by a shorter row
 * street, so a panel value like "123 Main St, Mesa, AZ 85201" survives a
 * row line like "123 Main St" and the owner and team texts keep city,
 * state, and ZIP.
 */
export function applyHomeLightListRowStreet(
  existing: unknown,
  rowStreet: string
): string {
  const prev = typeof existing === "string" ? existing : "";
  const next = rowStreet;
  if (
    !isEmptyExtracted(prev) &&
    !isEmptyExtracted(next) &&
    !isCoarsePostalAddress(prev) &&
    !isCoarsePostalAddress(next)
  ) {
    // Both are real non-coarse addresses: the row only wins when it is
    // clearly fuller. Otherwise keep the stored address.
    if (isClearlyFullerAddress(next, prev)) return next;
    return prev;
  }
  return mergeExtractedValue("lead_address", existing, rowStreet, false);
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

/**
 * The tenant mailbox connection the flow's email steps read from. Only the
 * connection id is reused: the retry no longer reuses the tenant's
 * notification email step (its fields and lookback describe the alert,
 * which usually has no phone). The first email_extract step's connection
 * is the flow's mailbox; every HomeLight email step reads the same one.
 */
export function findHomeLightMailboxConnectionId(
  definition: { steps?: unknown } | null | undefined
): string | null {
  let found: string | null = null;
  walkSteps(definition?.steps, (step) => {
    if (found) return;
    if (step.type !== "email_extract") return;
    if (typeof step.connectionId === "string" && step.connectionId.trim()) {
      found = step.connectionId;
    }
  });
  return found;
}

export type HomeLightContactEmailField = { name: string; description: string };

/**
 * Engine-owned field descriptions for the HomeLight CONTACT email
 * ("Contact information for <first name>", Client Details block). Written
 * for that email, not the notification email: the notification email
 * usually has no phone, no email, and no street, so a description that
 * says so would make the extractor answer none from the right email too.
 */
export const HOMELIGHT_CONTACT_EMAIL_FIELDS: readonly HomeLightContactEmailField[] = [
  {
    name: "lead_phone",
    description:
      "The client's phone number from the HomeLight 'Contact information for ...' email's Client Details section. Read the Client Details block of the contact email, not the notification email. Answer none when the email has no phone."
  },
  {
    name: "lead_email",
    description:
      "The client's email address from the HomeLight 'Contact information for ...' email's Client Details section. Read the Client Details block of the contact email, not the notification email. Answer none when the email has no email."
  },
  {
    name: "lead_address",
    description:
      "The client's full street address from the HomeLight 'Contact information for ...' email's Client Details section, including the street number and street, plus city, state, and ZIP when shown. Read the Client Details block of the contact email, not the notification email. Answer none when the email has no street."
  }
];

/** The subject HomeLight sends the contact on. */
export function homeLightContactEmailSubject(firstName: string | null | undefined): string {
  const name = String(firstName ?? "").trim();
  return name ? `Contact information for ${name}` : "Contact information for";
}

/** Escape a first name for a RegExp: O'Brien, Mary-Kate, and the like. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True when the subject names this first name as a whole word anywhere in
 * it. Joseph must not match Josephine, and Jo must not match Joseph, or
 * another lead's phone, email, and address would fill this lead's
 * contact_details. A hyphen counts as a word character for the boundary,
 * so a hyphenated first name does not match its own prefix, and an
 * apostrophe inside the name is matched literally. This is the general
 * subjectFirstName guard for email_extract; it carries no HomeLight
 * prefix requirement.
 */
export function subjectNamesFirstName(
  subject: string | null | undefined,
  firstName: string | null | undefined
): boolean {
  const text = String(subject ?? "").trim();
  const name = String(firstName ?? "").trim();
  if (!text || !name) return false;
  // Letters from any alphabet count, so José does not match Joséfina.
  // Lockstep with emailSubjectNamesFirstName in src/lib/ai-flows/email-fetch.ts.
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_-])${escapeRegExp(name)}(?![\\p{L}\\p{N}_-])`,
    "iu"
  );
  return pattern.test(text);
}

/** True when the subject is the contact email for this lead. */
export function isHomeLightContactEmailSubject(
  subject: string | null | undefined,
  firstName: string | null | undefined
): boolean {
  const text = String(subject ?? "").trim();
  if (!/^contact information for\s+/i.test(text)) return false;
  return subjectNamesFirstName(text, firstName);
}

/** Run var holding the lead's whole name, once HomeLight's contact email spells it out. */
export const HOMELIGHT_LEAD_FULL_NAME_VAR = "lead_full_name";

/**
 * The lead's whole name from a HomeLight contact email subject
 * ("Contact information for <First Last>" from HomeLight). The portal and the
 * alert only ever show "First L.", and Amy wants first and last name on every
 * unclaimed alert. Returns "" unless the subject is this lead's contact email
 * and the name after the prefix starts with the lead's first name and carries
 * at least one more word, so a first-name-only subject never overwrites a
 * fuller name already on the run.
 */
export function homeLightContactEmailFullName(
  subject: string | null | undefined,
  firstName: string | null | undefined
): string {
  const text = String(subject ?? "").trim();
  const first = String(firstName ?? "").trim();
  if (!first || !isHomeLightContactEmailSubject(text, first)) return "";
  const afterPrefix = text.replace(/^contact information for\s+/i, "");
  const name = afterPrefix
    .replace(/\s+[\u2014\u2013-]+\s+homelight\b.*$/iu, "")
    .replace(/\s+/g, " ")
    .trim();
  const words = name.split(" ");
  const firstWords = first.replace(/\s+/g, " ").split(" ");
  if (words.length <= firstWords.length || words.length > 5) return "";
  if (!words.every((w) => /^[\p{L}][\p{L}'.\u2019-]*$/u.test(w))) return "";
  // The name must start with the lead's first name, which can itself be
  // several words (Mary Jane), so compare word by word.
  const startsWithFirst = firstWords.every(
    (w, i) => words[i].toLowerCase() === w.toLowerCase()
  );
  if (!startsWithFirst) return "";
  return name;
}

/** True when the run is a HomeLight referral (the portal link or a contact retry marks it). */
export function isHomeLightReferralRun(vars: Record<string, unknown> | null | undefined): boolean {
  const bag = vars ?? {};
  const url = typeof bag.leadUrl === "string" ? bag.leadUrl : "";
  if (/(^|[/.])(hmlt\.co|homelight\.com)(\/|$)/i.test(url)) return true;
  if (bag[HOMELIGHT_CONTACT_MISSING_VAR] === "yes") return true;
  return !isEmptyExtracted(bag[HOMELIGHT_CONTACT_RETRY_STARTED_VAR]);
}

function usableName(value: unknown): string {
  return typeof value === "string" && !isEmptyExtracted(value) ? value.trim() : "";
}

/** True when `longer` is `shorter` plus at least one more word ("Jane" then "Jane D."). */
function extendsName(shorter: string, longer: string): boolean {
  const a = shorter.toLowerCase();
  const b = longer.toLowerCase();
  return b.startsWith(`${a} `);
}

/**
 * Run var: set when lead_full_name came from the contact email subject, so the
 * seed below never downgrades the real whole name to the "First L." label.
 */
export const HOMELIGHT_LEAD_FULL_NAME_FROM_EMAIL_VAR = "__lead_full_name_from_email";

/**
 * Make sure a HomeLight run always has `lead_full_name`, so an alert template
 * can print it without a blank when the contact email has not arrived yet.
 * Falls back to HomeLight's own "First L." label, then the first name. Runs
 * before every step, and the portal often fills `lead_name` only after the
 * first name is known, so a stored fallback is upgraded when a fuller label
 * ("First L." over "First") shows up later. A name taken from the contact
 * email subject is never replaced here.
 */
export function seedHomeLightLeadFullName(vars: Record<string, unknown> | null | undefined): void {
  if (!vars || !isHomeLightReferralRun(vars)) return;
  if (vars[HOMELIGHT_LEAD_FULL_NAME_FROM_EMAIL_VAR] === "yes") return;
  const current = usableName(vars[HOMELIGHT_LEAD_FULL_NAME_VAR]);
  let best = current;
  for (const key of ["lead_name", "lead_first_name"] as const) {
    const candidate = usableName(vars[key]);
    if (!candidate) continue;
    if (!best) {
      best = candidate;
      continue;
    }
    if (extendsName(best, candidate)) best = candidate;
  }
  if (best && best !== current) vars[HOMELIGHT_LEAD_FULL_NAME_VAR] = best;
}

/** The label a HomeLight reminder or alert uses for the lead: the whole name when known, else "". */
export function homeLightLeadFullName(vars: Record<string, unknown> | null | undefined): string {
  const value = vars?.[HOMELIGHT_LEAD_FULL_NAME_VAR];
  return typeof value === "string" && !isEmptyExtracted(value) ? value.trim() : "";
}

/**
 * Whether an unclaimed-lead alert should first try the referral email once
 * more. True for a HomeLight run that still lacks phone, email, or a street.
 * HomeLight's contact email usually lands about five minutes after the lead,
 * and a run parked on its offer cannot read it any other way: the reveal
 * ladder sits after the route step.
 */
export function shouldRefreshHomeLightContact(vars: Record<string, unknown> | null | undefined): boolean {
  if (!isHomeLightReferralRun(vars)) return false;
  if (contactDetailsComplete(vars).complete) return false;
  // A sentinel such as "none" is not a name: it would query the mailbox for
  // "Contact information for none".
  return usableName(vars?.lead_first_name).length > 0;
}

export type HomeLightContactMessage = {
  subject: string;
  receivedAt?: string;
};

function contactMessageMs(message: HomeLightContactMessage): number {
  const ms = message.receivedAt ? Date.parse(message.receivedAt) : Number.NaN;
  return Number.isFinite(ms) ? ms : -Infinity;
}

/**
 * The contact email first, then everything else newest first. A
 * notification email can arrive after the contact email (a duplicate
 * alert), so recency alone would pick the wrong message; the subject is
 * what says "this one has the contact".
 */
export function orderHomeLightContactMessages<T extends HomeLightContactMessage>(
  messages: readonly T[],
  firstName: string | null | undefined
): T[] {
  const contact: T[] = [];
  const rest: T[] = [];
  for (const message of messages) {
    if (isHomeLightContactEmailSubject(message.subject, firstName)) contact.push(message);
    else rest.push(message);
  }
  const newestFirst = (a: T, b: T) => contactMessageMs(b) - contactMessageMs(a);
  return [...contact.sort(newestFirst), ...rest.sort(newestFirst)];
}

/**
 * Lookback for the engine email read, anchored at the retry window's
 * start instead of now: a contact email that arrived before the first
 * attempt (4:36 PM, first retry 4:37 PM) must still be in range on a
 * later attempt (5:09 PM). Ten minutes minimum covers the alert and the
 * contact email on the first attempt; the cap keeps a long window from
 * reaching an older lead with the same first name.
 */
export function homeLightContactEmailLookbackMinutes(
  nowMs: number,
  startedAtMs: number | null
): number {
  const start = startedAtMs ?? nowMs;
  const minutes = Math.ceil((nowMs - start) / 60_000) + 10;
  return Math.min(120, Math.max(10, minutes));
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

/**
 * True only when the HomeLight PORTAL confirmed the claim for this run.
 * `claim_state` alone is not enough: an inbound HomeLight robot call also
 * sets it, and that call can end in the seller's voicemail with the referral
 * still unclaimed (Amy Laidlaw Real Estate, Dec 8 2026).
 */
export function homeLightClaimConfirmed(vars: Record<string, unknown> | null | undefined): boolean {
  return (
    vars?.claim_state === HOMELIGHT_CLAIM_CONFIRMED &&
    String(vars?.[HOMELIGHT_PORTAL_CONFIRMED_VAR] ?? "").trim().toLowerCase() === "yes"
  );
}

/** HomeLight's call reached us (claim_state says so) but the portal has not confirmed it. */
export function homeLightClaimCallOnly(vars: Record<string, unknown> | null | undefined): boolean {
  return vars?.claim_state === HOMELIGHT_CLAIM_CONFIRMED && !homeLightClaimConfirmed(vars);
}

export const HOMELIGHT_CALL_ONLY_CLAIM_TEXT =
  "HomeLight's call reached us, but the portal has not confirmed the claim yet";

/** The reminder line: confirmed only when the portal says so, honest when only the call arrived. */
export function homeLightReminderClaimLine(vars: Record<string, unknown> | null | undefined): string {
  if (homeLightClaimConfirmed(vars)) return "HomeLight claim confirmed.";
  if (homeLightClaimCallOnly(vars)) return `${HOMELIGHT_CALL_ONLY_CLAIM_TEXT}.`;
  return "";
}

/**
 * While the HomeLight contact details are still missing (or the retry is
 * still running), an offer or reminder must say the details are pending
 * from HomeLight, never "none". Only the labeled Phone, Email, and Address
 * values are rewritten; a bare "To: none" and any other text stay untouched.
 */
export function reconcileHomeLightPendingContact(
  text: string | null | undefined,
  vars: Record<string, unknown> | null | undefined
): string {
  if (typeof text !== "string" || text.length === 0) return text ?? "";
  // Flow-authored text shows `Claim: {{vars.claim_state}}`, which reads "claim
  // message sent" once HomeLight's robot call arrived. When the portal has not
  // confirmed, say that instead. Only a labeled Claim / Claim status line
  // holding exactly the routing value is rewritten.
  const claimed = homeLightClaimCallOnly(vars)
    ? text.replace(
        /\b(claim(?: status)?): claim message sent\.?(?=[\s,;\n]|$)/gi,
        (_match, label: string) => `${label}: ${HOMELIGHT_CALL_ONLY_CLAIM_TEXT}`
      )
    : text;
  const missing = vars?.[HOMELIGHT_CONTACT_MISSING_VAR] === "yes";
  const retrying = !isEmptyExtracted(vars?.[HOMELIGHT_CONTACT_RETRY_STARTED_VAR]);
  if (!missing && !retrying) return claimed;
  return claimed.replace(
    /\b(phone|email|address): none(?=[\s,.;\n]|$)/gi,
    (_match, label: string) => `${label}: ${HOMELIGHT_CONTACT_PENDING_TEXT}`
  );
}

/** The one-line late-delivery text, sent once when the details arrive late. */
export function lateHomeLightDetailsText(vars: Record<string, unknown> | null | undefined): string {
  const bag = vars ?? {};
  const first = String(bag.lead_first_name ?? "").trim();
  const facts = contactDetailsComplete(bag);
  const portal = typeof bag.leadUrl === "string" ? bag.leadUrl.trim() : "";
  const base =
    `HomeLight contact details for ${first} are in: ` +
    `Phone ${facts.phone}, Email ${facts.email}, Address ${facts.address}`;
  return portal ? `${base}, Portal ${portal}` : base;
}

/**
 * True when a run that already told the team the details were missing now
 * has a complete contact and has not yet sent the late-delivery texts, and
 * no teammate already got the details through a claim notice. The sent
 * stamp is what makes the late delivery fire exactly once per run.
 */
export function homeLightLateDetailsReady(vars: Record<string, unknown> | null | undefined): boolean {
  const bag = vars ?? {};
  if (bag[HOMELIGHT_CONTACT_MISSING_VAR] !== "yes") return false;
  if (!contactDetailsComplete(bag).complete) return false;
  if (!isEmptyExtracted(bag[HOMELIGHT_LATE_DETAILS_SENT_VAR])) return false;
  if (!isEmptyExtracted(bag[leadNoticeVar(TEAM_PHONE_SLOT)])) return false;
  return true;
}

export type HomeLightLateDetailsSendDecision =
  | { kind: "not_ready" }
  | { kind: "send" }
  | { kind: "park"; resumeAtMs: number };

/**
 * Whether the late-delivery hook sends now, parks until the window opens,
 * or does nothing. Ready means the run already told the team the details
 * were missing and now has a complete contact it has not sent yet. When
 * the flow window is closed, the hook parks the run until the next open
 * slot instead of dropping the send: the sent stamp stays unset, so the
 * send happens once the run resumes inside the window. No window means
 * no restriction, send now. A corrupt window fails open, so it never
 * strands a run. An unresolvable zone fails open too, same as a missing
 * window: parking on the fail-closed retry would wake every hour and park
 * again, which is the stranding this hook exists to prevent.
 */
export function decideHomeLightLateDetailsSend(
  nowMs: number,
  vars: Record<string, unknown> | null | undefined,
  timeWindow: FlowTimeWindowConfig | null | undefined
): HomeLightLateDetailsSendDecision {
  if (!homeLightLateDetailsReady(vars)) return { kind: "not_ready" };
  if (!timeWindow) return { kind: "send" };
  const decision = timeWindowDecision(nowMs, timeWindow);
  if (decision.allowed) return { kind: "send" };
  if (decision.unresolvedZone) return { kind: "send" };
  return { kind: "park", resumeAtMs: decision.resumeAtMs };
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

/**
 * Whether a HomeLight contact-details browse miss should page
 * `ai_flow_browse_heal_handoff`.
 *
 * The website attempt is stored first. The referral email and the retry
 * window run after it. A miss that will be retried, or that the email
 * fills in, is not a person page. The failure that ends the step is a
 * spend-cap refusal: another pass would spend again. An exhausted window
 * has its own error and does not also page a portal handoff. The run
 * keeps going, and nobody is asked to click the missing control.
 */
export function homeLightContactBrowseHandoffLogsAsError(args: {
  websiteKind: string;
  websiteError?: string;
}): boolean {
  if (args.websiteKind !== "fail") return false;
  return contactBrowseFailureIsTerminal(args.websiteError ?? "");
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
 * Later attempts open the referral URL directly, and still click the
 * referrals list row before Contact Details. Joseph King, run 6a736349:
 * the referralId URL lands on the Referrals list with no detail panel
 * open, so dropping the row click (as attempts 1 and later used to do)
 * left "Contact Details" nowhere on the page and every attempt failed
 * with ai_flow_browse_action_missing_control. The Contact Details click
 * also carries "Copy Contact Info" and the Contact card as alternates,
 * so a panel whose button is gone still opens the same contact. The
 * navbar click stays dropped: the referral URL already is the list.
 */
export function contactBrowseRequest<T extends { kind: string; target: string; alternateTargets?: string[] }>(args: {
  url: string;
  actions: T[];
  attempt: number;
  referralId: string;
  firstName?: string;
}): { url: string; actions: (T & { alternateTargets?: string[] })[]; referralId: string } {
  const detail = referralDetailUrl(args.referralId);
  if (args.attempt <= 0 || !detail) {
    return { url: args.url, actions: args.actions, referralId: args.referralId };
  }
  const isDetails = (action: T): boolean =>
    action.kind === "click_text" &&
    typeof action.target === "string" &&
    action.target.trim().toLowerCase() === "contact details";
  const isRow = (action: T): boolean =>
    action.kind === "click_selector" && isReferralsRowTarget(action.target);
  const withAlternates = (action: T): T => ({
    ...action,
    alternateTargets: [...HOMELIGHT_CONTACT_DETAILS_ALTERNATES]
  });
  const kept: T[] = [];
  for (const action of args.actions) {
    if (action.kind === "click_selector" && action.target.includes("navbar")) continue;
    kept.push(isDetails(action) ? withAlternates(action) : action);
  }
  if (!kept.some(isRow)) {
    const rowTarget = referralRowTarget(args.firstName);
    if (rowTarget) {
      const row = { kind: "click_selector", target: rowTarget, value: "" } as unknown as T;
      const at = kept.findIndex(isDetails);
      if (at >= 0) kept.splice(at, 0, row);
      else kept.push(row);
    }
  }
  if (!kept.some(isDetails)) {
    kept.push({
      kind: "click_text",
      target: "Contact Details",
      value: "",
      alternateTargets: [...HOMELIGHT_CONTACT_DETAILS_ALTERNATES]
    } as unknown as T);
  }
  const rowAt = kept.findIndex(isRow);
  const detailsAt = kept.findIndex(isDetails);
  if (rowAt > detailsAt && rowAt >= 0 && detailsAt >= 0) {
    const [row] = kept.splice(rowAt, 1);
    kept.splice(detailsAt, 0, row);
  }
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

/**
 * Contact fields a HomeLight email can fill with the wrong person's
 * phone, email, or street. A release/status sentinel is not one of these.
 */
const EMAIL_CONTACT_FIELDS = new Set([
  "lead_phone",
  "lead_email",
  "lead_address",
  "phone",
  "email",
  "address",
  "invitee_phone",
  "invitee_email",
  "customer_phone",
  "contact_phone",
  "seller_phone",
  "buyer_phone",
  "seller_email",
  "buyer_email",
  "customer_email",
  "contact_email"
]);

/** A phone, email, or street field, including lead_phone and client_email. */
export function isEmailContactField(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  if (EMAIL_CONTACT_FIELDS.has(normalized)) return true; // pragma: allowlist secret
  return /_(phone|email|address)$/.test(normalized);
}

/**
 * Referral-alert fields. A HomeLight email_extract that reads any of these
 * is parsing the New Referral notification (price, timeframe, summary, city,
 * lead type), not only the contact-details email. Those steps must keep
 * matching that notification. A contact-release sentinel such as
 * email_release1 is not an alert field.
 */
export function isReferralAlertField(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  if (
    normalized === "city" ||
    normalized === "lead_city" ||
    normalized === "lead_type" ||
    normalized === "lead_first_name" ||
    normalized === "price" ||
    normalized === "price_digits"
  ) {
    return true; // pragma: allowlist secret
  }
  return (
    normalized.includes("price") ||
    normalized.includes("timeframe") ||
    normalized.includes("summary")
  );
}

/**
 * A HomeLight mailbox read whose job is the contact email: the sender filter
 * is homelight.com, at least one field is a phone, email, or street, and
 * none of the fields are New Referral alert fields.
 */
export function isHomeLightContactDetailRead(
  fromContains: string | null | undefined,
  fieldNames: readonly string[]
): boolean {
  if (!senderFilterIsHomeLight(fromContains)) return false;
  if (fieldNames.some((name) => isReferralAlertField(name))) return false;
  return fieldNames.some((name) => isEmailContactField(name));
}

/** Run var holding which HomeLight email supplied which contact value. */
export const EMAIL_CONTACT_SOURCE_VAR = "__email_contact_source";

type EmailContactFieldSource = {
  subject: string;
  value: string;
  previous: string;
};

type EmailContactSource = Record<string, EmailContactFieldSource>;

export type DroppedEmailContact = {
  cleared: string[];
  subjects: string[];
};

function readEmailContactSource(vars: Record<string, unknown>): EmailContactSource {
  const raw = vars[EMAIL_CONTACT_SOURCE_VAR];
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: EmailContactSource = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const rec = value as Record<string, unknown>;
      if (typeof rec.subject !== "string" || typeof rec.value !== "string") continue;
      out[key] = {
        subject: rec.subject,
        value: rec.value,
        previous: typeof rec.previous === "string" ? rec.previous : ""
      };
    }
    return out;
  } catch {
    return {};
  }
}

function writeEmailContactSource(vars: Record<string, unknown>, source: EmailContactSource): void {
  if (Object.keys(source).length === 0) {
    delete vars[EMAIL_CONTACT_SOURCE_VAR];
    return;
  }
  vars[EMAIL_CONTACT_SOURCE_VAR] = JSON.stringify(source);
}

/** Whether a HomeLight email has been recorded as the source of a contact field. */
export function hasEmailContactSource(vars: Record<string, unknown>): boolean {
  return Object.keys(readEmailContactSource(vars)).length > 0;
}

/**
 * Remember contact values a HomeLight contact-detail read just wrote, with
 * the subject they came from. A later check can refuse them when that
 * subject does not name the lead. Alert parses (the New Referral
 * notification) are not recorded: their subject does not name the lead, and
 * the phone or street in that email is still this lead's. Non-HomeLight
 * reads and unchanged fields are ignored.
 */
export function rememberHomeLightEmailContact(
  vars: Record<string, unknown>,
  args: {
    fromContains: string;
    subject: string;
    written: Record<string, string>;
    previous: Record<string, unknown>;
    /** Set only for a contact-detail read (requireHomeLightSubject). */
    contactDetailRead: boolean;
  }
): void {
  if (!args.contactDetailRead) return;
  if (!senderFilterIsHomeLight(args.fromContains)) return;
  const source = readEmailContactSource(vars);
  let changed = false;
  for (const [name, next] of Object.entries(args.written)) {
    if (!isEmailContactField(name)) continue;
    if (isEmptyExtracted(next)) continue;
    const prevRaw = args.previous[name];
    const prev = typeof prevRaw === "string" ? prevRaw : "";
    if (next === prev) continue;
    source[name] = { subject: args.subject, value: next, previous: prev };
    changed = true; // pragma: allowlist secret
  }
  if (changed) writeEmailContactSource(vars, source);
}

/**
 * Drop contact values whose source email subject does not name this lead.
 * Restores the previous value (often empty, or a portal read the email
 * overwrote). Returns null when nothing was refused. No lead first name
 * means the check cannot tell, so nothing is dropped.
 */
export function dropMismatchedEmailContact(
  vars: Record<string, unknown>
): DroppedEmailContact | null {
  const first = typeof vars.lead_first_name === "string" ? vars.lead_first_name.trim() : "";
  if (!first) return null;
  const source = readEmailContactSource(vars);
  const cleared: string[] = [];
  const subjects: string[] = [];
  let changed = false;
  for (const [name, rec] of Object.entries(source)) {
    const current = vars[name];
    if (typeof current !== "string" || current !== rec.value) {
      delete source[name];
      changed = true; // pragma: allowlist secret
      continue;
    }
    if (subjectNamesFirstName(rec.subject, first)) continue;
    vars[name] = rec.previous;
    delete source[name];
    changed = true; // pragma: allowlist secret
    cleared.push(name);
    if (!subjects.includes(rec.subject)) subjects.push(rec.subject);
  }
  if (changed) writeEmailContactSource(vars, source);
  if (cleared.length === 0) return null;
  return { cleared, subjects };
}

/**
 * Whether a step's text or recipient field names a contact var that a
 * HomeLight email supplied. Used to re-check only sends that would use
 * those details.
 */
export function stepReferencesEmailContact(step: object, vars: Record<string, unknown>): boolean {
  const names = Object.keys(readEmailContactSource(vars));
  if (names.length === 0) return false;
  const blob = JSON.stringify(step);
  return names.some((name) => {
    if (blob.includes(`{{vars.${name}}}`) || blob.includes(`{{${name}}}`)) return true; // pragma: allowlist secret
    return (
      blob.includes(`"phoneVar":"${name}"`) ||
      blob.includes(`"emailVar":"${name}"`) ||
      blob.includes(`"toVar":"${name}"`)
    );
  });
}
