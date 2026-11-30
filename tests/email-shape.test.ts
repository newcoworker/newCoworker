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

describe("isPlausibleEmail", () => {
  it.each([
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
    ["first.last+tag@sub.example.co", true],
  ])("accepts %s exactly when the old regex did: %s", (input, expected) => {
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
