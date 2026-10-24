import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER_FALLBACK_REASONS } from "@/lib/cron/owner-operator-fallback";
import {
  OWNER_SMS_FUNCTION_MAX_MS,
  OWNER_SMS_INLINE_SYNC_MS,
  OWNER_SMS_TURN_BUDGET_MS
} from "@/lib/owner-sms/budget";

/**
 * The worker abort, the route's sync window, and the model budget cannot
 * import one another: one is Deno, one is a Next route. Pin the numbers
 * that keep a slow turn inside the function limit and inside the abort.
 */
const ROOT = join(__dirname, "..");
const WORKER = readFileSync(join(ROOT, "supabase/functions/sms-inbound-worker/index.ts"), "utf8");
const ROUTE = readFileSync(join(ROOT, "src/app/api/internal/owner-sms-turn/route.ts"), "utf8");
const WATCHDOG = readFileSync(join(ROOT, "src/lib/cron/sweep-watchdog.ts"), "utf8");

describe("owner SMS time bounds", () => {
  it("keeps the worker abort at 75s, with the sync window inside it", () => {
    const match = WORKER.match(/const OWNER_SMS_TURN_TIMEOUT_MS = ([0-9_]+);/);
    expect(match, "OWNER_SMS_TURN_TIMEOUT_MS declaration").not.toBeNull();
    const abortMs = Number(match![1].replace(/_/g, ""));
    expect(abortMs).toBe(75_000);
    expect(OWNER_SMS_INLINE_SYNC_MS).toBeLessThan(abortMs);
    expect(abortMs - OWNER_SMS_INLINE_SYNC_MS).toBeGreaterThanOrEqual(20_000);
  });

  it("keeps the model budget under the function limit", () => {
    expect(OWNER_SMS_TURN_BUDGET_MS).toBeLessThan(OWNER_SMS_FUNCTION_MAX_MS);
    expect(OWNER_SMS_FUNCTION_MAX_MS - OWNER_SMS_TURN_BUDGET_MS).toBeGreaterThanOrEqual(20_000);
    expect(ROUTE).toContain("OWNER_SMS_FUNCTION_MAX_MS / 1000");
    expect(ROUTE).toContain("OWNER_SMS_INLINE_SYNC_MS");
    expect(ROUTE).toContain("retryEmptyOnce: true");
  });
});

describe("owner SMS worker handoff", () => {
  it("accepts a slow turn, queues a real failure, and keeps the fallback honest", () => {
    expect(WORKER).toContain('kind: "accepted"');
    expect(WORKER).toContain("OWNER_SMS_FALLBACK_PREAMBLE");
    expect(WORKER).toContain("coerceOwnerFallbackReply");
    expect(WORKER).toContain("recordDeferredOwnerAsk");
    expect(WORKER).toContain("abortedOwnerTurnShouldStandDown");
    expect(WORKER).toContain('select("status, last_error, rowboat_reply_cached")');
    expect(WORKER).toContain("jobId: args.jobId");
    expect(WORKER).toContain("sms_owner_operator_deferred");
    for (const reason of OWNER_FALLBACK_REASONS) {
      expect(WORKER, `fellBack("${reason}")`).toContain(`fellBack("${reason}"`);
    }
    // A healthy slow turn is not a fallback reason, or the watchdog would page it.
    expect(OWNER_FALLBACK_REASONS).not.toContain("accepted");
    expect(OWNER_FALLBACK_REASONS).not.toContain("deferred");
  });

  it("tells the operator the fallback no longer pretends the change was made", () => {
    expect(WATCHDOG).toContain("passed the request on");
    expect(WATCHDOG).toContain("75s");
    expect(WATCHDOG).toContain("owner-operator-fallback-report.ts --days 7");
    expect(WATCHDOG).toContain("retried once");
  });
});
