/**
 * Linear trim helpers (supabase/functions/_shared/text_trim.ts).
 *
 * The regexes these helpers replace are polynomial ReDoS: on Node 24,
 * "…".repeat(50000) + "x" takes ~3.6 s per `.replace(/\.+$/, "")` call,
 * blocking the event loop. The helpers below are plain index loops, linear.
 * Hand-written fixtures from the CodeQL cleanup brief (PR 5 of 7).
 */
import { describe, expect, it } from "vitest";
import {
  trimEdgeChars,
  trimTrailingChars
} from "../supabase/functions/_shared/text_trim";

describe("trimTrailingChars", () => {
  it("trims trailing periods: 'Hello...' to 'Hello'", () => {
    expect(trimTrailingChars("Hello...", ".")).toBe("Hello");
  });

  it("trims an all-period string to ''", () => {
    expect(trimTrailingChars("...", ".")).toBe("");
  });

  it("trims trailing slashes: 'https://a.example///' to 'https://a.example'", () => {
    expect(trimTrailingChars("https://a.example///", "/")).toBe("https://a.example");
  });

  it("trims trailing punctuation from a URL: 'https://x.example/a?!' to 'https://x.example/a'", () => {
    expect(trimTrailingChars("https://x.example/a?!", ".,;:!?")).toBe("https://x.example/a");
  });

  it("trims trailing padding: 'abc==' to 'abc'", () => {
    expect(trimTrailingChars("abc==", "=")).toBe("abc");
  });

  it("leaves a string with no trailing trim chars untouched", () => {
    expect(trimTrailingChars("Hello", ".")).toBe("Hello");
    expect(trimTrailingChars("https://a.example/a", "/")).toBe("https://a.example/a");
  });

  it("returns '' for '' and for a string of only trim chars", () => {
    expect(trimTrailingChars("", ".")).toBe("");
    expect(trimTrailingChars("///", "/")).toBe("");
  });

  it("timing: 200,000 repeats plus one other char finishes under 50 ms", () => {
    const adversarial = ".".repeat(200000) + "x";
    const start = performance.now();
    const out = trimTrailingChars(adversarial, ".");
    const elapsed = performance.now() - start;
    expect(out).toBe(adversarial);
    expect(elapsed).toBeLessThan(50);
    // The trimmable run is linear too: 200,000 trailing dots stripped fast.
    const trimmable = "x" + ".".repeat(200000);
    const start2 = performance.now();
    expect(trimTrailingChars(trimmable, ".")).toBe("x");
    expect(performance.now() - start2).toBeLessThan(50);
  });
});

describe("trimEdgeChars", () => {
  it("trims edge underscores: '__a_b__' to 'a_b'", () => {
    expect(trimEdgeChars("__a_b__", "_")).toBe("a_b");
  });

  it("trims edge dashes: '--my-post--' to 'my-post'", () => {
    expect(trimEdgeChars("--my-post--", "-")).toBe("my-post");
  });

  it("leaves interior chars alone", () => {
    expect(trimEdgeChars("a_b-c", "_")).toBe("a_b-c");
    expect(trimEdgeChars("my-post--x", "-")).toBe("my-post--x");
  });

  it("returns '' for '' and for a string of only trim chars", () => {
    expect(trimEdgeChars("", "_")).toBe("");
    expect(trimEdgeChars("___", "_")).toBe("");
    expect(trimEdgeChars("---", "-")).toBe("");
  });

  it("timing: 200,000 repeats plus one other char finishes under 50 ms", () => {
    // The leading run strips, so the result is "x", not the input: the
    // point is the 200,000-char scan stays linear and fast.
    const adversarial = "_".repeat(200000) + "x";
    const start = performance.now();
    const out = trimEdgeChars(adversarial, "_");
    const elapsed = performance.now() - start;
    expect(out).toBe("x");
    expect(elapsed).toBeLessThan(50);
    // The trimmable run is linear too: 200,000 edge dashes stripped fast.
    const trimmable = "-" + "-".repeat(200000);
    const start2 = performance.now();
    expect(trimEdgeChars(trimmable, "-")).toBe("");
    expect(performance.now() - start2).toBeLessThan(50);
  });
});

/**
 * Proof for the owner-mailbox change (src/lib/email/owner-mailbox.ts):
 * Buffer.toString("base64url") is byte-identical to the old base64 + replace
 * chain (swap + to -, / to _, strip trailing = padding). The grid covers
 * every padding length (0, 1, 2) and byte values that produce + and / in
 * standard base64.
 */
describe("base64url equivalence (owner-mailbox proof)", () => {
  function oldBase64Url(bytes: Buffer): string {
    return bytes
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  }

  it("toString('base64url') matches the old chain over a byte grid", () => {
    const cases: Buffer[] = [Buffer.from([])];
    for (let len = 1; len <= 8; len += 1) {
      cases.push(Buffer.from(Array.from({ length: len }, (_, i) => (i * 37 + 251) % 256)));
      cases.push(Buffer.from(Array.from({ length: len }, () => 0xfb)));
      cases.push(Buffer.from(Array.from({ length: len }, () => 0xff)));
      cases.push(Buffer.from(Array.from({ length: len }, (_, i) => i)));
    }
    for (const bytes of cases) {
      expect(bytes.toString("base64url")).toBe(oldBase64Url(bytes));
    }
  });
});
