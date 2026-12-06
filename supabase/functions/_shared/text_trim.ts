/**
 * Linear trim helpers.
 *
 * Pure, no imports, so both the Next.js app (src) and the Deno edge
 * functions (supabase/functions) can use them. They replace the anchored
 * trim regexes (`/\.+$/`, `/\/+$/`, `/=+$/`, `/^_+|_+$/g`, `/^-+|-+$/g`,
 * `/[.,;:!?]+$/`), which are polynomial ReDoS: on Node 24 a 50,000-char run
 * of the trimmed char followed by one other char takes ~3.6 s per
 * `.replace()` call, blocking the event loop. These are plain index loops,
 * linear in the string length, and byte-identical to the regexes they
 * replace (including the empty result for an all-trim string).
 *
 * `chars` is the set of characters to strip, as a plain string: "." strips
 * trailing periods, "/" strips trailing slashes, ".,;:!?" strips trailing
 * punctuation, "_" strips edge underscores, "-" strips edge dashes.
 */

/** Strip every trailing char found in `chars`. */
export function trimTrailingChars(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.indexOf(s[end - 1]!) >= 0) end -= 1;
  return end === s.length ? s : s.slice(0, end);
}

/** Strip every leading and trailing char found in `chars`. */
export function trimEdgeChars(s: string, chars: string): string {
  let start = 0;
  while (start < s.length && chars.indexOf(s[start]!) >= 0) start += 1;
  let end = s.length;
  while (end > start && chars.indexOf(s[end - 1]!) >= 0) end -= 1;
  return start === 0 && end === s.length ? s : s.slice(start, end);
}
