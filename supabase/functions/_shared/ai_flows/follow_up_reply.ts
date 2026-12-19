/**
 * "F", a teammate marking a lead as needing AI follow-up, by text.
 *
 * Amy's team works leads from their phones, so the shortest thing they can
 * type has to be the thing that works. `F` (or "needs follow up", or any of the
 * wordings people actually use) tags the lead, and the tag is what starts the
 * follow-up cadence.
 *
 * TWO THINGS MAKE THIS DIFFERENT FROM THE "1"/"2" OFFER REPLIES, and both are
 * why this is its own module rather than another digit in that block:
 *
 *   1. It resolves against RECENT LEADS, not live offers. A claim reply only
 *      makes sense while an offer is parked awaiting an answer, roughly a
 *      15-minute window. "This lead needs following up" is something a teammate
 *      realizes after a call that went nowhere, days later. Matching only live
 *      offers would make the feature useless in its main case.
 *   2. It is not a digit, so it has to be recognized from prose. "F" is the
 *      short form, but people will type "needs follow up", "follow up",
 *      "f/u" and "needs f/u", and a reply that means the same thing should not
 *      depend on which one they reached for.
 *
 * The `<name>, F` form mirrors the existing `1, <name>` picker so there is one
 * convention to learn: the text before the comma names the lead.
 *
 * Pure and dependency-free (bar the shared name normalizer) so vitest can pin
 * it without booting Deno.
 */
import { isEmptyPhoneValue } from "../contact_key.ts";
import { extractPhones, normalizeNanpToE164 } from "./engine.ts";
import { normalizeLeadName } from "./offer_identity.ts";
import { zonedClock } from "./quiet_hours.ts";
import { zonedDate } from "./schedule.ts";

/**
 * Wordings that mean "the AI should follow up with this lead".
 *
 * Anchored to whole words so an ordinary sentence cannot trip them: a lead
 * texting "I'd like to follow up on the offer" is a CUSTOMER message, and this
 * only ever runs against texts from a known roster number, but the narrower
 * the match the less there is to go wrong.
 */
const FOLLOW_UP_PHRASES = [
  "needs follow up",
  "needs followup",
  "needs follow-up",
  "need follow up",
  "needs f/u",
  "need f/u",
  "follow up",
  "followup",
  "follow-up",
  "f/u",
  "fu",
  "start follow up",
  "start followup",
  "start follow-up"
] as const;

/** Strip punctuation people add without thinking ("F.", "F!", "- F"). */
function tidy(raw: string): string {
  return raw.trim().replace(/^[\s\-–—:;,.]+/, "").replace(/[\s!.?]+$/, "").trim();
}

/**
 * Does this text, on its own, mean "needs AI follow-up"?
 *
 * A bare "F" counts; a longer sentence containing an f-word does not, because
 * the whole text has to BE the instruction. "F" is a single letter and the
 * cheapest thing in the world to type by accident, so it is only honored when
 * it is the entire message.
 */
export function meansFollowUp(text: string): boolean {
  const t = tidy(text).toLowerCase();
  if (!t) return false;
  if (t === "f") return true;
  return FOLLOW_UP_PHRASES.includes(t as (typeof FOLLOW_UP_PHRASES)[number]);
}

export type FollowUpReply = {
  /** The lead the teammate named, "" when they named none. */
  name: string;
  /**
   * A phone pulled from the lines under the command, E.164 when it normalized.
   * Absent when the paste had none: callers treat a missing field as "".
   */
  phone?: string;
  /** An email pulled from the lines under the command, lowercased. */
  email?: string;
  /**
   * Local calendar date (YYYY-MM-DD) the cadence should wait for.
   * Absent means start now.
   */
  startOn?: string;
};

/** How far ahead a typed delay may push the cadence. A typo past this is ignored. */
const MAX_FOLLOW_UP_DELAY_DAYS = 60;

/** Local time the delayed cadence becomes claimable. Quiet hours still defer a call. */
const FOLLOW_UP_START_MINUTE = 8 * 60;

/**
 * The command is the first line only. A HomeLight (or any portal) paste puts
 * the phone, email, and a paragraph of notes under it, and the old parser
 * treated everything after the first comma, newlines included, as the lead's
 * name. That name was then quoted back in the "no contact on file" reply
 * (Richard R Arvizu, Oct 15 2026).
 */
function splitFirstLine(text: string): { line: string; rest: string } {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const idx = normalized.indexOf("\n");
  if (idx === -1) return { line: normalized, rest: "" };
  return { line: normalized.slice(0, idx), rest: normalized.slice(idx + 1) };
}

/**
 * A delay sitting at the end of the command: "tomorrow" or "in N days".
 * Returns the command with that tail removed, and how many calendar days to
 * wait (1 for tomorrow). No delay leaves `days` null.
 */
function peelDelay(line: string): { text: string; days: number | null } {
  const m = /(?:^|[\s,]+)(?:tomorrow|in\s+([1-9]\d*)\s+days?)\s*$/i.exec(line);
  if (!m) return { text: line, days: null };
  const days = m[1] ? Number(m[1]) : 1;
  const text = line.slice(0, m.index).replace(/[\s,]+$/, "");
  // A huge N is a typo, not a request to wait two months. Keep the command
  // and start now rather than refusing the whole text.
  if (days > MAX_FOLLOW_UP_DELAY_DAYS) return { text, days: null };
  return { text, days };
}

function addIsoDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${dt.getUTCFullYear()}-${mm}-${dd}`;
}

/** YYYY-MM-DD the cadence should wait for, or "" when the command named no delay. */
function startOnFromDays(days: number | null, nowMs: number, timeZone: string): string {
  if (!days) return "";
  const tz = timeZone.trim() || "UTC";
  const today = zonedDate(nowMs, tz) ?? zonedDate(nowMs, "UTC");
  /* c8 ignore next -- UTC always yields a calendar date */
  if (!today) return "";
  return addIsoDays(today.isoDate, days);
}

function phoneFromDetail(text: string): string {
  return extractPhones(text)[0] ?? "";
}

function emailFromDetail(text: string): string {
  const m = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(text);
  return m ? m[0].toLowerCase() : "";
}

function withDetail(
  name: string,
  detail: { phone: string; email: string; startOn: string }
): FollowUpReply {
  const out: FollowUpReply = { name };
  if (detail.phone) out.phone = detail.phone;
  if (detail.email) out.email = detail.email;
  if (detail.startOn) out.startOn = detail.startOn;
  return out;
}

/**
 * Read a teammate's follow-up instruction.
 *
 * Returns null when the text does not mean follow-up at all, so the caller
 * falls through to every other reply path unchanged.
 *
 * The COMMAND is the first line. Everything under it is detail: a phone or
 * an email there is for matching (and, when nobody matches, for filing the
 * contact), and it is never part of the name we quote back.
 *
 * Accepted shapes:
 *   "F"                          -> most recent lead
 *   "needs follow up"            -> most recent lead
 *   "Daniel, F"                  -> the lead named Daniel
 *   "F, Daniel"                  -> same, because people type it both ways
 *   "start follow up tomorrow"   -> most recent lead, cadence waits a day
 *   "F, Daniel in 3 days"        -> Daniel, cadence waits 3 calendar days
 *
 * The name may sit on EITHER side of the comma. The existing claim picker only
 * accepts `1, <name>` because a leading "1" is unambiguous; here both halves
 * are prose, so whichever half is the instruction leaves the other as the name.
 *
 * `nowMs` and `timeZone` decide which calendar day "tomorrow" is. Callers pass
 * the business zone. Tests pass a fixed clock.
 */
export function parseFollowUpReply(
  text: string,
  opts?: { nowMs?: number; timeZone?: string }
): FollowUpReply | null {
  const { line, rest } = splitFirstLine(text);
  const peeled = peelDelay(line);
  const whole = tidy(peeled.text);
  if (!whole) return null;
  const detail = {
    phone: phoneFromDetail(rest),
    email: emailFromDetail(rest),
    startOn: startOnFromDays(peeled.days, opts?.nowMs ?? Date.now(), opts?.timeZone ?? "UTC")
  };
  if (meansFollowUp(whole)) return withDetail("", detail);

  const comma = whole.indexOf(",");
  if (comma === -1) return null;
  const left = tidy(whole.slice(0, comma));
  const right = tidy(whole.slice(comma + 1));
  if (!left || !right) return null;
  // Exactly one side must be the instruction. Both sides matching ("f, f/u")
  // names no lead and is not worth guessing at.
  if (meansFollowUp(right) && !meansFollowUp(left)) return withDetail(left, detail);
  if (meansFollowUp(left) && !meansFollowUp(right)) return withDetail(right, detail);
  return null;
}

/**
 * UTC instant for 08:00 local on `startOn` in `timeZone`.
 *
 * The worker holds the cadence run with earliest_claim_at until this instant.
 * 08:00 rather than midnight: a run that becomes claimable at 00:01 still
 * waits out the flow's own calling window, but a tenant without one should
 * not dial at midnight. An invalid date or zone answers null (start now).
 */
export function followUpStartInstantIso(startOn: string, timeZone: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startOn)) return null;
  const zone = timeZone.trim() || "UTC";
  const ms = localMorningUtc(startOn, zone) ?? localMorningUtc(startOn, "UTC");
  return ms === null ? null : new Date(ms).toISOString();
}

/**
 * UTC millis of 08:00 on `isoDate` in `timeZone`, or null when the zone is
 * not a zone. Probe noon UTC that calendar day, read the local offset, and
 * place 08:00 on the same local date.
 */
function localMorningUtc(isoDate: string, timeZone: string): number | null {
  const probe = Date.parse(`${isoDate}T12:00:00Z`);
  if (!Number.isFinite(probe)) return null;
  const clock = zonedClock(probe, timeZone);
  const date = zonedDate(probe, timeZone);
  if (!clock || !date) return null;
  // Noon UTC is never the previous local date: no IANA zone is more than 12
  // hours behind UTC. A later local date (east of UTC) shifts the offset
  // back one day so 08:00 still falls on the requested calendar date.
  const dayDelta = date.isoDate > isoDate ? 1 : 0;
  const offsetMin = dayDelta * 24 * 60 + clock.minutesOfDay - 12 * 60;
  return Date.parse(`${isoDate}T00:00:00Z`) + (FOLLOW_UP_START_MINUTE - offsetMin) * 60_000;
}

function formatFollowUpStartDate(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  if (!y || !m || !d) return isoDate;
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC"
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

/** A lead this teammate could plausibly have meant. */
export type FollowUpCandidate = {
  contactId: string;
  name: string;
  phone: string;
  /** Lowercased address, when the contact row has one. */
  email?: string;
};

/** Phone or email pulled off the paste, tried before the name. */
export type FollowUpMatchHints = {
  phone?: string;
  email?: string;
};

function samePhone(a: string, b: string): boolean {
  const left = a.trim();
  const right = b.trim();
  if (!left || !right) return false;
  const na = normalizeNanpToE164(left);
  const nb = normalizeNanpToE164(right);
  if (na && nb) return na === nb;
  return left === right;
}

function sameEmail(a: string, b: string): boolean {
  const left = a.trim().toLowerCase();
  const right = b.trim().toLowerCase();
  return left.length > 0 && left === right;
}

function candidateEmail(c: FollowUpCandidate): string {
  const direct = (c.email ?? "").trim().toLowerCase();
  if (direct) return direct;
  const key = c.phone.trim().toLowerCase();
  return key.startsWith("email:") ? key.slice("email:".length) : "";
}

function nameTokens(value: string): string[] {
  // An intra-word apostrophe folds into the word: "O'Brien" is the
  // single surname token "obrien", never "o" + "brien". Split, the
  // 1-letter particle reads as an initial and matches different
  // people ("Sean Oscar Brien", bare "O", "D'Angelo" treated as an
  // abbreviation of "David Angelo"). The particle-stripped surname
  // ("brien") stays findable through surnameWithoutParticle below.
  const n = normalizeLeadName(value.replace(/(\p{L})['’](?=\p{L})/gu, "$1"));
  return n ? n.split(" ") : [];
}

/**
 * The surname without its apostrophe particle: "brien" for
 * "Sean O'Brien", "angelo" for "D'Angelo". Null when the last word
 * carries no single-letter apostrophe particle, or what follows it
 * is not one plain word ("O'B", "O'Brien-Smith").
 */
function surnameWithoutParticle(value: string): string | null {
  const last = value.trim().split(/\s+/).pop()!;
  const m = /^\p{L}['’](.+)$/u.exec(last);
  if (!m) return null;
  const stripped = normalizeLeadName(m[1]!);
  return stripped.length > 1 && !stripped.includes(" ") ? stripped : null;
}

function isInitial(token: string): boolean {
  return token.length === 1;
}

/**
 * Same person, allowing a referral-style abbreviation.
 *
 * "Richard Arvizu" matches "Richard R A.": the first name agrees, a leftover
 * single letter is a middle initial the other side omitted, and a one-letter
 * token matches a word that starts with it. Exact and single-word matches
 * stay as they were (a teammate still types just "Villanueva").
 */
function leadNamesMatch(typed: string, stored: string): boolean {
  const needle = nameTokens(typed);
  const full = nameTokens(stored);
  if (needle.length === 0 || full.length === 0) return false;
  if (needle.join(" ") === full.join(" ")) return true;
  // Punctuation glued to a name part splits or joins tokens without
  // changing the person: "J.Smith" vs "JSmith", "Mary-Jane" vs
  // "MaryJane", "Sean OBrien" vs "Sean O'Brien". Same letters with the
  // token breaks removed is the same full name, unless either side
  // ends in a surname initial: "John S." glued is "Johns" and
  // "Eric A." glued is "Erica", both different people.
  const joined = needle.join("");
  const surnameIsWord =
    !isInitial(needle[needle.length - 1]!) && !isInitial(full[full.length - 1]!);
  if (surnameIsWord && joined === full.join("")) return true;
  if (needle.length === 1 && full.some((part) => part === needle[0])) return true;
  // A glued surname typed on its own matches the stored surname tokens
  // joined: "OBrien" or "O'Brien" for "Sean O'Brien", "JaneWatson" for
  // "Mary Jane Watson". Single token only: a multi-word "Jane Watson"
  // is an exact name, not the surname tail of "Mary Jane Watson".
  // The surname-initial guard above applies here too, so "Johns"
  // never matches the surname of "Mary John S.".
  if (needle.length === 1 && surnameIsWord && joined === full.slice(1).join("")) {
    return true;
  }
  // A teammate may drop or add the apostrophe particle on the
  // surname: "Brien" or "Sean Brien" for "Sean O'Brien", and the
  // reverse. The particle is never a token of its own, so bare "O"
  // matches nobody and "Sean Oscar Brien" stays a different person.
  const storedSurname = surnameWithoutParticle(stored);
  if (
    storedSurname &&
    needle[needle.length - 1] === storedSurname &&
    (needle.length === 1 ||
      needle.slice(0, -1).join(" ") === full.slice(0, -1).join(" "))
  ) {
    return true;
  }
  const typedSurname = surnameWithoutParticle(typed);
  if (
    typedSurname &&
    full[full.length - 1] === typedSurname &&
    (needle.length === 1 ||
      needle.slice(0, -1).join(" ") === full.slice(0, -1).join(" "))
  ) {
    return true;
  }
  return initialsAlign(needle, full);
}

/**
 * Walk both token lists. Equal words advance. A one-letter token matches the
 * start of the other side's word. A middle initial the other side does not
 * have is skipped. Leftover trailing initials are skipped. A mismatch of two
 * real words fails.
 */
function initialsAlign(a: string[], b: string[]): boolean {
  // Two full words that merely share a first name are different people.
  if (!a.some(isInitial) && !b.some(isInitial)) return false;
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a[i]!;
    const y = b[j]!;
    if (x === y) {
      i += 1;
      j += 1;
      continue;
    }
    if (isInitial(x) && y.startsWith(x)) {
      i += 1;
      j += 1;
      continue;
    }
    if (isInitial(y) && x.startsWith(y)) {
      i += 1;
      j += 1;
      continue;
    }
    if (isInitial(x) && i > 0 && i < a.length - 1) {
      i += 1;
      continue;
    }
    if (isInitial(y) && j > 0 && j < b.length - 1) {
      j += 1;
      continue;
    }
    return false;
  }
  while (i < a.length && isInitial(a[i]!)) i += 1;
  while (j < b.length && isInitial(b[j]!)) j += 1;
  return i === a.length && j === b.length;
}

/**
 * The display name to store when a later source knows the person more fully.
 *
 * Referral networks file "First L." or "Richard R A." and release "First Last"
 * or "Richard R Arvizu" once the claim clears. Replacing only an abbreviated
 * form keeps an owner-edited full name, and never shortens a name we already
 * have. Returns null when the stored name should be left alone.
 */
export function referralDisplayNameUpgrade(
  current: string | null | undefined,
  incoming: string | null | undefined
): string | null {
  const cur = (current ?? "").trim();
  const next = (incoming ?? "").trim();
  if (!cur || !next) return null;
  const curTokens = nameTokens(cur);
  const nextTokens = nameTokens(next);
  if (curTokens.length === 0 || nextTokens.length === 0) return null;
  if (curTokens.join(" ") === nextTokens.join(" ")) return null;
  if (!curTokens.some((t) => t.length === 1)) return null;
  if (!initialsAlign(curTokens, nextTokens)) return null;
  if (nextTokens.join("").length <= curTokens.join("").length) return null;
  return next;
}

export type FollowUpTargetMatch =
  | { kind: "none" }
  | { kind: "one"; candidate: FollowUpCandidate }
  | { kind: "ambiguous"; candidates: FollowUpCandidate[] };

/**
 * Pick which recent lead a follow-up reply meant.
 *
 * With no name, the newest lead wins: that is what "F" replying to the thing
 * you were just looking at means. With a name, it matches the same way the
 * claim picker does (accents folded, first name or surname), and an ambiguous
 * name asks rather than guessing, because tagging the wrong lead starts a
 * three-day calling cadence at somebody who never asked for one.
 */
export function matchFollowUpTarget(
  candidates: readonly FollowUpCandidate[],
  name: string,
  hints?: FollowUpMatchHints
): FollowUpTargetMatch {
  if (candidates.length === 0) return { kind: "none" };
  const phone = (hints?.phone ?? "").trim();
  const email = (hints?.email ?? "").trim();
  // Phone, then email. A paste that names the number is about THAT person,
  // even when two leads share a first name. A supplied phone that matches
  // nobody does not fall through to "the newest lead".
  if (phone) {
    const hits = candidates.filter((c) => samePhone(c.phone, phone));
    if (hits.length === 1) return { kind: "one", candidate: hits[0]! };
    if (hits.length > 1) return { kind: "ambiguous", candidates: hits };
  }
  if (email) {
    const hits = candidates.filter((c) => sameEmail(candidateEmail(c), email));
    if (hits.length === 1) return { kind: "one", candidate: hits[0]! };
    if (hits.length > 1) return { kind: "ambiguous", candidates: hits };
  }
  const needle = normalizeLeadName(name);
  if (!needle) {
    if (phone || email) return { kind: "none" };
    return { kind: "one", candidate: candidates[0]! };
  }

  const hits = candidates.filter((c) => leadNamesMatch(name, c.name));
  if (hits.length === 0) return { kind: "none" };
  if (hits.length === 1) return { kind: "one", candidate: hits[0]! };
  return { kind: "ambiguous", candidates: hits };
}

/** Confirmation text: which lead the teammate just put into follow-up. */
export function followUpAckText(name: string, startOn = ""): string {
  const who = name.trim() || "that lead";
  const base =
    `Got it, ${who} is marked for follow-up. The AI will call every 3 days, ` +
    "leave a voicemail and text if there's no answer, and stop the moment they reply.";
  const when = startOn.trim();
  if (!when) return base;
  return `${base} The cadence starts ${formatFollowUpStartDate(when)}.`;
}

/** Ask which lead when a name fit more than one. */
export function followUpAmbiguityText(names: readonly string[]): string {
  return `Which one needs follow-up? Reply with the full name and F, e.g. "${names[0]}, F". Matching: ${names.join("; ")}`;
}

/**
 * Nothing to tag: say so rather than leaving the teammate wondering.
 *
 * The wording matters more than it looks. The first version read "No recent
 * lead here matches X", which a teammate reads as WE HAVE NEVER HEARD OF X,
 * and Amy hit exactly that on a HomeLight referral we knew all about and had
 * texted her about four minutes earlier (Rhonda J., Aug 28 2026). The lead was
 * real; it simply had no contact row yet. So this text now says what was
 * actually searched (contacts on file) and what to do about it, and the
 * "we know them, their details just have not landed" case has its own text
 * below rather than sharing this one.
 */
export function followUpNoLeadText(name: string): string {
  return name.trim()
    ? `I don't have a contact on file for "${name.trim()}" yet, so there's nothing to ` +
        "mark for follow-up. If they came from a referral site, their details may " +
        "not have been released to us yet. Try again once you see them on the dashboard."
    : "I don't have a recent contact on file to mark for follow-up.";
}

/**
 * We KNOW this lead, we just do not have their contact details yet.
 *
 * The referral networks withhold a lead's phone and email until the claim is
 * confirmed on their side, so there is a window, minutes to hours, where the
 * lead exists to us only as a live flow run. Answering "no lead matches" in
 * that window is technically true and completely useless, so the request is
 * parked on the run instead and applied the moment the details land.
 */
export function followUpPendingText(
  name: string,
  opts: { claimState: FollowUpClaimState; startOn?: string }
): string {
  const noted =
    "I've noted the request: the moment their details land they go straight into " +
    "follow-up, and I'll text you to confirm.";
  // Only a lead somebody has actually taken may be answered with "nothing else
  // for you to do". On HomeLight the CLAIM is what releases the contact
  // details, so telling a teammate to sit tight on an unclaimed lead is
  // telling them to do the one thing that guarantees the details never arrive
  // and this parked request never fires (Bugbot, PR #1702).
  const when = (opts.startOn ?? "").trim();
  const wait = when ? ` The cadence starts ${formatFollowUpStartDate(when)}.` : "";
  if (opts.claimState === "claimed") {
    return `${name} is claimed but the referral site hasn't released their contact ` +
      `details to us yet, so there's no one to call yet. ${noted}${wait} Nothing else for ` +
      "you to do.";
  }
  if (opts.claimState === "unclaimed") {
    return `${name} hasn't been claimed by anyone yet, and the referral site only ` +
      `releases their contact details once someone claims. ${noted}${wait} To make that ` +
      'happen, claim the lead: reply "1" to the offer, or claim it in the portal.';
  }
  // Not every flow tracks a claim at all, so a third answer that asserts
  // NEITHER. It still carries the nudge, conditionally, because the cost of
  // omitting it (a lead that silently never releases) is far higher than the
  // cost of an "if" a teammate can ignore.
  return `${name}'s contact details haven't been released to us yet, so there's no ` +
    `one to call yet. ${noted}${wait} If this one is still unclaimed, claiming it is what ` +
    "releases their details.";
}

/**
 * The parked request just fired: the details landed and the lead is enrolled.
 *
 * Sent to the teammate who asked, not the owner. They asked minutes or hours
 * ago and have no other way to learn that the thing they asked for happened.
 */
export function followUpAppliedText(name: string, startOn = ""): string {
  const when = startOn.trim();
  const wait = when ? ` The cadence starts ${formatFollowUpStartDate(when)}.` : "";
  return `${name}'s contact details just came through, so they're now marked for ` +
    "follow-up as you asked. The AI will call every 3 days, leave a voicemail and " +
    `text if there's no answer, and stop the moment they reply.${wait}`;
}

/** A contact row as the follow-up lookup reads it. */
export type FollowUpContactRow = {
  id: string;
  display_name?: string | null;
  customer_e164?: string | null;
  email?: string | null;
  tags?: string[] | null;
  type?: string | null;
};

/**
 * Which recent contacts a follow-up reply may target.
 *
 * Shape only: drops rows with no number and the sender's own row, and carries
 * `type` through so the caller can hand it to staffNumberCheck. Deciding who
 * is staff is deliberately NOT done here, because that rule lives in one place
 * and three guards depend on it agreeing.
 *
 * Order is preserved, so the caller's newest-first query stays newest-first and
 * a bare "F" means the most recent lead.
 */
export function followUpCandidatesFrom(
  rows: readonly FollowUpContactRow[],
  opts: { senderE164: string }
): Array<FollowUpCandidate & { tags: string[]; type: string }> {
  const out: Array<FollowUpCandidate & { tags: string[]; type: string }> = [];
  for (const r of rows) {
    const phone = (r.customer_e164 ?? "").trim();
    // No number means nothing to call, and the sender can never enrol
    // themselves. Everything else about who counts as staff is decided by
    // staffNumberCheck, which reads the roster and the business's own derived
    // numbers; duplicating any of that here is how the two would drift apart.
    if (!phone || phone === opts.senderE164) continue;
    const email = (r.email ?? "").trim().toLowerCase();
    out.push({
      contactId: r.id,
      name: (r.display_name ?? "").trim(),
      phone,
      type: (r.type ?? "").trim().toLowerCase(),
      tags: Array.isArray(r.tags) ? r.tags : [],
      ...(email ? { email } : {})
    });
  }
  return out;
}

/**
 * The parked request could not be applied, and MAY still be.
 *
 * Every failure on the apply path used to log and return silently, which is
 * indefensible here specifically: the ack that parked the request told a
 * teammate about a claimed lead that there was "nothing else for you to do",
 * so they will not send "F" again. A promise made in writing has to be
 * withdrawn in writing when it cannot be kept (Bugbot, PR #1702).
 *
 * Says "try again" because this class of failure is transient (a read blip, a
 * write that lost a race) and the request stays parked, so a later attempt can
 * still honor it.
 */
export function followUpNotAppliedText(name: string, reason: string): string {
  return `I couldn't finish marking ${name} for follow-up (${reason}), so the AI is ` +
    "NOT calling them yet. Their details are on file now, so replying \"F, " +
    `${name}\" will set it up.`;
}

/**
 * The parked request will never be applied: the filed contact turned out to be
 * one of our own numbers.
 *
 * Permanent, unlike the text above, so it does not invite a retry that would
 * fail the same way. This is the guard that stops a follow-up cadence dialing
 * the owner or a teammate.
 */
export function followUpStaffBlockedText(name: string): string {
  return `I did not mark ${name} for follow-up: the contact that came through is ` +
    "one of our own numbers, and the AI never runs a calling cadence at our own " +
    "team. Worth a look at the lead's details on the dashboard.";
}

/**
 * ---------------------------------------------------------------------------
 * Leads that exist only as a live run
 * ---------------------------------------------------------------------------
 *
 * A referral network withholds the lead's phone and email until the claim is
 * confirmed on ITS side, so between "we told you about Rhonda" and "we have a
 * contact row for Rhonda" there is a gap. Amy's gap on Aug 28 2026 was 38
 * minutes, and both of her "F, Rhonda" texts landed inside it. The contacts
 * table genuinely had no Rhonda, so the reply was true and useless.
 *
 * During that gap the lead DOES exist to us: it is `vars.lead_name` on a live
 * ai_flow_run. So a follow-up request that matches no contact is matched
 * against those runs instead and PARKED on the winning run, as a var. The
 * worker's upsert_customer step, the step that finally files the contact,
 * reads the marker and applies the tag then.
 *
 * Parking on the run rather than in a table of its own is deliberate: the
 * request is only meaningful while that run is alive, a run's context is
 * already the durable place its facts live, and it needs no sweep to expire.
 */

/** Var names the parked request rides in. Read by the worker, written by SMS. */
export const FOLLOW_UP_PENDING_BY_VAR = "__follow_up_requested_by";
export const FOLLOW_UP_PENDING_NAME_VAR = "__follow_up_requested_name";
/** Set once the parked request has been applied, so it can never fire twice. */
export const FOLLOW_UP_PENDING_DONE_VAR = "__follow_up_requested_applied";
/** YYYY-MM-DD the cadence should wait for, when the teammate named a delay. */
export const FOLLOW_UP_PENDING_START_ON_VAR = "__follow_up_start_on";
/** UTC instant the enqueued cadence run is held until. */
export const FOLLOW_UP_PENDING_START_AT_VAR = "__follow_up_start_at";

/** Finished runs are still a follow-up target for this long, by saved phone or email. */
export const FOLLOW_UP_FINISHED_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Inclusive lower bound for "finished in the last 24h". */
export function finishedFollowUpSinceIso(nowMs: number): string {
  return new Date(nowMs - FOLLOW_UP_FINISHED_WINDOW_MS).toISOString();
}

/** A live run as the pending-follow-up lookup reads it. */
export type FollowUpRunRow = {
  id: string;
  revision: number;
  /** ai_flow_runs.status, so the ack can tell claimed from still-on-offer. */
  status?: string | null;
  context?: {
    vars?: Record<string, unknown> | null;
    routing?: {
      claimed_by?: string | null;
      /** An owner-alert park, where "1" is an ack and never a claim. */
      owner_direct?: boolean;
      /** One-person roster: an informational notice, no offer race ever ran. */
      solo_owner?: boolean;
    } | null;
  } | null;
};

/** A live run a follow-up request could be about. */
export type FollowUpRunCandidate = {
  runId: string;
  revision: number;
  /** The lead's name as the run knows it, never "". */
  leadName: string;
  /** A request is already parked on this run. */
  alreadyPending: boolean;
  /**
   * Whether somebody has taken this lead, with "we cannot tell" kept as its
   * own answer rather than folded into either side.
   *
   * Drives the ack, and the difference is not cosmetic: on HomeLight the
   * claim is what RELEASES the contact details, so an unclaimed lead must be
   * answered with "claim it", never with "nothing else for you to do".
   * Guessing "claimed" from a run merely sitting in `queued` would recreate
   * that bug in a narrower window, because an unclaimed offer passes through
   * `queued` between reminder rounds.
   */
  claimState: FollowUpClaimState;
  /** Real lead phone, or "" when the run has not saved one. */
  phone: string;
  /** Real lead email, or "". */
  email: string;
  /** ai_flow_runs.status, "" when the caller did not pass one. */
  status: string;
};

export type FollowUpClaimState = "claimed" | "unclaimed" | "unknown";

/**
 * Read claim state from a run.
 *
 *   claimed   - `routing.claimed_by` (stamped by the claim reply itself) or a
 *               real `claimed_agent` (what the flow's own steps branch on).
 *   unclaimed - an offer is parked RIGHT NOW awaiting a claim, and replying
 *               "1" would claim THIS lead.
 *   unknown   - anything else. Most runs land here, and that is correct.
 *
 * The bar for "unclaimed" is deliberately high, because that is the only
 * answer that tells a teammate to reply "1", and a bare "1" claims the most
 * recent live offer: get it wrong and they are handed a different lead. Two
 * weaker signals were tried and both were wrong on the majority of real runs:
 *
 *   `claimed_agent === "none"` is a DEFAULT, not a fact. The worker seeds it
 *   into every run of every flow at context setup, so 363 of 400 recent
 *   production runs carried it with no routing at all, across 18 flows with
 *   no claim concept ("Needs Follow Up (AI cadence)", "Pre-call reminder").
 *
 *   The mere PRESENCE of `routing` does not mean a live offer either: the
 *   object survives the offer being over and is also written where no offer
 *   ever ran (solo_owner, owner-direct alerts, auto/owner assignment). Of 44
 *   recent runs holding routing with no claimer, only 2 were live offers; the
 *   other 42 were finished, never-offered, or owner-alert parks.
 *
 * So the test is the park itself: status `awaiting_agent` means an offer is
 * out and waiting. The two exclusions are the parks that are NOT teammate
 * offers, where the type's own docs say a "1" is an acknowledgement rather
 * than a claim (Bugbot, PR #1702).
 */
function runClaimState(
  row: FollowUpRunRow,
  vars: Record<string, unknown>
): FollowUpClaimState {
  const routing = row.context?.routing;
  if (routing?.claimed_by) return "claimed";
  const agent = typeof vars.claimed_agent === "string" ? vars.claimed_agent.trim() : "";
  if (agent && agent.toLowerCase() !== "none") return "claimed";
  if (
    (row.status ?? "") === "awaiting_agent" &&
    !routing?.owner_direct &&
    !routing?.solo_owner
  ) {
    return "unclaimed";
  }
  return "unknown";
}

/**
 * Which runs name a lead a follow-up request could be about.
 *
 * A real `lead_phone` does not mean a contact row exists. HomeLight can know
 * the number for hours before the flow's upsert step files it (Patrick Dobbs,
 * Oct 31 2026). The caller checks the contacts table and files the row when
 * it is missing. This list only drops a run that never named a lead.
 *
 * "none" is the flows' spelling of "not known yet" (an extraction that found
 * nothing writes the literal string), so it is read as absent, not as a name.
 * Order is preserved so the caller's newest-first query stays newest-first.
 * Finished runs from the last day belong in that query too: name matching
 * is not limited to a pasted phone or email.
 */
export function followUpRunCandidatesFrom(
  rows: readonly FollowUpRunRow[]
): FollowUpRunCandidate[] {
  const out: FollowUpRunCandidate[] = [];
  for (const r of rows) {
    const vars = r.context?.vars ?? {};
    const leadName = flowVarText(vars.lead_name) || flowVarText(vars.lead_first_name);
    if (!leadName) continue;
    out.push({
      runId: r.id,
      revision: r.revision,
      leadName,
      alreadyPending: flowVarText(vars[FOLLOW_UP_PENDING_BY_VAR]) !== "",
      claimState: runClaimState(r, vars),
      phone: flowVarText(vars.lead_phone),
      email: flowVarText(vars.lead_email).toLowerCase(),
      status: (r.status ?? "").trim()
    });
  }
  return out;
}

const LIVE_FOLLOW_UP_STATUSES = [
  "queued",
  "awaiting_agent",
  "awaiting_approval",
  "awaiting_reply"
] as const;

export type FollowUpRunPlan = "tag_contact" | "file_and_tag" | "park" | "none";

/**
 * What to do with one matched run after the recent-contacts page missed.
 *
 * A contact row is tagged. A run that saved a phone or email and has no
 * contact is filed, then tagged. A live run that still has neither is parked
 * until the flow files it. A finished run with neither cannot be filed.
 */
export function planFollowUpForRun(args: {
  status: string;
  phone: string;
  email: string;
  contactExists: boolean;
}): FollowUpRunPlan {
  if (args.contactExists) return "tag_contact";
  if (args.phone.trim() || args.email.trim()) return "file_and_tag";
  if (LIVE_FOLLOW_UP_STATUSES.includes(args.status as (typeof LIVE_FOLLOW_UP_STATUSES)[number])) {
    return "park";
  }
  return "none";
}

/**
 * A flow var as text, with the flows' own "absent" spellings folded to "".
 *
 * Extraction steps write the literal string "none" (and occasionally
 * "unknown", "n/a", "na", or "null") when they find nothing, so a raw
 * truthiness check would read `lead_phone: "none"` as "we have their
 * number" and skip a lead we can genuinely help. Same trap the
 * phone-named-field rule exists for. The spellings are the shared
 * EMPTY_PHONE_VALUES set, so this can never drift from the extractor
 * again.
 */
function flowVarText(value: unknown): string {
  if (typeof value !== "string") return "";
  const t = value.trim();
  return isEmptyPhoneValue(t) ? "" : t;
}

export type FollowUpRunMatch =
  | { kind: "none" }
  | { kind: "one"; run: FollowUpRunCandidate }
  | { kind: "ambiguous"; runs: FollowUpRunCandidate[] };

/**
 * Pick which live run a follow-up request meant.
 *
 * Same name rule as the contact matcher (accents folded, whole first name or
 * surname), for the same reason: a teammate should not have to learn which of
 * two lookups their text is about to hit. With no name the newest live run
 * wins, which is only reachable when no contact matched either, so it means
 * "the lead you just told me about".
 */
export function matchFollowUpRun(
  candidates: readonly FollowUpRunCandidate[],
  name: string
): FollowUpRunMatch {
  if (candidates.length === 0) return { kind: "none" };
  const needle = normalizeLeadName(name);
  if (!needle) return { kind: "one", run: candidates[0]! };
  const hits = candidates.filter((c) => leadNamesMatch(name, c.leadName));
  if (hits.length === 0) return { kind: "none" };
  if (hits.length === 1) return { kind: "one", run: hits[0]! };
  return { kind: "ambiguous", runs: hits };
}

/** The run context with a follow-up request parked on it. */
export function withPendingFollowUp(
  context: Record<string, unknown> | null | undefined,
  args: { requestedBy: string; leadName: string; startOn?: string; startAt?: string }
): Record<string, unknown> {
  const base = context && typeof context === "object" ? { ...context } : {};
  const vars =
    base.vars && typeof base.vars === "object"
      ? { ...(base.vars as Record<string, unknown>) }
      : {};
  vars[FOLLOW_UP_PENDING_BY_VAR] = args.requestedBy;
  vars[FOLLOW_UP_PENDING_NAME_VAR] = args.leadName;
  const startOn = (args.startOn ?? "").trim();
  const startAt = (args.startAt ?? "").trim();
  if (startOn) vars[FOLLOW_UP_PENDING_START_ON_VAR] = startOn;
  if (startAt) vars[FOLLOW_UP_PENDING_START_AT_VAR] = startAt;
  base.vars = vars;
  return base;
}

/**
 * A request parked on this run that has not been applied yet, if any.
 *
 * Read by the worker at the moment it files the contact. The done-marker is
 * checked here rather than at the call site so a re-claimed or retried
 * upsert_customer step can never enroll the same lead twice, which would mean
 * two cadences calling one person.
 */
export function pendingFollowUpFrom(
  vars: Record<string, unknown> | null | undefined
): { requestedBy: string; leadName: string; startOn?: string; startAt?: string } | null {
  const v = vars ?? {};
  if (v[FOLLOW_UP_PENDING_DONE_VAR] === true) return null;
  const requestedBy = flowVarText(v[FOLLOW_UP_PENDING_BY_VAR]);
  if (!requestedBy) return null;
  const startOn = flowVarText(v[FOLLOW_UP_PENDING_START_ON_VAR]);
  const startAt = flowVarText(v[FOLLOW_UP_PENDING_START_AT_VAR]);
  return {
    requestedBy,
    leadName: flowVarText(v[FOLLOW_UP_PENDING_NAME_VAR]),
    ...(startOn ? { startOn } : {}),
    ...(startAt ? { startAt } : {})
  };
}

/** A finished run that already saved a phone or email we can file from. */
export type FollowUpSavedRun = {
  runId: string;
  revision: number;
  leadName: string;
  phone: string;
  email: string;
};

/**
 * Runs that saved a real phone or email. The caller passes only the finished
 * rows from the last 24h; this does not look at status, so a test can hand it
 * the rows the query would have returned.
 */
export function followUpSavedIdentityFrom(
  rows: readonly FollowUpRunRow[]
): FollowUpSavedRun[] {
  const out: FollowUpSavedRun[] = [];
  for (const r of rows) {
    const vars = r.context?.vars ?? {};
    const phone = flowVarText(vars.lead_phone);
    const email = flowVarText(vars.lead_email).toLowerCase();
    if (!phone && !email) continue;
    out.push({
      runId: r.id,
      revision: r.revision,
      leadName: flowVarText(vars.lead_name) || flowVarText(vars.lead_first_name),
      phone,
      email
    });
  }
  return out;
}

export type FollowUpSavedMatch =
  | { kind: "none" }
  | { kind: "one"; run: FollowUpSavedRun }
  | { kind: "ambiguous"; runs: FollowUpSavedRun[] };

/**
 * Match finished runs by the phone or email they saved. Name is not a key
 * here: the contact path already tried the name, and a finished run is only
 * useful when it saved the identity the paste is asking about.
 */
export function matchFollowUpSavedIdentity(
  runs: readonly FollowUpSavedRun[],
  hints: FollowUpMatchHints
): FollowUpSavedMatch {
  const phone = (hints.phone ?? "").trim();
  const email = (hints.email ?? "").trim();
  if (!phone && !email) return { kind: "none" };
  if (phone) {
    const hits = runs.filter((r) => samePhone(r.phone, phone));
    if (hits.length === 1) return { kind: "one", run: hits[0]! };
    if (hits.length > 1) return { kind: "ambiguous", runs: hits };
  }
  if (email) {
    const hits = runs.filter((r) => sameEmail(r.email, email));
    if (hits.length === 1) return { kind: "one", run: hits[0]! };
    if (hits.length > 1) return { kind: "ambiguous", runs: hits };
  }
  return { kind: "none" };
}

/**
 * Prefer the fuller of two names for the same person. An abbreviated referral
 * name loses to the name the teammate typed, and the reverse. When they are
 * not the same person, the typed name wins if it is non-empty.
 */
export function fullerLeadName(typed: string, stored: string): string {
  const a = typed.trim();
  const b = stored.trim();
  const upgraded = referralDisplayNameUpgrade(b, a) ?? referralDisplayNameUpgrade(a, b);
  if (upgraded) return upgraded;
  return a || b;
}

/** Ask which live lead when a name fit more than one. */
export function followUpRunAmbiguityText(names: readonly string[]): string {
  return `Which one needs follow-up? Reply with the full name and F, e.g. "${names[0]}, F". Matching: ${names.join("; ")}`;
}
