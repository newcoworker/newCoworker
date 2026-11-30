/**
 * isPlausibleEmail: linear-time email shape check.
 *
 * Replaces the `/^[^\s@]+@[^\s@]+\.[^\s@]+$/` copies flagged by CodeQL
 * js/polynomial-redos (alerts #117 #114 #109 #104): the old regex takes
 * about 1.4 s on the attack string below. The table pins that the helper
 * accepts exactly what the old regex accepts, except for the length cap.
 */
import { describe, expect, it } from "vitest";
import { isPlausibleEmail } from "../supabase/functions/_shared/email_shape.ts";
import { isPlausibleEmail as isPlausibleEmailWorker } from "../vps/chat-worker/email-shape.mjs";

/** The shape table: each entry is [input, expected]. Shared with the parity test below. */
const SHAPE_CASES: Array<[string, boolean]> = [
  ["a@b.c", true],
  ["a@b", false],
  ["a@@b.c", false],
  ["@b.c", false],
  ["a@.c", false],
  ["a@b.", false],
  ["a@b.c.", true],
  ["a@b..c", true],
  ["a b@c.d", false],
  ["a@b.c ", false],
  ["first.last+tag@sub.example.co", true]
];

describe("isPlausibleEmail", () => {
  it.each(SHAPE_CASES)("accepts %s exactly when the old regex did: %s", (input, expected) => {
    expect(isPlausibleEmail(input)).toBe(expected);
  });

  it("rejects a 321-char address", () => {
    expect(isPlausibleEmail(`a@${"b".repeat(317)}.c`)).toBe(false);
  });

  it("accepts a 320-char address at the cap", () => {
    expect(isPlausibleEmail(`a@${"b".repeat(316)}.c`)).toBe(true);
  });

  it("keeps a dot-led domain when a later dot qualifies", () => {
    expect(isPlausibleEmail("a@.c.d")).toBe(true);
  });

  it.each([
    0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x00a0, 0x1680, 0x2000, 0x2003,
    0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
  ])("rejects the JS whitespace code U+%04X anywhere in the address", (code) => {
    expect(isPlausibleEmail(`a${String.fromCharCode(code)}@b.c`)).toBe(false);
  });

  it("rejects an empty string", () => {
    expect(isPlausibleEmail("")).toBe(false);
  });

  it("runs the ReDoS attack string in under 20 ms", () => {
    const attack = "!@!." + "!.".repeat(25_000) + " ";
    const start = performance.now();
    expect(isPlausibleEmail(attack)).toBe(false);
    expect(performance.now() - start).toBeLessThan(20);
  });
});

/**
 * Parity with the chat-worker copy (vps/chat-worker/email-shape.mjs).
 *
 * The worker twin must answer exactly like the platform helper, including
 * the 320 cap and the linear-time behaviour, or addresses over 320 chars
 * are refused on the inline path and still accepted on the VPS path.
 */
describe("isPlausibleEmail parity with the chat-worker copy", () => {
  it.each(SHAPE_CASES)("worker copy agrees on %s: %s", (input, expected) => {
    expect(isPlausibleEmailWorker(input)).toBe(expected);
    expect(isPlausibleEmailWorker(input)).toBe(isPlausibleEmail(input));
  });

  it("worker copy rejects a 321-char address and accepts a 320-char one", () => {
    expect(isPlausibleEmailWorker(`a@${"b".repeat(317)}.c`)).toBe(false);
    expect(isPlausibleEmailWorker(`a@${"b".repeat(316)}.c`)).toBe(true);
  });

  it("worker copy keeps a dot-led domain when a later dot qualifies", () => {
    expect(isPlausibleEmailWorker("a@.c.d")).toBe(true);
  });

  it("worker copy runs the ReDoS attack string in under 20 ms", () => {
    const attack = "!@!." + "!.".repeat(25_000) + " ";
    const start = performance.now();
    expect(isPlausibleEmailWorker(attack)).toBe(false);
    expect(performance.now() - start).toBeLessThan(20);
  });
});
