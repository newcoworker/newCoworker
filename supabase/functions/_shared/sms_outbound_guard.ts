/**
 * One rule for the STOP / ALTO line, and a refusal for a cut-off text.
 *
 * The opt-out footer goes on the first lead-facing outbound in a thread and
 * is not repeated on later texts. AiFlow sends, assistant replies, warm-call
 * follow-ups, and model-written scheduled texts all call `guardLeadOutboundSms`.
 * STOP / HELP / START keyword replies do not: those catalog bodies already
 * say how to opt out, and rewriting them would break the carrier contract.
 *
 * A text that is clearly unfinished (the Nov 2026 HQ follow-ups ended
 * "my call went" and "I am", then the footer was glued on) is refused.
 * Callers regenerate or fall back, and they log a warn. A control token
 * such as "Y" is left exactly as written: appending a sentence there is
 * what broke partner replies that expect the literal body.
 */

import {
  bodyHasOptOutInstruction,
  ensureStopLanguage,
  splitTrailingOptOut,
  stopSuffixForLocale
} from "./ai_flows/compliance.ts";

export { bodyHasOptOutInstruction };
import { edgeIsVpsReadMode, edgeReadMovedRowsOrNull } from "./residency.ts";

// deno-lint-ignore no-explicit-any
type Db = any;

/**
 * Words that cannot finish a sentence. The two HQ follow-ups ended on
 * "went" and "am" with no object, then "Reply STOP to opt out." was appended.
 */
/**
 * Copulas and the verb from the HQ clip. Prepositions and pronouns are
 * absent on purpose: "Count me in", "thank you", and "see you then" are
 * finished texts, and refusing them would fail the AiFlow step.
 * The two real failures ended on "went" and "am", with no closing punctuation.
 */
const DANGLING_LAST_WORD = new Set([
  "am",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "im",
  "i'm",
  "went",
  "gonna"
]);

/**
 * A partner control token ("Y", "1", "OK"). Not a sentence, so no footer.
 * A short greeting is not one of these: "Hi", "Yes", and "Sure" are real
 * first texts and still need the opt-out line.
 */
export function isSmsControlToken(body: string): boolean {
  const text = body.trim();
  if (!text || /\s/.test(text)) return false;
  if (/^\d{1,6}$/.test(text)) return true;
  if (/^[A-Za-z]$/.test(text)) return true;
  return /^ok$/i.test(text);
}

/**
 * Phrases that already told the recipient how to opt out. The lead footer is
 * "Reply STOP" or "Responde ALTO". Spanish HELP and START catalog replies say
 * "Responda STOP para cancelar." instead, and that still counts: the next
 * text in the thread must not add a second line.
 */
const OPT_OUT_HISTORY_PHRASES = ["Reply STOP", "Responde ALTO", "Responda STOP", "Responde STOP"] as const;

/** Drop one trailing opt-out sentence, English or Spanish. The words in the middle stay. */
export function stripTrailingOptOutFooter(body: string): string {
  let text = body.trim();
  let previous = "";
  while (text && text !== previous) {
    previous = text;
    text = splitTrailingOptOut(text)?.content.trim() ?? text;
  }
  return text;
}

/**
 * Why a body must not be sent, or null when it is safe.
 *
 * A trailing opt-out sentence is removed first. The HQ bugs ended with a
 * period only because the footer is itself a sentence, so judging the
 * glued string would have called them complete.
 * A trailing ellipsis is a deliberate cut marker from `truncateAtWord`, not
 * a mid-word crash, so it is allowed.
 */
export function smsBodyIncompleteReason(body: string): string | null {
  const content = stripTrailingOptOutFooter(body);
  if (!content) return "empty";
  if (isSmsControlToken(content)) return null;
  if (/(?:\.{3}|…)\s*$/.test(content)) return null;
  if (/[,:;]\s*$/.test(content) || /(?:\s|^)[-]\s*$/.test(content)) return "dangling_punctuation";
  if (/[.!?]["')\]]*\s*$/.test(content)) return null;
  const last = content.trim().split(/\s+/).pop() as string;
  const word = last.replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, "").toLowerCase();
  if (word && DANGLING_LAST_WORD.has(word)) return "dangling_word";
  return null;
}

/**
 * Physical-presence claims (KYP Ads / Maryam, 2026-11-26): the assistant
 * told a lead "You bet, Maryam. He is heading over now." for a remote
 * agency with no booking and no visit. The prompt line
 * (SMS_NO_PHYSICAL_PRESENCE_LINE) is the primary fix; this is the
 * deterministic backstop at send time.
 *
 * A claim is a person subject (the owner, a teammate, the assistant
 * itself) plus a motion or arrival predicate. Subject-anchored patterns
 * keep the auxiliary tight, so a negation breaks the match by
 * construction ("is not heading over", "will not be there" never
 * match). The one bare motion phrase ("waiting outside") can only be a
 * person, so it checks the words just before the match for a negation.
 * "Will be there" and "arriving" are ambiguous with virtual presence
 * ("on the Zoom call"), so those also check the words around the match
 * for a call context. "Will be there", "will be over", and "going to be
 * there" also need a time or place cue ("at 3", "tomorrow", "in 20
 * minutes", "today", "there", "to your", "shortly", "soon"): "We'll be
 * there for you whenever you need us" is reassurance, not a visit.
 * "Outside" needs an allowed follower (your, the door, the house, the
 * building, the gate, the front, now, right now, or end of sentence):
 * "outside our hours" is a schedule, not a visit. "Over budget / the
 * quote / $" is a cost statement, not a visit. A thing as subject
 * ("your proposal is on the way", "the market is heading over $500k")
 * never matches: the subject must be a person.
 *
 * The subject group is built per call: generic person subjects plus the
 * owner and team first names the caller supplies. A bare first name only
 * counts when supplied, so the guard works for every tenant instead of
 * hardcoding one owner's name.
 */
type PresencePattern = {
  /** Regex source with {S} for the person-subject group. */
  src: string;
  /** Motion phrase with no subject: needs the negation lookbehind. */
  bare?: boolean;
  /** "Will be there" / "arriving" also describe a phone or video call. */
  virtualAmbiguous?: boolean;
  /** "Will be there" needs a time or place cue in the sentence. */
  needsTimePlaceCue?: boolean;
  /** "Outside" needs an allowed follower after it (brief 4, fix 3). */
  outsideFollower?: boolean;
};

/** Person subjects that need no name list: anyone, the team, a role. */
const GENERIC_PERSON_SUBJECTS = [
  "someone",
  "somebody",
  "our team",
  "the team",
  "a teammate",
  "our tech",
  "technician",
  "rep",
  "agent",
  "crew",
  "driver",
  "the owner"
] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The person-subject alternation: pronouns, generic subjects, supplied names. */
function presenceSubjectGroup(personNames: string[] = []): string {
  const names = personNames
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0 && /^[a-z][a-z'-]*$/.test(name))
    .map(escapeRegExp);
  const subjects = ["he", "she", "they", "i", "we", ...GENERIC_PERSON_SUBJECTS, ...names];
  return `(?:${subjects.join("|")})`;
}

const PHYSICAL_PRESENCE_PATTERNS: PresencePattern[] = [
  // Every pattern but one is subject-anchored on purpose: a bare motion
  // phrase also matches a thing ("the market is heading over $500k",
  // "your proposal is on the way to your inbox"), so the subject must be
  // a person. "Waiting outside" is the one bare phrase: nothing but a
  // person waits outside, so it keeps the negation lookbehind instead.
  { src: "\\b{S}\\b\\s*(is|'s|are|'re|am|'m|will|'ll)\\s+heading over\\b" },
  { src: "\\b{S}\\b\\s*(will|'ll|can|could)\\s+head over\\b(?! heels)" },
  { src: "\\bwaiting outside\\b", bare: true, outsideFollower: true },
  {
    src: "\\b{S}\\b\\s*(is|'s|are|'re|am|'m|will be|'ll be|was|were)\\s+on\\s+(the|his|her|their|my|our)\\s+way\\b"
  },
  {
    src: "\\b{S}\\b\\s*(is|'s|are|'re|am|'m|will|'ll)\\s+coming\\s+(over|by)\\b"
  },
  {
    src: "\\b{S}\\b\\s*(is|'s|are|'re|am|'m|will|'ll)\\s+coming\\s+to\\s+(your|the)\\s+(house|place|home|office)\\b"
  },
  { src: "\\b(i|we)\\b\\s*(will|'ll)\\s+come\\s+(by|over)\\b" },
  {
    src: "\\b{S}\\b\\s*(will|'ll)\\s+be\\s+there\\b",
    virtualAmbiguous: true,
    needsTimePlaceCue: true
  },
  {
    src: "\\b{S}\\b\\s*(am|'m|is|'s|are|'re)\\s+going to be there\\b",
    virtualAmbiguous: true,
    needsTimePlaceCue: true
  },
  {
    src: "\\b{S}\\b\\s*(will|'ll)\\s+be\\s+over\\b",
    needsTimePlaceCue: true
  },
  {
    src: "\\b{S}\\b\\s*(is|'s|are|'re|am|'m)\\s+(waiting\\s+)?outside\\b",
    outsideFollower: true
  },
  {
    src: "\\b{S}\\b\\s*(is|'s|are|'re|am|'m|will|'ll|has|have)\\s+(arriving|arrived)\\b",
    virtualAmbiguous: true
  },
  {
    src: "\\b{S}\\b\\s*(will|'ll|can|could)\\s+(drop|stop|swing|come)\\s+by\\b"
  },
  { src: "\\b{S}\\b\\s*(will|'ll)\\s+be\\s+right\\s+over\\b" },
  { src: "\\b{S}\\b\\s*(is|'s|are|'re|am|'m)\\s+right\\s+over\\b" },
  {
    src: "\\b{S}\\b\\s*(will|'ll)\\s+be\\s+at\\s+(your|the)\\s+(office|house|place|home)\\b"
  }
];

const NEGATION_BEFORE = /\b(not|never|no)\b|n't\b/;
const VIRTUAL_CONTEXT = /\b(zoom|video call|on the (phone|call)|virtually)\b/;
/**
 * A time or place cue for "will be there" / "will be over" / "going to
 * be there": at a time or place, in N minutes, tomorrow, today, there, to
 * your, shortly, soon (brief 4, fix 4). Checked against the sentence with
 * the matched span removed, so the "there" in "be there" cannot count as
 * its own cue.
 */
const TIME_PLACE_CUE =
  /\b(?:at\s+(?:\d|your\s+(?:office|house|place|home)|the\s+(?:office|house|place|home))|in\s+\d+\s+minutes?|tomorrow\b|today\b|there\b|to\s+your\b|shortly\b|soon\b)/;
/**
 * What may follow "outside" (brief 4, fix 3; brief 6 adds "right now"):
 * your, the door, the house, the building, the gate, the front, now,
 * right now, or the end of the sentence (a comma is a clause boundary,
 * so "waiting outside, come to the door" still counts). "Outside of",
 * "outside our/the (hours, scope, area, budget)" never count.
 */
const OUTSIDE_FOLLOWER =
  /^\s*(?:[,;]|$|your\b|the\s+(?:door|house|building|gate|front)\b|(?:right\s+)?now\b)/;
/**
 * "Over budget / over the quote / over $" is a cost statement, not a
 * visit (brief 4, fix 4). Checked right after a match ending in "over".
 */
const OVER_COST_FOLLOWER = /^\s*(?:budget\b|the\s+quote\b|\$)/;
const LOOKAROUND_CHARS = 30;

/** Reason a body claims a physical visit, or null when it makes none. */
export function smsBodyPhysicalPresenceClaim(
  body: string,
  opts?: { personNames?: string[] }
): string | null {
  const text = body.replace(/['’]/g, "'").toLowerCase();
  const subject = presenceSubjectGroup(opts?.personNames);
  const compiled = PHYSICAL_PRESENCE_PATTERNS.map((pattern) => ({
    ...pattern,
    re: new RegExp(pattern.src.replaceAll("{S}", () => subject))
  }));
  const sentences = text.split(/[.!?\n]+/).filter((part) => part.trim().length > 0);
  for (const sentence of sentences) {
    for (const { re, bare, virtualAmbiguous, needsTimePlaceCue, outsideFollower } of compiled) {
      const match = re.exec(sentence);
      if (!match || match.index === undefined) continue;
      const after = sentence.slice(match.index + match[0].length);
      if (bare) {
        const before = sentence.slice(Math.max(0, match.index - LOOKAROUND_CHARS), match.index);
        if (NEGATION_BEFORE.test(before)) continue;
      }
      if (virtualAmbiguous) {
        const around = sentence.slice(
          Math.max(0, match.index - LOOKAROUND_CHARS),
          match.index + match[0].length + LOOKAROUND_CHARS
        );
        if (VIRTUAL_CONTEXT.test(around)) continue;
      }
      // "Over budget / the quote / $" is a cost statement, not a visit.
      if (/over$/.test(match[0]) && OVER_COST_FOLLOWER.test(after)) continue;
      if (outsideFollower && !OUTSIDE_FOLLOWER.test(after)) continue;
      if (needsTimePlaceCue) {
        // The cue is read from the sentence with the matched span
        // removed, so the "there" in "be there" cannot count as its own
        // cue ("We'll be there" alone is reassurance, not a visit).
        const withoutMatch = `${sentence.slice(0, match.index)} ${after}`;
        if (!TIME_PLACE_CUE.test(withoutMatch)) continue;
      }
      return "physical_presence_claim";
    }
  }
  return null;
}

/**
 * Append the locale footer, or strip one that is already trailing.
 * `alreadyOnThread` means an earlier outbound in this thread already carried
 * the instruction. A control token is never rewritten.
 */
export function applyLeadOptOutFooter(
  body: string,
  opts: { alreadyOnThread: boolean; locale?: string | null }
): string {
  const content = stripTrailingOptOutFooter(body);
  if (!content || isSmsControlToken(content)) return content;
  if (opts.alreadyOnThread) return content;
  // The strip above removed a trailing footer. Putting it back must look for
  // a real instruction, not the word "stop": "Come stop by tomorrow." is not
  // an opt-out line, and it still has to carry one on the first text.
  if (bodyHasOptOutInstruction(content)) return content;
  return ensureStopLanguage(content, stopSuffixForLocale(opts.locale));
}

type ReadResult = { data: unknown; error: { message: string } | null };

/**
 * Finish a query that already names its table literally. The table name
 * stays at the call site so the residency scan can see it. Clients differ:
 * some chain a second eq and limit, some only offer maybeSingle, and a test
 * double is itself thenable.
 */
async function readColumn(
  selected: {
    eq?: (column: string, value: string) => unknown;
    limit?: (n: number) => unknown;
    maybeSingle?: () => unknown;
    then?: (onFulfilled: (value: ReadResult) => unknown, onRejected?: (reason: unknown) => unknown) => unknown;
  },
  phoneColumn: string,
  phone: string,
  column: string,
  label: string
): Promise<string[] | null> {
  try {
    const filtered = typeof selected.eq === "function" ? selected.eq(phoneColumn, phone) : selected;
    const withDeleted =
      filtered && typeof (filtered as { is?: unknown }).is === "function"
        ? (filtered as { is: (column: string, value: null) => unknown }).is("deleted_at", null)
        : filtered;
    // Ask the database for a row that already contains the opt-out sentence.
    // A plain limit of recent rows misses the original STOP once a thread is
    // long, because later sends no longer repeat it.
    const phrase = OPT_OUT_HISTORY_PHRASES.map((item) => `${column}.ilike.%${item}%`).join(",");
    const matched =
      withDeleted && typeof (withDeleted as { or?: unknown }).or === "function"
        ? (withDeleted as { or: (filters: string) => unknown }).or(phrase)
        : withDeleted;
    const narrowed = matched as {
      limit?: (n: number) => unknown;
      maybeSingle?: () => unknown;
      then?: (onFulfilled: (value: ReadResult) => unknown, onRejected?: (reason: unknown) => unknown) => unknown;
    };
    const pending =
      typeof narrowed.limit === "function"
        ? narrowed.limit(1)
        : typeof narrowed.maybeSingle === "function"
          ? narrowed.maybeSingle()
          : narrowed;
    const result = (await pending) as ReadResult;
    if (!result || result.error) return null;
    if (result.data == null) return [];
    const rows = Array.isArray(result.data) ? result.data : [result.data];
    return rows.map((row) => {
      const value = (row as Record<string, unknown> | null)?.[column];
      return typeof value === "string" ? value : "";
    });
  } catch (err) {
    console.warn(
      `opt-out footer history: ${label} read failed`,
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}

async function readPreferredLanguage(db: Db, businessId: string, phone: string): Promise<string | null> {
  try {
    // contacts is a KEPT table: the purge leaves it central, and central is
    // the write ingress, so a box read would only be a staler copy.
    const selected = db.from("contacts").select("preferred_language").eq("business_id", businessId);
    const filtered = typeof selected.eq === "function" ? selected.eq("customer_e164", phone) : selected;
    const pending = typeof filtered.limit === "function" ? filtered.limit(1) : filtered;
    const result = (await pending) as ReadResult;
    if (!result || result.error || result.data == null) return null;
    const row = Array.isArray(result.data) ? result.data[0] : result.data;
    const language = (row as { preferred_language?: unknown } | null)?.preferred_language;
    return language === "es" || language === "en" ? language : null;
  } catch {
    return null;
  }
}

/**
 * Whether this contact has already been sent an opt-out instruction.
 *
 * Null means the history could not be read. Callers then leave the body
 * alone: stripping might remove the only footer, and appending might repeat
 * one we failed to see. `sms_outbound_log` is a moved table, so a vps tenant
 * is read from the box. `sms_inbound_jobs` stays central.
 */
export async function leadThreadHasOptOutFooter(
  db: Db,
  businessId: string,
  toE164: string
): Promise<boolean | null> {
  const phone = toE164.trim();
  if (!businessId.trim() || !phone) return null;
  // sms_inbound_jobs stays central. It is not one of the purged tables.
  const replies = await readColumn(
    db.from("sms_inbound_jobs").select("assistant_reply_text").eq("business_id", businessId),
    "customer_e164",
    phone,
    "assistant_reply_text",
    "sms_inbound_jobs"
  );
  let outbound: string[] | null = null;
  try {
    const vps = await edgeIsVpsReadMode(db, businessId);
    if (vps) {
      // Same narrowing as the central arm. A plain limit misses the original
      // STOP once later sends drop the footer, and a soft-deleted row must
      // not count as a footer the contact still has.
      const rows = await edgeReadMovedRowsOrNull<{ body?: string | null }>(db, businessId, {
        table: "sms_outbound_log",
        columns: ["body"],
        filters: [
          { column: "business_id", op: "eq", value: businessId },
          { column: "to_e164", op: "eq", value: phone },
          { column: "deleted_at", op: "is", value: null },
          {
            or: OPT_OUT_HISTORY_PHRASES.map((item) => [
              { column: "body", op: "ilike", value: `%${item}%` }
            ])
          }
        ],
        limit: 1
      });
      outbound = rows === null ? null : rows.map((row) => (typeof row.body === "string" ? row.body : ""));
    } else {
      // Non-vps tenants still hold sms_outbound_log centrally. The vps arm
      // above is the box read, so this branch is never the purged copy.
      outbound = await readColumn(
        db.from("sms_outbound_log").select("body").eq("business_id", businessId),
        "to_e164",
        phone,
        "body",
        "sms_outbound_log"
      );
    }
  } catch (err) {
    console.warn(
      "opt-out footer history: outbound read failed",
      err instanceof Error ? err.message : String(err)
    );
    outbound = null;
  }
  if (outbound === null || replies === null) return null;
  return [...outbound, ...replies].some(bodyHasOptOutInstruction);
}

export type GuardedLeadSms = { ok: true; text: string } | { ok: false; reason: string };

/**
 * Refuse a cut-off body. Otherwise append or strip the footer from what the
 * thread has already been sent. A history read that fails leaves the body
 * unchanged. `skipFooter` sends an internal recipient's text as authored:
 * the cut-off refusal still applies, but no thread history is read and no
 * footer is appended. The caller decides the skip, and the rule is inverted
 * from the old "not the lead" check: skip ONLY for a recipient positively
 * known to be internal (the step's owner-facing flag, the owner tables, or
 * the roster). A non-lead consumer number is not internal, so it keeps the
 * footer on its first SMS.
 */
/**
 * Map a booking-line status to the guard's booking flag: booked or
 * rescheduled means a visit exists; a missing or canceled booking means
 * none; "unknown" (the booking lookup failed, brief 3 fix 4) and
 * "unsupported" (the tenant's calendar provider has no booking lookup,
 * Google / Microsoft / CalDAV, brief 4 fix 1) mean the caller does not
 * know, so the guard fails open instead of refusing a reply on a guess.
 * "None" is different: a supported provider ran and found nothing, which
 * is a known no-booking state, so the guard refuses.
 */
export function hasUpcomingBookingFromStatus(status: string | null): boolean | undefined {
  if (status === "booked" || status === "rescheduled") return true;
  if (status === "unknown" || status === "unsupported") return undefined;
  return false;
}

export async function guardLeadOutboundSms(
  db: Db,
  args: {
    businessId: string;
    toE164: string | string[];
    body: string;
    locale?: string | null;
    skipFooter?: boolean;
    /**
     * Whether this contact has an upcoming booking (booked or
     * rescheduled) right now. A presence claim with no upcoming booking
     * is definitionally false and is refused. Undefined means the caller
     * does not know the booking state, so the check is skipped, fail
     * open. A booking that exists leaves the claim to the prompt line,
     * which knows whether the booking is in person.
     */
    hasUpcomingBooking?: boolean;
    /** Owner and team first names, so a named visit claim is caught. */
    personNames?: string[];
  }
): Promise<GuardedLeadSms> {
  const reason = smsBodyIncompleteReason(args.body);
  if (reason) return { ok: false, reason };
  // A physical-presence claim with no upcoming booking is definitionally
  // false (KYP Ads / Maryam, 2026-11-26). Refused like a cut-off body:
  // the job retries with a fresh reply and the owner is escalated if it
  // dead-letters. Runs before the skipFooter early return, the same way
  // the cut-off refusal does.
  if (args.hasUpcomingBooking === false) {
    const presence = smsBodyPhysicalPresenceClaim(args.body, { personNames: args.personNames });
    if (presence) return { ok: false, reason: presence };
  }
  if (args.skipFooter === true) return { ok: true, text: args.body.trim() };
  const recipients = (Array.isArray(args.toE164) ? args.toE164 : [args.toE164])
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (recipients.length === 0) return { ok: true, text: args.body.trim() };
  const flags = await Promise.all(
    recipients.map((to) => leadThreadHasOptOutFooter(db, args.businessId, to))
  );
  if (flags.some((flag) => flag === null)) return { ok: true, text: args.body.trim() };
  const passed = args.locale === "es" || args.locale === "en" ? args.locale : null;
  const locale =
    passed ??
    (recipients.length === 1 ? await readPreferredLanguage(db, args.businessId, recipients[0]) : null);
  return {
    ok: true,
    text: applyLeadOptOutFooter(args.body, {
      alreadyOnThread: flags.every((flag) => flag === true),
      locale
    })
  };
}
