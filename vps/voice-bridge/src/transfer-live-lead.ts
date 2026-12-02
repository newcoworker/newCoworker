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
 * next move is an apology plus a callback time. The voicemail tool
 * itself refuses once a transfer has failed on a live lead, so even a
 * model that still reaches for voicemail_reached cannot play the script.
 *
 * Pure module: no I/O, no imports from the bridge, so root vitest can
 * import it directly (same pattern as transfer-gate.ts).
 */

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
 * points at a callback offer. The exhausted-ladder kind keeps the
 * do-not-retry rule (a re-dial burst hung up a ringing phone on
 * 2026-09-06), and the refused-dials kind keeps the truth that nobody
 * was actually rung.
 */
export function transferFailedDetail(kind: TransferFailureKind): string {
  switch (kind) {
    case "nobody_answered":
      return (
        "Nobody answered; the team was texted the heads-up. The caller is " +
        "live on the line: do not read the voicemail script. Apologize and " +
        "offer a callback time. Do not call this tool again on this call."
      );
    case "dials_refused":
      return (
        "Could not reach the team's phone lines just now; nobody was " +
        "actually rung, so do not blame the team for missing a call that " +
        "never reached them. The caller is live on the line: do not read " +
        "the voicemail script. Apologize and offer a callback time or " +
        "offer to take a message."
      );
    case "telnyx_error":
      return (
        "The transfer failed; nobody was reached. The caller is live on " +
        "the line: do not read the voicemail script. Apologize and offer " +
        "a callback time."
      );
  }
}

/**
 * The voicemail tool's refusal once a transfer has failed on a live lead.
 * The caller is on the line, so there is no voicemail to leave; the model
 * apologizes and offers a callback time instead.
 */
export const VOICEMAIL_REFUSAL_AFTER_FAILED_TRANSFER =
  "The caller is live on the line after a failed transfer: do not leave " +
  "a voicemail message. Apologize and offer a callback time instead.";
