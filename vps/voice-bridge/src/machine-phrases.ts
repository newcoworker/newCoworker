/**
 * Phrases only a recording says. Lockstep copy of MACHINE_PHRASES /
 * looksMachineGenerated in supabase/functions/_shared/call_integrity.ts
 * (the bridge cannot import Deno `_shared`). Pinned by
 * tests/voice-bridge-voicemail-speak-lockstep.test.ts.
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
 * follow-up). They live only in SCREENER_PHRASES below, used for quote
 * filtering and for the owner SMS relabeling; the bridge must never treat
 * a screen as a machine.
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

/**
 * Phrases a live call screener says (iOS call screening, Google Call
 * Screen). Lockstep copy of SCREENER_PHRASES in
 * supabase/functions/_shared/call_integrity.ts (the bridge cannot import
 * Deno `_shared`). Pinned by
 * tests/voice-bridge-machine-phrases-lockstep.test.ts.
 *
 * Deliberately NOT in MACHINE_PHRASES: a screener is screening for a real
 * person who is listening, not a mailbox. The owner SMS relabels a
 * screener prompt as "Call screener:" instead of quoting it as the lead's
 * words (Dec 2026, greeting and screener fix); nothing on the bridge may
 * use this list to arm beep speak or flag talked_to_recording.
 */
export const SCREENER_PHRASES = ["screening service", "state your name and why you're calling"];

export function looksMachineGenerated(text: string): boolean {
  const t = text.toLowerCase();
  return MACHINE_PHRASES.some((p) => t.includes(p));
}

/**
 * Machine OR screener evidence, for labeling only. Lockstep copy of
 * looksMachineOrScreenerGenerated in
 * supabase/functions/_shared/call_integrity.ts. A screener prompt on a call
 * that later reached a person is still not the lead's own words, so the
 * owner SMS relabels it; but it is not a recording, so nothing else may
 * use this helper: beep-speak and talked_to_recording read
 * looksMachineGenerated, never this.
 */
export function looksMachineOrScreenerGenerated(text: string): boolean {
  const t = text.toLowerCase();
  return (
    MACHINE_PHRASES.some((p) => t.includes(p)) || SCREENER_PHRASES.some((p) => t.includes(p))
  );
}
