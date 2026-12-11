/**
 * Pure guards for the Dec 11 conversation-effectiveness audit.
 *
 * No I/O. The SMS worker, the voice bridge (lockstep copy), the booking
 * slot chooser, and the call summarizer all call these. The voice-bridge
 * file vps/voice-bridge/src/conversation-guards.ts is the same text: the
 * bridge cannot import this module.
 */

export type InboundHoldKind = "complaint" | "partner_portal_reminder";

export type InboundHold = {
  kind: InboundHoldKind;
  /** Short reason stored on the job and sent to the owner alert. */
  reason: string;
};

/**
 * Angry complaint: a bad-review threat, or strong anger at the service.
 * Mild disappointment ("the ads are not working") is not a hold. The
 * example is "the service was pathetic. I will provide a very discouraging
 * review".
 */
const REVIEW_THREAT_RE =
  /\b(?:bad|negative|terrible|horrible|discouraging|awful|poor|zero[- ]star|one[- ]star|1[- ]star)\b(?:\s+[a-z0-9'-]+){0,3}\s+reviews?\b/i;

const SERVICE_ANGER_RE =
  /\b(?:your|the) service (?:was|is) (?:pathetic|disgusting|outrageous|unacceptable)\b|\bthis is (?:a scam|a rip-?off|pathetic|outrageous|unacceptable)\b|\b(?:you|your (?:company|team)) (?:are|were|is|was) (?:pathetic|a scam|a rip-?off)\b|\b(?:furious|livid) (?:with|at) you\b|\bworst (?:service|experience)\b|\bnever (?:use|using) you again\b|\bwaste of (?:my )?money\b/i;

/**
 * Automated partner-portal reminder. Needs the partner name AND a reminder
 * or portal-update cue, so "I found you on Clever" stays a normal lead text.
 */
const PORTAL_PARTNER_RE = /\b(?:clever|listwithclever|home\s*light)\b/i;
const PORTAL_CUE_RE = /\b(?:portal|log\s*in|login)\b/i;

/** No auto-reply. The owner is alerted instead. Null when the text is ordinary. */
export function classifyInboundHold(text: string): InboundHold | null {
  const raw = text.trim();
  if (!raw) return null;
  if (PORTAL_PARTNER_RE.test(raw) && PORTAL_CUE_RE.test(raw)) {
    return {
      kind: "partner_portal_reminder",
      reason: "Partner portal reminder. A person should update the portal. No auto-reply was sent."
    };
  }
  if (REVIEW_THREAT_RE.test(raw) || SERVICE_ANGER_RE.test(raw)) {
    return {
      kind: "complaint",
      reason: "Angry customer complaint. A person should reply. No auto-reply was sent."
    };
  }
  return null;
}

export type PartnerStaffHit = {
  partner: "Clever" | "HomeLight";
  quote: string;
};

const STAFF_NAME =
  "(?!(?:a|an|the|seller|homeowner|agent|working|calling|just|not)\\b)[A-Za-z][A-Za-z'-]{1,30}";
const STAFF_PERSON = `${STAFF_NAME}(?:\\s+${STAFF_NAME})?`;
const STAFF_HELLO = "(?:(?:hi|hello|hey)[,.]?\\s+)?";

const PARTNER_STAFF_RULES: Array<{ partner: "Clever" | "HomeLight"; re: RegExp }> = [
  { partner: "Clever", re: /\bi(?:'m| am)\s+with\s+(?:the\s+)?clever(?!')\b(?!\s*[.!]?[\s,]*\b(?:they|who|that(?!['\u2019]s))\b)/i },
  { partner: "Clever", re: /\bi work\s+for\s+(?:the\s+)?clever(?!')\b/i },
  { partner: "Clever", re: /\bcalling\s+(?:on behalf of|from)\s+(?:the\s+)?clever(?!')\b/i },
  { partner: "Clever", re: /\bi(?:'m| am)\s+(?:a|the)\s+clever\s+(?:partner|staff|representative|rep)\b/i },
  {
    partner: "Clever",
    re: new RegExp(
      `\\bi(?:'m| am)\\s+${STAFF_PERSON}\\s+from\\s+(?:the\\s+)?clever(?!')\\b`,
      "i"
    )
  },
  {
    partner: "Clever",
    re: new RegExp(
      `\\b${STAFF_HELLO}this is\\s+${STAFF_PERSON}\\s+(?:from|with)\\s+(?:the\\s+)?clever(?!')\\b`,
      "i"
    )
  },
  { partner: "HomeLight", re: /\bi(?:'m| am)\s+with\s+(?:the\s+)?home\s*light(?!')\b(?!\s*[.!]?[\s,]*\b(?:they|who|that(?!['\u2019]s))\b)/i },
  { partner: "HomeLight", re: /\bi work\s+for\s+(?:the\s+)?home\s*light(?!')\b/i },
  {
    partner: "HomeLight",
    re: /\bcalling\s+(?:on behalf of|from)\s+(?:the\s+)?home\s*light(?!')\b/i
  },
  { partner: "HomeLight", re: /\bi(?:'m| am)\s+(?:a|the)\s+home\s*light\s+(?:partner|staff|representative|rep)\b/i },
  {
    partner: "HomeLight",
    re: new RegExp(
      `\\bi(?:'m| am)\\s+${STAFF_PERSON}\\s+from\\s+(?:the\\s+)?home\\s*light(?!')\\b`,
      "i"
    )
  },
  {
    partner: "HomeLight",
    re: new RegExp(
      `\\b${STAFF_HELLO}this is\\s+${STAFF_PERSON}\\s+(?:from|with)\\s+(?:the\\s+)?home\\s*light(?!')\\b`,
      "i"
    )
  }
];

/** Caller words that identify Clever or HomeLight partner staff. Null otherwise. */
export function partnerStaffSelfId(text: string): PartnerStaffHit | null {
  const raw = text.trim();
  if (!raw) return null;
  for (const rule of PARTNER_STAFF_RULES) {
    const match = rule.re.exec(raw);
    if (!match || match.index === undefined) continue;
    const start = Math.max(0, match.index - 40);
    const end = Math.min(raw.length, match.index + match[0].length + 40);
    return { partner: rule.partner, quote: raw.slice(start, end).trim() };
  }
  return null;
}

/**
 * Caller lines from an intake transcript ("Client:" / "Caller:"). When the
 * text has no labels, the whole transcript is the caller.
 */
export function partnerStaffFromTranscript(transcript: string): PartnerStaffHit | null {
  const caller = transcript
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^(?:client|caller)\s*:/i.test(line))
    .map((line) => line.replace(/^(?:client|caller)\s*:/i, "").trim())
    .filter((line) => line.length > 0)
    .join("\n");
  return partnerStaffSelfId(caller.length > 0 ? caller : transcript);
}

const EMAIL_CLAIM_RES: RegExp[] = [
  /\bi(?:'ve)?\s+just\s+(?:emailed|e-mailed)\b/i,
  /\bi(?:'ve)?\s+just\s+sent\s+(?:you\s+|them\s+)?(?:an\s+|a\s+|the\s+)?e-?mails?\b/i,
  /\bi(?:'ve|\s+have)(?:\s+just)?\s+(?:emailed|e-mailed)\b(?![^.?\n]{0,40}\b(?:yesterday|earlier|before|previously|last\s+(?:week|weekend|time|night|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b)/i,
  /\bi(?:'ve)?\s+(?:emailed|e-mailed)\s+(?:you\s+|them\s+)?(?:the\s+|a\s+)?link\b/i,
  /\bi(?:'ve)?\s+sent\s+(?:you\s+|them\s+)(?:an\s+|the\s+)?emails?\b/i,
  /\bsent\s+(?:you\s+|them\s+)?the\s+link\s+(?:by\s+|via\s+|in\s+|to\s+your\s+)?emails?\b/i
];

export const UNBACKED_EMAIL_SENTENCE = "I was not able to email that.";

function sentencesOf(body: string): string[] {
  const parts = body
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts : [body.trim()].filter((part) => part.length > 0);
}

function sentenceClaimsEmail(sentence: string): boolean {
  const trimmed = sentence.trim();
  if (!trimmed || trimmed.endsWith("?")) return false;
  return EMAIL_CLAIM_RES.some((pattern) => pattern.test(trimmed));
}

/** "email_send_claim" when the text says an email already went out. */
export function emailSendClaimReason(body: string): "email_send_claim" | null {
  return sentencesOf(body).some(sentenceClaimsEmail) ? "email_send_claim" : null;
}

/**
 * Replace past-tense "I emailed" sentences when no send succeeded. A
 * question and a future "I will email" stay. `emailSucceeded` true leaves // pragma: allowlist secret
 * the text unchanged.
 */
export function rewriteUnbackedEmailClaim(
  body: string,
  emailSucceeded: boolean
): { text: string; rewritten: boolean } {
  if (emailSucceeded || !emailSendClaimReason(body)) return { text: body, rewritten: false };
  const next = sentencesOf(body)
    .map((sentence) => (sentenceClaimsEmail(sentence) ? UNBACKED_EMAIL_SENTENCE : sentence))
    .join(" ");
  return { text: next, rewritten: true }; // pragma: allowlist secret
}

export type AssistantEmailRow = {
  source?: string | null;
  direction?: string | null;
  created_at?: string | null;
  to_email?: string | null;
};

const ASSISTANT_EMAIL_SOURCES = new Set(["sms_assistant", "voice_assistant"]);

/**
 * Set when a row shows an assistant email that went out at or after `sinceMs`.
 * An omitted or empty address list does not filter. A non-empty list requires
 * `to_email` to be one of those addresses.
 */
export function assistantEmailSucceeded(
  rows: AssistantEmailRow[] | null,
  sinceMs: number,
  toEmails?: readonly string[]
): boolean {
  if (!rows) return false;
  const allowed =
    toEmails && toEmails.length > 0
      ? new Set(toEmails.map((email) => email.toLowerCase()))
      : null;
  return rows.some((row) => {
    if (row.direction && row.direction !== "outbound") return false;
    if (!row.source || !ASSISTANT_EMAIL_SOURCES.has(row.source)) return false;
    if (allowed) {
      const to = typeof row.to_email === "string" ? row.to_email.trim().toLowerCase() : "";
      if (!to || !allowed.has(to)) return false;
    }
    const at = Date.parse(row.created_at ?? "");
    return Number.isFinite(at) && at >= sinceMs;
  });
}

const CONFUSION_RE =
  /\b(?:huh|what do you mean|i don'?t understand|i do not understand|no entiendo|no entend[ií]|come again|pardon|sorry what|repeat that|say that again)\b/iu;

// "no sé" is uncertainty. The accent is not a word character in a non-unicode
// boundary, so this check uses the unicode flag and does not consume the comma.
const NO_SE_RE = /\bno s[eé](?=\s*,|\s+que\b|$)/iu;

// "no entendí" ends on an accent. A plain \b does not see that letter, even
// with the unicode flag, so the boundary is a letter lookaround.
const NO_ENTENDI_RE = /(?<![\p{L}\p{N}_])no entend[ií](?![\p{L}\p{N}_])/iu;

const FILLER_ONLY_RE = /^(?:uh+|um+|er+|ah+|mm+|hmm+|mhm+|mm-?hmm|uh-?huh|hello|hi|hey)[.!?]*$/i;

function foldSpeech(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2212]/g, "-");
}

/** A letter from a non-Latin script. Punctuation, including curly quotes, is not a letter. */
const NON_LATIN_LETTER_RE = /[^\p{Script=Latin}\p{N}\p{P}\p{Z}\p{S}\p{M}\p{C}]/u;

const CLEAR_ACCEPT_RE =
  /^(?:yes|yeah|yep|yup|si|sí|sure|ok|okay|perfect|great|absolutely|definitely|that works|that one|sounds good|book it|please book it|lets book it|let's book it|go ahead|do it|claro|dale|perfecto|de acuerdo|est[aá] bien)(?:[.!])?$/i;

const CLEAR_ACCEPT_YES_RE =
  /^(?:yes|yeah|yep|yup|si|sí|sure|ok|okay|claro)(?:[, ]+(?:please|book it|that works|that one|do it|go ahead|that'?s fine))+[.!?]?$/i;

const TIME_ACCEPT_WORD = "works|ok|okay|yes|si|sí|bien|perfecto|fine|free";
const EN_HOUR = "ten|eleven|twelve|two|three|four|five|six|seven|eight|nine";
const ES_HOUR = "diez|once|doce|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve";
// "once" is also the English word, and "una" is the Spanish article. They
// count only after "a las", not as a bare hour next to "yes" or "okay".
const SAFE_HOUR = `${EN_HOUR}|diez|doce|dos|tres|cuatro|cinco|seis|siete|ocho|nueve`;

// A clock next to an agreement word, in either order. A bare "5pm" or "at 3"
// inside a longer sentence is not enough: "how about 5pm" and "busy at 3"
// are not a yes. Letter lookarounds, not \b: \b does not see "í" in "sí".
const WORD_BEFORE = "(?<![\\p{L}\\p{N}_])";
const WORD_AFTER = "(?![\\p{L}\\p{N}_])";
// A digit counts as a clock only with am/pm, a colon time, "at", or "a las".
// A bare "3" counts only when the next or previous word is works, ok, or fine.
const CLOCK_TOKEN = `\\d{1,2}(?::[0-5]\\d)?\\s*(?:a\\.?m\\.?|p\\.?m\\.?)|\\d{1,2}:[0-5]\\d|at\\s+(?:\\d{1,2}|${EN_HOUR})|a las\\s+(?:\\d{1,2}|${ES_HOUR})`;
const TIME_WITH_ACCEPT_RE = new RegExp(
  `${WORD_BEFORE}(?:(?:${TIME_ACCEPT_WORD})${WORD_AFTER}[^.?\\n]{0,16}${WORD_BEFORE}(?:${CLOCK_TOKEN})|(?:${CLOCK_TOKEN})${WORD_AFTER}[^.?\\n]{0,16}${WORD_BEFORE}(?:${TIME_ACCEPT_WORD}))${WORD_AFTER}`,
  "iu"
);
const BARE_NUMBER_ACCEPT_RE = new RegExp(
  `${WORD_BEFORE}(?:(?:works|ok|okay|fine|bien|perfecto)${WORD_AFTER}\\s+\\d{1,2}${WORD_AFTER}|\\d{1,2}${WORD_AFTER}\\s+(?:works|ok|okay|fine|bien|perfecto)${WORD_AFTER})`,
  "iu"
);
// "3 is fine", "ten is fine", "3 still works", and "three o'clock works".
// The words between the hour and the agreement are only is, still, sounds,
// or o'clock, so "2 kids is fine" does not match.
const HOUR_TOKEN = `\\d{1,2}|${SAFE_HOUR}`;
// "3pm works" still counts when the same turn also says "can we book it".
const STRONG_TIME_YES_RE = new RegExp(
  `${WORD_BEFORE}(?:${CLOCK_TOKEN}|${HOUR_TOKEN})(?:\\s+o'?clock)?(?:\\s+(?:is|still|sounds))?\\s+(?:works|ok|okay|fine|bien|perfecto)${WORD_AFTER}`,
  "iu"
);
const NUMBER_THEN_ACCEPT_RE = new RegExp(
  `${WORD_BEFORE}(?:${HOUR_TOKEN})(?:\\s+o'?clock)?(?:\\s+(?:is|still|sounds))?\\s+(?:works|ok|okay|fine|bien|perfecto)${WORD_AFTER}`,
  "iu"
);
// The whole reply is a yes plus a bare hour: "yes, 3." or "sí, diez".
// A longer sentence such as "yes, I have 2 kids" is not this.
const YES_BARE_HOUR_RE = new RegExp(
  `^(?:yes|yeah|yep|yup|si|sí|ok|okay),?\\s+(?:${HOUR_TOKEN})(?:\\s+o'?clock)?(?:\\s+please)?[.!]?\\s*$`,
  "iu"
);

const BARE_HOUR_ACCEPT_RE = new RegExp(
  `${WORD_BEFORE}(?:(?:works|ok|okay|fine|bien|perfecto)${WORD_AFTER}\\s*,?\\s+(?:${SAFE_HOUR})${WORD_AFTER}|(?:${SAFE_HOUR})${WORD_AFTER}\\s*,?\\s+(?:works|ok|okay|fine|bien|perfecto)${WORD_AFTER})`,
  "iu"
);

// The whole turn is a time, such as "3pm", "at 3", or "a las diez".
const BARE_TIME_TURN_RE = new RegExp(
  `^(?:at\\s+(?:\\d{1,2}|${EN_HOUR})|a las\\s+(?:\\d{1,2}|${ES_HOUR})|\\d{1,2}(?::[0-5]\\d)?\\s*(?:a\\.?m\\.?|p\\.?m\\.?))$`,
  "i"
);

/**
 * Confused, filler, or non-Latin speech. The booking matcher must not
 * treat it as a choice. Clear English and Spanish answers are not blocked.
 */
export function schedulingTurnIsBlocked(text: string): boolean {
  const trimmed = foldSpeech(text).trim();
  if (!trimmed) return true; // pragma: allowlist secret
  if (NON_LATIN_LETTER_RE.test(trimmed)) return true; // pragma: allowlist secret
  const normalized = trimmed.toLowerCase().replace(/\s+/g, " ");
  if (FILLER_ONLY_RE.test(normalized)) return true; // pragma: allowlist secret
  if (CONFUSION_RE.test(normalized) || NO_SE_RE.test(normalized) || NO_ENTENDI_RE.test(normalized)) return true; // pragma: allowlist secret
  return false;
}

const SCHEDULING_DENIAL_RE =
  /\b(?:not|don'?t|do not|doesn'?t|does not|didn'?t|did not|can'?t|cannot|won'?t|will not|isn'?t|is not|never|nope|nah|no one)\b|\bno[,.]/i;

// These move the time. They win over "3pm works, but how about 5".
const SCHEDULING_COUNTER_RE = /\b(?:how about|what about|instead|busy|rather)\b/i;
// "can we book it" can follow a settled time. It only blocks when no time was settled.
const SCHEDULING_PROPOSAL_RE = /\b(?:can we|can you\s+(?:call|do))\b/i;

/**
 * Clear agreement to a time: an English or Spanish yes, a turn that is only
 * a time, or a time sitting next to an agreement word. A question, a
 * refusal, a counter-proposal, "busy at 3", confused speech, filler, and
 * non-Latin replies are never agreement.
 */
export function isClearSchedulingConsent(text: string): boolean {
  const trimmed = foldSpeech(text).trim();
  if (!trimmed || schedulingTurnIsBlocked(trimmed)) return false;
  const normalized = trimmed.toLowerCase().replace(/\s+/g, " ");
  if (normalized.endsWith("?")) return false;
  if (CLEAR_ACCEPT_RE.test(normalized) || CLEAR_ACCEPT_YES_RE.test(normalized)) return true; // pragma: allowlist secret
  if (SCHEDULING_DENIAL_RE.test(normalized) || SCHEDULING_COUNTER_RE.test(normalized)) return false;
  if (
    STRONG_TIME_YES_RE.test(normalized) ||
    NUMBER_THEN_ACCEPT_RE.test(normalized) ||
    BARE_NUMBER_ACCEPT_RE.test(normalized) ||
    BARE_HOUR_ACCEPT_RE.test(normalized)
  ) {
    return true; // pragma: allowlist secret
  }
  if (SCHEDULING_PROPOSAL_RE.test(normalized)) return false;
  return (
    TIME_WITH_ACCEPT_RE.test(normalized) ||
    YES_BARE_HOUR_RE.test(normalized) ||
    BARE_TIME_TURN_RE.test(normalized)
  );
}

const CALLBACK_PROMISE_RE =
  /\b(?:will|going to|'ll)\b[^.!?\n]{0,48}\bcall\b/i;

const CLOCK_IN_TEXT_RE =
  /\b\d{1,2}(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?|am|pm)\b|\b(?:at|by)\s+\d{1,2}\b/i;

/** The assistant promised a person will call at a specific clock time. */
export function promisesSpecificCallback(assistantText: string): boolean {
  const parts = assistantText.split(/(?<=[.!?])\s+|\n+/);
  return parts.some((part) => {
    const sentence = part.trim();
    if (!sentence || sentence.endsWith("?")) return false;
    return CALLBACK_PROMISE_RE.test(sentence) && CLOCK_IN_TEXT_RE.test(sentence);
  });
}

/**
 * A specific callback promise without a clear English or Spanish agreement
 * anywhere in the caller's turns. `callerText` is those turns, one per line
 * or as one string.
 */
export function callbackPromiseWithoutClearConsent(
  assistantText: string,
  callerText: string
): boolean {
  if (!promisesSpecificCallback(assistantText)) return false;
  const turns = callerText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const pool = turns.length > 0 ? turns : [callerText.trim()];
  return !pool.some((turn) => isClearSchedulingConsent(turn));
}

export const PARTNER_STAFF_SAFE_SUMMARY =
  "Partner staff called. This was not a new lead and not a missed warm handoff.";

const PARTNER_STAFF_FORBIDDEN_SUMMARY =
  /\b(?:missed (?:the )?(?:warm )?(?:hand-?off|handoff)|new lead|live[- ]transfer lead)\b/i;

/** The call-page summary for a partner-staff caller: the model's, unless it calls them a lead. */
export function partnerStaffSummaryOrSafe(summary: string): string {
  const trimmed = summary.trim();
  if (!trimmed || PARTNER_STAFF_FORBIDDEN_SUMMARY.test(trimmed)) return PARTNER_STAFF_SAFE_SUMMARY;
  return trimmed;
}

export const PARTNER_STAFF_SUMMARY_INSTRUCTION = `You summarize one phone call. The caller identified themselves as Clever or HomeLight partner staff, not as a homeowner or a new lead.

Never describe this as a new lead, a missed warm handoff, or a live transfer of a seller. Say which partner they are with and what they asked. Do not invent a lead name from the staff person's own name.

Return STRICT JSON: {"summary": string, "sentiment": "positive"|"neutral"|"negative"|"mixed"}.

summary: 1-3 plain sentences (max ~600 characters). No preamble.

sentiment: the caller's overall mood, or "neutral" when it is unclear.`;
