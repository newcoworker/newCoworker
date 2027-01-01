/**
 * Which lead is an offer about, and which lead did a teammate just name?
 *
 * The problem this solves. A teammate holding two live offers who replies a
 * bare "1" claims whichever run row was touched most recently
 * (`findLiveOfferRunFor` orders by `updated_at desc limit 1`). "Most recently
 * touched" is usually the newest offer but not always: an escalation re-park
 * or a quiet-hours deferral updates an OLDER run and moves it to the front.
 * Nothing is texted back on a claim, so the teammate cannot tell which lead
 * they took. The pre-existing heads-up line told them to "reply 1 twice to
 * take both", which is a workaround for the ambiguity, not a fix.
 *
 * The fix is to let them SAY which lead: "1, Daniel". That text shares its
 * slot with the claim ETA ("1, 20 min"), which is why matching is tried
 * against the teammate's own live leads FIRST and only falls through to the
 * ETA parser when nothing matches. No lead is named "20 min", so every
 * existing reply keeps its meaning.
 *
 * Uses the shared E.164 helper so 10-digit NANP and +1 forms are one lead.
 */

import { e164CollapseKey } from "../normalize_e164.ts";

/**
 * Var names a flow may keep the lead's display name under, most specific
 * first. Every current lead flow uses `lead_name`; the rest are here so a
 * flow authored to a different convention still gets a usable label instead
 * of silently falling back to the phone number.
 *
 * The first-name-only vars come LAST so a run carrying both still labels
 * itself with the full name. They are not optional extras: HomeLight Referral
 * captures nothing but `lead_first_name`, so until it was listed here that
 * flow's leads had no label at all, which made them unnameable in a
 * "1, <name>" reply and invisible in the "which one?" list. A teammate typed
 * "1, Nancy" for exactly such a lead and claimed a different one (Amy
 * Laidlaw, Aug 2026).
 */
export const LEAD_NAME_VARS = [
  "lead_name",
  "customer_name",
  "contact_name",
  "client_name",
  "seller_name",
  "buyer_name",
  "name",
  "lead_first_name",
  "first_name"
] as const;

/** Var names a flow may keep the lead's phone under, most specific first. */
export const LEAD_PHONE_VARS = ["lead_phone", "customer_phone", "contact_phone", "phone"] as const;

/** Placeholder values extraction steps emit when a field was not found. */
const EMPTY_VALUES = new Set(["", "none", "not given", "unknown", "n/a", "na", "null"]);

function firstUsableVar(
  vars: Record<string, unknown> | undefined,
  names: readonly string[]
): string {
  if (!vars) return "";
  for (const name of names) {
    const raw = vars[name];
    if (typeof raw !== "string") continue;
    const value = raw.trim();
    if (!value || EMPTY_VALUES.has(value.toLowerCase())) continue;
    return value;
  }
  return "";
}

/** The lead's display name for this run, or "" when the flow never captured one. */
export function leadLabelFromVars(vars: Record<string, unknown> | undefined): string {
  return firstUsableVar(vars, LEAD_NAME_VARS);
}

/** The lead's phone for this run, or "" when the flow never captured one. */
export function leadPhoneFromVars(vars: Record<string, unknown> | undefined): string {
  return firstUsableVar(vars, LEAD_PHONE_VARS);
}

/**
 * The shortest thing a teammate would actually type: the lead's first name.
 * Used only to SUGGEST a reply ("Reply 1, Daniel"); matching accepts far more
 * than this, so a teammate who types the surname or the full name is fine.
 *
 * The suggestion must round-trip through the strict matcher, or following
 * our own prompt can never resolve (Bugbot, PR #2599 round 6): the first
 * whitespace token of "O Brien Smith" is "O", which strict matching rejects
 * as a one-letter fragment, and "Yes" in "Yes Smith" is an answer word the
 * matcher refuses to name-match at all. When the first token cannot stand
 * alone that way, suggest the full name instead; "O'Brien Smith" keeps the
 * punctuated first token, which strict-matches as typed.
 */
export function leadShortLabel(label: string): string {
  const trimmed = label.trim();
  const space = trimmed.search(/\s/);
  if (space === -1) return trimmed;
  const short = trimmed.slice(0, space);
  const squashed = short.replace(/[^\p{L}\p{N}]/gu, "");
  return squashed.length < 2 || isOfferAnswerText(short) ? trimmed : short;
}

/**
 * Fold a name to its comparable form: lowercase, accents removed, punctuation
 * flattened to spaces. Accents matter here because a lead entered as "Muñoz"
 * gets typed back as "Munoz" by a teammate on a phone keyboard.
 */
export function normalizeLeadName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** One live offer a reply could be answering. */
export type OfferCandidate = {
  runId: string;
  /** Display name of the lead this offer is about; "" when unknown. */
  leadLabel: string;
  /** Lead phone, used only to tell two identically-named leads apart. */
  leadPhone?: string;
  /**
   * This pending step asks "did you speak" rather than offering a claim
   * (routing.spoke_check, stamped by the worker at park time). A "1" for
   * it is a spoke yes and a "2" is a spoke no, so every ask-back about it
   * must use spoke wording, never claim wording (see spoke_check.ts).
   */
  spokeCheck?: boolean;
};

/** What a set of pending candidates is asking, for ask-back wording. */
export type OfferReplyKind = "claim" | "spoke_check" | "mixed";

/**
 * Classify pending candidates: all spoke checks, no spoke checks, or a
 * mix. An empty set reads as "claim", the historical default wording.
 */
export function offerReplyKind(candidates: readonly OfferCandidate[]): OfferReplyKind {
  const spoke = candidates.filter((c) => c.spokeCheck === true).length;
  if (spoke === 0) return "claim";
  return spoke === candidates.length ? "spoke_check" : "mixed";
}

export type OfferNameMatch =
  | { kind: "one"; runId: string; label: string }
  /** Two or more leads answer to what they typed; `labels` is display-ready. */
  | { kind: "ambiguous"; labels: string[] }
  | { kind: "none" };

/** Last four digits, for telling two leads with the same name apart. */
function last4(phone: string | undefined): string {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? digits.slice(-4) : "";
}

/**
 * Display labels for an ambiguous set. Identical names are suffixed with the
 * last four digits of the phone, because otherwise the question we text back
 * ("Daniel Villanueva or Daniel Villanueva?") is unanswerable.
 */
function displayLabels(candidates: OfferCandidate[]): string[] {
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const c of candidates) {
    const key = normalizeLeadName(c.leadLabel);
    if (seen.has(key)) duplicated.add(key);
    else seen.add(key);
  }
  return candidates.map((c) => {
    const tail = last4(c.leadPhone);
    // No phone to disambiguate with: the bare name is still the most useful
    // thing we can say, even though it will read as a repeat.
    return duplicated.has(normalizeLeadName(c.leadLabel)) && tail
      ? `${c.leadLabel} (...${tail})`
      : c.leadLabel;
  });
}

function phoneKey(phone: string | undefined): string {
  return e164CollapseKey(phone);
}

/**
 * One row per phone, keeping the first (callers pass newest-first, offers
 * before alerts before bookings).
 *
 * Unowned-lead alerts stack: each `notify_team` ping inserts a new 24h
 * row for the same number, so a teammate who replies "1" sees
 * "Christopher Ackermann or Christopher Ackermann" (Jason Lane, 2026-09-02).
 * Claiming already retires sibling rows; the ask-back and the named matcher
 * did not. Same-phone offer + alert is the other shape of the same miss.
 *
 * Phoneless rows are left as-is. Two bookings for the same attendee are
 * different appointments and must both stay listable.
 */
export function collapseOfferCandidates(
  candidates: readonly OfferCandidate[]
): OfferCandidate[] {
  const kept: OfferCandidate[] = [];
  const seenPhone = new Set<string>();
  for (const c of candidates) {
    const phone = phoneKey(c.leadPhone);
    if (phone) {
      if (seenPhone.has(phone)) continue;
      seenPhone.add(phone);
    }
    kept.push(c);
  }
  return kept;
}

/**
 * Labels for a "which one?" SMS. Blank names get a placeholder; identical
 * names that survived collapse (two people, two phones) get last-four digits.
 */
export function askBackLabels(candidates: readonly OfferCandidate[]): string[] {
  return displayLabels([...candidates]).map(
    (label, i) => label.trim() || `lead ${i + 1} (no name on file)`
  );
}

/**
 * Resolve what a teammate typed after "1," against their own live offers.
 *
 * Two passes, exact before partial, so a lead named "Dan" is reachable even
 * while "Daniel" is also pending: typing "Dan" hits the exact rung and never
 * reaches the partial rung where both would match. Partial accepts either a
 * substring of the whole name ("villanueva", "daniel v") or any name part
 * starting with the query ("dan" matches "Daniel"), which is what makes
 * first-name and surname replies both work.
 *
 * Candidates whose lead name was never captured are skipped rather than
 * matched loosely: an offer with no name cannot be the one they meant by
 * name.
 */
/**
 * Words that ANSWER an offer question rather than name a lead: yes/no to
 * "did you speak", pass to a claim offer. A comma reply like "2, no" or
 * "1, yes" must never run the partial lead-name matcher on the answer
 * word: "no" is a prefix of Noah, "yes" of Yessica, "pass" of Passion,
 * "spoke" of Spokane, and the partial rung would pick that different
 * pending lead instead of recording the answer on the offer the teammate
 * meant (Bugbot, PR #2599 round 3). The guard is on the whole normalized
 * text, so a full name that merely starts with one of these words
 * ("Yes Smith") still matches as a name.
 */
const OFFER_ANSWER_TEXTS = new Set([
  "yes", "yep", "yeah", "yup", "ya", "sure", "ok", "okay", "correct",
  "no", "nope", "nah", "not yet", "not", "yet", "have not", "havent",
  "have not yet", "did not", "didnt", "no answer", "no response",
  "pass", "passing", "spoke", "spoken", "talked", "i spoke", "we spoke",
  "claim", "claimed", "take it", "mine",
  "yes please", "yes thank you", "no thanks", "no thank you",
  "ok thanks", "okay thanks", "sure thing", "sounds good"
]);

/** True when the comma'd text answers the question instead of naming a lead. */
export function isOfferAnswerText(text: string): boolean {
  return OFFER_ANSWER_TEXTS.has(normalizeLeadName(text));
}

export function matchOfferByLeadName(
  candidates: readonly OfferCandidate[],
  query: string
): OfferNameMatch {
  const q = normalizeLeadName(query);
  if (!q || isOfferAnswerText(query)) return { kind: "none" };
  const scored = candidates
    .map((c) => ({ c, n: normalizeLeadName(c.leadLabel) }))
    .filter((x) => x.n.length > 0);
  if (scored.length === 0) return { kind: "none" };

  const exact = scored.filter((x) => x.n === q);
  if (exact.length === 1) return { kind: "one", runId: exact[0].c.runId, label: exact[0].c.leadLabel };
  if (exact.length > 1) return { kind: "ambiguous", labels: displayLabels(exact.map((x) => x.c)) };

  const partial = scored.filter(
    (x) => x.n.includes(q) || x.n.split(" ").some((token) => token.startsWith(q))
  );
  if (partial.length === 1) {
    return { kind: "one", runId: partial[0].c.runId, label: partial[0].c.leadLabel };
  }
  if (partial.length > 1) return { kind: "ambiguous", labels: displayLabels(partial.map((x) => x.c)) };
  return { kind: "none" };
}

/**
 * Resolve a digit-first named reply ("1, Jane" / "2, Jane") against live
 * offers, with the strictness the digit carries.
 *
 * A pass ("2") and a spoke answer ("1" on a spoke-check step) resolve a
 * name ONLY on a full first-name or full-name match: a prefix fragment or
 * a surname alone must never reject or spoke-confirm a lead the teammate
 * may not have meant ("2, Dan" is not Daniel, "2, Smith" is not Jane
 * Smith). An ordinary claim ("1" on a claim offer) keeps the partial
 * matcher above, so "1, Dan" still claims Daniel. In a mixed set the
 * strictness is per candidate, and a full-name exact hit still wins over
 * every looser hit, exactly as in matchOfferByLeadName. Answer words
 * never match at all (see isOfferAnswerText).
 */
/**
 * Name words with internal punctuation kept as part of the word, folded
 * for case and accents: "Mary-Jane Smith" is ["mary-jane", "smith"] and
 * "O'Brien Smith" is ["o'brien", "smith"]. Flattening punctuation to
 * spaces first (normalizeLeadName) split those first names in two, so
 * the strict first-name comparison could never equal what the teammate
 * typed, including the short name the ask-back told them to reply with
 * (Bugbot, PR #2599 round 4). Edge punctuation is trimmed ("Smith,").
 */
function punctuatedNameWords(value: string): string[] {
  return value
    .trim()
    .split(/\s+/)
    .map((piece) =>
      piece
        .replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/\u2019/g, "'")
    )
    .filter((word) => word.length > 0);
}

/**
 * One strict name word against another. Equal as typed, or equal with
 * the internal punctuation dropped, so "Maryjane" and "OBrien" typed on
 * a phone keyboard still count as the full first name. A prefix
 * fragment ("Mary", "Brien") equals neither form.
 */
function squashNameWord(word: string): string {
  return word.replace(/['.-]/g, "");
}

function strictNameWordEqual(a: string, b: string): boolean {
  return a === b || squashNameWord(a) === squashNameWord(b);
}

/**
 * Strict first-name match across spacing and punctuation forms of a
 * compound first name (Bugbot, PR #2599 round 5): "Mary Jane",
 * "Mary-Jane" and "Maryjane" are the same first name in both
 * directions, and so are "O Brien", "O'Brien" and "OBrien". A single
 * typed word may join the label's first two words, two typed words may
 * join into the label's first word or equal its first two words, and
 * nothing else: a prefix fragment ("Mary", "Brien") and a surname
 * alone ("Smith") still match nobody, and a longer typed name is a
 * full-name claim judged by the exact and full-squash rungs, never a
 * first-name prefix ("Jane Marie Smith" is not "Jane Marie Jones").
 */
function strictFirstNameWords(
  queryWords: readonly string[],
  labelWords: readonly string[]
): boolean {
  if (queryWords.length === 1) {
    const q = squashNameWord(queryWords[0]);
    if (q.length < 2) return false;
    return (
      q === squashNameWord(labelWords[0]) ||
      (labelWords.length > 1 &&
        q === squashNameWord(labelWords[0]) + squashNameWord(labelWords[1]))
    );
  }
  if (queryWords.length === 2) {
    const joined = squashNameWord(queryWords[0]) + squashNameWord(queryWords[1]);
    return (
      joined === squashNameWord(labelWords[0]) ||
      (labelWords.length > 1 &&
        squashNameWord(queryWords[0]) === squashNameWord(labelWords[0]) &&
        squashNameWord(queryWords[1]) === squashNameWord(labelWords[1]))
    );
  }
  return false;
}

/**
 * Full name with spacing and punctuation folded away, so the spaced
 * full form equals the punctuated one ("Mary Jane Smith" is
 * "Mary-Jane Smith", "O Brien Smith" is "O'Brien Smith").
 */
function fullNameSquashEqual(
  queryWords: readonly string[],
  labelWords: readonly string[]
): boolean {
  return (
    queryWords.map(squashNameWord).join("") === labelWords.map(squashNameWord).join("")
  );
}

/**
 * Strict name match for a pass or spoke answer: the full name in any
 * spacing or punctuation form, or the full (compound) first name.
 * Exported for the reversed "<name>, <digit>" resolver, which applies
 * the same strictness as the digit-first matcher.
 */
export function isStrictNameMatch(query: string, label: string): boolean {
  const queryWords = punctuatedNameWords(query);
  const labelWords = punctuatedNameWords(label);
  if (queryWords.length === 0 || labelWords.length === 0) return false;
  return (
    fullNameSquashEqual(queryWords, labelWords) ||
    strictFirstNameWords(queryWords, labelWords)
  );
}

/**
 * Compound-name match anywhere in the label, for an ordinary claim in
 * the reversed form: the typed name, spacing and punctuation folded,
 * equals one label word or two adjacent label words. This is how a
 * spaced surname ("O Brien, 1" for "Liam O'Brien") resolves the same
 * way the punctuated surname ("O'Brien, 1") already did.
 */
export function isCompoundNameMatch(query: string, label: string): boolean {
  const queryWords = punctuatedNameWords(query);
  const labelWords = punctuatedNameWords(label);
  const joined = queryWords.map(squashNameWord).join("");
  if (joined.length < 2 || labelWords.length === 0) return false;
  for (let i = 0; i < labelWords.length; i++) {
    if (squashNameWord(labelWords[i]) === joined) return true;
    if (
      i + 1 < labelWords.length &&
      squashNameWord(labelWords[i]) + squashNameWord(labelWords[i + 1]) === joined
    ) {
      return true;
    }
  }
  return false;
}

export function matchNamedOfferReply(
  candidates: readonly OfferCandidate[],
  query: string,
  digit: "1" | "2"
): OfferNameMatch {
  const q = normalizeLeadName(query);
  if (!q || isOfferAnswerText(query)) return { kind: "none" };
  const queryWords = punctuatedNameWords(query);
  const scored = candidates
    .map((c) => ({
      c,
      n: normalizeLeadName(c.leadLabel),
      words: punctuatedNameWords(c.leadLabel)
    }))
    .filter((x) => x.n.length > 0);
  if (scored.length === 0) return { kind: "none" };
  const exact = scored.filter(
    (x) =>
      x.words.length === queryWords.length &&
      x.words.every((word, i) => strictNameWordEqual(word, queryWords[i]))
  );
  if (exact.length === 1) {
    return { kind: "one", runId: exact[0].c.runId, label: exact[0].c.leadLabel };
  }
  if (exact.length > 1) {
    return { kind: "ambiguous", labels: displayLabels(exact.map((x) => x.c)) };
  }
  const strictHit = (x: (typeof scored)[number]): boolean =>
    fullNameSquashEqual(queryWords, x.words) ||
    strictFirstNameWords(queryWords, x.words);
  const looseHit = (x: (typeof scored)[number]): boolean =>
    strictHit(x) ||
    x.n.includes(q) ||
    x.n.split(" ").some((token) => token.startsWith(q));
  // Mixed pending set (Bugbot, PR #2599 round 5): a surname or prefix
  // that loosely fits a claim offer may be naming the spoke-check lead
  // instead, where that same text is too loose to resolve. Claiming
  // the claim offer on a guess is the wrong-lead failure, so when more
  // than one pending lead could match loosely, ask which one was meant.
  if (digit === "1" && offerReplyKind(scored.map((x) => x.c)) === "mixed") {
    const loose = scored.filter(looseHit);
    if (loose.length > 1) {
      return { kind: "ambiguous", labels: displayLabels(loose.map((x) => x.c)) };
    }
  }
  const hits = scored.filter((x) => {
    const strict = digit === "2" || x.c.spokeCheck === true;
    return strict ? strictHit(x) : looseHit(x);
  });
  if (hits.length === 1) {
    return { kind: "one", runId: hits[0].c.runId, label: hits[0].c.leadLabel };
  }
  if (hits.length > 1) {
    return { kind: "ambiguous", labels: displayLabels(hits.map((x) => x.c)) };
  }
  return { kind: "none" };
}

/** Join display labels for a question: "A, B or C". */
export function joinLabels(labels: readonly string[]): string {
  if (labels.length <= 1) return labels[0] ?? "";
  return `${labels.slice(0, -1).join(", ")} or ${labels[labels.length - 1]}`;
}

/**
 * Texted back when a reply could mean more than one of the teammate's leads.
 * Nothing is claimed: assigning the wrong seller to the wrong agent is the
 * failure this whole change exists to prevent, so we ask instead of guess.
 * Spoke checks ask in spoke wording: a "1, <name>" there is a yes, a
 * "2, <name>" is a no, and neither is a claim.
 */
export function ambiguousClaimText(
  labels: readonly string[],
  kind: OfferReplyKind = "claim"
): string {
  if (kind === "spoke_check") {
    return (
      `Which one? ${joinLabels(labels)}. ` +
      'Reply "1, <name>" with a bit more of the name for yes, "2, <name>" for no.'
    );
  }
  if (kind === "mixed") {
    return (
      `Which one? ${joinLabels(labels)}. ` +
      'Reply "1, <name>" with a bit more of the name, or "2, <name>" to pass or say no.'
    );
  }
  return (
    `Which one? ${joinLabels(labels)}. ` +
    'Reply "1, <name>" with a bit more of the name and it is yours.'
  );
}

/**
 * Texted back when a BARE digit arrives while several leads are pending.
 * Same reasoning as above: with more than one live offer, a lone digit does
 * not say which lead, and the old behavior silently picked one.
 */
export function bareDigitAmbiguityText(
  labels: readonly string[],
  kind: OfferReplyKind = "claim"
): string {
  if (kind === "spoke_check") {
    return (
      `You have ${labels.length} leads waiting on a spoke check: ${joinLabels(labels)}. ` +
      'Reply "1, <name>" for yes, "2, <name>" for no.'
    );
  }
  if (kind === "mixed") {
    return (
      `You have ${labels.length} leads waiting: ${joinLabels(labels)}. ` +
      'Reply "1, <name>" to say which one you mean, "2, <name>" to pass or say no.'
    );
  }
  return (
    `You have ${labels.length} unclaimed leads: ${joinLabels(labels)}. ` +
    'Reply "1, <name>" to say which one you are taking.'
  );
}

/**
 * Ask-back text when a comma'd ANSWER word ("1, yes" / "2, no") arrives
 * while several leads are pending, or null when the digit may act.
 *
 * An answer word names nobody, so the reply carries exactly as much
 * information as the bare digit and must pass the same ambiguity gate
 * (Bugbot, PR #2599 round 6): a bare "1" asks which lead when several
 * offers, alerts, or bookings are pending (the caller passes that combined
 * set), and a bare "2" asks when any pending lead is a spoke check, since
 * a spoke no is lead-specific. Passing on claim offers stays exempt, like
 * the bare "2": it retires the sender rather than assigning anyone, so
 * "2, no" with only claim offers pending still passes the newest. A named
 * reply, an ETA, and a pass reason are not answer words and never ask
 * here; they already say which lead or annotate the newest offer.
 */
export function answerWordAskBackText(
  digit: "1" | "2",
  text: string,
  candidates: readonly OfferCandidate[]
): string | null {
  if (!isOfferAnswerText(text) || candidates.length <= 1) return null;
  const kind = offerReplyKind(candidates);
  if (digit === "2" && kind === "claim") return null;
  return bareDigitAmbiguityText(askBackLabels(candidates), kind);
}

/**
 * Confirmation after a reply that involved more than one candidate. Sent
 * only in that case: a teammate with a single offer already knows what they
 * took, and acking every claim fleet-wide would be a new text per lead per
 * tenant. A spoke yes confirms the conversation, not ownership.
 */
export function claimAckText(label: string, kind: OfferReplyKind = "claim"): string {
  if (kind === "spoke_check") return `Got it, you spoke with ${label}.`;
  return `Got it, ${label} is yours.`;
}

/**
 * Texted back when a teammate named a lead we cannot find among the ones they
 * could still claim. Nothing is claimed: the whole point of the named form is
 * that it says WHICH lead, so failing to find it means we know less than a
 * bare "1" would have told us, not more.
 *
 * `claimedElsewhere` turns the most common cause into a straight answer: they
 * replied a few minutes after a teammate took that exact lead.
 */
export function unmatchedClaimText(
  query: string,
  labels: readonly string[],
  claimedElsewhere?: { label: string; claimedName: string },
  kind: OfferReplyKind = "claim"
): string {
  const taken = claimedElsewhere
    ? `${claimedElsewhere.label} was already claimed by ${claimedElsewhere.claimedName || "another teammate"}. `
    : kind === "claim"
      ? `I could not find "${query}" in your unclaimed leads. `
      : `I could not find "${query}" in your waiting leads. `;
  if (labels.length === 0) {
    return `${taken}You have nothing else waiting right now.`;
  }
  const still = claimedElsewhere ? "You still have" : "You have";
  // With one lead left there is no "which one" to answer, so name it in the
  // instruction and make the reply a copy-paste.
  if (labels.length === 1) {
    if (kind === "spoke_check") {
      const short = leadShortLabel(labels[0]);
      return `${taken}${still} ${labels[0]}. Reply "1, ${short}" for yes, "2, ${short}" for no.`;
    }
    if (kind === "mixed") {
      const short = leadShortLabel(labels[0]);
      return `${taken}${still} ${labels[0]}. Reply "1, ${short}" to answer for that lead.`;
    }
    return `${taken}${still} ${labels[0]}. Reply "1, ${leadShortLabel(labels[0])}" to take it.`;
  }
  if (kind === "spoke_check") {
    return (
      `${taken}${still} ${labels.length} leads waiting on a spoke check: ` +
      `${joinLabels(labels)}. Reply "1, <name>" for yes, "2, <name>" for no.`
    );
  }
  if (kind === "mixed") {
    return (
      `${taken}${still} ${labels.length} leads waiting: ${joinLabels(labels)}. ` +
      `Reply "1, <name>" to say which one you mean, "2, <name>" to pass or say no.`
    );
  }
  return (
    `${taken}${still} ${labels.length} unclaimed leads: ${joinLabels(labels)}. ` +
    `Reply "1, <name>" to say which one you are taking.`
  );
}

/**
 * Texted back when a named PASS ("2, Jane") fits more than one pending
 * lead. It must list the leads and ask for "2, <name>" again, in pass or
 * spoke wording: reusing the claim text told a teammate who meant to
 * pass to reply "1, <name>" and that the lead is theirs, so following
 * the prompt claimed the lead instead (Bugbot, PR #2599 round 3).
 */
export function ambiguousPassText(
  labels: readonly string[],
  kind: OfferReplyKind = "claim"
): string {
  if (kind === "spoke_check") {
    return (
      `Which one? ${joinLabels(labels)}. ` +
      'Reply "2, <name>" with a bit more of the name for no.'
    );
  }
  if (kind === "mixed") {
    return (
      `Which one? ${joinLabels(labels)}. ` +
      'Reply "2, <name>" with a bit more of the name to pass or say no.'
    );
  }
  return (
    `Which one? ${joinLabels(labels)}. ` +
    'Reply "2, <name>" with a bit more of the name to pass on that lead.'
  );
}

/**
 * Texted back when a named PASS ("2, Jane") matches no live offer. The
 * named form says WHICH lead, so an unmatched name must ask again with
 * the pending leads listed, never fall through to rejecting whichever
 * offer is newest: a mistyped or stale name would mark the wrong lead
 * passed or not spoken (Bugbot, PR #2599 round 3). Spoke checks ask in
 * spoke wording, like the named "1" path.
 */
export function unmatchedPassText(
  query: string,
  labels: readonly string[],
  kind: OfferReplyKind = "claim",
  claimedElsewhere?: { label: string; claimedName: string }
): string {
  const taken = claimedElsewhere
    ? `${claimedElsewhere.label} was already claimed by ${claimedElsewhere.claimedName || "another teammate"}. `
    : `I could not find "${query}" in your waiting leads. `;
  if (labels.length === 0) {
    return `${taken}You have nothing else waiting right now.`;
  }
  if (labels.length === 1) {
    const short = leadShortLabel(labels[0]);
    if (kind === "spoke_check") {
      return `${taken}You have ${labels[0]}. Reply "2, ${short}" for no.`;
    }
    if (kind === "mixed") {
      return `${taken}You have ${labels[0]}. Reply "2, ${short}" to pass or say no.`;
    }
    return `${taken}You have ${labels[0]}. Reply "2, ${short}" to pass on that lead.`;
  }
  if (kind === "spoke_check") {
    return (
      `${taken}You have ${labels.length} leads waiting on a spoke check: ` +
      `${joinLabels(labels)}. Reply "2, <name>" for no.`
    );
  }
  if (kind === "mixed") {
    return (
      `${taken}You have ${labels.length} leads waiting: ${joinLabels(labels)}. ` +
      `Reply "2, <name>" to pass or say no.`
    );
  }
  return (
    `${taken}You have ${labels.length} leads waiting: ${joinLabels(labels)}. ` +
    `Reply "2, <name>" to pass on that lead.`
  );
}
