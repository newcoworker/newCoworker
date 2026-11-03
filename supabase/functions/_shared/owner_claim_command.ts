/**
 * Owner sentences that assign a lead, parsed before any model call.
 *
 * "DAVID is claiming Prerana" and "I'm claiming Anthony R" were reaching
 * update_contact, which writes owner_employee_id and skips the claim. A
 * parked wait_for_reply also swallowed "David Lane will be claiming France
 * Chester Brown Lead." (Amy Laidlaw, 2026-10-20): the job was stored done
 * with no reply and attempt_count stayed 0, because the wait resumed an
 * unrelated run and the staff gate never enqueued an owner turn.
 *
 * Digit claims ("1", "1, Name") stay on the offer parser. This module is
 * only the prose forms. A second line means the text is not a pure claim
 * command: the model sees the whole message.
 */

export type OwnerClaimCommand = {
  /** The lead as typed, after a trailing "lead" or "as I ..." reason is cut. */
  lead: string;
  /** Null when the speaker is claiming for themselves. */
  teammate: string | null;
};

const SELF_RE = /^(?:i'm|i’m|im|i am)\s+claiming\s+(.+)$/i;
const NAMED_RE = /^(.+?)\s+(?:is|will be)\s+claiming\s+(.+)$/i;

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
  lead = lead.replace(/\s+lead$/i, "").trim();
  lead = lead.replace(/[.!?,;:]+$/g, "").trim();
  lead = lead.replace(/\s+thanks?$/i, "").trim();
  return lead;
}

/**
 * The three forms the owner texts:
 * "I'm claiming X", "I am claiming X", "NAME is/will be claiming X (lead)".
 * Null when the text is not one of those, or the lead name is too short.
 */
export function parseOwnerClaimCommand(text: string): OwnerClaimCommand | null {
  const line = claimBody(text);
  if (!line) return null;

  const self = line.match(SELF_RE);
  if (self) {
    const lead = cleanClaimLead(self[1] as string);
    return lead.length >= 2 ? { lead, teammate: null } : null;
  }

  const named = line.match(NAMED_RE);
  if (!named) return null;
  const teammateRaw = (named[1] as string).trim();
  const lead = cleanClaimLead(named[2] as string);
  if (lead.length < 2) return null;
  // "I will be claiming X" is the speaker, not a teammate named I.
  if (/^i$/i.test(teammateRaw)) return { lead, teammate: null };
  if (teammateRaw.length < 2) return null;
  return { lead, teammate: teammateRaw };
}
