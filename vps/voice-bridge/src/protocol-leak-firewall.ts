/**
 * Call-time firewall for leaked tool-protocol speech.
 *
 * On call e0592c64 (Susan Nelson, gemini-3.1-flash-live-preview) the model
 * spoke "invalid format: tool response must be a single tool call JSON, not
 * wrapped in any other text. Totally get that..." even though the
 * capture_lead tool response the bridge sent was clean JSON and the
 * telemetry recorded ok=true. The model had echoed a protocol error back at
 * the caller as if it were conversation. The bridge forwards native Gemini
 * Live audio straight to Telnyx media, so without a check here that
 * sentence reaches the caller's ear.
 *
 * This module is the prevention, and it mirrors the spoken-number guard
 * (spoken-number-guard.ts) on purpose: a pure, dependency-free detector the
 * root test suite can pin, with the enforcement half living in
 * gemini-telnyx-bridge.ts. Prompt rules name the failure a day later; they
 * do not prevent it.
 *
 * ORDERING: audio and output transcription travel in the same Live server
 * message most of the time, but the transcription CAN arrive after the
 * audio chunks for the same turn. The firewall handles both orders:
 *
 *   1. Same message: the bridge runs this check BEFORE the audio loop, so
 *      frames that carry a leak are never sent at all.
 *   2. Late transcription: the leak is found in a later message, after
 *      some audio already went out. The bridge then sends Telnyx
 *      `{"event":"clear"}` (which wipes the playback queue, where most of
 *      the leaked audio is still sitting, because Gemini generates faster
 *      than the line plays) and suppresses the rest of the turn.
 *
 * Audio already heard cannot be un-played, so the check also accumulates
 * the turn buffer: a leak phrase split across transcription fragments
 * still fires, exactly like a phone number split across fragments.
 *
 * The match list is deliberately narrow: verbatim protocol vocabulary
 * ("tool response must be", "single tool call JSON", "invalid format"),
 * never ordinary speech. A seller talking about a JSON file or a tool
 * shed does not trip it.
 */

import { detectToolMarkup } from "./tool-markup-sanitizer.js";

/**
 * One leaked protocol phrase the model tried to speak. `turnText` is the
 * assistant turn so far, for the diagnostic trail.
 */
export type ProtocolLeakViolation = {
  phrase: string;
  turnText: string;
};

/**
 * The assistant-turn text tail the firewall keeps. Output transcription
 * streams in small fragments, so matching must run over the accumulated
 * turn, but an unbounded buffer on an hour-long call would grow without
 * limit. 4000 chars is minutes of speech, far wider than any protocol
 * phrase can straddle. Shared with the number guard's tail budget.
 */
export const PROTOCOL_LEAK_TURN_TAIL_CHARS = 4000;

/**
 * What the model is told after a leak on a leg where a person may be
 * listening. Phrased as a coordinator message like every other mid-call
 * cue, and it does NOT repeat the leaked phrase (repeating it would be one
 * more chance for the model to say it). Capped by GUARD_MAX_CUES because a
 * model that keeps leaking gets its audio suppressed either way, and a cue
 * loop would talk over the caller.
 */
export const PROTOCOL_LEAK_SUPPRESSED_CUE =
  "[Coordinator] The last thing you said was cut off before the caller heard it, because it " +
  "repeated an internal tool error or tool-call markup out loud instead of talking to the person. Never read " +
  "tool errors, format errors, tool-call markup, or anything about JSON or tool calls aloud. Continue the " +
  "conversation naturally with the person, and if a tool answer looked wrong, just carry on " +
  "without mentioning it.";

/**
 * Protocol-error phrases, as regular expressions over lowercased text.
 * Each one names the tool-call protocol itself, so ordinary conversation
 * cannot match. The observed leak from call e0592c64 is the first entry:
 * "invalid format: tool response must be a single tool call JSON, not
 * wrapped in any other text."
 */
const PROTOCOL_LEAK_PATTERNS: RegExp[] = [
  /invalid format/,
  /tool response must be/,
  /single tool call/,
  /tool call json/,
  /not wrapped in any other text/,
  /function call json/,
  /tool_response|function_call/,
  /json parse error/,
  /failed to parse .* json/,
  /must be valid json/,
  /must be a json object/
];

/**
 * True when this text contains a leaked tool-protocol phrase. Pure and
 * stateless: the stateful firewall below accumulates the turn and calls
 * this on the tail.
 */
export function detectProtocolLeak(text: string): string | null {
  const lowered = text.toLowerCase();
  for (const pattern of PROTOCOL_LEAK_PATTERNS) {
    const match = pattern.exec(lowered);
    if (match) return match[0];
  }
  // Raw tool-call markup ("response:capture_lead{...}") is the same class
  // of leak with no protocol-error vocabulary in it. Reported under a
  // stable per-tool phrase so the firewall dedups it per turn exactly like
  // a protocol phrase, and the bridge clear-and-suppress path is shared.
  const markup = detectToolMarkup(text);
  if (markup.length > 0) return `tool_markup:${markup[0]!.tool}`;
  return null;
}

export type ProtocolLeakFirewall = {
  /**
   * Accumulate assistant-side transcription and return the leak on every
   * turn that contains one. Within a turn the phrase is reported once, so
   * a fragment stream does not cue the model over and over. Across turns
   * the same phrase is reported again: suppression is per turn, because a
   * later turn that repeats the leak still reaches the caller's ear if the
   * bridge only acts on a non-empty result. The phrase list is recorded
   * once per call for telemetry.
   */
  noteAssistantText(text: string | null | undefined): ProtocolLeakViolation[];
  /** The model's turn finished; start the next accumulation fresh. */
  endAssistantTurn(): void;
  /** Every phrase suppressed so far this call, in first-seen order. */
  suppressedPhrases(): string[];
};

export function createProtocolLeakFirewall(): ProtocolLeakFirewall {
  const logged = new Set<string>();
  const reportedThisTurn = new Set<string>();
  const suppressedInOrder: string[] = [];
  let turnBuf = "";

  return {
    noteAssistantText(text: string | null | undefined): ProtocolLeakViolation[] {
      if (typeof text !== "string" || text === "") return [];
      turnBuf = (turnBuf + text).slice(-PROTOCOL_LEAK_TURN_TAIL_CHARS);
      const phrase = detectProtocolLeak(turnBuf);
      if (!phrase || reportedThisTurn.has(phrase)) return [];
      reportedThisTurn.add(phrase);
      if (!logged.has(phrase)) {
        logged.add(phrase);
        suppressedInOrder.push(phrase);
      }
      return [{ phrase, turnText: turnBuf }];
    },
    endAssistantTurn(): void {
      turnBuf = "";
      reportedThisTurn.clear();
    },
    suppressedPhrases(): string[] {
      return [...suppressedInOrder];
    }
  };
}
