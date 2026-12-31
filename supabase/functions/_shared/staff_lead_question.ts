/**
 * A direct question from the owner or a team member about a lead or a
 * handoff, the one staff text that still gets an answer when staff
 * assistant replies are switched off (coworker_staff_mode sms,
 * assistant_reply_enabled=false).
 *
 * Dec 19: a live transfer connected a lead to a teammate, the team alert
 * did not name her, and the owner's "Which teammate did you connect the
 * lead to?" got silence because staff replies were off. The setting exists
 * to stop assistant chatter with staff, not to leave the owner unable to
 * ask what just happened to a lead, so this narrow class is answered
 * anyway. Everything else keeps today's behavior exactly:
 *
 *   - Claim replies ("1", "2", "1, Name", "86") are intercepted by the
 *     offer machinery long before the staff gate, and are refused here too
 *     so no caller can route one into an assistant turn.
 *   - Stop commands are carrier compliance, handled before the staff gate,
 *     and are refused here for the same reason.
 *   - Non-question staff chatter, and questions about anything other than
 *     a lead or handoff, stay suppressed while replies are off.
 *
 * Shared by the Deno SMS inbound gate (which decides whether to queue a
 * staff job at all) and the Next.js owner-surface turn (which re-checks the
 * same row before answering), so the two gates cannot disagree.
 */

/** Digit-led replies belong to the claim/offer machinery, never the assistant. */
const CLAIM_SHAPE = /^\d/;

/** Stop commands belong to carrier compliance, never the assistant. */
const STOP_SHAPE = /^(stop|stopall|unsubscribe|cancel|end|quit)\b/i;
const STOP_PHRASE = /\bstop (texting|messaging|sending)\b/i;

/**
 * Question shape: an interrogative opener, a trailing question mark, or a
 * "tell me" ask. A statement about a lead ("the lead called back") is
 * chatter, not a question, and stays suppressed.
 */
const QUESTION_SHAPE =
  /^(who|what|when|where|which|why|how|did|does|do|is|are|was|were|has|have|can you tell|tell me)\b/i;

/**
 * The subject has to be a lead or a handoff. "Who is on call tomorrow?" is
 * a real question but not about a lead, so the staff-replies-off setting
 * still silences it.
 */
const LEAD_HANDOFF_SUBJECT =
  /\b(lead|leads|teammate|handoff|hand-off|transfer|transferred|connect|connected|claim|claimed|answered|assigned|assignment)\b/i;

/** "Who has this lead?" / "Who got her?" style ownership asks. */
const OWNERSHIP_ASK = /^who (has|got|took|owns)\b/i;

export function isStaffLeadHandoffQuestion(text: string): boolean {
  const body = text.trim();
  if (!body) return false;
  if (CLAIM_SHAPE.test(body)) return false;
  if (STOP_SHAPE.test(body) || STOP_PHRASE.test(body)) return false;
  const isQuestion = body.endsWith("?") || QUESTION_SHAPE.test(body);
  if (!isQuestion) return false;
  return LEAD_HANDOFF_SUBJECT.test(body) || OWNERSHIP_ASK.test(body);
}
