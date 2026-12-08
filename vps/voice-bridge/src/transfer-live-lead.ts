/**
 * Failed transfer with a live lead (Amy 621a5b0d, Clever, Nov 26 2026):
 * Barry Hatch answered live, the AI said it would connect him to Gabrielle
 * Mota, the transfer failed, and the model then concluded the call had
 * reached voicemail and read him the voicemail script while he was on the
 * line. The team summary said "reached voicemail".
 *
 * These are the pure, unit-testable pieces of the fix. The model-facing
 * detail for a failed transfer must say three things at once: the caller
 * is live on the line, the voicemail script is not to be read, and the
 * next move is an apology plus asking for the caller's name and best
 * callback number, read back digit by digit. The voicemail tool
 * itself refuses once a transfer has failed on a live lead, so even a
 * model that still reaches for voicemail_reached cannot play the script.
 *
 * Pure module: no I/O, no imports from the bridge, so root vitest can
 * import it directly (same pattern as transfer-gate.ts).
 *
 * The no-pickup capture (Dec 2 2026, Brian: "keep ladder as is, but allow
 * the ai to capture lead's info Name and number to send to team"): when a
 * live transfer gets no teammate pickup, the model asks for the caller's
 * name and best callback number, reads it back digit by digit, and records
 * it with capture_lead. A spoken number is never trusted as-is: the model
 * fabricates callback numbers on voicemail, so the owner SMS resolves the
 * captured value deterministically with resolveCallbackNumber below, and
 * falls back to caller ID when the captured value is not a real number.
 */

/** Spoken digit words, so a number read aloud normalizes to digits. */
const DIGIT_WORDS: Record<string, string> = {
  zero: "0",
  oh: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9"
};

/** Caller-ID values that are not a real number. */
const NON_NUMBER_CALLER_IDS = new Set([
  "",
  "anonymous",
  "restricted",
  "unknown",
  "private"
]);

/** Digits in a value: spoken digit words map to digits, separators drop out. */
function digitsOf(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => DIGIT_WORDS[word] ?? word)
    .join("")
    .replace(/[^0-9]/g, "");
}

/**
 * Normalize a captured or caller-ID value to E.164, or null when it is not
 * a real number. A valid number is 10 digits, or 11 starting with 1.
 * Spoken digit words ("five five five, oh one one, one two two two")
 * normalize the same way as typed digits. Rejected: too short, too long,
 * a single digit repeated for the whole number (for an 11-digit number
 * starting with 1, the national 10-digit part), and any of the business's
 * own numbers.
 */
function normalizeToE164(value: string | undefined, businessNumbers: readonly string[]): string | null {
  if (!value) return null;
  const digits = digitsOf(value);
  const e164 =
    digits.length === 10
      ? `+1${digits}`
      : digits.length === 11 && digits.startsWith("1")
        ? `+${digits}`
        : null;
  if (!e164) return null;
  // The repeated-digit check runs on the national part: an 11-digit
  // number starting with 1 whose national 10 digits are all the same
  // digit (1-555-555-5555, 1-000-000-0000) is rejected the same as the
  // 10-digit form.
  const national = digits.length === 11 ? digits.slice(1) : digits;
  if (/^(\d)\1+$/.test(national)) return null;
  for (const business of businessNumbers) {
    const businessDigits = digitsOf(business);
    const businessE164 =
      businessDigits.length === 10
        ? `+1${businessDigits}`
        : businessDigits.length === 11 && businessDigits.startsWith("1")
          ? `+${businessDigits}`
          : null;
    if (businessE164 && businessE164 === e164) return null;
  }
  return e164;
}

/**
 * Resolve the callback number for the owner SMS. `captured` is the lead
 * fields object the model recorded with capture_lead; the callback_phone
 * in it wins when it is a real number. Otherwise caller ID when it is a
 * real number (not empty, anonymous, restricted, unknown, private, or one
 * of the business's own numbers); otherwise null. The source tells the
 * team whether the number was confirmed on the call or is only the
 * caller ID. "This number" (the caller offering the line they are on)
 * carries no digits, so it falls through to caller ID.
 */
export function resolveCallbackNumber(input: {
  captured?: { callback_phone?: string };
  callerIdE164?: string;
  businessNumbers?: readonly string[];
}): { e164: string; source: "confirmed" | "caller_id" } | null {
  const businessNumbers = input.businessNumbers ?? [];
  const captured = normalizeToE164(input.captured?.callback_phone, businessNumbers);
  if (captured) return { e164: captured, source: "confirmed" };
  const callerId = (input.callerIdE164 ?? "").trim();
  if (NON_NUMBER_CALLER_IDS.has(callerId.toLowerCase())) return null;
  const resolved = normalizeToE164(callerId, businessNumbers);
  if (!resolved) return null;
  return { e164: resolved, source: "caller_id" };
}

/**
 * A caller turn counts when it carries any non-whitespace content.
 *
 * Once machine detection has fired (the bridge heard a machine phrase or
 * accepted a voicemail verdict), the leg is a recording, not a live lead:
 * every turn on it is the recording talking, so none of them count, even
 * one that sounds human. The flag is the authority; a machine greeting
 * alone does not prove a machine, so without it the turn still counts.
 */
export function callerIsLive(turns: readonly string[], machineDetected = false): boolean {
  if (machineDetected) return false;
  return turns.some((turn) => turn.trim().length > 0);
}

export type TransferFailureKind =
  | "nobody_answered"
  | "dials_refused"
  | "telnyx_error";

/**
 * Model-facing detail for a transfer that failed while the lead is live.
 * Every kind says the caller is live, forbids the voicemail script, and
 * asks for the caller's name and best callback number, read back digit by
 * digit and recorded with capture_lead; the team follows up, never at a
 * named time and never by a named person. The exhausted-ladder kind keeps
 * the do-not-retry rule (a re-dial burst hung up a ringing phone on
 * 2026-09-06), and the refused-dials kind keeps the truth that nobody
 * was actually rung. A caller who declines to leave details is accepted
 * politely and never pushed.
 */
export function transferFailedDetail(kind: TransferFailureKind): string {
  const capture =
    "Apologize and ask for the caller's name if you do not already know " +
    "it, then ask for the best callback number and read it back digit by " +
    "digit to confirm. If the caller says to use this number or the " +
    "number they are calling from, record that number with capture_lead. " +
    "Say the team will follow up; never name a specific time or person. " +
    "If the caller declines to give a name or number, accept it politely, " +
    "record 'declined to leave details' in notes with capture_lead, and " +
    "do not push.";
  switch (kind) {
    case "nobody_answered":
      return (
        "Nobody answered; the team was texted the heads-up. The caller is " +
        "live on the line: do not read the voicemail script. " +
        capture +
        " Do not call this tool again on this call."
      );
    case "dials_refused":
      return (
        "Could not reach the team's phone lines just now; nobody was " +
        "actually rung, so do not blame the team for missing a call that " +
        "never reached them. The caller is live on the line: do not read " +
        "the voicemail script. " +
        capture +
        " Do not call transfer_to_owner again on this call."
      );
    case "telnyx_error":
      return (
        "The transfer failed; nobody was reached. The caller is live on " +
        "the line: do not read the voicemail script. " +
        capture +
        " Do not call transfer_to_owner again on this call."
      );
  }
}

/**
 * The model-facing failure detail on an INBOUND warm forward
 * (voice_ai_intake.reachTeammate). Unlike transferFailedDetail it names the
 * teammate and, when the calendar tools are registered, sends the model to
 * book a phone call back with them: that booked day and time is the whole
 * point of the forward-fail path (Amy Laidlaw, 2026-12-08). The honesty
 * rules stay: the caller is live, no voicemail script, no retry, and a
 * refused dial is never blamed on the team.
 */
export function inboundForwardFailedDetail(
  kind: TransferFailureKind,
  agentName: string | undefined,
  canBook: boolean
): string {
  const agent = agentName?.trim() || "the team";
  const lead =
    kind === "nobody_answered"
      ? `${agent} could not pick up right now; they were texted a heads-up. `
      : `Could not get ${agent} on the line just now (nobody was actually rung, so do not say they missed it). `;
  const next =
    "The caller is live on the line: do not read the voicemail script. " +
    "Apologize briefly, then keep screening: make sure you have their name, " +
    "their best callback number (read it back digit by digit), and the other " +
    "details on your list, recording them with capture_lead. " +
    (canBook
      ? `Then offer a phone call back with ${agent}: call calendar_find_slots with purpose ` +
        `"Phone call back with ${agent}", offer one or two times, and book the ONE they ` +
        "confirm with calendar_book_appointment, then read its startLocal back to them. " +
        `If nothing works or the booking fails, say ${agent} will call them back soon. `
      : `Say ${agent} will call them back soon. `) +
    "If the caller declines to give details, accept it politely, record " +
    "'declined to leave details' in notes with capture_lead, and do not push. " +
    "Do not call transfer_to_owner again on this call.";
  return lead + next;
}

/**
 * The voicemail tool's refusal once a transfer has failed on a live lead.
 * The caller is on the line, so there is no voicemail to leave; the model
 * apologizes and asks for a callback number instead.
 */
export const VOICEMAIL_REFUSAL_AFTER_FAILED_TRANSFER =
  "The caller is live on the line after a failed transfer: do not leave " +
  "a voicemail message. Apologize and ask for a callback number instead.";
