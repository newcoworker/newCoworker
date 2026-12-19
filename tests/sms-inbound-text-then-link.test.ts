import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Source pins for the webhook's persist-before-eval order.
 *
 * HomeLight (2026-09-13, Sonia R.): the warm-transfer alert and the hmlt.co
 * URL arrived 35ms apart. Each webhook evaluated triggers BEFORE inserting
 * sms_inbound_jobs, so neither SMS saw the other. The AND of has_url plus
 * `New HomeLight (Referral|Warm Transfer)` failed both times. Sixteen seconds
 * later the withdrawal text correlated against both prior jobs and started
 * the run. The webhook is Deno-side and outside tsc/coverage, so these pins
 * guard the structural claims.
 */
const webhook = readFileSync("supabase/functions/telnyx-sms-inbound/index.ts", "utf8");

describe("persist inbound before AiFlow trigger eval", () => {
  it("inserts the pending job before evaluateAndEnqueueAiFlows on the main path", () => {
    const persistComment = webhook.indexOf(
      'Persist the inbound job BEFORE wait-resume / trigger evaluation'
    );
    expect(persistComment).toBeGreaterThan(-1);
    const pending = webhook.indexOf('status: "pending"', persistComment);
    const evaluate = webhook.indexOf("await evaluateAndEnqueueAiFlows", persistComment);
    expect(pending).toBeGreaterThan(persistComment);
    expect(evaluate).toBeGreaterThan(pending);
    expect(webhook.slice(persistComment, persistComment + 400)).toContain("35ms");
  });

  it("does not return early on a 23505 from that persist (a crash between insert and eval must not drop the lead)", () => {
    const persistComment = webhook.indexOf(
      "Persist the inbound job BEFORE wait-resume / trigger evaluation"
    );
    const pendingBlock = webhook.slice(
      persistComment,
      webhook.indexOf("await evaluateAndEnqueueAiFlows", persistComment)
    );
    expect(pendingBlock).toContain('code !== "23505"');
    expect(pendingBlock).toContain('return new Response("Queue error"');
    expect(pendingBlock).not.toMatch(/if \(persistErr\) \{\s*console\.error\("sms queue insert"/);
  });

  it("stamps the just-persisted row at the eval instant instead of appending a duplicate", () => {
    expect(webhook).toContain(
      'from "../_shared/ai_flows/correlation_window.ts"'
    );
    expect(webhook).toContain("buildCorrelationMessages({");
    expect(webhook).toContain("messages: correlated");
    expect(webhook).toContain(
      "The webhook persists the job BEFORE evaluation so a sibling"
    );
    // A 0-minute window drops a row stamped with its created_at, so the
    // stamp (not a re-append) is what keeps the current text in the window.
    expect(webhook).toContain("0-minute correlation");
    expect(webhook).not.toContain("lastFromSender");
  });

  it("skips enqueue when an active run already carries this trigger URL", () => {
    expect(webhook).toContain('from "../_shared/ai_flows/trigger_url_dedupe.ts"');
    expect(webhook).toContain("findActiveRunWithTriggerUrl(supabase, {");
    expect(webhook).toContain("flowId: m.id,");
    expect(webhook).toContain("url: m.url");
  });

  it("Safe Mode also persists before evaluate so a forwarded lead can still correlate", () => {
    const smPersist = webhook.indexOf("Persist FIRST so a sibling");
    expect(smPersist).toBeGreaterThan(-1);
    const smEval = webhook.indexOf("await evaluateAndEnqueueAiFlows", smPersist);
    expect(smEval).toBeGreaterThan(smPersist);
    const smReturn = webhook.indexOf('skip: "safe_mode_forwarded"', smEval);
    expect(smReturn).toBeGreaterThan(smEval);
  });

  it("Safe Mode persists the inbound job BEFORE stop/pause on response", () => {
    // The pause call passes the persisted row's id as the pause trigger,
    // so the backstop can exclude exactly that message on wake. A
    // sms_inbound_jobs row written AFTER the pause stamp would have no id
    // to pass, and the opening reply would then look new on wake and the
    // backstop would add a second window, one reply becomes a 10-day
    // pause. The insert must land before the ai_flow_runs pause update, and
    // the stop/pause must still happen before the enqueue below.
    // Slice the Safe Mode block: from its forwarded telemetry (which precedes
    // both the insert and the stop/pause in either order) to its forwarded
    // return, and order the writes inside that slice.
    const smStart = webhook.indexOf('"sms_inbound_safe_mode_forwarded"');
    expect(smStart).toBeGreaterThan(-1);
    const smEnd = webhook.indexOf('skip: "safe_mode_forwarded"', smStart);
    expect(smEnd).toBeGreaterThan(smStart);
    const block = webhook.slice(smStart, smEnd);
    const smPersist = block.indexOf('status: "done"');
    const smStopCall = block.indexOf("await stopRunsOnResponse");
    const smPauseCall = block.indexOf("await pauseRunsOnResponse");
    const smEval = block.indexOf("await evaluateAndEnqueueAiFlows");
    expect(smPersist).toBeGreaterThan(-1);
    expect(smStopCall).toBeGreaterThan(-1);
    expect(smPauseCall).toBeGreaterThan(smStopCall);
    expect(smPersist).toBeLessThan(smStopCall);
    expect(smPersist).toBeLessThan(smPauseCall);
    expect(smEval).toBeGreaterThan(smPauseCall);
  });

  it("inserts pending jobs suppressed and non-final, then stamps the decision either way", () => {
    const persistComment = webhook.indexOf(
      "Persist the inbound job BEFORE wait-resume / trigger evaluation"
    );
    const pendingBlock = webhook.slice(
      persistComment,
      webhook.indexOf("await evaluateAndEnqueueAiFlows", persistComment)
    );
    expect(pendingBlock).toContain("suppress_reply: true");
    expect(pendingBlock).toContain("reply_decision_final_at: null");
    expect(pendingBlock).toContain("suppressing_run_ids: null");
    // Suppressing: stamp final and record the owning runs.
    expect(webhook).toContain("if (suppressingRunQueued || waitOwnsCoworker)");
    expect(webhook).toContain("suppressing_run_ids: ownerRunIds");
    expect(webhook).toContain("waitResume.suppressingResumedIds");
    expect(webhook).toContain("evalOutcome.suppressingRunIds");
    // Unsuppressing: the RPC flips, stamps, reopens, and slides atomically.
    expect(webhook).toContain("unsuppress_and_slide_sms_reply");
    expect(webhook).toContain('.eq("last_error", "suppressed_by_ai_flow")');
  });

  it("treats 23505 on run insert as queued so the unique URL index closes the sibling race", () => {
    expect(webhook).toContain("unique index on the live trigger URL");
    expect(webhook).toContain('(runErr as { code?: string }).code === "23505"');
    expect(webhook).toContain("sibling of THIS referral");
  });
});
