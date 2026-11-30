/**
 * Linear-time email shape check.
 *
 * Replaces the `/^[^\s@]+@[^\s@]+\.[^\s@]+$/` copies flagged by CodeQL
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
 * Dependency-free on purpose: the root Vitest suite and the Deno edge
 * functions both import this file. The chat-worker twin
 * (vps/chat-worker/email-shape.mjs) must stay identical; the parity test
 * in tests/email-shape.test.ts runs the same table through both.
 */

const MAX_PLAUSIBLE_EMAIL_LENGTH = 320;

/** True when the code is a JavaScript `\s` whitespace character. */
function isWhitespaceCode(code: number): boolean {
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

export function isPlausibleEmail(s: string): boolean {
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
