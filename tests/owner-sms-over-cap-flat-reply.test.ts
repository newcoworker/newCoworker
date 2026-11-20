/**
 * Over-budget owner SMS turns in the SMS inbound worker
 * (supabase/functions/sms-inbound-worker/index.ts): answered with the flat
 * budget message, never run on the local model.
 *
 * The platform operator turn already refuses over-cap owner turns, but the
 * worker used to fall through to the Rowboat local model on both over-cap
 * shapes (a synchronous over_cap fallback, and a re-claim of a job the
 * detached route stamped with the over-cap marker). BA Fitness, Nov 13-14
 * 2026: the owner got nonsense and raw Python/JSON back from that degrade.
 *
 * Source pins: the worker is a Deno edge function the Node unit suite
 * cannot import, so the tests read its source and pin the branches, same
 * shape as tests/owner-operator-fallback-lockstep.test.ts. The customer SMS
 * path is pinned unchanged in the same file: this PR must not touch it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");
const WORKER = readFileSync(join(ROOT, "supabase/functions/sms-inbound-worker/index.ts"), "utf8");

const FLAT = "Usage reached, please buy more in billing.";

/** Text between two markers, so a pin can be scoped to one branch. */
function region(src: string, from: string, to: string): string {
  const start = src.indexOf(from);
  expect(start, `missing marker: ${from}`).toBeGreaterThan(-1);
  const end = src.indexOf(to, start + from.length);
  expect(end, `missing marker: ${to}`).toBeGreaterThan(-1);
  return src.slice(start, end);
}

describe("owner SMS over the AI budget", () => {
  it("wires the shared flat message into the worker", () => {
    expect(WORKER).toContain("OWNER_SMS_OVER_CAP_MESSAGE");
    expect(WORKER).toContain(
      'from "../_shared/owner_sms_fallback.ts"'
    );
  });

  it("answers a re-claimed over-cap job with the flat message, no queue, no fallback persona", () => {
    const branch = region(
      WORKER,
      'disposition === "over_cap"',
      'disposition === "run"'
    );
    expect(branch).toContain("reply = OWNER_SMS_OVER_CAP_MESSAGE;");
    expect(branch).not.toContain("ownerFallback = true");
    expect(branch).not.toContain("queueOwnerFallbackAsk");
  });

  it("answers a synchronous over-cap operator fallback with the flat message, no queue", () => {
    const branch = region(
      WORKER,
      'operator.reason === "over_cap"',
      "shouldQueueOwnerFallback(operator.reason)"
    );
    expect(branch).toContain("reply = OWNER_SMS_OVER_CAP_MESSAGE;");
    expect(branch).not.toContain("ownerFallback = true");
    expect(branch).not.toContain("queueOwnerFallbackAsk");
  });

  it("no longer claims over_cap falls through to the local model", () => {
    expect(WORKER).not.toContain("falls through to the local model");
  });
});

describe("customer SMS over the AI budget (unchanged, reported not fixed)", () => {
  it("still routes through pickSmsTurn to the local agent", () => {
    expect(WORKER).toContain("pickSmsTurn({");
    expect(WORKER).toContain("SMS_CHAT_LOCAL_AGENT");
  });
});
