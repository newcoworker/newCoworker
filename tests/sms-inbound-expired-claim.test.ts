/**
 * Source pins for the expired warm-call claim. The webhook is outside tsc
 * and coverage, so the order has to be pinned: a named "1, <lead>" past the
 * 24h late window is answered before it can be relayed, and CALL reopens
 * the warm call before a digit command or an owner relay can swallow it.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const webhook = readFileSync("supabase/functions/telnyx-sms-inbound/index.ts", "utf8");

describe("expired warm-call claim wiring", () => {
  it("searches expired claims after the comma late claim and before the unmatched ask", () => {
    const comma = webhook.slice(
      webhook.indexOf("const lateHandled = await tryLateClaim("),
      webhook.indexOf("if (/^[1-9]$/.test(offerReplyBody))")
    );
    const late = comma.indexOf("await tryLateClaim(");
    const expired = comma.indexOf("await tryExpiredClaim(");
    const named = comma.indexOf("if (namedNoMatch)");
    expect(late).toBeGreaterThan(-1);
    expect(expired).toBeGreaterThan(late);
    expect(named).toBeGreaterThan(expired);
    expect(comma).not.toContain("yieldToPromptAtMs");
  });

  it("restarts a warm call before the 86 check and before the owner relay", () => {
    const follow = webhook.indexOf("if (followUpHandled) return followUpHandled;");
    const restart = webhook.indexOf("await tryWarmCallRestart(");
    const unclaim = webhook.indexOf('offerReplyBody === "86"');
    const relay = webhook.indexOf("const tryOwnerReplyRelay");
    expect(follow).toBeGreaterThan(-1);
    expect(restart).toBeGreaterThan(follow);
    expect(unclaim).toBeGreaterThan(restart);
    expect(relay).toBeGreaterThan(restart);
    expect(webhook).toContain("isWarmCallRestartCommand");
    expect(webhook.split("warmCallClaimAck(").length - 1).toBe(3);
  });

  it("searches expired claims before a late unmatched reply consumes the name", () => {
    const unmatched = webhook.slice(
      webhook.indexOf('if (resolved.outcome === "unmatched")'),
      webhook.indexOf('if (resolved.outcome !== "match")')
    );
    const expired = unmatched.indexOf("await tryExpiredClaim(");
    const consume = unmatched.indexOf("consumeAmbiguousOfferReply(");
    expect(expired).toBeGreaterThan(-1);
    expect(consume).toBeGreaterThan(expired);
  });

  it("asks which contact and does not take the newest prompt", () => {
    const relayFn = webhook.slice(webhook.indexOf("const tryOwnerReplyRelay"));
    expect(relayFn).toContain("chooseOwnerReplyTarget");
    expect(relayFn).toContain("expiredClaimUnmatchedText");
    expect(relayFn).toContain("OWNER_REPLY_PROMPT_SCAN");
    expect(relayFn).toContain("owner-relay-which");
    expect(relayFn).not.toContain(".limit(1)");
  });
});
