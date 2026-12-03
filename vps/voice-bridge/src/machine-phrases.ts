/**
 * Phrases only a recording says. Lockstep copy of MACHINE_PHRASES /
 * looksMachineGenerated in supabase/functions/_shared/call_integrity.ts
 * (the bridge cannot import Deno `_shared`). Pinned by
 * tests/voice-bridge-machine-phrases-lockstep.test.ts.
 *
 * Used as one of the two pieces of evidence that may arm a bridge-side
 * beep speak: Telnyx `machine_detected` alone is provisional under iOS
 * screening, so a tone in the Goertzel band is not enough.
 *
 * "please hold" is deliberately ABSENT: a live gatekeeper says it while
 * fetching the person (BA Fitness, call 10f2aa1d, 2026-11-17: "I'll see if
 * this person is available."), so the phrase alone must never stamp the leg
 * as a machine. A carrier hold announcement is still caught by
 * "your call is important".
 */
export const MACHINE_PHRASES = [
  "press one",
  "press 1",
  "press two",
  "press pound",
  "press star",
  "leave a message",
  "at the beep",
  "after the tone",
  "record your message",
  "re-record",
  "voicemail",
  "is not available",
  "your call is important",
  // iOS call screening and Google call screen prompts (Amy 621a5b0d, Nov
  // 2026): a screener prompt quoted in an offer reads as if the lead said
  // it. The other two prompts from that bug ("record your name after the
  // tone", "leave a message after the tone") are already covered above.
  "screening service",
  "state your name and why you're calling"
];

export function looksMachineGenerated(text: string): boolean {
  const t = text.toLowerCase();
  return MACHINE_PHRASES.some((p) => t.includes(p));
}
