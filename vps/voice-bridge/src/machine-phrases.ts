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
 * "your call is important". Call screener prompts are deliberately ABSENT
 * for the same reason a screen is not a mailbox: a robotic voice asking for
 * a name is screening for a real person who is listening (PR #2407
 * follow-up). They live only in the edge's SCREENER_PHRASES, used for quote
 * filtering; the bridge must never treat a screen as a machine.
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
  "your call is important"
];

export function looksMachineGenerated(text: string): boolean {
  const t = text.toLowerCase();
  return MACHINE_PHRASES.some((p) => t.includes(p));
}
