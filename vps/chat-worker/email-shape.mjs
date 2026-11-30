/**
 * Linear-time email shape check, chat-worker twin of
 * supabase/functions/_shared/email_shape.ts.
 *
 * Replaces the `/^[^\s@]+@[^\s@]+\.[^\s@]+$/` copy flagged by CodeQL
 * js/polynomial-redos (alerts #117 #114 #109 #104): that regex backtracks
 * on strings like '!@!.' plus '!.' repeated 25,000 times plus ' ' (about
 * 1.4 s). This version does a few indexOf scans and one pass, so the same
 * input answers in well under a millisecond.
 *
 * Accepts exactly what the old regex accepts, except for the length cap:
 * no whitespace, exactly one '@', a non-empty local part, and a domain
 * containing a '.' with at least one character before and after it. A
 * string longer than 320 characters is not plausible as an address.
 *
 * Dependency-free on purpose: the worker runs plain .mjs under node with
 * no build step, so this file carries no imports. Keep the logic identical
 * to the platform helper; the parity test in tests/email-shape.test.ts
 * runs the same table through both. MUST stay in lockstep with:
 *   - supabase/functions/_shared/email_shape.ts (the platform helper)
 *   - src/lib/dashboard-chat/email-blocks.ts (the inline-path parser)
 *   - src/lib/email/recipients.ts (the shared cc/bcc normalizer)
 */

const MAX_PLAUSIBLE_EMAIL_LENGTH = 320;

/** True when the code is a JavaScript `\s` whitespace character. */
function isWhitespaceCode(code) {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x20 ||
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

export function isPlausibleEmail(s) {
  if (s.length === 0 || s.length > MAX_PLAUSIBLE_EMAIL_LENGTH) return false;
  const at = s.indexOf("@");
  if (at <= 0) return false;
  if (s.indexOf("@", at + 1) !== -1) return false;
  // A dot qualifies when at least one domain character precedes it and at
  // least one character follows it. The first dot at or after at + 2 is the
  // earliest candidate; a dot at the first domain character (at + 1) can
  // never qualify, so it is skipped. A dot may itself be the character
  // before a later dot, so "a@.c.d" still passes.
  const dot = s.indexOf(".", at + 2);
  if (dot === -1 || dot === s.length - 1) return false;
  for (let i = 0; i < s.length; i++) {
    if (isWhitespaceCode(s.charCodeAt(i))) return false;
  }
  return true;
}
