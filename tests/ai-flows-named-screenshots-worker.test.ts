/**
 * Source pins for named screenshots in the Deno ai-flow-worker.
 *
 * The worker is outside the vitest coverage gate, so these pins guard the
 * structural claims reviewed for this feature: both browser dispatches go
 * through the continueOnFailure wrapper, stale named shots are cleared on
 * a converted/plan-time failure, every attach selection goes through the
 * tenant-guarded selector, email names multiple attachments distinctly,
 * and owner-direct media is signed only on its explicit opt-in.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
const occurrences = (needle: string) => worker.split(needle).length - 1;

describe("named screenshots worker wiring", () => {
  it("wraps both browser dispatches in continueOnFailure handling", () => {
    // Definition plus browse_extract and browse_action dispatch sites.
    expect(occurrences("withBrowserContinueOnFailure(")).toBe(3);
    expect(worker).toContain("action.continueOnFailure === true");
    expect(worker).toContain("browserStepFailureOutcome(true, plan.error)");
  });

  it("clears stale named shots on plan-time and converted browser failures", () => {
    expect(worker).toContain(
      "if (step.screenshotName) clearNamedScreenshot(scope, step.screenshotName)"
    );
    expect(worker).toContain("namedScreenshotPublished");
    expect(worker).toContain(
      "if (screenshotName && !scope.namedScreenshotPublished?.has(screenshotName))"
    );
    expect(worker).toContain("scope.vars.screenshot_path = \"\"");
  });

  it("publishes named shots from both browse step kinds", () => {
    // Browse_extract and browse_action publish sites, plus the clear
    // helper's empty publish.
    expect(occurrences("publishNamedScreenshot(")).toBe(3);
    expect(occurrences("markNamedScreenshotPublished(scope, action.screenshotName)")).toBe(2);
  });

  it("selects MMS and email screenshots through the tenant-guarded selector", () => {
    // screenshotMmsUrls and deliverFlowEmail.
    expect(occurrences("selectScreenshotPaths(")).toBe(2);
    expect(worker).toContain("scope.vars[SCREENSHOT_REGISTRY_VAR]");
    expect(worker).toContain("wantsScreenshots(action)");
  });

  it("names second and third email screenshot attachments distinctly", () => {
    expect(worker).toContain("`lead-screenshot-${shotIndex + 1}.jpg`");
  });

  it("passes owner-direct media through the nudge park sender", () => {
    // The initial owner-direct text parks as pause_agent/operational; the
    // park sender must forward outcome.mediaUrls or opted-in screenshots
    // are dropped from that first text (nudges stay text-only).
    expect(worker).toContain(
      [
        "await sendOwnerSms(",
        "            supabase,",
        "            run,",
        "            outcome.offerText,",
        "            outcome.idempotencyKey,",
        "            outcome.mediaUrls",
        "          );"
      ].join("\n")
    );
  });

  it("aligns the latest shot before a blank-read early return", () => {
    // browse_extract publishes the named shot on scope but the latest-shot
    // var rides `out`, which the blankRead return skips; without aligning
    // scope first, a continueOnFailure skip leaves an earlier stale path
    // for a later latest-shot / "all" attach.
    const blankAt = worker.indexOf("const blankRead = blankDetailsFailure(");
    const assignAt = worker.indexOf("Object.assign(scope.vars, out);", blankAt);
    expect(blankAt).toBeGreaterThan(-1);
    expect(assignAt).toBeGreaterThan(blankAt);
    expect(worker.slice(blankAt, assignAt)).toContain(
      "if (action.screenshot) scope.vars.screenshot_path = shotPath;"
    );
    // browse_action assigns directly, clearing on a failed capture too.
    expect(worker).toContain(
      "if (action.screenshot) scope.vars.screenshot_path = screenshotPath;"
    );
    expect(worker).not.toContain(
      "if (action.screenshot && screenshotPath) scope.vars.screenshot_path = screenshotPath;"
    );
  });

  it("signs owner-direct media only when explicitly opted in", () => {
    expect(worker).toContain("action.ownerDirectAttachScreenshots !== undefined");
    expect(worker).toContain(
      "await screenshotMmsUrls(supabase, run, scope, action.ownerDirectAttachScreenshots)"
    );
    expect(worker).toContain("const ownerDirectMms = domesticMmsUrls(forward, ownerDirectMedia)");
  });
});
