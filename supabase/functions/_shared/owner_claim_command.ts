/**
 * Owner and teammate sentences that assign a lead, parsed before any model
 * call.
 *
 * "DAVID is claiming Prerana" and "I'm claiming Anthony R" were reaching
 * update_contact, which writes owner_employee_id and skips the claim. A
 * parked wait_for_reply also swallowed "David Lane will be claiming France
 * Chester Brown Lead." (Amy Laidlaw, 2026-10-20): the job was stored done
 * with no reply and attempt_count stayed 0, because the wait resumed an
 * unrelated run and the staff gate never enqueued an owner turn.
 *
 * "Jason is claiming the lead Elfy Potter" (Amy Laidlaw, 2026-11-08, job
 * 03aac9a1-91d7-40a9-9b77-c360311da9b0) did parse, but the lead was stored
 * as "the lead Elfy Potter", so the lookup answered "I couldn't find a
 * contact named the lead Elfy Potter." The same turn must also understand
 * "assign Elfy to Jason", "Jason is taking Elfy", and "Jason's got this
 * one".
 *
 * Digit claims ("1", "1, Name") stay on the offer parser. This module is
 * only the prose forms. A second line means the text is not a pure claim
 * command: the model sees the whole message. The one exception is an
 * assign command with a forwarded lead under it, parsed by
 * parseOwnerAssignmentCommand below for the deterministic SMS intercept.
 * A text claim still does not stop a Needs Follow Up cadence. That
 * decision stays in claimLeadForCaller.
 */

export type OwnerClaimCommand = {
  /** The lead as typed. Empty when `recentLead` is set. */
  lead: string;
  /** Null when the speaker is claiming for themselves. */
  teammate: string | null;
  /**
   * The sentence points at the lead already in front of the speaker
   * ("this one", "this lead", "the lead") and names nobody. The caller
   * fills `lead` from recent messages, or asks which lead.
   */
  recentLead?: boolean;
};

const SELF_CLAIM_RE = /^(?:i'm|i’m|im|i am)\s+claiming\s+(.+)$/i;
const SELF_TAKE_RE = /^(?:i'm|i’m|im|i am|i'll|i’ll|i will be)\s+taking\s+(.+)$/i;
const SELF_GOT_RE = /^(?:i've|i’ve|i have)\s+got\s+(.+)$/i;
const NAMED_CLAIM_RE = /^(.+?)\s+(?:is|will be)\s+claiming\s+(.+)$/i;
const NAMED_TAKE_RE = /^(.+?)\s+(?:is|will be)\s+taking\s+(.+)$/i;
const NAMED_PAST_RE = /^(.+?)\s+(?:claimed|took)\s+(.+)$/i;
const APOSTROPHE_GOT_RE = /^(.+?)['’]s\s+got\s+(.+)$/i;
const HAS_GOT_RE = /^(.+?)\s+has\s+got\s+(.+)$/i;
const GOT_RE = /^(.+?)\s+got\s+(.+)$/i;
const ASSIGN_RE =
  /^(?:(?:please|can you|could you)\s*,?\s+)?assign\s+(.+?)\s+to\s+(.+)$/i;

/**
 * Words that cannot be a person's name. "the day off" and "a new roof"
 * are not leads. "Day" alone is still a name: only these closed words
 * are rejected, and only on the newer verbs. "is claiming" stays loose
 * so "The seller is claiming the roof is new" still parses and the roster
 * gate, not this list, decides whether the model answers.
 */
const FUNCTION_WORD: ReadonlySet<string> = new Set([
  "a",
  "an",
  "the",
  "this",
  "that",
  "these",
  "those",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "of",
  "for",
  "to",
  "and",
  "or",
  "with",
  "on",
  "in",
  "at",
  "from",
  "by",
  "off",
  "it",
  "them",
  "my",
  "our",
  "your",
  "his",
  "her",
  "their",
  "its",
  "not",
  "i",
  "me",
  "we",
  "you",
  "he",
  "she",
  "they",
  // Question auxiliaries. "Has Jason" is not a teammate named Has.
  // "Will" and "May" stay out: they are also first names.
  "has",
  "have",
  "had",
  "did",
  "do",
  "does"
]);

const CONTEXT_NOISE: ReadonlySet<string> = new Set([
  ...FUNCTION_WORD,
  "assistant",
  "click",
  "com",
  "coworker",
  "done",
  "got",
  "hello",
  "hey",
  "hi",
  "here",
  "noted",
  "ok",
  "okay",
  "http",
  "https",
  "inquiry",
  "lead",
  "message",
  "new",
  "office",
  "owner",
  "please",
  "realtor",
  "referral",
  "reminder",
  "reply",
  "sms",
  "sure",
  "team",
  "text",
  "thank",
  "thanks",
  "today",
  "update",
  "yes"
]);

const NAME_WORD = "[A-Za-z][A-Za-z'’.-]*";
// Spaces and tabs only. JavaScript \\s also matches newlines, which glued
// "Elfy Potter" to the "F" on the next line.
const NAME_SEQ = `${NAME_WORD}(?:[ \\t]+${NAME_WORD}){0,3}`;
// Loose scan keeps capitalized words, so "called" does not become part of
// the lead. Explicit "from" / "Lead:" patterns still accept any case.
const CAPITAL_WORD = "[A-Z][A-Za-z'’.-]*";
const CAPITAL_SEQ = `${CAPITAL_WORD}(?:[ \\t]+${CAPITAL_WORD}){0,3}`;

function claimBody(text: string): string | null {
  const trimmed = text.trim();
  // Channel markers the owner turn prepends ("[SMS from owner] ...").
  const body = trimmed.replace(/^\[[^\]]{1,80}\]\s*/, "");
  const unquoted = body.replace(/^["“”']+|["“”']+$/g, "").trim();
  // A later line is part of the message. Do not claim from the first line
  // and drop the rest.
  if (/[\r\n]/.test(unquoted)) return null;
  return unquoted;
}

/** Drop a trailing "lead", a reason clause, and leftover punctuation. */
export function cleanClaimLead(raw: string): string {
  let lead = raw.trim().replace(/[.!?,;:]+$/g, "").trim();
  const reason = lead.match(/^(.*?)\s+as\s+(?:i|we|he|she|they|already)\b/i);
  if (reason?.[1]?.trim()) lead = reason[1].trim();
  lead = stripLeadingLeadRole(lead);
  lead = lead.replace(/\s+lead$/i, "").trim();
  lead = lead.replace(/[.!?,;:]+$/g, "").trim();
  lead = lead.replace(/\s+thanks?$/i, "").trim();
  return lead;
}

/**
 * "the lead Elfy Potter", "this lead, ELFY", "a lead for Elfy", and
 * "lead named Elfy" all name Elfy. A bare "the lead" has nothing after
 * the role word, so it stays for the deictic check.
 */
function stripLeadingLeadRole(lead: string): string {
  const filled = lead.match(
    /^(?:(?:the|this|that|a|an)\s+)?lead(?:\s*,)?(?:\s+(?:named|called|for))?\s+(.+)$/i
  );
  if (filled?.[1]?.trim()) return filled[1].trim();
  return lead;
}

function cleanTeammate(raw: string): string {
  let name = raw.trim().replace(/[.!?,;:]+$/g, "").trim();
  name = name.replace(/\s+(?:thanks?|please)$/i, "").trim();
  name = name.replace(/[.!?,;:]+$/g, "").trim();
  return name;
}

function looksLikePersonName(value: string): boolean {
  const tokens = value.split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length < 1 || tokens.length > 5) return false;
  for (const token of tokens) {
    if (FUNCTION_WORD.has(token.toLowerCase())) return false;
    if (!/^[A-Za-z][A-Za-z'’.-]*$/.test(token)) return false;
  }
  return true;
}

/**
 * "this one", "this lead", "the lead", "her". A bare "it", "this", or
 * "that" is an acknowledgement ("I got it"), not a lead.
 * Checked on the raw object, before "lead" is stripped off the end.
 */
function isDeicticLead(raw: string): boolean {
  let lead = raw.trim().replace(/[.!?,;:]+$/g, "").trim();
  const reason = lead.match(/^(.*?)\s+as\s+(?:i|we|he|she|they|already)\b/i);
  if (reason?.[1]?.trim()) lead = reason[1].trim();
  return (
    /^(?:this|that|the)\s+(?:one|lead)$/i.test(lead) || /^(?:them|him|her)$/i.test(lead)
  );
}

function command(
  lead: string,
  teammate: string | null,
  recent: boolean
): OwnerClaimCommand {
  if (recent) return { lead: "", teammate, recentLead: true };
  return { lead, teammate };
}

function finish(
  teammateRaw: string | null,
  leadRaw: string,
  strict: boolean
): OwnerClaimCommand | null {
  const recent = isDeicticLead(leadRaw);
  const cleaned = cleanClaimLead(leadRaw);
  const lead = recent ? "" : cleaned;
  if (!recent && lead.length < 2) return null;
  if (strict && !recent && !looksLikePersonName(lead)) return null;

  if (teammateRaw === null) return command(lead, null, recent);
  const teammate = cleanTeammate(teammateRaw);
  if (/^(?:i|me|myself)$/i.test(teammate)) return command(lead, null, recent);
  if (teammate.length < 2) return null;
  if (strict && !looksLikePersonName(teammate)) return null;
  return command(lead, teammate, recent);
}

/**
 * The forms an owner or teammate texts:
 * "I'm claiming X", "NAME is/will be claiming X", "NAME is taking X",
 * "NAME claimed/took X", "NAME's got X", "assign X to NAME".
 * Null when the text is not one of those, or the lead name is too short.
 * Newer verbs ("taking", "got", "assign") also return null when the lead
 * or the teammate is not a person's name, so "Jason took the day off"
 * stays with the model.
 */
export function parseOwnerClaimCommand(text: string): OwnerClaimCommand | null {
  const line = claimBody(text);
  if (!line) return null;
  // A question is not a command, except a request to assign
  // ("could you assign Elfy to Jason?"). "Has Jason claimed Elfy?"
  // must not write the claim.
  if (/\?\s*$/.test(line) && !ASSIGN_RE.test(line)) return null;

  const selfClaim = line.match(SELF_CLAIM_RE);
  if (selfClaim) return finish(null, selfClaim[1] as string, false);

  const selfTake = line.match(SELF_TAKE_RE);
  if (selfTake) return finish(null, selfTake[1] as string, true);

  const selfGot = line.match(SELF_GOT_RE);
  if (selfGot) return finish(null, selfGot[1] as string, true);

  const namedClaim = line.match(NAMED_CLAIM_RE);
  if (namedClaim) return finish(namedClaim[1] as string, namedClaim[2] as string, false);

  const namedTake = line.match(NAMED_TAKE_RE);
  if (namedTake) return finish(namedTake[1] as string, namedTake[2] as string, true);

  const namedPast = line.match(NAMED_PAST_RE);
  if (namedPast) return finish(namedPast[1] as string, namedPast[2] as string, true);

  const apostropheGot = line.match(APOSTROPHE_GOT_RE);
  if (apostropheGot) {
    return finish(apostropheGot[1] as string, apostropheGot[2] as string, true);
  }

  const hasGot = line.match(HAS_GOT_RE);
  if (hasGot) return finish(hasGot[1] as string, hasGot[2] as string, true);

  const got = line.match(GOT_RE);
  if (got) return finish(got[1] as string, got[2] as string, true);

  const assign = line.match(ASSIGN_RE);
  if (assign) return finish(assign[2] as string, assign[1] as string, true);

  return null;
}

export type OwnerAssignmentCommand = {
  /** The lead as typed. Empty when `recentLead` is set. */
  lead: string;
  /** Null when the speaker assigns to themselves ("assign X to me"). */
  teammate: string | null;
  /** "this lead" / "this one": fill from the forwarded text or context. */
  recentLead?: boolean;
  /** "Name: ..." from the lines after the command, when present. */
  forwardedName: string | null;
  /** "Phone: ..." from the lines after the command, normalized to E.164. */
  forwardedPhone: string | null;
  /** Everything after the command line, trimmed ("" when single-line). */
  forwardedText: string;
};

/** NANP normalization for a forwarded "Phone:" value; null when unusable. */
function forwardedPhoneE164(raw: string): string | null {
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("+")) {
    return digits.length >= 11 && digits.length <= 15 ? `+${digits}` : null;
  }
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

/**
 * The assignment instruction an owner or manager texts, parsed from the
 * FIRST line only so a forwarded lead may follow it:
 *
 *   Assign this lead to David:
 *
 *   New ShowcaseMLS Lead!
 *   Name: Frederick Coleman
 *   Phone: (870) 555-0107
 *
 * (Amy Laidlaw, 2026-12-31: the multiline text hit the staff reply gate
 * with assistant replies off, so nothing was assigned and the parked run
 * round-robined the lead overnight.) Unlike a claim sentence, where a
 * second line means the model should see the whole message, an assign
 * command's later lines are the lead being forwarded, so they are parsed
 * for Name:/Phone: instead of dropping the command. The question guard
 * stays: only a "can/could you assign ...?" request form counts, a bare
 * "Assign X to Dave?" is a question, not an instruction.
 */
export function parseOwnerAssignmentCommand(
  text: string
): OwnerAssignmentCommand | null {
  const lines = text.split(/\r\n|\r|\n/);
  const firstIndex = lines.findIndex((line) => line.trim().length > 0);
  if (firstIndex < 0) return null;
  const first = (lines[firstIndex] as string)
    .trim()
    .replace(/^\[[^\]]{1,80}\]\s*/, "")
    .replace(/^["\u201c\u201d']+|["\u201c\u201d']+$/g, "")
    .trim();
  if (/\?\s*$/.test(first) && !/^(?:can|could) you\b/i.test(first)) return null;
  const assign = first.match(ASSIGN_RE);
  if (!assign) return null;
  const parsed = finish(assign[2] as string, assign[1] as string, true);
  if (!parsed) return null;

  const forwardedText = lines
    .slice(firstIndex + 1)
    .join("\n")
    .trim();
  let forwardedName: string | null = null;
  let forwardedPhone: string | null = null;
  if (forwardedText) {
    const nameMatch = forwardedText.match(/^(?:name|lead)\s*:\s*(.+)$/im);
    if (nameMatch) {
      const candidate = cleanClaimLead(nameMatch[1] as string);
      if (looksLikePersonName(candidate)) forwardedName = candidate;
    }
    const phoneMatch = forwardedText.match(/^phone\s*:\s*([+()\-.\d ]+)$/im);
    if (phoneMatch) forwardedPhone = forwardedPhoneE164(phoneMatch[1] as string);
  }
  return {
    lead: parsed.lead,
    teammate: parsed.teammate,
    ...(parsed.recentLead ? { recentLead: true } : {}),
    forwardedName,
    forwardedPhone,
    forwardedText
  };
}

function tidyContextName(raw: string): string | null {
  const name = raw
    .replace(/['’]s$/i, "")
    .replace(/[.!?,;:]+$/g, "")
    .trim();
  if (!looksLikePersonName(name)) return null;
  const tokens = name.split(/\s+/);
  if (tokens.some((token) => CONTEXT_NOISE.has(token.toLowerCase()))) return null;
  return name;
}

/**
 * "from Elfy Potter in Chandler" captures four words. Keep the name and
 * stop at the preposition. "and" or "or" means two people, so the phrase
 * is not one lead. A noise word such as "assistant" rejects the whole
 * phrase, so "from Amy's assistant" is not a lead named Amy.
 */
const NAME_SPLIT = new Set(["and", "or"]);

function explicitLeadName(raw: string): string | null {
  const tokens = raw.trim().split(/\s+/).filter((token) => token.length > 0);
  const kept: string[] = [];
  for (const token of tokens) {
    const lower = token.toLowerCase().replace(/^[.!,;:]+|[.!,;:]+$/g, "");
    if (NAME_SPLIT.has(lower)) return null;
    if (FUNCTION_WORD.has(lower)) break;
    if (CONTEXT_NOISE.has(lower)) return null;
    kept.push(token.replace(/^[.!,;:]+|[.!,;:]+$/g, ""));
  }
  if (kept.length === 0) return null;
  return tidyContextName(kept.join(" "));
}

function collectMatches(text: string, pattern: RegExp, explicit = false): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(pattern)) {
    // Every pattern has one required capture. matchAll does not yield a hit
    // without it. The check only satisfies the type.
    const captured = match[1];
    /* c8 ignore next */
    if (captured === undefined) continue;
    const name = explicit ? explicitLeadName(captured) : tidyContextName(captured);
    if (!name || found.includes(name)) continue;
    found.push(name);
  }
  return found;
}

/**
 * The lead a "this one" / "this lead" sentence is about, taken from the
 * messages before it (oldest first). One clear name wins. Two names in the
 * newest message that names anyone is ambiguous: return null and ask,
 * rather than assigning the wrong person. "from Elfy Potter" and
 * "Lead: Elfy Potter" beat a loose scan of the same line, so a city in
 * the same text does not compete.
 */
export function leadNameFromContext(texts: readonly string[]): string | null {
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    const text = texts[i];
    if (!text?.trim()) continue;
    // Fresh regexes per line. A /g pattern keeps lastIndex, and reusing one
    // across lines skips the start of the next line.
    const explicitPatterns = [
      new RegExp(`\\bfrom\\s+(${NAME_SEQ})`, "gi"),
      new RegExp(`\\b(?:lead|name)\\s*:\\s*(${NAME_SEQ})`, "gi"),
      new RegExp(`(?:^|[\\n])\\s*F\\s*,\\s*(${NAME_SEQ})`, "gi"),
      new RegExp(`(?:^|[\\n])\\s*(${NAME_SEQ})\\s*,\\s*F\\b`, "gi")
    ];
    const explicit: string[] = [];
    for (const pattern of explicitPatterns) {
      for (const name of collectMatches(text, pattern, true)) {
        if (!explicit.includes(name)) explicit.push(name);
      }
    }
    const explicitChoice = explicit.length === 1 ? explicit[0] : undefined;
    if (explicitChoice) return explicitChoice;
    if (explicit.length > 1) return null;
    const names = collectMatches(text, new RegExp(`\\b(${CAPITAL_SEQ})\\b`, "g"));
    const looseChoice = names.length === 1 ? names[0] : undefined;
    if (looseChoice) return looseChoice;
    if (names.length > 1) return null;
  }
  return null;
}
