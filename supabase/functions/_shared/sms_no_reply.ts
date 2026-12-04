/**
 * Explicit "do not reply" detection for inbound SMS.
 *
 * Amy Laidlaw, 2026-12-04, job 77bef840: the lead's last text was
 * "Please don't respond". The model returned only the reasoning trailer,
 * which is a decision not to send. The worker used to treat that empty
 * strip as a failed turn (rowboat_empty_assistant_after_reasoning_strip),
 * retry it until dead letter, and tell the owner to reply themselves.
 *
 * This matcher is the narrow exception. It is a full-line phrase set,
 * not a substring search, and the whole burst has to stay short. A
 * longer text, or any line that still asks for an answer ("don't
 * respond to the other agent, respond to me", "please respond"), is
 * not a match, and the empty-draw retry from PR #845 stays in force.
 *
 * This is not STOP. Opt-out and do-not-contact stay on
 * matchesExplicitStopRequest. "don't text me" is that path and is
 * absent here on purpose.
 *
 * Spanish is included because customer language is already en/es
 * (detectCustomerLanguage, the edge message catalogs). The phrases are
 * the short equivalents of the English list, not a general opt-out.
 */

/** last_error on a job closed because the customer asked for no reply. */
export const CUSTOMER_ASKED_NO_REPLY_REASON = "customer_asked_no_reply";

/**
 * Cap on the normalized burst. Every accepted phrase is far under this.
 * The near-miss "don't respond to the other agent, respond to me" is
 * also under it, so length is not what rejects that sentence: the phrase
 * set is. A paragraph that merely contains a phrase fails here.
 */
export const CUSTOMER_NO_REPLY_MAX_CHARS = 80;

/**
 * Normalized (lowercase, apostrophes removed, edge punctuation dropped,
 * diacritics stripped, single-spaced) phrases. Exact match only.
 * A comma or period in the middle of the line is not dropped: folding it
 * into a space would turn "no, response needed" into "no response needed".
 */
const NO_REPLY_PHRASES = new Set([
  // English. "don't" and "do not" are both stored so the apostrophe fold
  // ("dont") and the spelled-out form each hit.
  "please dont respond",
  "please do not respond",
  "dont respond",
  "do not respond",
  "please dont reply",
  "please do not reply",
  "dont reply",
  "do not reply",
  "no need to reply",
  "no need to respond",
  "no response needed",
  "no reply needed",
  "no response necessary",
  "no reply necessary",
  "response not needed",
  "reply not needed",
  "dont text back",
  "do not text back",
  "please dont text back",
  "please do not text back",
  "no need to text back",
  // Spanish short equivalents.
  "por favor no respondas",
  "por favor no responda",
  "no respondas",
  "no responda",
  "no me respondas",
  "no me responda",
  "por favor no contestes",
  "por favor no conteste",
  "no contestes",
  "no conteste",
  "no me contestes",
  "no me conteste",
  "no hace falta responder",
  "no hace falta que respondas",
  "no hace falta que responda",
  "no es necesario responder",
  "no es necesario que respondas",
  "no es necesario que responda",
  "no necesitas responder",
  "no necesita responder",
  "no necesitas contestar",
  "no necesita contestar",
  "no se necesita respuesta",
  "no necesito respuesta",
  "no hace falta una respuesta",
  "no me escribas de vuelta",
  "no me escriba de vuelta"
]);

/** Comma, period, and the other marks that separate clauses. */
const CLAUSE_PUNCT = /[.,;:!?¡¿]/;

/**
 * One burst line, or null when an internal clause mark would have to be
 * erased to match. Null is a refusal, not an empty line: the caller must
 * not drop it and keep matching the other lines.
 */
function normalizeCustomerNoReplyLine(text: string): string | null {
  const folded = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[\u2018\u2019\u201B\u2032']/g, "");
  // Only the punctuation that wraps the whole line. An internal comma or
  // period is a second clause ("no, response needed").
  const core = folded.trim().replace(/^[^a-z0-9]+/, "").replace(/[^a-z0-9]+$/, "");
  if (CLAUSE_PUNCT.test(core)) return null;
  return core.replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Matches when the inbound burst is only an explicit request not to reply.
 * Burst lines are joined with newlines (close_sms_reply_burst). Every
 * non-empty line has to be one of the phrases, and the joined text has
 * to stay under the short-message cap. A line with an internal clause
 * mark fails the whole burst.
 */
export function customerAskedNoReply(text: string): boolean {
  const lines: string[] = [];
  for (const raw of text.split(/\n+/)) {
    const normalized = normalizeCustomerNoReplyLine(raw);
    if (normalized === null) return false;
    if (normalized.length > 0) lines.push(normalized);
  }
  if (lines.length === 0) return false;
  if (lines.join(" ").length > CUSTOMER_NO_REPLY_MAX_CHARS) return false;
  return lines.every((line) => NO_REPLY_PHRASES.has(line));
}
