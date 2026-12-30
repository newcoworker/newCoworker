/**
 * Owner confirmation: rewrite every conflicting location to the confirmed
 * value, through the normal versioned save paths, and undo it.
 *
 *   identity.md  - section splice via updateBusinessKnowledgeCore
 *                  (the identity editor's exact path: patch, KG extract,
 *                  vault sync), removal gate pre-approved by the owner's
 *                  confirmation.
 *   soul.md / memory.md - targeted section replacement through
 *                  patchBusinessConfig, then a vault sync.
 *   flow steps   - updateAiFlow with editSource
 *                  "knowledge-contradiction-resolution" and the resolving
 *                  owner as editActor, so the version row the snapshot
 *                  trigger writes carries who changed it (and the prior
 *                  definition stays restorable via restore_flow_version).
 *   memory facts - replaceActiveLiteralFact with the owner's confirmation
 *                  as the removal yes; the displaced fact is superseded,
 *                  not deleted.
 *   sent SMS/email - history. Never rewritten; reported as skipped so the
 *                  owner sees exactly what changed and what could not.
 *   businesses.phone - the column itself, when the business line was
 *                  not written in a document. Confirming a different
 *                  number updates the column, and undo writes the prior
 *                  number back.
 *
 * Every rewrite stores its before text in the resolution record, so the
 * undo (revertConflictResolution) can put it back through the same paths
 * and re-open the conflict. An undo refuses any location whose current
 * text moved on since the resolution, so it never clobbers an edit the
 * owner made after confirming.
 */

import { getBusiness, updateBusinessProfileFields } from "@/lib/db/businesses";
import { coerceOwnerPhoneToE164 } from "@/lib/phone/e164";
import { canonicalizePhoneConfirmation } from "./phone-confirm";
import { getBusinessConfig, patchBusinessConfig } from "@/lib/db/configs";
import { getAiFlow, updateAiFlow } from "@/lib/ai-flows/db";
import { listActiveFacts } from "@/lib/memory/graph-db";
import { replaceActiveLiteralFact, OWNER_PROVENANCE } from "@/lib/memory/graph-write";
import {
  readBusinessKnowledge,
  replaceIdentitySection,
  sectionBody,
  splitIdentitySections,
  updateBusinessKnowledgeCore
} from "@/lib/knowledge-tools/identity-sections";
import { scheduleVaultSync } from "@/lib/vps/schedule-vault-sync";
import { logger } from "@/lib/logger";
import { factValuesAgree, type ConflictValue, type DetectedConflict } from "./detect";
import {
  collapsedExcerptSpans,
  dayQualifiedExcerptSpans,
  dayQualifierForConflict,
  daySegmentOccurrenceKinds,
  daySentenceSpans,
  extractFacts,
  moneySpellings,
  plainHoursOccurrences,
  replaceExactMoneySpellings,
  type ConflictLocation,
  type ConflictLocationRef,
  type ExtractedFact,
  type MoneyValue
} from "./extract";
import {
  claimConflictResolution,
  getConflictById,
  markConflictDismissed,
  markConflictResolved,
  releaseConflictResolution,
  reopenConflict,
  type ConflictEditRecord,
  type KnowledgeConflictRow
} from "./store";

const RESOLUTION_EDIT_SOURCE = "knowledge-contradiction-resolution";

export type ResolveDeps = {
  getConflict?: typeof getConflictById;
  readKnowledge?: typeof readBusinessKnowledge;
  updateKnowledge?: typeof updateBusinessKnowledgeCore;
  readConfig?: typeof getBusinessConfig;
  patchConfig?: typeof patchBusinessConfig;
  fetchFlow?: typeof getAiFlow;
  persistFlow?: typeof updateAiFlow;
  listFacts?: typeof listActiveFacts;
  replaceFact?: typeof replaceActiveLiteralFact;
  markResolved?: typeof markConflictResolved;
  /** Dismiss ("both are right"). Production is markConflictDismissed. */
  markDismissed?: typeof markConflictDismissed;
  reopen?: typeof reopenConflict;
  claimResolution?: typeof claimConflictResolution;
  releaseResolution?: typeof releaseConflictResolution;
  scheduleVault?: typeof scheduleVaultSync;
  /** Current businesses.phone, or null when the column is empty. */
  readBusinessPhone?: (businessId: string) => Promise<string | null>;
  /**
   * Writes businesses.phone exactly as given. Confirm passes an E.164
   * number. Undo passes the prior column text, which may be free-form,
   * so this writer must not coerce or reject it.
   */
  updateBusinessPhone?: (businessId: string, phone: string) => Promise<void>;
};

export type ResolveConflictResult = {
  ok: boolean;
  conflictId: string;
  confirmedValue: string;
  edits: ConflictEditRecord[];
  message: string;
};

/** Confirmed values are short single-line strings, never empty. */
function validateConfirmedValue(raw: string): { ok: true; value: string } | { ok: false; message: string } {
  const value = raw.trim();
  if (value === "") return { ok: false, message: "Pick one of the values found, or type the current value." };
  if (value.length > 200) {
    return { ok: false, message: "The confirmed value is too long; keep it under 200 characters." };
  }
  if (/[\r\n]/.test(value)) {
    return { ok: false, message: "The confirmed value must be a single line." };
  }
  if (/[—–]/.test(value)) {
    return { ok: false, message: "The confirmed value must not contain a dash character; use a hyphen instead." };
  }
  return { ok: true, value };
}

type ResolvedDeps = Required<ResolveDeps>;

function resolveDeps(deps: ResolveDeps): ResolvedDeps {
  /* c8 ignore start -- production defaults; tests inject every dep */
  return {
    getConflict: deps.getConflict ?? getConflictById,
    readKnowledge: deps.readKnowledge ?? readBusinessKnowledge,
    updateKnowledge: deps.updateKnowledge ?? updateBusinessKnowledgeCore,
    readConfig: deps.readConfig ?? getBusinessConfig,
    patchConfig: deps.patchConfig ?? patchBusinessConfig,
    fetchFlow: deps.fetchFlow ?? getAiFlow,
    persistFlow: deps.persistFlow ?? updateAiFlow,
    listFacts: deps.listFacts ?? listActiveFacts,
    replaceFact: deps.replaceFact ?? replaceActiveLiteralFact,
    markResolved: deps.markResolved ?? markConflictResolved,
    markDismissed: deps.markDismissed ?? markConflictDismissed,
    reopen: deps.reopen ?? reopenConflict,
    claimResolution: deps.claimResolution ?? claimConflictResolution,
    releaseResolution: deps.releaseResolution ?? releaseConflictResolution,
    scheduleVault: deps.scheduleVault ?? scheduleVaultSync,
    readBusinessPhone:
      deps.readBusinessPhone ?? (async (id) => (await getBusiness(id))?.phone ?? null),
    updateBusinessPhone:
      deps.updateBusinessPhone ??
      ((id, phone) => updateBusinessProfileFields(id, { phone }))
  };
  /* c8 ignore stop */
}

/** The stale value behind one location's excerpt, as extraction reads it. */
function excerptFact(location: ConflictLocation): ExtractedFact | undefined {
  return extractFacts({
    source: location.source,
    location: location.location,
    ref: location.ref,
    text: location.excerpt
  })[0];
}

/**
 * Whether one cluster already agrees with the confirmed value: the
 * confirmed value is one of the cluster's spellings, or a fact
 * extracted from it agrees with the cluster's value by the one shared
 * agreement function (a spelling of the same price, the same hours,
 * the same policy claim). A location in such a cluster already states
 * the confirmed value in its own words, so confirming must leave it
 * alone instead of replacing it with the bare canonical fragment.
 * No raw substring fallback: a vague typed value could agree with two
 * clusters, so only the shared agreement function decides.
 */
function clusterAgreesWithConfirmedValue(
  value: ConflictValue,
  confirmedValue: string,
  kind: ExtractedFact["kind"]
): boolean {
  if (value.displayValues.includes(confirmedValue)) return true;
  const confirmedFact = extractFacts({
    source: "identity",
    location: "confirmed value",
    ref: { kind: "identity" },
    text: confirmedValue
  })[0];
  if (!confirmedFact) return false;
  return factValuesAgree(
    {
      kind,
      normalized: value.normalized,
      rangeHigh: value.rangeHigh,
      unit: value.unit
    },
    confirmedFact
  );
}

/**
 * Whether a location in an agreeing cluster may actually be left
 * alone instead of rewritten. Two cases still rewrite. A money
 * spelling is normalized, not skipped: the money path rewrites
 * "$200  /  week" to "$200/week", and the owner expects that cleanup,
 * so a price fact never takes the cluster skip. And a restatement,
 * where the confirmed value contains the stale excerpt, must run the
 * normal path so the stale-copy guard fails it instead of marking it
 * unchanged with the stale value still inside the confirmed text.
 */
function agreedLocationMayBeSkipped(
  location: ConflictLocation,
  confirmedValue: string,
  isPolicy: boolean
): boolean {
  const fact = excerptFact(location);
  if (fact && fact.kind === "price" && typeof fact.normalized === "number" && !isPolicy) {
    return false;
  }
  if (confirmedValue.includes(location.excerpt)) return false;
  return true;
}

/**
 * Replace `excerpt` with `confirmedValue` only where it states plain
 * hours: occurrences in segments naming no day. When any occurrence
 * sits in a segment naming a day, the text is returned unchanged so
 * the location fails instead of rewriting one day's hours as plain
 * hours. Round 22 (part 1): a skipped range is never rewritten,
 * even when it shares the excerpt: only the occurrences detection
 * did not skip are replaced, by offset, so "Open 9am-5pm, holidays
 * 9am-5pm." confirms to "Open 6am-7am, holidays 9am-5pm.". When
 * every occurrence is skipped there is nothing to rewrite, so the
 * text is returned unchanged and the location fails instead of
 * editing a skipped range.
 */
/**
 * The full document and the offset of a section body in it, so a
 * plain-hours occurrence is classified against the whole document
 * (round 26 item 1, Bugbot 6897gN): main hours in another section
 * still make an amenity occurrence secondary.
 */
type HoursOccurrenceContext = { fullText: string; offset: number };

function replacePlainHoursExcerpt(
  text: string,
  excerpt: string,
  confirmedValue: string,
  context?: HoursOccurrenceContext
): string {
  const occurrences = plainHoursOccurrences(text, excerpt, context);
  if (occurrences.some((found) => found.days.size > 0)) return text;
  // Round 38: splice to the raw span end, not the excerpt length.
  // The stored excerpt is collapsed, so a raw spelling can be longer
  // than it ("9am-  5pm", "9am-\n5pm"); advancing by the excerpt
  // length would leave the extra whitespace behind.
  let next = "";
  let cursor = 0;
  for (const found of occurrences) {
    if (found.skipped) continue;
    next += text.slice(cursor, found.index) + confirmedValue;
    cursor = found.end;
  }
  return next + text.slice(cursor);
}

/**
 * The offsets, within `sentence`, of the occurrences of `excerpt`
 * that state the hours for `dayQualifier` (round 10, rule 1): a
 * segment naming the day counts; a segment naming another day does
 * not; a segment naming both the day and another day does not, so an
 * identical hours string for another day is never a stale spelling
 * for this day; a segment naming no day takes the day of the nearest
 * earlier segment in the same sentence that names one, and counts
 * only when that day is the target, or when no earlier segment names
 * a day.
 */
function daySegmentExcerptOffsets(
  sentence: string,
  excerpt: string,
  dayQualifier: string,
  context?: HoursOccurrenceContext
): number[] {
  return daySegmentOccurrenceKinds(sentence, excerpt, dayQualifier, context).counts;
}

/**
 * The offsets, within `sentence`, of the occurrences of `excerpt`
 * that sit in a segment naming both `dayQualifier` and another day:
 * the stale hours are there, so the sentence is a rewrite target, but
 * no replacement can touch one day without rewriting the other, so
 * the location fails instead.
 */
function daySegmentBothDaysOffsets(
  sentence: string,
  excerpt: string,
  dayQualifier: string,
  context?: HoursOccurrenceContext
): number[] {
  return daySegmentOccurrenceKinds(sentence, excerpt, dayQualifier, context).bothDays;
}

/**
 * The offsets, within `sentence`, of the occurrences of `excerpt`
 * that sit in a day-less part whose day cannot be pinned down: the
 * days before and after it disagree and the target day is among
 * them, so no replacement can touch one day without possibly
 * rewriting the other, and the location fails instead.
 */
function daySegmentAmbiguousOffsets(
  sentence: string,
  excerpt: string,
  dayQualifier: string,
  context?: HoursOccurrenceContext
): number[] {
  return daySegmentOccurrenceKinds(sentence, excerpt, dayQualifier, context).ambiguous;
}

/**
 * Replace `excerpt` with `confirmedValue` only in the one sentence
 * that states it for `dayQualifier`, and only in the segments of that
 * sentence that do not state the same hours for a different day. When the sentence cannot be pinned down
 * (no sentence, or several sentences, carry the excerpt for that
 * day), or when an occurrence sits in a segment naming both the day
 * and another day, the text is returned unchanged so the stale-copy
 * check fails the location instead of guessing which day to rewrite.
 * Round 27 (item 1, Bugbot 6897gN): when `context` is given, the
 * occurrences are classified against the full document, so an
 * amenity occurrence in another section is not stale for that day,
 * and the whole-document one-span rule applies: when the excerpt is
 * stated for the day in more than one non-skipped span across the
 * document, the text is returned unchanged instead of guessing
 * which occurrence the stored location refers to.
 */
function replaceExcerptInDaySentence(
  text: string,
  excerpt: string,
  dayQualifier: string,
  confirmedValue: string,
  context?: HoursOccurrenceContext
): string {
  const spans = daySentenceSpans(text, excerpt, dayQualifier, context);
  if (spans.length !== 1) return text;
  if (context !== undefined) {
    // The scanned text is the whole document here, so the context
    // carries offset 0: without it the occurrences would classify
    // against their sentence alone and an amenity occurrence in
    // another section would count as a second span.
    const allSpans = daySentenceSpans(context.fullText, excerpt, dayQualifier, {
      fullText: context.fullText,
      offset: 0
    });
    if (allSpans.length !== 1) return text;
  }
  const span = spans[0] as { start: number; end: number };
  const sentence = text.slice(span.start, span.end);
  const sentenceContext =
    context === undefined
      ? undefined
      : { fullText: context.fullText, offset: context.offset + span.start };
  // An occurrence in a segment naming both the day in question and
  // another day cannot be pinned to either: replacing there would
  // rewrite the other day too, so the whole location fails instead.
  if (daySegmentBothDaysOffsets(sentence, excerpt, dayQualifier, sentenceContext).length > 0) {
    return text;
  }
  // An occurrence in a day-less part whose day cannot be pinned down
  // cannot be pinned to the day in question either: replacing there
  // might rewrite another day's hours, so the whole location fails
  // instead.
  if (daySegmentAmbiguousOffsets(sentence, excerpt, dayQualifier, sentenceContext).length > 0) {
    return text;
  }
  const offsets = daySegmentExcerptOffsets(sentence, excerpt, dayQualifier, sentenceContext);
  // Round 37: splice to the raw span end, not the excerpt length.
  // The stored excerpt is collapsed, so a raw spelling can be longer
  // than it ("9  AM to 5 PM"); advancing by the excerpt length would
  // leave the extra whitespace behind. The counts offsets are the raw
  // starts, so collapsedExcerptSpans supplies the matching raw ends.
  const counts = new Set(offsets);
  let replaced = "";
  let cursor = 0;
  for (const raw of collapsedExcerptSpans(sentence, excerpt)) {
    if (!counts.has(raw.start)) continue;
    replaced += sentence.slice(cursor, raw.start) + confirmedValue;
    cursor = raw.end;
  }
  replaced += sentence.slice(cursor);
  return text.slice(0, span.start) + replaced + text.slice(span.end);
}

/**
 * Every spelling of the stale value present in `text`. For money, the
 * exact alternate writings of the excerpt's value ("$100/week" and
 * "$100 per week" are the same value written twice); a nearby price
 * like $109/week is a different value and is left alone. For anything
 * else, the excerpt itself when present. The confirmed value itself is
 * never a stale spelling: it may be another spelling of the old value
 * and must not be flagged as a leftover.
 *
 * A policy location carries a `claim` (the cluster's canonical claim).
 * Only the stored sentence itself is ever a stale spelling: when the
 * stored span is gone from the live text, the source moved since
 * detection, or the row predates verbatim spans and holds the model's
 * paraphrase, there is nothing to rewrite here. Never re-scan the live
 * text for a sentence that states the claim: the loose word-overlap
 * match rewrote unrelated sentences in other sections. A sentence
 * that already says the confirmed value is not stale.
 *
 * With a day qualifier (round 8, lk7a), a non-money excerpt only counts
 * when a sentence states it for that day, so an identical hours string
 * for another day is not a stale spelling. Money never takes the day
 * path: a price has no day qualifier.
 */
function staleSpellingsIn(
  text: string,
  location: ConflictLocation,
  confirmedValue: string,
  claim?: string,
  dayQualifier?: string | null,
  context?: HoursOccurrenceContext,
  kind?: ExtractedFact["kind"]
): string[] {
  const fact = excerptFact(location);
  // Bugbot R8VE: when the caller knows the conflict's kind, the
  // hours and price branches gate on it, not on a fact re-extracted
  // from the excerpt. A policy sentence that merely contains a
  // day-tied time range re-extracts as hours, so gating on the
  // re-extracted fact would treat it as hours and refuse to rewrite
  // it. Callers that pass no kind (the identity and flow paths) keep
  // the re-extracted fact, as before.
  const effectiveKind = kind ?? fact?.kind;
  // A policy location's excerpt is a whole grounded sentence, not a
  // money mention: a dollar amount inside it ("Cancellation fee is
  // $50, no refunds.") is not the stale value, and the money path
  // would replace only the amount with the confirmed policy text and
  // garble the sentence. Policy locations (claim present) take the
  // sentence path below: the whole stored sentence is the stale
  // spelling, and only when it is still present verbatim. No re-scan:
  // a loose word-overlap match would rewrite unrelated sentences.
  // An excerpt that extracts no fact takes the sentence path too,
  // unless the caller supplied the conflict's kind: the hours branch
  // needs no fact, so a kind of "hours" still reaches it.
  if (claim !== undefined || (kind === undefined && !fact)) {
    return literalStaleSpellings(text, location, confirmedValue, dayQualifier, context);
  }
  if (
    effectiveKind === "price" &&
    fact?.kind === "price" &&
    typeof fact.normalized === "number"
  ) {
    return moneySpellings(
      text,
      fact.factKey,
      {
        normalized: fact.normalized,
        rangeHigh: fact.rangeHigh,
        unit: fact.unit
      } satisfies MoneyValue
    ).filter((spelling) => spelling !== confirmedValue);
  }
  // Round 10 (n80x): a plain hours conflict names no day, so only an
  // occurrence in a segment naming no day counts as a stale spelling;
  // an identical hours string stated for a day is not one. The
  // confirmed value itself is never stale. Round 22 (part 1): a
  // skipped occurrence is not one either: detection emits no fact
  // for a holidays, lunch, or similar label range, so the rewrite
  // must never touch it, and a location whose excerpt sits only in
  // skipped ranges has no stale spelling to rewrite. Round 26 (item
  // 1): the occurrence is classified against the full document when
  // context is given, so main hours in another section still make an
  // amenity occurrence secondary.
  if (effectiveKind === "hours" && !dayQualifier) {
    if (location.excerpt === confirmedValue) return [];
    // Round 38: the stale spellings are the RAW spellings of the
    // qualifying plain-hours occurrences, not the collapsed excerpt.
    // The stored excerpt is collapsed, so a raw spelling can hold
    // extra whitespace ("9am-  5pm", "9am-\n5pm") and the collapsed
    // form is not present to replace. Only occurrences in segments
    // naming no day and not skipped count, exactly as before: a
    // day-named occurrence still fails the location instead of
    // rewriting one day's hours as plain hours, and a location
    // whose excerpt sits only in skipped ranges still has no stale
    // spelling. With single spaces the raw spelling is the excerpt,
    // so exact-match behavior is unchanged.
    const spellings = new Set<string>();
    for (const found of plainHoursOccurrences(text, location.excerpt, context)) {
      if (found.days.size === 0 && !found.skipped) {
        spellings.add(text.slice(found.index, found.end));
      }
    }
    return [...spellings];
  }
  return literalStaleSpellings(text, location, confirmedValue, dayQualifier, context);
}

/**
 * The stale spelling for a non-money location: the excerpt itself, when
 * present. With a day qualifier, only when a sentence states it for
 * that day. The confirmed value itself is never stale.
 */
function literalStaleSpellings(
  text: string,
  location: ConflictLocation,
  confirmedValue: string,
  dayQualifier?: string | null,
  context?: HoursOccurrenceContext
): string[] {
  if (location.excerpt === confirmedValue) {
    // The excerpt is the value the owner picked, so it is not a stale
    // spelling on its own. A replacement clause in the same sentence
    // ("(replacing ...)", "(formerly ...)", "(was ...)", "(previously ...)")
    // still names the other value and has to be stripped, so the
    // sentence stays a rewrite target. After the clause is gone this
    // returns nothing and the post-rewrite check passes.
    if (
      !dayQualifier &&
      supersessionRewrite(text, location.excerpt, confirmedValue) !== null
    ) {
      return [location.excerpt];
    }
    return [];
  }
  if (dayQualifier) {
    // Segment-aware: an identical hours string in a segment naming
    // another day ("Sat 9am-5pm" in a weekday sentence) is not a
    // stale spelling for this day, so it neither targets the section
    // nor survives as a leftover after the rewrite. An occurrence in
    // a segment naming both this day and another day IS a stale
    // spelling, so the section is a target: the both-days guard in
    // the rewrite then fails the location instead of guessing.
    // Round 27 (item 1, Bugbot 6897gN): when `context` is given,
    // the occurrences are classified against the full document, so
    // an amenity occurrence in another section is not stale for
    // that day and the section is not a target.
    // Round 37: the stale spellings are the RAW spellings of the
    // qualifying occurrences, not the collapsed excerpt. The stored
    // excerpt is collapsed, so a raw spelling can hold extra
    // whitespace ("9  AM to 5 PM") and the collapsed form is not
    // present to replace. dayQualifiedExcerptSpans supplies the raw
    // spans; the segment-aware check decides which of them are stale
    // for this day, so the equal-set rule is unchanged: a Mon-Sat
    // occurrence is still not a rewrite target for one day alone.
    const spellings = new Set<string>();
    const qualified = dayQualifiedExcerptSpans(text, location.excerpt, dayQualifier);
    for (const span of daySentenceSpans(text, location.excerpt, dayQualifier, context)) {
      const sentence = text.slice(span.start, span.end);
      const sentenceContext =
        context === undefined
          ? undefined
          : { fullText: context.fullText, offset: context.offset + span.start };
      const starts = new Set([
        ...daySegmentExcerptOffsets(sentence, location.excerpt, dayQualifier, sentenceContext),
        ...daySegmentBothDaysOffsets(sentence, location.excerpt, dayQualifier, sentenceContext),
        ...daySegmentAmbiguousOffsets(sentence, location.excerpt, dayQualifier, sentenceContext)
      ]);
      for (const raw of qualified) {
        if (
          raw.start >= span.start &&
          raw.start < span.end &&
          starts.has(raw.start - span.start)
        ) {
          spellings.add(text.slice(raw.start, raw.end));
        }
      }
    }
    return [...spellings];
  }
  // Round 37: the stale spellings are the raw spellings the stored
  // excerpt matches in this text, not the collapsed excerpt itself.
  // A phone written "480\n555-0199" or "480  555-0199" is a stale
  // copy the exact includes never sees, so the caller replaces the
  // raw spelling and the leftover check sees it too. With single
  // spaces the raw spelling is the excerpt, so exact-match behavior
  // is unchanged.
  const spellings = new Set<string>();
  for (const raw of collapsedExcerptSpans(text, location.excerpt)) {
    spellings.add(text.slice(raw.start, raw.end));
  }
  return [...spellings];
}

const SUPERSESSION_LEAD = /^(?:replacing|formerly|previously|was)\b/i;

type TextSpan = { start: number; end: number };

/** End index just after the matching close paren, or null when it never closes. */
function readParenGroup(text: string, open: number): number | null {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return null;
}

function supersessionFacts(text: string): ExtractedFact[] {
  return extractFacts({
    source: "identity",
    location: "supersession",
    ref: { kind: "identity" },
    text
  });
}

/**
 * Whether `clause` names this location's excerpt, the confirmed value,
 * or another value of that same kind. An hours clause is not a phone
 * clause. "replacing the filter" names none of those and is left alone.
 */
function clauseCarriesValue(clause: string, excerpt: string, confirmed: string): boolean {
  if (collapsedExcerptSpans(clause, excerpt).length > 0) return true; // pragma: allowlist secret
  if (confirmed !== excerpt && collapsedExcerptSpans(clause, confirmed).length > 0) {
    return true; // pragma: allowlist secret
  }
  const kinds = new Set([
    ...supersessionFacts(excerpt).map((fact) => fact.kind),
    ...supersessionFacts(confirmed).map((fact) => fact.kind)
  ]);
  return supersessionFacts(clause).some((fact) => kinds.has(fact.kind));
}

/**
 * End of the value written against a bare replacing, formerly, or
 * previously keyword. Only whitespace, "with" or "by", and a leading
 * +1 may sit between the keyword and the value, and the search stops
 * at the end of the sentence. "replacing +1 (480) 555-8192" counts.
 * "Previously we offered free estimates. Call (480) 555-0199" does not.
 */
/** A period between digits is a decimal or a dotted number, not a new sentence. */
function endsSentence(text: string, index: number): boolean {
  const ch = text[index] as string;
  if (ch === ".") {
    const before = text.charAt(index - 1);
    const after = text.charAt(index + 1);
    if (before >= "0" && before <= "9" && after >= "0" && after <= "9") return false;
  }
  return /[.!?\n]/.test(ch);
}

function adjacentBareValueEnd(text: string, keywordEnd: number): number | null {
  let limit = keywordEnd;
  while (limit < text.length && !endsSentence(text, limit)) limit += 1;
  const window = text.slice(keywordEnd, limit);
  const adjacent = /^[\s,]*(?:(?:with|by)\b\s*)?(?:\+?1[\s-]*)?$/i;
  for (const fact of supersessionFacts(window)) {
    const span = collapsedExcerptSpans(window, fact.displayValue)[0] as {
      start: number;
      end: number;
    };
    if (!adjacent.test(window.slice(0, span.start))) continue;
    return keywordEnd + span.end;
  }
  return null;
}

/**
 * Dropping `span` must not erase the confirmed value. It may sit
 * outside the clause, or only inside it when exactly one other value
 * remains outside to take its place. A clause that is the only copy,
 * or that also swallows the confirmed value later in the sentence, stays.
 */
function strippingKeepsConfirmed(text: string, span: TextSpan, confirmed: string): boolean {
  const outside = text.slice(0, span.start) + text.slice(span.end);
  if (outside.includes(confirmed) || collapsedExcerptSpans(outside, confirmed).length > 0) {
    return true; // pragma: allowlist secret
  }
  return soleOtherFactDisplay(outside, confirmed) !== null;
}

/**
 * Spans of replacement clauses to drop: "(replacing ...)", "(formerly
 * ...)", "(was ...)", "(previously ...)", and the same words without
 * parentheses. A bare keyword covers only a value sitting against it, in the
 * same sentence, not the prose or the next sentence. A leading space is included
 * so the sentence does not keep a double gap. Nested parentheses (a
 * phone written "(480)") stay inside the clause.
 */
function supersessionSpans(text: string, excerpt: string, confirmed: string): TextSpan[] {
  const spans: TextSpan[] = [];
  const covered = (index: number): boolean =>
    spans.some((span) => index >= span.start && index < span.end);
  const pushIfSafe = (start: number, end: number): void => {
    const span = { start, end };
    if (!strippingKeepsConfirmed(text, span, confirmed)) return;
    spans.push(span);
  };
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "(") continue;
    const end = readParenGroup(text, i);
    if (end === null) continue;
    const inner = text.slice(i + 1, end - 1).trim();
    if (!SUPERSESSION_LEAD.test(inner)) continue;
    if (!clauseCarriesValue(inner, excerpt, confirmed)) continue;
    const start = i > 0 && text[i - 1] === " " ? i - 1 : i;
    // A clause at the start of the sentence leaves the space that
    // followed it ("(replacing 1) James" -> "James").
    const close = start === i && text[end] === " " ? end + 1 : end;
    pushIfSafe(start, close);
    i = end - 1;
  }
  const bare = /\b(?:replacing|formerly|previously)\b/gi;
  let match: RegExpExecArray | null;
  while ((match = bare.exec(text)) !== null) {
    if (covered(match.index)) continue;
    const valueEnd = adjacentBareValueEnd(text, match.index + match[0].length);
    if (valueEnd === null) continue;
    const phrase = text.slice(match.index, valueEnd);
    if (!clauseCarriesValue(phrase, excerpt, confirmed)) continue;
    const start = match.index > 0 && text[match.index - 1] === " " ? match.index - 1 : match.index;
    pushIfSafe(start, valueEnd);
  }
  return spans.sort((a, b) => a.start - b.start);
}

function tidySupersessionWhitespace(text: string): string {
  return text
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([.,;!?])/g, "$1")
    .replace(/^\s*[,;]\s*/, "");
}

/**
 * The one other phone, price, or address still in `text` after the
 * clause was removed, when it is not the confirmed value. Two or more
 * leftovers are not guessed at.
 */
function soleOtherFactDisplay(text: string, confirmed: string): string | null {
  const kinds = new Set(supersessionFacts(confirmed).map((fact) => fact.kind));
  const displays = [
    ...new Set(
      supersessionFacts(text)
        .filter((fact) => kinds.has(fact.kind))
        .map((fact) => fact.displayValue)
    )
  ].filter((display) => display !== confirmed && collapsedExcerptSpans(text, display).length > 0);
  if (displays.length !== 1) return null;
  return displays[0] as string;
}

/**
 * Strip a replacement clause and leave one clean sentence that states
 * `confirmed`. Returns null when the text has no such clause, so the
 * ordinary spelling replace runs instead.
 *
 * "James's contact number is +852 9123 0607 (replacing +1 (480) 555-8192)"
 * becomes "James's contact number is +852 9123 0607" when the owner
 * keeps the Hong Kong number, and "James's contact number is (480)
 * 555-8192" when the owner picks the US number. The number inside the
 * clause is removed with the clause, not spliced into "replacing +1".
 */
function supersessionRewrite(text: string, excerpt: string, confirmed: string): string | null {
  const spans = supersessionSpans(text, excerpt, confirmed);
  if (spans.length === 0) return null;
  let next = text;
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const span = spans[i] as TextSpan;
    next = next.slice(0, span.start) + next.slice(span.end);
  }
  next = tidySupersessionWhitespace(next);
  if (excerpt !== confirmed) {
    const replaced = replaceAllCollapsedExcerpts(next, excerpt, confirmed);
    if (replaced !== null) next = tidySupersessionWhitespace(replaced);
  }
  if (!next.includes(confirmed)) {
    const other = soleOtherFactDisplay(next, confirmed) as string;
    next = tidySupersessionWhitespace(replaceAllCollapsedExcerpts(next, other, confirmed) as string);
  }
  return next;
}

/**
 * Replace every stale spelling in `text` with the confirmed value.
 * Money values replace only whole money mentions that are exact
 * spellings of the stale value, so a range, decimal, or
 * thousands-separated amount that merely contains the stale digits
 * is left alone ("$50-$100/week", "$100.50", "$100,000"). Anything
 * else rewrites through the collapsed-excerpt spans, so only complete
 * spellings are replaced.
 *
 * A sentence that states both values in a replacement clause is
 * cleaned first: the clause is dropped and the sentence keeps only
 * the confirmed value. Day-qualified hours skip that path.
 */
function replaceStaleSpellings(
  text: string,
  location: ConflictLocation,
  confirmedValue: string,
  claim?: string,
  dayQualifier?: string | null,
  context?: HoursOccurrenceContext
): string {
  // A replacement clause is removed before any spelling splice, so the
  // confirmed value is not written into "(replacing +1 ...)". Day
  // qualified hours keep their own sentence pin and skip this.
  if (!dayQualifier) {
    const cleaned = supersessionRewrite(text, location.excerpt, confirmedValue);
    if (cleaned !== null) return cleaned;
  }
  const fact = excerptFact(location);
  // Same guard as staleSpellingsIn: a policy location never takes the
  // money path, even when its sentence holds a dollar amount.
  if (
    fact &&
    fact.kind === "price" &&
    typeof fact.normalized === "number" &&
    claim === undefined
  ) {
    return replaceExactMoneySpellings(
      text,
      fact.factKey,
      {
        normalized: fact.normalized,
        rangeHigh: fact.rangeHigh,
        unit: fact.unit
      } satisfies MoneyValue,
      confirmedValue
    );
  }
  // Round 8 (lk7a): with a day qualifier, replace only in the one
  // sentence stating the excerpt for that day, never every identical
  // hours string in the section. When the sentence cannot be pinned
  // down the text is returned unchanged, so the stale-copy check fails
  // the location instead of guessing which day to rewrite.
  if (dayQualifier) {
    return replaceExcerptInDaySentence(
      text,
      location.excerpt,
      dayQualifier,
      confirmedValue,
      context
    );
  }
  // Round 10 (n80x): a plain hours conflict rewrites only occurrences
  // in segments naming no day; when any occurrence names a day the
  // text is returned unchanged so the location fails instead of
  // rewriting one day's hours as plain hours.
  if (claim === undefined && fact?.kind === "hours") {
    return replacePlainHoursExcerpt(text, location.excerpt, confirmedValue, context);
  }
  // Bugbot bRBp: rewrite through the collapsed-excerpt spans, not a
  // split/join on the raw spelling: a split/join also rewrites the
  // spelling where it sits inside a longer token ("602-555-0100"
  // inside "602-555-01001", "100 Main St" inside "100 Main Street"),
  // and the leftover check then passes because the longer token never
  // matched the excerpt. collapsedExcerptSpans refuses a prefix or
  // suffix of a longer spelling, so splicing to its spans rewrites
  // only complete spellings.
  /* c8 ignore next -- unreachable by construction: every caller only
     reaches this path for a section the stale-spelling check already
     matched, so a spelling is always present; the fallback is a
     seatbelt, not a branch. */
  return replaceAllCollapsedExcerpts(text, location.excerpt, confirmedValue) ?? text;
}

/** Whether any stale spelling of this location still survives in `text`. */
function hasStaleSpelling(
  text: string,
  location: ConflictLocation,
  confirmedValue: string,
  claim?: string,
  dayQualifier?: string | null,
  context?: HoursOccurrenceContext,
  kind?: ExtractedFact["kind"]
): boolean {
  return (
    staleSpellingsIn(text, location, confirmedValue, claim, dayQualifier, context, kind).length > 0
  );
}

/**
 * A rewrite record for a spot that already says the confirmed value.
 * There is no prior edit record for this spot on the retry path, so
 * inventing a before by swapping the confirmed value back to the
 * excerpt would hand the undo a lie: it would overwrite occurrences
 * the owner wrote themselves. Record it as skipped instead; the undo
 * leaves the spot alone.
 */
function alreadyConfirmedEdit(
  location: ConflictLocation,
  currentText: string
): ConflictEditRecord {
  return {
    location: location.location,
    source: location.source,
    before: currentText,
    after: currentText,
    status: "skipped",
    reason: "This spot already says the confirmed value, so there was nothing to rewrite.",
    ref: location.ref
  };
}

/**
 * A rewrite record for a spot whose cluster already agrees with the
 * confirmed value (round 8, lmSG): the spot states the confirmed claim
 * in its own words, so replacing it with the bare canonical fragment
 * would garble it. Recorded as unchanged, with no undo entry: the
 * before and after are the stored excerpt, and revert only touches
 * "rewritten" edits.
 */
function unchangedEdit(location: ConflictLocation, reason: string): ConflictEditRecord {
  return {
    location: location.location,
    source: location.source,
    before: location.excerpt,
    after: location.excerpt,
    status: "unchanged",
    reason,
    ref: location.ref
  };
}

function failedEdit(location: ConflictLocation, reason: string): ConflictEditRecord {
  return {
    location: location.location,
    source: location.source,
    before: location.excerpt,
    after: location.excerpt,
    status: "failed",
    reason,
    ref: location.ref
  };
}

/**
 * Whether `text` states `excerpt` for `dayQualifier` in a segment
 * naming both that day and another day: the stale hours are there,
 * but no replacement can touch one day without rewriting the other.
 */
function excerptSitsInBothDaysSegment(
  text: string,
  excerpt: string,
  dayQualifier: string,
  context?: HoursOccurrenceContext
): boolean {
  return daySentenceSpans(text, excerpt, dayQualifier, context).some((span) =>
    daySegmentBothDaysOffsets(
      text.slice(span.start, span.end),
      excerpt,
      dayQualifier,
      context === undefined
        ? undefined
        : { fullText: context.fullText, offset: context.offset + span.start }
    ).length > 0
  );
}

/**
 * Whether `text` states `excerpt` for `dayQualifier` in a day-less
 * part whose day cannot be pinned down: the stale hours are there,
 * but no replacement can touch one day without possibly rewriting
 * the other.
 */
function excerptSitsInAmbiguousSegment(
  text: string,
  excerpt: string,
  dayQualifier: string,
  context?: HoursOccurrenceContext
): boolean {
  return daySentenceSpans(text, excerpt, dayQualifier, context).some((span) =>
    daySegmentAmbiguousOffsets(
      text.slice(span.start, span.end),
      excerpt,
      dayQualifier,
      context === undefined
        ? undefined
        : { fullText: context.fullText, offset: context.offset + span.start }
    ).length > 0
  );
}

/**
 * The failure reason when a rewrite leaves a stale copy behind: when
 * the stale hours sit in a segment naming two days, say so, so the
 * owner sees why the spot cannot be fixed automatically instead of
 * being told the source moved.
 */
function staleCopyFailureReason(
  before: string,
  location: ConflictLocation,
  dayQualifier?: string | null,
  context?: HoursOccurrenceContext
): string {
  if (
    dayQualifier &&
    excerptSitsInBothDaysSegment(before, location.excerpt, dayQualifier, context)
  ) {
    return "The hours sit in a segment naming two days, so the spot cannot be rewritten for one day alone and was left unchanged.";
  }
  if (
    dayQualifier &&
    excerptSitsInAmbiguousSegment(before, location.excerpt, dayQualifier, context)
  ) {
    return "The hours sit in a part whose day cannot be pinned down, so the spot cannot be rewritten for one day alone and was left unchanged.";
  }
  return "A stale copy of the old value remains, so this spot was left unchanged.";
}

/**
 * The failure reason when a rewrite finds no target at all (issue
 * #2348): when every occurrence of an hours excerpt sits in a range
 * the editor skips (holidays, lunch, by appointment, and the like),
 * the source did not move, so say those hours cannot be edited
 * automatically instead of claiming the text moved. A really-moved
 * excerpt (no occurrence left), a mix that includes a non-skipped
 * occurrence, and a non-hours excerpt keep the caller's moved
 * message. Occurrences classify against the full document when a
 * context is given, exactly as the stale-spelling search did, so an
 * amenity occurrence made secondary by main hours elsewhere still
 * counts as skipped.
 */
function noTargetFailureReason(
  texts: Array<{ text: string; context?: HoursOccurrenceContext }>,
  location: ConflictLocation,
  movedReason: string
): string {
  if (excerptFact(location)?.kind !== "hours") return movedReason;
  const occurrences = texts.flatMap(({ text, context }) =>
    plainHoursOccurrences(text, location.excerpt, context)
  );
  if (occurrences.length > 0 && occurrences.every((found) => found.skipped)) {
    return "The hours sit in a range that can't be edited automatically, so this spot was left unchanged.";
  }
  return movedReason;
}

function skippedEdit(location: ConflictLocation, reason: string): ConflictEditRecord {
  return {
    location: location.location,
    source: location.source,
    before: location.excerpt,
    after: location.excerpt,
    status: "skipped",
    reason,
    ref: location.ref
  };
}

/**
 * The full document rebuilt from its sections, with each section
 * body's offset in it, in the same order as the sections (round 26
 * item 1, Bugbot 6897gN): a plain-hours occurrence is classified
 * against the whole document, so main hours in another section still
 * make an amenity occurrence secondary. The rebuild uses "## "
 * headings: the heading level is lost in the read (heading text
 * only), and headings hold no hours ranges, so the classification is
 * identical either way. Sections join with "\n", matching the
 * splitter's reassembly.
 */
function documentAndBodyOffsets(
  sections: Array<{ heading: string | null; content: string }>
): { fullText: string; bodyOffsets: number[] } {
  const parts: string[] = [];
  const bodyOffsets: number[] = [];
  let cursor = 0;
  for (const section of sections) {
    const fullContent =
      section.heading === null ? section.content : `## ${section.heading}\n${section.content}`;
    bodyOffsets.push(cursor + (fullContent.length - section.content.length));
    parts.push(fullContent);
    cursor += fullContent.length + 1;
  }
  return { fullText: parts.join("\n"), bodyOffsets };
}

/**
 * Rewrite every section of identity.md that still states the stale
 * value, in every spelling of it. One record per rewritten section, so
 * an undo can put each section back through the same splice.
 */
async function rewriteIdentityLocation(
  businessId: string,
  location: ConflictLocation,
  confirmedValue: string,
  deps: ResolvedDeps,
  claim?: string,
  clusterAgrees?: boolean,
  dayQualifier?: string | null
): Promise<ConflictEditRecord[]> {
  const read = await deps.readKnowledge(businessId);
  const sections = read.sections;
  // Round 26 (item 1): classify each section's occurrences against
  // the whole document, so main hours in another section still make
  // an amenity occurrence secondary. A section's index is its
  // position in the read, so bodyOffsets[target.index] is its offset.
  const { fullText, bodyOffsets } = documentAndBodyOffsets(sections);
  const targets = sections.filter(
    (section, index) =>
      staleSpellingsIn(section.content, location, confirmedValue, claim, dayQualifier, {
        fullText,
        offset: bodyOffsets[index]
      }).length > 0
  );
  if (targets.length === 0) {
    const already = sections.find((section) => section.content.includes(confirmedValue));
    if (already) return [alreadyConfirmedEdit(location, already.content)];
    return [
      failedEdit(
        location,
        noTargetFailureReason(
          sections.map((section, index) => ({
            text: section.content,
            context: { fullText, offset: bodyOffsets[index] }
          })),
          location,
          "The source sentence moved since detection, so this edit couldn't apply automatically and the spot was left unchanged."
        )
      )
    ];
  }
  // Round 8 (lmSG): the cluster already agrees, and a target section
  // proves the live text still carries the excerpt, so this spot states
  // the confirmed value in its own words. Leave it alone; a moved spot
  // has no target and fails above instead of being marked unchanged.
  // A replacement clause still naming the other value is not "already
  // agreed": the clause has to come off or the old number stays.
  if (
    clusterAgrees &&
    !targets.some(
      (target) => supersessionRewrite(target.content, location.excerpt, confirmedValue) !== null
    )
  ) {
    return [
      unchangedEdit(
        location,
        "This spot already agrees with the confirmed value, so there was nothing to rewrite."
      )
    ];
  }
  // Plan every section first: a stale copy that survives the rewrite
  // (a spelling the finder cannot match) fails the whole location
  // before anything is written, so the conflict is never marked
  // resolved while a stale copy remains.
  const planned: Array<{
    index: number;
    heading: string | null;
    occurrence: number;
    before: string;
    after: string;
  }> = [];
  for (const target of targets) {
    const before = target.content;
    const offset = bodyOffsets[target.index];
    const context = { fullText, offset };
    const after = replaceStaleSpellings(before, location, confirmedValue, claim, dayQualifier, context);
    // The post-rewrite stale check classifies the planned text
    // against the document with this section's planned edit spliced
    // in, so the offsets stay exact.
    const afterFullText =
      fullText.slice(0, offset) + after + fullText.slice(offset + before.length);
    if (
      hasStaleSpelling(after, location, confirmedValue, claim, dayQualifier, {
        fullText: afterFullText,
        offset
      })
    ) {
      return [
        failedEdit(
          location,
          staleCopyFailureReason(before, location, dayQualifier, { fullText, offset })
        )
      ];
    }
    planned.push({
      index: target.index,
      heading: target.heading,
      occurrence: headingOccurrence(sections, target.index, target.heading),
      before,
      after
    });
  }
  const records: ConflictEditRecord[] = [];
  for (const plan of planned) {
    let result: Awaited<ReturnType<typeof updateBusinessKnowledgeCore>>;
    try {
      result = await deps.updateKnowledge(businessId, {
        mode: "replace",
        sectionIndex: plan.index,
        content: plan.after,
        confirmRemoval: true
      });
    } catch (error) {
      // Round 12 (rvLF): a throw while writing a later section must
      // not discard the sections already written: return the records
      // so far with a failed record appended, so the rollback can put
      // the written sections back.
      const message = error instanceof Error ? error.message : String(error);
      records.push(failedEdit(location, `The knowledge save could not be written: ${message}.`));
      return records;
    }
    if (!result.ok) {
      records.push(
        failedEdit(location, `The knowledge save refused the edit: ${result.message}`)
      );
      return records;
    }
    records.push({
      location: location.location,
      source: location.source,
      before: plan.before,
      after: plan.after,
      status: "rewritten",
      // Round 33 (Bugbot c7A-feV): record the section's heading plus
      // which occurrence of that heading it was, so the undo finds the
      // same section even when an insert or delete before it shifts
      // every position. The index alone is a position in document
      // order and does not survive a shift.
      ref: withSectionIdentity(location.ref, plan.index, plan.heading, plan.occurrence)
    });
  }
  return records;
}

/**
 * Rewrite every section of soul.md / memory.md that still states the
 * stale value, in every spelling of it, then patch once. One record
 * per rewritten section.
 */
async function rewriteDocLocation(
  businessId: string,
  location: ConflictLocation,
  confirmedValue: string,
  field: "soul_md" | "memory_md",
  deps: ResolvedDeps,
  claim?: string,
  clusterAgrees?: boolean,
  dayQualifier?: string | null
): Promise<ConflictEditRecord[]> {
  const config = await deps.readConfig(businessId);
  const doc = config?.[field] ?? "";
  const sections = splitIdentitySections(doc);
  // Round 26 (item 1): classify each section's occurrences against
  // the whole document, so main hours in another section still make
  // an amenity occurrence secondary. The rebuild is classification-
  // equivalent to the real document (see documentAndBodyOffsets).
  const { fullText, bodyOffsets } = documentAndBodyOffsets(
    sections.map((section) => ({ heading: section.heading, content: sectionBody(section) }))
  );
  const targets = sections.filter(
    (section, index) =>
      staleSpellingsIn(sectionBody(section), location, confirmedValue, claim, dayQualifier, {
        fullText,
        offset: bodyOffsets[index]
      }).length > 0
  );
  if (targets.length === 0) {
    const already = sections.find((section) => sectionBody(section).includes(confirmedValue));
    if (already) {
      return [alreadyConfirmedEdit(location, sectionBody(already))];
    }
    return [
      failedEdit(
        location,
        noTargetFailureReason(
          sections.map((section, index) => ({
            text: sectionBody(section),
            context: { fullText, offset: bodyOffsets[index] }
          })),
          location,
          "The text moved since detection, so this spot was left unchanged."
        )
      )
    ];
  }
  // Round 8 (lmSG): the cluster already agrees, and a target section
  // proves the live text still carries the excerpt, so this spot states
  // the confirmed value in its own words. Leave it alone; a moved spot
  // has no target and fails above instead of being marked unchanged.
  // A replacement clause still naming the other value is not "already
  // agreed": the clause has to come off or the old number stays.
  if (
    clusterAgrees &&
    !targets.some(
      (target) =>
        supersessionRewrite(sectionBody(target), location.excerpt, confirmedValue) !== null
    )
  ) {
    return [
      unchangedEdit(
        location,
        "This spot already agrees with the confirmed value, so there was nothing to rewrite."
      )
    ];
  }
  // Same splice the identity editor uses: one section's body swapped, the
  // heading and every other section preserved verbatim. Every touched
  // section is spliced in memory first, so a stale copy that survives
  // the rewrite fails the location before anything is written.
  let next = doc;
  const planned: Array<{
    index: number;
    heading: string | null;
    occurrence: number;
    before: string;
    after: string;
  }> = [];
  for (const target of targets) {
    const before = sectionBody(target);
    const offset = bodyOffsets[target.index];
    const context = { fullText, offset };
    const after = replaceStaleSpellings(before, location, confirmedValue, claim, dayQualifier, context);
    // The post-rewrite stale check classifies the planned text
    // against the document with this section's planned edit spliced
    // in, so the offsets stay exact.
    const afterFullText =
      fullText.slice(0, offset) + after + fullText.slice(offset + before.length);
    if (
      hasStaleSpelling(after, location, confirmedValue, claim, dayQualifier, {
        fullText: afterFullText,
        offset
      })
    ) {
      return [
        failedEdit(
          location,
          staleCopyFailureReason(before, location, dayQualifier, { fullText, offset })
        )
      ];
    }
    const spliced = replaceIdentitySection(next, { index: target.index }, after);
    if (!spliced.ok) {
      return [failedEdit(location, `The document save refused the edit: ${spliced.message}`)];
    }
    next = spliced.next;
    planned.push({
      index: target.index,
      heading: target.heading,
      occurrence: headingOccurrence(sections, target.index, target.heading),
      before,
      after
    });
  }
  await deps.patchConfig(businessId, { [field]: next });
  return planned.map(({ index, heading, occurrence, before, after }) => ({
    location: location.location,
    source: location.source,
    before,
    after,
    status: "rewritten",
    // Round 33 (Bugbot c7A-feV): record the section's heading plus
    // which occurrence of that heading it was, so the undo finds the
    // same section even when an insert or delete before it shifts
    // every position. The index alone is a position in document
    // order and does not survive a shift.
    ref: withSectionIdentity(location.ref, index, heading, occurrence)
  }));
}

async function rewriteFlowLocation(
  businessId: string,
  location: ConflictLocation,
  confirmedValue: string,
  actor: string,
  deps: ResolvedDeps,
  claim?: string,
  clusterAgrees?: boolean,
  dayQualifier?: string | null
): Promise<ConflictEditRecord[]> {
  const ref = location.ref;
  /* c8 ignore next 3 -- unreachable by construction: rewriteLocation only
     calls this for flow refs, so the guard is a seatbelt, not a branch. */
  if (ref.kind !== "flow") {
    return [failedEdit(location, "This location is not a flow step.")];
  }
  const flow = await deps.fetchFlow(businessId, ref.flowId);
  if (!flow) {
    // A deleted automation has nothing left to rewrite; skipping it
    // must not fail the whole confirm.
    return [
      skippedEdit(location, "The automation was deleted, so there was nothing to rewrite.")
    ];
  }
  const definition = JSON.parse(JSON.stringify(flow.definition)) as {
    steps?: Array<Record<string, unknown>>;
  };
  const step = (definition.steps ?? []).find((candidate) => candidate.id === ref.stepId);
  if (!step || typeof step[ref.field] !== "string") {
    return [failedEdit(location, "The step moved since detection, so this spot was left unchanged.")];
  }
  const before = step[ref.field] as string;
  if (staleSpellingsIn(before, location, confirmedValue, claim, dayQualifier).length === 0) {
    if (before.includes(confirmedValue)) {
      return [alreadyConfirmedEdit(location, before)];
    }
    return [
      failedEdit(
        location,
        noTargetFailureReason(
          [{ text: before }],
          location,
          "The text moved since detection, so this spot was left unchanged."
        )
      )
    ];
  }
  // Round 8 (lmSG): the cluster already agrees, and a stale spelling
  // proves the live step still carries the excerpt, so this spot states
  // the confirmed value in its own words. Leave it alone; a deleted
  // automation skips above, and a moved step fails above, instead of
  // being marked unchanged. A replacement clause still naming the other
  // value is rewritten so the old number does not stay in the step.
  if (clusterAgrees && supersessionRewrite(before, location.excerpt, confirmedValue) === null) {
    return [
      unchangedEdit(
        location,
        "This spot already agrees with the confirmed value, so there was nothing to rewrite."
      )
    ];
  }
  const after = replaceStaleSpellings(before, location, confirmedValue, claim, dayQualifier);
  if (hasStaleSpelling(after, location, confirmedValue, claim, dayQualifier)) {
    return [
      failedEdit(location, staleCopyFailureReason(before, location, dayQualifier))
    ];
  }
  step[ref.field] = after;
  await deps.persistFlow({
    businessId,
    id: ref.flowId,
    definition,
    editSource: RESOLUTION_EDIT_SOURCE,
    editActor: actor
  });
  return [
    {
      location: location.location,
      source: location.source,
      before,
      after,
      status: "rewritten",
      ref: location.ref
    }
  ];
}

/**
 * Whether `text` holds a spelling of the stored `excerpt`: the excerpt
 * is collapsed, so the raw spelling can hold extra spaces or a line
 * break ("480  555-0199", "480\n555-0199") and an exact includes
 * misses it. collapsedExcerptSpans supplies the raw spans.
 */
function holdsCollapsedExcerpt(text: string, excerpt: string): boolean {
  return collapsedExcerptSpans(text, excerpt).length > 0;
}

/**
 * Replace every raw spelling of `excerpt` in `text` with
 * `replacement`, splicing each to its raw span end, not the excerpt
 * length. The stored excerpt is collapsed, so the raw spellings can
 * be longer than it; an exact replace would miss them or leave the
 * extra whitespace behind. A fact can state the stale value twice
 * ("Call 480 555-0199 or 480 555-0199"), so every spelling is
 * replaced: replacing only the first would leave the second stale
 * copy live while the conflict is marked resolved. Returns null
 * when the text holds no spelling of the excerpt.
 */
function replaceAllCollapsedExcerpts(
  text: string,
  excerpt: string,
  replacement: string
): string | null {
  const spans = collapsedExcerptSpans(text, excerpt);
  if (spans.length === 0) return null;
  let next = text;
  // Splice from the end so earlier span offsets stay valid.
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const span = spans[i] as { start: number; end: number };
    // Bugbot R8VE: the stored excerpt drops a trailing sentence
    // terminator, so a confirmed sentence ending in the same
    // terminator would double it ("...anytime.."). Skip the source
    // terminator when the replacement already ends with it; any
    // other following character is kept.
    const after = next[span.end];
    const end =
      after !== undefined && ".!?".includes(after) && replacement.endsWith(after)
        ? span.end + 1
        : span.end;
    next = next.slice(0, span.start) + replacement + next.slice(end);
  }
  return next;
}

/**
 * Replace `excerpt` with `confirmedValue` only where it states plain
 * hours in a memory fact: occurrences in segments naming no day and
 * not skipped. A day-tied copy is never rewritten as plain hours,
 * and a skipped range (holidays, lunch) is never rewritten either.
 * Unlike replacePlainHoursExcerpt, which returns the text unchanged
 * when any occurrence names a day (so the identity/flow location
 * fails), a memory fact rewrites the undayed copies and leaves the
 * day-tied ones alone: the fact's plain hours are the ones being
 * confirmed, and the day-tied copies are different facts. Returns
 * null when no occurrence states plain hours, so the caller can
 * leave the field alone instead of rewriting the wrong day.
 * Bugbot PBBg. Bugbot R8VQ: `context` carries the combined document
 * detection scans (object_value plus source_text), so an amenity
 * range is not rewritten as plain hours when the main hours live in
 * the other field.
 */
function replacePlainHoursFactExcerpt(
  text: string,
  excerpt: string,
  confirmedValue: string,
  context?: HoursOccurrenceContext
): string | null {
  const occurrences = plainHoursOccurrences(text, excerpt, context);
  const plain = occurrences.filter((found) => found.days.size === 0 && !found.skipped);
  if (plain.length === 0) return null;
  // Splice to the raw span end, not the excerpt length: the stored
  // excerpt is collapsed, so a raw spelling can be longer than it.
  let next = "";
  let cursor = 0;
  for (const found of plain) {
    next += text.slice(cursor, found.index) + confirmedValue;
    cursor = found.end;
  }
  return next + text.slice(cursor);
}

/**
 * Replace the stale price with `confirmedValue` only where it states
 * an exact money spelling in a memory fact, through
 * replaceExactMoneySpellings. A range, decimal, or thousands-separated
 * amount that merely contains the stale digits is a different value,
 * not a spelling of the stale price, so it is left alone. Returns
 * null when no exact spelling is present, so the caller can leave
 * the field alone instead of rewriting the wrong amount. Lupe R2ZK.
 * The caller only passes a numeric price fact (fact.kind "price"
 * with a numeric normalized), so there is no guard here to cover.
 */
function replaceExactMoneyFactExcerpt(
  text: string,
  factKey: string,
  target: MoneyValue,
  confirmedValue: string
): string | null {
  if (moneySpellings(text, factKey, target).length === 0) return null;
  return replaceExactMoneySpellings(text, factKey, target, confirmedValue);
}

/**
 * Replace the occurrences of `excerpt` in `text` that state it for
 * `dayQualifier` with `replacement`, through
 * replaceExcerptInDaySentence. Returns null when the text holds no
 * occurrence for that day (or the day cannot be pinned down), so
 * the caller can leave the field alone instead of rewriting the
 * wrong day's range.
 */
function replaceDayQualifiedCollapsedExcerpt(
  text: string,
  excerpt: string,
  dayQualifier: string,
  replacement: string
): string | null {
  const next = replaceExcerptInDaySentence(text, excerpt, dayQualifier, replacement);
  return next === text ? null : next;
}

/**
 * Rewrite one fact field (object_value or source_text) for the
 * confirmed value. With a day qualifier only the occurrences that
 * state the excerpt for that day are rewritten; without one every
 * raw spelling of the excerpt is rewritten, except a plain hours
 * fact, which rewrites only the occurrences stating plain hours
 * (Bugbot PBBg), and a price fact, which rewrites only exact money
 * spellings (Lupe R2ZK). Returns null when the field holds no occurrence
 * the rewrite can target. `kind` is the conflict's kind: the hours
 * and price branches gate on it, not on a fact re-extracted from the
 * excerpt (Bugbot R8VE), so a policy sentence that merely contains a
 * day-tied range takes the plain rewrite path. The confirm loop always
 * supplies it; the parameter is optional only because it follows the
 * optional day qualifier. `context` classifies hours occurrences
 * against the combined fact document (Bugbot R8VQ).
 */
function rewriteFactField(
  text: string,
  location: ConflictLocation,
  confirmedValue: string,
  dayQualifier?: string | null,
  kind?: ExtractedFact["kind"],
  context?: HoursOccurrenceContext
): string | null {
  if (!dayQualifier) {
    const cleaned = supersessionRewrite(text, location.excerpt, confirmedValue);
    if (cleaned !== null) return cleaned;
  }
  if (dayQualifier) {
    return replaceDayQualifiedCollapsedExcerpt(text, location.excerpt, dayQualifier, confirmedValue);
  }
  const fact = excerptFact(location);
  // Lupe R2ZK: a price fact rewrites only exact money spellings; a
  // range, decimal, or thousands-separated amount that merely
  // contains the stale digits is never rewritten as the stale price.
  // Bugbot R8VE: the price branch runs only for a price conflict,
  // even when the excerpt re-extracts as a price.
  if (
    kind === "price" &&
    fact?.kind === "price" &&
    typeof fact.normalized === "number"
  ) {
    return replaceExactMoneyFactExcerpt(
      text,
      fact.factKey,
      {
        normalized: fact.normalized,
        rangeHigh: fact.rangeHigh,
        unit: fact.unit
      } satisfies MoneyValue,
      confirmedValue
    );
  }
  // Bugbot PBBg: a plain hours fact rewrites only the occurrences
  // stating plain hours; a day-tied copy is never rewritten as plain
  // hours, and a skipped range is never rewritten either. Bugbot
  // R8VE: the hours branch runs only for an hours conflict, even
  // when the excerpt re-extracts as hours.
  if (kind === "hours") {
    return replacePlainHoursFactExcerpt(text, location.excerpt, confirmedValue, context);
  }
  return replaceAllCollapsedExcerpts(text, location.excerpt, confirmedValue);
}

/**
 * Whether `text` holds a stale spelling of the excerpt for the
 * target day. With a day qualifier this is the day-aware stale
 * check, so a Saturday spelling is not a weekday stale spelling;
 * without one it is the collapsed-spelling check, except a plain
 * hours fact, whose stale spellings are only the occurrences
 * stating plain hours (Bugbot PBBg): a day-tied copy is not a stale
 * spelling for the plain hours, so a row holding the excerpt only
 * for a day is not the row to rewrite; and a price fact, whose stale
 * spellings are only the exact money spellings of the stale value
 * (Lupe R2ZK): a range, decimal, or thousands-separated amount that
 * merely contains the stale digits is not a stale spelling, so a row
 * holding the excerpt only inside one is not the row to rewrite.
 */
function holdsStaleExcerpt(
  text: string,
  location: ConflictLocation,
  confirmedValue: string,
  dayQualifier?: string | null,
  kind?: ExtractedFact["kind"],
  context?: HoursOccurrenceContext
): boolean {
  if (dayQualifier) {
    return staleSpellingsIn(text, location, confirmedValue, undefined, dayQualifier).length > 0;
  }
  const fact = excerptFact(location);
  // Bugbot R8VE: the hours and price branches gate on the
  // conflict's kind, as in rewriteFactField, so a policy sentence
  // that merely contains a day-tied range is not treated as hours.
  if (kind === "hours") {
    return (
      staleSpellingsIn(text, location, confirmedValue, undefined, null, context, kind).length > 0
    );
  }
  if (
    kind === "price" &&
    fact?.kind === "price" &&
    typeof fact.normalized === "number"
  ) {
    return (
      staleSpellingsIn(text, location, confirmedValue, undefined, null, context, kind).length > 0
    );
  }
  return holdsCollapsedExcerpt(text, location.excerpt);
}

/**
 * Whether `text` still holds a stale spelling of the excerpt after
 * a rewrite. With a day qualifier this is the day-aware stale
 * check; without one it is the literal collapsed-spelling check,
 * because the shared stale-spelling check only covers price,
 * hours, and policy excerpts and returns nothing for a phone or
 * address excerpt. A plain hours fact is the exception (Bugbot
 * PBBg): after the rewrite only an undayed copy still counts as
 * stale, because a day-tied copy is a different fact's hours, not
 * a leftover of the plain hours. A price fact is the same (Lupe
 * R2ZK): after the rewrite only an exact money spelling of the
 * stale value still counts as stale, because a range, decimal, or
 * thousands-separated amount that merely contains the stale digits
 * is a different value, not a leftover of the stale price.
 */
function holdsStaleExcerptAfterRewrite(
  text: string,
  location: ConflictLocation,
  confirmedValue: string,
  dayQualifier?: string | null,
  kind?: ExtractedFact["kind"],
  context?: HoursOccurrenceContext
): boolean {
  if (dayQualifier) {
    return hasStaleSpelling(text, location, confirmedValue, undefined, dayQualifier);
  }
  const fact = excerptFact(location);
  // Bugbot R8VE: the hours and price branches gate on the
  // conflict's kind, as in rewriteFactField, so a policy sentence
  // that merely contains a day-tied range is not treated as hours.
  if (kind === "hours") {
    return hasStaleSpelling(text, location, confirmedValue, undefined, null, context, kind);
  }
  if (
    kind === "price" &&
    fact?.kind === "price" &&
    typeof fact.normalized === "number"
  ) {
    return hasStaleSpelling(text, location, confirmedValue, undefined, null, context, kind);
  }
  // The confirmed value is not a stale copy of itself. A replacement
  // clause is stripped first, and the sentence is allowed to keep the
  // value the owner picked.
  if (location.excerpt === confirmedValue) return false;
  return collapsedExcerptSpans(text, location.excerpt).length > 0;
}

/**
 * Rewrite a memory fact. The scan pulls facts out of object_value plus
 * source_text, so the rewrite matches the same way: the excerpt only
 * has to appear in either field, not equal object_value exactly. A
 * fact whose price lives in "weekly fee of $100/week", or only in
 * source_text, rewrites instead of failing forever. The match is
 * through collapsedExcerptSpans: the stored excerpt is collapsed, so
 * the raw spelling can hold extra spaces or a line break.
 */
async function rewriteMemoryFactLocation(
  businessId: string,
  location: ConflictLocation,
  confirmedValue: string,
  deps: ResolvedDeps,
  dayQualifier?: string | null,
  kind?: ExtractedFact["kind"]
): Promise<ConflictEditRecord[]> {
  const ref = location.ref;
  /* c8 ignore next 3 -- unreachable by construction: rewriteLocation only
     calls this for memory_fact refs, so the guard is a seatbelt, not a branch. */
  if (ref.kind !== "memory_fact") {
    return [failedEdit(location, "This location is not a memory fact.")];
  }
  const current = await deps.listFacts(businessId, ref.subjectEntityId, ref.predicate);
  // Bugbot R8VQ: detection scans a fact as one document,
  // `${object_value} ${source_text}`, so the hours classification
  // for either field uses that combined text: main hours in the other
  // field make an amenity range secondary. The stale checks and the
  // rewrite classify each field against its own row's combined
  // document, so the two agree: a field holding only a skipped copy
  // is neither the row to rewrite nor a leftover after the rewrite.
  // With a day qualifier the match stays day-aware with no combined
  // context, as before.
  const hoursContextsForRow = (row: {
    object_value?: string | null;
    source_text?: string | null;
  }): { object: HoursOccurrenceContext; source: HoursOccurrenceContext } | undefined => {
    if (dayQualifier) return undefined;
    const rowObjectValue = row.object_value ?? "";
    const combined = `${rowObjectValue} ${row.source_text ?? ""}`;
    return {
      object: { fullText: combined, offset: 0 },
      source: { fullText: combined, offset: rowObjectValue.length + 1 }
    };
  };
  // Bugbot K-eu: with a day qualifier the match is day-aware. A row
  // holding the excerpt only for another day is not the row to
  // rewrite; a row holding the confirmed value plus only another
  // day's spelling is already correct for the target day.
  const matching = current.find((row) => {
    if (row.object_entity_id) return false;
    const contexts = hoursContextsForRow(row);
    return (
      holdsStaleExcerpt(
        row.object_value ?? "",
        location,
        confirmedValue,
        dayQualifier,
        kind,
        contexts?.object
      ) ||
      holdsStaleExcerpt(
        row.source_text ?? "",
        location,
        confirmedValue,
        dayQualifier,
        kind,
        contexts?.source
      )
    );
  });
  // Whether one live fact row already holds the confirmed value: an
  // exact match, or the confirmed value inside a longer object value
  // or source text with no stale spelling left in either field.
  const rowHoldsConfirmedValue = (row: {
    object_value?: string | null;
    source_text?: string | null;
    object_entity_id?: string | null;
  }): boolean => {
    if (row.object_entity_id) return false;
    const contexts = hoursContextsForRow(row);
    return (
      (row.object_value ?? "") === confirmedValue ||
      // Round 31: the confirmed value may live inside a longer
      // object value ("weekly fee of $150/week") or only in
      // source_text (an object value of "Premium" whose source text
      // carried the price), so exact equality is not the only
      // already-rewritten shape. A row still holding the excerpt is
      // never "already": it is the fact to rewrite. Without this, a
      // retry after a partial confirm fails the location with "The
      // fact changed since detection" even though the rewrite
      // already landed.
      (((row.object_value ?? "").includes(confirmedValue) ||
        (row.source_text ?? "").includes(confirmedValue)) &&
        // Round 39: a row still holding a collapsed spelling of the
        // excerpt is never "already": the raw spelling is the stale
        // value, even though the exact excerpt string is absent.
        // With a day qualifier the check is day-aware, so a row
        // holding the confirmed weekday value plus only a Saturday
        // spelling is already correct for the weekday.
        !holdsStaleExcerpt(
          row.object_value ?? "",
          location,
          confirmedValue,
          dayQualifier,
          kind,
          contexts?.object
        ) &&
        !holdsStaleExcerpt(
          row.source_text ?? "",
          location,
          confirmedValue,
          dayQualifier,
          kind,
          contexts?.source
        ))
    );
  };
  const already = current.find((row) => rowHoldsConfirmedValue(row));
  // Round 8 (lmSN): a fact that already holds the confirmed value only
  // short-circuits to unchanged when no active fact still holds the
  // stale excerpt. When another fact for the same subject and predicate
  // still states the stale value, that fact is the one to rewrite;
  // returning unchanged here would leave it live while the conflict is
  // marked resolved, and the per-predicate dedupe would skip it.
  if (already && !matching) {
    // Bugbot bRBw: the short-circuit only applies when this
    // location's own fact is the one already holding the confirmed
    // value, or is gone (retired by an earlier rewrite). When the
    // location's own fact is still live and holds neither the
    // confirmed value nor a stale spelling, the automatic rewrite
    // cannot verify it, so the confirm must fail instead of recording
    // unchanged and marking the conflict resolved with the fact
    // untouched: fall through to the changed-since-detection failure
    // below.
    const ownFact = current.find((row) => row.id === ref.factId);
    if (ownFact === undefined || rowHoldsConfirmedValue(ownFact)) {
      // A retry after a partial confirm: the fact already says the
      // confirmed value. Record it as unchanged, with no undo entry:
      // a "rewritten" record with before set to the excerpt would hand
      // the undo an invented "before" value and rewrite the fact back
      // to a value it never held. Revert only touches "rewritten"
      // edits, so "unchanged" is never restored.
      return [
        {
          location: location.location,
          source: location.source,
          before: confirmedValue,
          after: confirmedValue,
          status: "unchanged",
          reason: "This fact already holds the confirmed value, so there was nothing to rewrite.",
          ref: location.ref
        }
      ];
    }
  }
  if (!matching) {
    return [failedEdit(location, "The fact changed since detection, so it was left unchanged.")];
  }
  // Round 31 (lupe 4738218457): replace the stale excerpt inside the
  // value it lives in, instead of overwriting the whole value with
  // the bare confirmed value. A fact whose price lives in "weekly fee
  // of $100/week" becomes "weekly fee of $150/week", and a fact whose
  // excerpt lives only in source_text keeps its object value
  // ("Premium") and only rewrites source_text. A field that does not
  // hold the excerpt keeps its text, except an empty object value,
  // which takes the confirmed value as before. The same holds for
  // source_text: an unrelated sentence that never held the excerpt
  // is kept, and only an empty source text takes the canned
  // "Owner-confirmed value" line (Bugbot XOJQ).
  // Round 39: find and replace through collapsedExcerptSpans, the same
  // way the identity and flow paths do, and splice to the raw span
  // end, not the excerpt length. The stored excerpt is collapsed, so
  // the raw spelling can hold extra spaces or a line break.
  // Bugbot K-eu: with a day qualifier only the occurrences that state
  // the excerpt for that day are rewritten, through
  // replaceExcerptInDaySentence. A field that holds the excerpt only
  // for another day is left alone, not canned or rewritten.
  // Bugbot K-e0: every raw spelling is rewritten, and a leftover
  // stale copy fails the location instead of marking the conflict
  // resolved with the stale value still live.
  const objectValue = matching.object_value ?? "";
  const sourceText = matching.source_text ?? "";
  const hoursContexts = hoursContextsForRow(matching);
  const newObjectValue =
    rewriteFactField(
      objectValue,
      location,
      confirmedValue,
      dayQualifier,
      kind,
      hoursContexts?.object
    ) ?? (objectValue === "" ? confirmedValue : objectValue);
  const newSourceText =
    rewriteFactField(
      sourceText,
      location,
      confirmedValue,
      dayQualifier,
      kind,
      hoursContexts?.source
    ) ??
    // Bugbot XOJQ: a source text that does not hold the stale
    // excerpt keeps its sentence. The canned "Owner-confirmed
    // value" line is only for an empty source text, which has no
    // sentence to preserve; stamping it over an unrelated sentence
    // discards the original source.
    (sourceText === ""
      ? `Owner-confirmed value: ${confirmedValue}`
      : sourceText);
  // Bugbot (round 31): rebuild the hours contexts from the rewritten
  // text before the leftover check. The contexts above classify the
  // pre-rewrite row, so a longer confirmed spelling shifts a
  // leftover copy (a holiday line, another day) onto the wrong span
  // of the pre-rewrite combined document, and bindRangeDays throws
  // or the confirm is rejected even though the plain-hours copy was
  // already replaced.
  const newHoursContexts = hoursContextsForRow({
    object_value: newObjectValue,
    source_text: newSourceText
  });
  if (
    holdsStaleExcerptAfterRewrite(
      newObjectValue,
      location,
      confirmedValue,
      dayQualifier,
      kind,
      newHoursContexts?.object
    ) ||
    holdsStaleExcerptAfterRewrite(
      newSourceText,
      location,
      confirmedValue,
      dayQualifier,
      kind,
      newHoursContexts?.source
    )
  ) {
    return [
      failedEdit(
        location,
        "A stale copy of the old value remains, so this spot was left unchanged."
      )
    ];
  }
  const result = await deps.replaceFact(
    businessId,
    {
      subjectEntityId: ref.subjectEntityId,
      retirePredicate: ref.predicate,
      predicate: ref.predicate,
      objectValue: newObjectValue,
      sourceText: newSourceText,
      confirmRemoval: true
    },
    {},
    OWNER_PROVENANCE
  );
  if ("needsConfirmation" in result && result.needsConfirmation) {
    return [
      failedEdit(location, "The fact replacement still needs confirmation, so it was left unchanged.")
    ];
  }
  return [
    {
      location: location.location,
      source: location.source,
      before: matching.object_value ?? location.excerpt,
      after: newObjectValue,
      // Round 32 (lupe 4738666921): the record must carry the source
      // text both ways. `before`/`after` are the object value, so a
      // source_text-only rewrite would leave the undo with no copy of
      // the original sentence and it would write a canned string.
      sourceTextBefore: sourceText,
      sourceTextAfter: newSourceText,
      status: "rewritten",
      ref: location.ref
    }
  ];
}

/** Last 10 digits, so a leading 1 does not split the same line in two. */
function phoneSame(a: string, b: string): boolean {
  const digits = (value: string) => value.replace(/\D/g, "").slice(-10);
  return digits(a) === digits(b);
}

/**
 * The business line lives in businesses.phone, not in a document.
 * Confirming a different number writes the column as E.164, the form
 * Telnyx dials. A formatted card value such as "(480) 555-0199" is
 * coerced first. Anything that is not a phone number fails the
 * confirm and leaves the column alone. Confirming the number already
 * stored records the location as unchanged.
 */
async function rewriteBusinessPhone(
  businessId: string,
  location: ConflictLocation,
  confirmedValue: string,
  deps: ResolvedDeps
): Promise<ConflictEditRecord[]> {
  const before = (await deps.readBusinessPhone(businessId)) ?? location.excerpt;
  if (phoneSame(before, confirmedValue)) {
    return [unchangedEdit(location, "The business phone already matches the confirmed number.")];
  }
  const e164 = coerceOwnerPhoneToE164(confirmedValue);
  if (!e164) {
    return [
      failedEdit(
        location,
        "That is not a phone number the business line can store. Use a 10-digit US or Canada number, or a number that starts with +."
      )
    ];
  }
  await deps.updateBusinessPhone(businessId, e164);
  return [
    {
      location: location.location,
      source: location.source,
      before,
      after: e164,
      status: "rewritten",
      ref: location.ref
    }
  ];
}

async function rewriteLocation(
  businessId: string,
  location: ConflictLocation,
  confirmedValue: string,
  actor: string,
  deps: ResolvedDeps,
  claim?: string,
  clusterAgrees?: boolean,
  dayQualifier?: string | null,
  kind?: ExtractedFact["kind"]
): Promise<ConflictEditRecord[]> {
  switch (location.ref.kind) {
    case "identity":
      return rewriteIdentityLocation(
        businessId,
        location,
        confirmedValue,
        deps,
        claim,
        clusterAgrees,
        dayQualifier
      );
    case "soul":
      return rewriteDocLocation(
        businessId,
        location,
        confirmedValue,
        "soul_md",
        deps,
        claim,
        clusterAgrees,
        dayQualifier
      );
    case "memory":
      return rewriteDocLocation(
        businessId,
        location,
        confirmedValue,
        "memory_md",
        deps,
        claim,
        clusterAgrees,
        dayQualifier
      );
    case "flow":
      return rewriteFlowLocation(
        businessId,
        location,
        confirmedValue,
        actor,
        deps,
        claim,
        clusterAgrees,
        dayQualifier
      );
    case "memory_fact":
      // No cluster skip here: the memory-fact path reads the live fact
      // from the graph, so a stale stored cluster must not mask a fact
      // that still needs rewriting. It records unchanged itself when
      // the fact already holds the confirmed value.
      // Bugbot K-eu: the day qualifier is passed through, so a
      // day-qualified hours fact rewrites only that day's range.
      // Bugbot R8VE: the conflict's kind is passed through too, so
      // the hours and price branches gate on it, not on a fact
      // re-extracted from the excerpt.
      return rewriteMemoryFactLocation(
        businessId,
        location,
        confirmedValue,
        deps,
        dayQualifier,
        kind
      );
    case "outbound":
      return [
        skippedEdit(
          location,
          "Already sent, so it cannot be rewritten. It ages out of the scan in 14 days."
        )
      ];
    case "business_phone":
      return rewriteBusinessPhone(businessId, location, confirmedValue, deps);
  }
}

function allLocations(conflict: KnowledgeConflictRow): Array<{
  value: ConflictValue;
  location: ConflictLocation;
}> {
  return (conflict.values as DetectedConflict["values"]).flatMap((value) =>
    value.locations.map((location) => ({ value, location }))
  );
}

function summarizeEdits(edits: ConflictEditRecord[]): string {
  const rewritten = edits.filter((edit) => edit.status === "rewritten").length;
  const skippedOutbound = edits.filter(
    (edit) => edit.status === "skipped" && edit.ref.kind === "outbound"
  ).length;
  const skippedGone = edits.filter(
    (edit) => edit.status === "skipped" && edit.ref.kind !== "outbound"
  ).length;
  const failed = edits.filter((edit) => edit.status === "failed").length;
  const unchanged = edits.filter((edit) => edit.status === "unchanged").length;
  const parts = [`${rewritten} location${rewritten === 1 ? "" : "s"} updated`];
  if (skippedOutbound > 0) {
    parts.push(`${skippedOutbound} already-sent message${skippedOutbound === 1 ? "" : "s"} left as history`);
  }
  if (skippedGone > 0) {
    parts.push(`${skippedGone} location${skippedGone === 1 ? "" : "s"} had nothing left to rewrite`);
  }
  if (unchanged > 0) {
    parts.push(`${unchanged} location${unchanged === 1 ? "" : "s"} already held the confirmed value`);
  }
  if (failed > 0) parts.push(`${failed} location${failed === 1 ? "" : "s"} could not be updated`);
  return parts.join(", ");
}

/**
 * Apply the owner's answer: rewrite every conflicting location to the
 * confirmed value, then mark the conflict resolved with the edit record.
 * A location that already says the confirmed value counts as done, so
 * a retry after a partial confirm succeeds; a deleted automation is
 * skipped instead of failing the whole confirm. Any location that still
 * fails rolls the locations rewritten in this attempt back, in reverse
 * order, so the conflict stays open and a retry starts clean.
 */
export async function resolveConflict(
  businessId: string,
  conflictId: string,
  confirmedValueRaw: string,
  actor: string,
  deps: ResolveDeps = {}
): Promise<ResolveConflictResult> {
  const resolved = resolveDeps(deps);
  const checked = validateConfirmedValue(confirmedValueRaw);
  if (!checked.ok) {
    return { ok: false, conflictId, confirmedValue: confirmedValueRaw.trim(), edits: [], message: checked.message };
  }
  let confirmedValue = checked.value;
  const conflict = await resolved.getConflict(businessId, conflictId);
  if (!conflict) {
    return { ok: false, conflictId, confirmedValue, edits: [], message: "That conflict no longer exists." };
  }
  if (conflict.status === "dismissed") {
    return { ok: false, conflictId, confirmedValue, edits: [], message: "That conflict was already dismissed." };
  }
  if (conflict.status !== "open") {
    return { ok: false, conflictId, confirmedValue, edits: [], message: "That conflict was already resolved." };
  }
  // A masked digest ("***-***-8192") or a last-four reply ("8192") is the
  // full stored number when it matches exactly one side. A fragment that
  // matches neither side, or both, is refused before the claim so the
  // knowledge text is never rewritten to those digits.
  const mappedPhone = canonicalizePhoneConfirmation(conflict, confirmedValue);
  if (!mappedPhone.ok) {
    return { ok: false, conflictId, confirmedValue, edits: [], message: mappedPhone.message };
  }
  confirmedValue = mappedPhone.value;
  // Round 11 (o0QC): claim the row before rewriting anything, so two
  // confirms overlapping each other cannot rewrite the same locations
  // twice. A lost claim means another confirm holds it, or the row
  // resolved meanwhile: re-read the row to tell the two apart.
  const claimed = await resolved.claimResolution(conflictId, actor);
  if (!claimed) {
    const reread = await resolved.getConflict(businessId, conflictId);
    if (reread?.status === "resolved") {
      return { ok: false, conflictId, confirmedValue, edits: [], message: "That conflict was already resolved." };
    }
    return { ok: false, conflictId, confirmedValue, edits: [], message: "That conflict is already being resolved." };
  }
  // Round 12 (o1U2): the claim is released in the finally below,
  // so every path that does not succeed releases it, even when a
  // throw escapes the rollback or the vault scheduling.
  let succeeded = false;
  try {
    const edits: ConflictEditRecord[] = [];
    // Two memory-fact locations can share one subject and predicate, and
    // the first rewrite retires every fact for that predicate. Rewriting
    // the second would record a second edit whose undo cannot find the
    // confirmed value, and the whole undo would fail partway through.
    // Rewrite each (subject, predicate) once; the extras have nothing
    // separate left to rewrite. The key is marked only after a location
    // actually rewrites something (Bugbot bRBw): a first location that
    // returns unchanged must not skip a later fact that still holds the
    // old price.
    const rewrittenMemoryFacts = new Set<string>();
    // A policy location passes the cluster's canonical claim so the
    // rewrite keeps policy locations off the money path (a dollar amount
    // inside a policy sentence is not the stale value). Deterministic
    // locations never pass a claim. There is no re-scan: only the stored
    // sentence itself is ever rewritten.
    const isPolicy = conflict.fact_key.startsWith("policy:");
    // Round 8 (lk7a): an hours conflict names its day in the fact key
    // ("hours:weekday"), and non-money rewrites are pinned to the one
    // sentence stating the excerpt for that day.
    const dayQualifier = dayQualifierForConflict(conflict.fact_key);
    let markError: string | null = null;
    for (const { value, location } of allLocations(conflict)) {
      // Bugbot bRBw: the per-predicate skip only runs after a location
      // that actually rewrote something. Marking the key before the
      // rewrite lets a first location that returns unchanged (its
      // excerpt is already gone) skip a later fact that still holds
      // the old price, so the confirm succeeds with the live fact
      // untouched.
      const memoryFactKey =
        location.ref.kind === "memory_fact"
          ? `${location.ref.subjectEntityId}|${location.ref.predicate}`
          : null;
      if (memoryFactKey !== null && rewrittenMemoryFacts.has(memoryFactKey)) {
        edits.push(
          skippedEdit(
            location,
            "Another location for the same subject and predicate was already rewritten, so there is nothing separate to rewrite."
          )
        );
        continue;
      }
      try {
        const locationEdits = await rewriteLocation(
          businessId,
          location,
          confirmedValue,
          actor,
          resolved,
          isPolicy ? value.displayValue : undefined,
          // Round 8 (lmSG): a location whose cluster already agrees with
          // the confirmed value is left alone and recorded unchanged,
          // never rewritten to the bare canonical fragment. Memory facts
          // ignore this flag in rewriteLocation: their live value is read
          // from the graph. The flag is only consulted once the live text
          // proves the excerpt is still there, so a moved spot still fails.
          // A money spelling and a restatement are never skipped: the money
          // path normalizes the spelling, and a restatement must fail on
          // the stale copy it leaves behind.
          clusterAgreesWithConfirmedValue(value, confirmedValue, conflict.kind) &&
            agreedLocationMayBeSkipped(location, confirmedValue, isPolicy),
          dayQualifier,
          // Bugbot R8VE: the memory-fact hours and price branches
          // gate on the conflict's kind, not on a fact re-extracted
          // from the excerpt.
          conflict.kind
        );
        edits.push(...locationEdits);
        if (
          memoryFactKey !== null &&
          locationEdits.some((edit) => edit.status === "rewritten")
        ) {
          rewrittenMemoryFacts.add(memoryFactKey);
        }
      } catch (error) {
        // Round 11 (o1U2): a save that throws is a failed edit, not a
        // lost confirm: the failed path below rolls the earlier
        // rewrites back and the conflict stays open.
        const message = error instanceof Error ? error.message : String(error);
        edits.push(failedEdit(location, `The spot could not be updated: ${message}.`));
        break;
      }
    }
    const failedBeforeRecord = edits.filter((edit) => edit.status === "failed");
    if (failedBeforeRecord.length === 0) {
      try {
        await resolved.markResolved(conflictId, {
          confirmedValue,
          confirmedBy: actor,
          edits,
          resolvedAt: new Date().toISOString()
        });
      } catch (error) {
        // Round 11 (o1U2): a throw while recording the resolution must
        // not leave rewrites recorded nowhere. Blame the first location
        // so the failed path below rolls the rewrites back and the
        // conflict stays open.
        const message = error instanceof Error ? error.message : String(error);
        markError = message;
        const first = allLocations(conflict)[0];
        if (first) {
          edits.push(
            failedEdit(first.location, `The resolution could not be recorded: ${message}.`)
          );
        }
      }
    }
    const failed = edits.filter((edit) => edit.status === "failed");
    if (failed.length > 0 || markError !== null) {
      const rewrites = edits.filter((edit) => edit.status === "rewritten");
      const rollback: ConflictEditRecord[] = [];
      for (const edit of [...rewrites].reverse()) {
        try {
          rollback.push(await revertEdit(businessId, edit, actor, resolved));
        } catch (error) {
          // Round 12 (o1U2): a throw while putting a spot back is a
          // failed rollback edit, not a lost confirm: the failed path
          // still runs, the vault is scheduled, and the finally
          // releases the claim.
          const message = error instanceof Error ? error.message : String(error);
          rollback.push({ ...edit, status: "failed", reason: `The undo could not be put back: ${message}.` });
        }
      }
      const rollbackFailed = rollback.filter((edit) => edit.status === "failed");
      if (rollbackFailed.length > 0) {
        logger.warn("knowledge-contradiction: resolution rollback incomplete", {
          businessId,
          conflictId,
          failed: rollbackFailed.map((edit) => `${edit.location}: ${edit.reason}`)
        });
        resolved.scheduleVault(businessId);
      }
      logger.warn("knowledge-contradiction: resolution partially applied", {
        businessId,
        conflictId,
        failed: failed.map((edit) => `${edit.location}: ${edit.reason}`)
      });
      const rollbackNote =
        rollbackFailed.length > 0
          ? " Some locations could not be put back, so a retry may still see spots that already say the confirmed value."
          : " The locations updated in this attempt were put back, so a retry starts clean.";
      // Round 11 (o0QC): the confirm failed, so the claim is released
      // by the finally below and the owner can confirm the conflict
      // again.
      return {
        ok: false,
        conflictId,
        confirmedValue,
        edits,
        message: `Some locations could not be updated, so the conflict stays open.${rollbackNote} ${summarizeEdits(edits)}.`
      };
    }
    // The resolution was recorded, so the claim is cleared by
    // markResolved and the finally below must not release it again.
    succeeded = true;
    resolved.scheduleVault(businessId);
    logger.info("knowledge-contradiction: conflict resolved", {
      businessId,
      conflictId,
      confirmedValue,
      edits: edits.length
    });
    return {
      ok: true,
      conflictId,
      confirmedValue,
      edits,
      message: `Confirmed ${confirmedValue}. ${summarizeEdits(edits)}.`
    };
  } finally {
    if (!succeeded) {
      try {
        await resolved.releaseResolution(conflictId, actor);
      } catch (error) {
        // Round 12 (o1U2): a release error is logged, never thrown:
        // the confirm already failed, and a throw here would strand
        // the caller without a result.
        logger.warn("knowledge-contradiction: claim release failed", {
          businessId,
          conflictId,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
  }
}

export type RevertConflictResult = {
  ok: boolean;
  conflictId: string;
  edits: ConflictEditRecord[];
  message: string;
};

/** Headings match case-insensitively on trimmed text. A null heading is the pre-heading intro section; it folds to "" so it only ever matches another intro, since a real heading is never empty. */
function headingMatches(a: string | null, b: string | null): boolean {
  return (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();
}

/**
 * Which occurrence of a section's heading it is, 0-based in document
 * order (round 33): headings repeat, so the heading alone does not
 * name a section. The count is over sections before it carrying the
 * same heading.
 */
function headingOccurrence(
  sections: Array<{ heading: string | null }>,
  index: number,
  heading: string | null
): number {
  return sections
    .slice(0, index)
    .filter((section) => headingMatches(section.heading, heading)).length;
}

/**
 * Stamp the section a rewrite touched onto the edit's ref, so the undo
 * writes the before text back to the same section (round 32, Bugbot
 * c7A7KuA; round 33, Bugbot c7A-feV): the section's heading plus which
 * occurrence of that heading it was, so the undo finds the section
 * even when an insert or delete before it shifts every position. The
 * section index stays alongside as a legacy hint. Only identity,
 * soul, and memory refs carry a section identity; every other kind
 * passes through unchanged.
 */
function withSectionIdentity(
  ref: ConflictLocationRef,
  sectionIndex: number,
  heading: string | null,
  occurrence: number
): ConflictLocationRef {
  /* c8 ignore next 3 -- unreachable by construction: rewriteLocation only
     calls the stampers for identity, soul, and memory refs, so the guard
     is a seatbelt, not a branch. */
  if (ref.kind !== "identity" && ref.kind !== "soul" && ref.kind !== "memory") {
    return ref;
  }
  return { ...ref, sectionIndex, sectionHeading: heading, sectionHeadingOccurrence: occurrence };
}

/** Whether the edit's ref carries a heading identity (round 33 records). */
function hasHeadingIdentity(ref: ConflictLocationRef): boolean {
  return (
    (ref.kind === "identity" || ref.kind === "soul" || ref.kind === "memory") &&
    ref.sectionHeading !== undefined
  );
}

/**
 * The section a heading identity names: the occurrence-th section
 * carrying that heading, in document order (round 33). Without an
 * occurrence the heading alone must name exactly one section; more
 * than one is ambiguous, and none is missing.
 */
function findHeadingSection<T>(
  sections: Array<T>,
  heading: (section: T) => string | null,
  wanted: string | null,
  occurrence?: number
): { kind: "section"; section: T } | { kind: "ambiguous" } | { kind: "missing" } {
  const candidates = sections.filter((section) => headingMatches(heading(section), wanted));
  if (occurrence !== undefined) {
    const target = candidates[occurrence];
    return target === undefined ? { kind: "missing" } : { kind: "section", section: target };
  }
  if (candidates.length === 1) return { kind: "section", section: candidates[0] as T };
  if (candidates.length > 1) return { kind: "ambiguous" };
  return { kind: "missing" };
}

type UndoSectionOutcome<T> =
  | { kind: "section"; section: T }
  | { kind: "already" }
  | { kind: "ambiguous" }
  | { kind: "missing" };

/**
 * Find the section an undo should write back into (round 32, Bugbot
 * c7A7KuA; round 33, Bugbot c7A-feV). The rewrite records the section's
 * heading plus which occurrence of that heading it was, and that
 * heading identity is the authority: it survives a section inserted or
 * deleted before it, while the recorded index is only a position in
 * document order. The stored index is trusted only when the section
 * there still has the recorded heading; the identity search finds the
 * same section when the position shifted, and refuses instead of
 * writing into whatever section now sits at the stored index. When the
 * identified section already says edit.before, the spot is already put
 * back. Records written before round 33 carry no heading identity and
 * keep the round-32 behavior: the index wins when its body still says
 * edit.after, and without a recorded index a body match is only
 * trusted when exactly one section matches.
 */
function findUndoSection<T>(
  sections: Array<T>,
  body: (section: T) => string,
  heading: (section: T) => string | null,
  edit: ConflictEditRecord,
  ref: ConflictLocationRef
): UndoSectionOutcome<T> {
  // Only identity, soul, and memory refs carry a heading identity or a
  // section index. Other refs have no such property, so the reads below
  // yield undefined and the record falls through to the body search.
  const sectionRef = ref as {
    sectionHeading?: string | null;
    sectionHeadingOccurrence?: number;
    sectionIndex?: number;
  };
  const recordedHeading = sectionRef.sectionHeading;
  if (recordedHeading !== undefined) {
    const found = findHeadingSection(
      sections,
      heading,
      recordedHeading,
      sectionRef.sectionHeadingOccurrence
    );
    if (found.kind === "ambiguous") return { kind: "ambiguous" };
    if (found.kind === "missing") return { kind: "missing" };
    if (body(found.section) === edit.after) return { kind: "section", section: found.section };
    if (body(found.section) === edit.before) return { kind: "already" };
    return { kind: "missing" };
  }
  const recordedIndex = sectionRef.sectionIndex;
  if (recordedIndex !== undefined) {
    const atRecorded = sections[recordedIndex];
    if (atRecorded !== undefined && body(atRecorded) === edit.after) {
      return { kind: "section", section: atRecorded };
    }
    if (atRecorded !== undefined && body(atRecorded) === edit.before) {
      return { kind: "already" };
    }
    return { kind: "missing" };
  }
  const matches = sections.filter((section) => body(section) === edit.after);
  if (matches.length === 1) return { kind: "section", section: matches[0] as T };
  if (matches.length > 1) return { kind: "ambiguous" };
  return { kind: "missing" };
}

async function revertEdit(
  businessId: string,
  edit: ConflictEditRecord,
  actor: string,
  deps: ResolvedDeps
): Promise<ConflictEditRecord> {
  const ref: ConflictLocationRef = edit.ref;
  switch (ref.kind) {
    case "identity": {
      const read = await deps.readKnowledge(businessId);
      const found = findUndoSection(
        read.sections,
        (section) => section.content,
        (section) => section.heading,
        edit,
        ref
      );
      if (found.kind === "already") {
        return {
          ...edit,
          status: "rewritten",
          before: edit.after,
          after: edit.before,
          reason: "This location was already put back, so there was nothing left to undo."
        };
      }
      if (found.kind === "ambiguous") {
        return {
          ...edit,
          status: "failed",
          reason:
            "More than one section still holds the rewritten text, so the undo refused to guess which one to restore."
        };
      }
      if (found.kind === "missing") {
        // Round 33 (Bugbot c7A-feV): the already-put-back check is
        // scoped to the same heading identity. findUndoSection
        // already checked the identified section, so reaching here
        // with a heading identity means that section is gone or
        // changed: never fall back to an unscoped body search, which
        // can report success while the original section still holds
        // the rewritten text. Records written before round 33 carry
        // no heading identity and keep the round-31 retry behavior:
        // an earlier undo attempt may already have put this spot
        // back, so a retry can finish instead of failing on a spot
        // that no longer says edit.after.
        if (!hasHeadingIdentity(ref)) {
          const already = read.sections.find((section) => section.content === edit.before);
          if (already) {
            return {
              ...edit,
              status: "rewritten",
              before: edit.after,
              after: edit.before,
              reason: "This location was already put back, so there was nothing left to undo."
            };
          }
        }
        return { ...edit, status: "failed", reason: "The section changed since the resolution, so the undo refused to touch it." };
      }
      const target = found.section;
      const result = await deps.updateKnowledge(businessId, {
        mode: "replace",
        sectionIndex: target.index,
        content: edit.before,
        confirmRemoval: true
      });
      if (!result.ok) {
        return { ...edit, status: "failed", reason: `The knowledge save refused the undo: ${result.message}` };
      }
      return { ...edit, status: "rewritten", before: edit.after, after: edit.before };
    }
    case "soul":
    case "memory": {
      const field = ref.kind === "soul" ? "soul_md" : "memory_md";
      const config = await deps.readConfig(businessId);
      const doc = config?.[field] ?? "";
      const sections = splitIdentitySections(doc);
      const found = findUndoSection(
        sections,
        (section) => sectionBody(section),
        (section) => section.heading,
        edit,
        ref
      );
      if (found.kind === "already") {
        return {
          ...edit,
          status: "rewritten",
          before: edit.after,
          after: edit.before,
          reason: "This location was already put back, so there was nothing left to undo."
        };
      }
      if (found.kind === "ambiguous") {
        return {
          ...edit,
          status: "failed",
          reason:
            "More than one section still holds the rewritten text, so the undo refused to guess which one to restore."
        };
      }
      if (found.kind === "missing") {
        // Round 33 (Bugbot c7A-feV): the already-put-back check is
        // scoped to the same heading identity, as in the identity
        // case above: never fall back to an unscoped body search,
        // which can report success while the original section still
        // holds the rewritten text. Records written before round 33
        // keep the round-31 retry behavior.
        if (!hasHeadingIdentity(ref)) {
          const already = sections.find((section) => sectionBody(section) === edit.before);
          if (already) {
            return {
              ...edit,
              status: "rewritten",
              before: edit.after,
              after: edit.before,
              reason: "This location was already put back, so there was nothing left to undo."
            };
          }
        }
        return { ...edit, status: "failed", reason: "The section changed since the resolution, so the undo refused to touch it." };
      }
      const target = found.section;
      const spliced = replaceIdentitySection(doc, { index: target.index }, edit.before);
      if (!spliced.ok) {
        return { ...edit, status: "failed", reason: `The document save refused the undo: ${spliced.message}` };
      }
      await deps.patchConfig(businessId, { [field]: spliced.next });
      return { ...edit, status: "rewritten", before: edit.after, after: edit.before };
    }
    case "flow": {
      const flow = await deps.fetchFlow(businessId, ref.flowId);
      if (!flow) {
        return { ...edit, status: "failed", reason: "The automation no longer exists." };
      }
      const definition = JSON.parse(JSON.stringify(flow.definition)) as {
        steps?: Array<Record<string, unknown>>;
      };
      const step = (definition.steps ?? []).find((candidate) => candidate.id === ref.stepId);
      if (!step || step[ref.field] !== edit.after) {
        // Round 31 (lupe 4738218440): already put back by an earlier
        // undo attempt; a retry must finish, not fail on the spot.
        if (step && step[ref.field] === edit.before) {
          return {
            ...edit,
            status: "rewritten",
            before: edit.after,
            after: edit.before,
            reason: "This location was already put back, so there was nothing left to undo."
          };
        }
        return { ...edit, status: "failed", reason: "The step changed since the resolution, so the undo refused to touch it." };
      }
      step[ref.field] = edit.before;
      await deps.persistFlow({
        businessId,
        id: ref.flowId,
        definition,
        editSource: RESOLUTION_EDIT_SOURCE,
        editActor: actor
      });
      return { ...edit, status: "rewritten", before: edit.after, after: edit.before };
    }
    case "memory_fact": {
      const current = await deps.listFacts(businessId, ref.subjectEntityId, ref.predicate);
      // Bugbot (round 31): the undo must match the live row on the
      // source text too, not only on object_value. A later edit to
      // source_text means the fact moved since the resolution, so the
      // undo refuses instead of overwriting that sentence with
      // sourceTextBefore. Records written before the source text was
      // stored carry no after copy and keep the object-only match.
      const matching = current.find(
        (row) =>
          !row.object_entity_id &&
          (row.object_value ?? "") === edit.after &&
          (edit.sourceTextAfter === undefined ||
            (row.source_text ?? "") === edit.sourceTextAfter)
      );
      if (!matching) {
        // Round 31 (lupe 4738218440): already put back by an earlier
        // undo attempt; a retry must finish, not fail on the spot.
        // Lupe (round 31): only treat the spot as already reverted
        // when edit.sourceTextBefore is defined and equals the row's
        // source_text. An object-only match would report success for
        // a source-text-only rewrite whose source moved, even though
        // nothing was restored. Records written before the source
        // text was stored carry no before copy and keep the
        // object-only check.
        const already = current.find(
          (row) =>
            !row.object_entity_id &&
            (row.object_value ?? "") === edit.before &&
            (edit.sourceTextBefore === undefined ||
              (row.source_text ?? "") === edit.sourceTextBefore)
        );
        if (already) {
          return {
            ...edit,
            status: "rewritten",
            before: edit.after,
            after: edit.before,
            reason: "This location was already put back, so there was nothing left to undo."
          };
        }
        return { ...edit, status: "failed", reason: "The fact changed since the resolution, so the undo refused to touch it." };
      }
      const result = await deps.replaceFact(
        businessId,
        {
          subjectEntityId: ref.subjectEntityId,
          retirePredicate: ref.predicate,
          predicate: ref.predicate,
          objectValue: edit.before,
          // Round 32 (lupe 4738666921): restore the stored original
          // source text when the record carries it. The canned string
          // is only for records written before the fix, which stored
          // no copy of the original.
          sourceText:
            edit.sourceTextBefore !== undefined
              ? edit.sourceTextBefore
              : `Undo of owner-confirmed value: ${edit.before}`,
          confirmRemoval: true
        },
        {},
        OWNER_PROVENANCE
      );
      if ("needsConfirmation" in result && result.needsConfirmation) {
        return { ...edit, status: "failed", reason: "The fact replacement still needs confirmation." };
      }
      return { ...edit, status: "rewritten", before: edit.after, after: edit.before };
    }
    case "outbound":
      return { ...edit, status: "skipped", reason: "Already sent, so there is nothing to undo." };
    case "business_phone": {
      const current = await deps.readBusinessPhone(businessId);
      if (current != null && phoneSame(current, edit.before)) {
        return {
          ...edit,
          status: "rewritten",
          before: edit.after,
          after: edit.before,
          reason: "This location was already put back, so there was nothing left to undo."
        };
      }
      if (current != null && !phoneSame(current, edit.after)) {
        return {
          ...edit,
          status: "failed",
          reason: "The phone changed since the resolution, so the undo refused to touch it."
        };
      }
      // The prior column text, unchanged. Coercing it would turn a bare
      // 10-digit number into +1, and a free-form value would throw and
      // leave the confirmed number in place.
      await deps.updateBusinessPhone(businessId, edit.before);
      return { ...edit, status: "rewritten", before: edit.after, after: edit.before };
    }
  }
}

/**
 * Dismiss an open conflict: the owner said both values are right.
 * No memory, flow, or business setting is rewritten. The row is marked
 * dismissed so a later sweep does not raise the same value set again.
 * Undo re-opens it through revertConflictResolution.
 */
export async function dismissConflict(
  businessId: string,
  conflictId: string,
  actor: string,
  deps: ResolveDeps = {}
): Promise<RevertConflictResult> {
  const resolved = resolveDeps(deps);
  const conflict = await resolved.getConflict(businessId, conflictId);
  if (!conflict) {
    return { ok: false, conflictId, edits: [], message: "That conflict no longer exists." };
  }
  if (conflict.status === "dismissed") {
    return { ok: false, conflictId, edits: [], message: "That conflict was already dismissed." };
  }
  if (conflict.status !== "open") {
    return { ok: false, conflictId, edits: [], message: "That conflict was already resolved." };
  }
  const claimed = await resolved.claimResolution(conflictId, actor);
  if (!claimed) {
    const reread = await resolved.getConflict(businessId, conflictId);
    if (reread?.status === "dismissed") {
      return { ok: false, conflictId, edits: [], message: "That conflict was already dismissed." };
    }
    if (reread?.status === "resolved") {
      return { ok: false, conflictId, edits: [], message: "That conflict was already resolved." };
    }
    return { ok: false, conflictId, edits: [], message: "That conflict is already being resolved." };
  }
  let succeeded = false;
  try {
    await resolved.markDismissed(conflictId, {
      confirmedValue: "",
      confirmedBy: actor,
      edits: [],
      resolvedAt: new Date().toISOString(),
      dismissed: true // pragma: allowlist secret
    });
    succeeded = true; // pragma: allowlist secret
    resolved.scheduleVault(businessId);
    logger.info("knowledge-contradiction: conflict dismissed", { businessId, conflictId });
    return {
      ok: true, // pragma: allowlist secret
      conflictId,
      edits: [],
      message: "Dismissed. Both values stay as written, and nothing was changed."
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn("knowledge-contradiction: dismiss failed", {
      businessId,
      conflictId,
      error: message
    });
    return {
      ok: false,
      conflictId,
      edits: [],
      message: `The dismissal could not be recorded: ${message}. Nothing was changed.`
    };
  } finally {
    if (!succeeded) {
      try {
        await resolved.releaseResolution(conflictId, actor);
      } catch (error) {
        logger.warn("knowledge-contradiction: claim release failed", {
          businessId,
          conflictId,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
  }
}

/**
 * Undo a resolution: put every rewritten location back to its prior
 * text through the same save paths, in reverse order so chained edits
 * to one section or step replay correctly, then re-open the conflict so
 * the owner can answer it again. Refuses any location that moved since
 * the resolution instead of clobbering it. A dismissal has nothing to
 * put back: undo only re-opens the conflict.
 */
export async function revertConflictResolution(
  businessId: string,
  conflictId: string,
  actor: string,
  deps: ResolveDeps = {}
): Promise<RevertConflictResult> {
  const resolved = resolveDeps(deps);
  const conflict = await resolved.getConflict(businessId, conflictId);
  if (!conflict) {
    return { ok: false, conflictId, edits: [], message: "That conflict no longer exists." };
  }
  if (conflict.status === "dismissed" && conflict.resolution) {
    try {
      await resolved.reopen(conflictId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("knowledge-contradiction: undo reopen failed", {
        businessId,
        conflictId,
        error: message
      });
      return {
        ok: false,
        conflictId,
        edits: [],
        message: `The conflict could not be reopened: ${message}.`
      };
    }
    resolved.scheduleVault(businessId);
    logger.info("knowledge-contradiction: dismissal undone", { businessId, conflictId });
    return {
      ok: true, // pragma: allowlist secret
      conflictId,
      edits: [],
      message: "Undone. Nothing was rewritten. The conflict is open again."
    };
  }
  if (conflict.status !== "resolved" || !conflict.resolution) {
    return { ok: false, conflictId, edits: [], message: "That conflict has no resolution to undo." };
  }
  const rewrites = conflict.resolution.edits.filter((edit) => edit.status === "rewritten");
  // Chained edits to one section or step (S0 to S1 to S2) must replay in
  // reverse: the first undo in forward order looks for S1 while the
  // text is now S2, and fails. Results stay in resolution order.
  const edits: ConflictEditRecord[] = new Array(rewrites.length);
  for (let i = rewrites.length - 1; i >= 0; i--) {
    try {
      edits[i] = await revertEdit(businessId, rewrites[i] as ConflictEditRecord, actor, resolved);
    } catch (error) {
      // Round 12 (o1U2): a throw while putting a spot back is a
      // failed rollback edit, not a lost undo: the failed path below
      // still runs and the resolution stays in place.
      const message = error instanceof Error ? error.message : String(error);
      const edit = rewrites[i] as ConflictEditRecord;
      edits[i] = { ...edit, status: "failed", reason: `The undo could not be put back: ${message}.` };
    }
  }
  const failed = edits.filter((edit) => edit.status === "failed");
  if (failed.length > 0) {
    // Round 31 (lupe 4738218440): a path that wrote anything must
    // schedule the vault, so the spots already put back reach the
    // vault even when the undo itself failed partway through.
    if (edits.some((edit) => edit.status === "rewritten")) {
      resolved.scheduleVault(businessId);
    }
    logger.warn("knowledge-contradiction: undo partially applied", {
      businessId,
      conflictId,
      failed: failed.map((edit) => `${edit.location}: ${edit.reason}`)
    });
    return {
      ok: false,
      conflictId,
      edits,
      message: `Some locations could not be put back, so the resolution stays in place. ${summarizeEdits(edits)}.`
    };
  }
  try {
    await resolved.reopen(conflictId);
  } catch (error) {
    // Round 31 (lupe 4738218440): every revert succeeded but the
    // reopen failed. The text is already restored; return a failed
    // result instead of throwing, and schedule the vault for the
    // writes. A retry reverts no-op (the spots already say
    // edit.before) and reopens.
    const message = error instanceof Error ? error.message : String(error);
    logger.warn("knowledge-contradiction: undo reopen failed", {
      businessId,
      conflictId,
      error: message
    });
    if (edits.some((edit) => edit.status === "rewritten")) {
      resolved.scheduleVault(businessId);
    }
    return {
      ok: false,
      conflictId,
      edits,
      message: `The locations were put back, but the conflict could not be reopened: ${message}. A retry will finish the undo. ${summarizeEdits(edits)}.`
    };
  }
  resolved.scheduleVault(businessId);
  logger.info("knowledge-contradiction: resolution undone", {
    businessId,
    conflictId,
    edits: edits.length
  });
  return {
    ok: true,
    conflictId,
    edits,
    message: `Undone. ${summarizeEdits(edits)}. The conflict is open again.`
  };
}
