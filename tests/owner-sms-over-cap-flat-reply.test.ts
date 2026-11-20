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
 * Rework (NCPO review Nov 20, 2026): both flat-reply branches now cache
 * rowboat_reply_cached before the send path runs, so a Telnyx-send retry
 * re-delivers the cached flat line instead of re-running the turn and
 * risking a double SMS; and a failed operator turn while over cap answers
 * with the flat line instead of falling through to the Rowboat local model.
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

describe("owner SMS over-cap flat reply is cached (NCPO rework item 1)", () => {
  it("caches the flat reply on a re-claimed over-cap job", () => {
    const branch = region(
      WORKER,
      'disposition === "over_cap"',
      'disposition === "run"'
    );
    expect(branch).toContain("reply = OWNER_SMS_OVER_CAP_MESSAGE;");
    expect(branch).toContain("await cacheOwnerOverCapReply();");
  });

  it("caches the flat reply on a synchronous over-cap operator fallback", () => {
    const branch = region(
      WORKER,
      'operator.reason === "over_cap"',
      "shouldQueueOwnerFallback(operator.reason)"
    );
    expect(branch).toContain("reply = OWNER_SMS_OVER_CAP_MESSAGE;");
    expect(branch).toContain("await cacheOwnerOverCapReply();");
  });

  it("the over-cap cache writes rowboat_reply_cached with the flat message", () => {
    const helper = region(
      WORKER,
      "const cacheOwnerOverCapReply =",
      "owner_over_cap_reply_cache_failed"
    );
    expect(helper).toContain('.from("sms_inbound_jobs")');
    expect(helper).toContain("rowboat_reply_cached: OWNER_SMS_OVER_CAP_MESSAGE");
    expect(helper).toContain("customer_e164: fromE164");
  });
});

describe("failed operator turn while over cap (NCPO rework item 2)", () => {
  it("answers with the flat message when the cap is used up, before Rowboat runs", () => {
    const fallthrough = region(
      WORKER,
      "shouldQueueOwnerFallback(operator.reason)",
      "const existingConv"
    );
    expect(fallthrough).toContain("resolveSmsChatCap");
    expect(fallthrough).toContain("ownerCap.overCap");
    expect(fallthrough).toContain("reply = OWNER_SMS_OVER_CAP_MESSAGE;");
    expect(fallthrough).toContain("await cacheOwnerOverCapReply();");
  });

  it("sets the flat reply before pickSmsTurn can pick the local model", () => {
    const beforeRowboat = region(WORKER, "ownerCap.overCap", "pickSmsTurn({");
    expect(beforeRowboat).toContain("reply = OWNER_SMS_OVER_CAP_MESSAGE;");
    expect(beforeRowboat).toContain("await cacheOwnerOverCapReply();");
  });

  it("still queues the fallback ask for the next platform turn", () => {
    const fallthrough = region(
      WORKER,
      "shouldQueueOwnerFallback(operator.reason)",
      "const existingConv"
    );
    expect(fallthrough).toContain("queueOwnerFallbackAsk");
  });
});

describe("customer SMS over the AI budget (unchanged, reported not fixed)", () => {
  it("still routes through pickSmsTurn to the local agent", () => {
    expect(WORKER).toContain("pickSmsTurn({");
    expect(WORKER).toContain("SMS_CHAT_LOCAL_AGENT");
  });
});
