import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Source-text pins for the debug-max worker/renderer wiring, split out of
 * tests/aiflow-debug-capture.test.ts (part A keeps the capture module tests
 * and the migration pins; this file pins the part B wiring). The migration
 * pins live in part A, so this file reads only the worker and renderer.
 */
describe("worker and renderer wiring", () => {
  const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
  const renderer = readFileSync("vps/aiflow-render/server.mjs", "utf8");
  const actions = readFileSync("vps/aiflow-render/actions.mjs", "utf8");

  it("keeps screens on the old path and sends max captures through the planner", () => {
    expect(worker).toContain('captureScreenshots: debugLevel === "screens"');
    expect(worker).toContain("planDebugMaxUploads");
    expect(worker).toContain("resolveDebugLevel");
    expect(worker).toContain("debugMax: true");
    expect(worker).toContain("from(SCREENSHOT_BUCKET)");
    expect(renderer).toContain("const wantDebugMax = req.body?.debugMax === true");
    expect(renderer).toContain("debugMaxBudget");
    expect(renderer).toContain("capturePageJpeg");
    expect(renderer).toContain("mask: true");
    expect(renderer).toContain("boundDebugCapture");
    expect(renderer).toContain("wantScreenshot || wantDebug || debugCapture");
    const failureEvidence = renderer.slice(
      renderer.indexOf("async function failureEvidence"),
      renderer.indexOf("async function openPage")
    );
    expect(failureEvidence).toContain("captureMaskedScreenshot");
    expect(failureEvidence).toContain("if (!unmasked)");
    expect(actions).toContain("DEBUG_MAX_RESPONSE_BYTES");
    expect(actions).toContain("export function boundDebugCapture");
    expect(worker).not.toContain("screenshotBase64: page.screenshotBase64");
    expect(worker).not.toContain("screenshotBase64: parsed.screenshotBase64");
    expect(renderer).not.toContain("maskFilledFields");
    expect(renderer).toContain("captureWithin");
    expect(actions).toContain("const DEBUG_MASK_SELECTOR");
    expect(actions).toContain("[contenteditable]");
    expect(actions).toContain("select");
    expect(actions).not.toContain("webkit-text-security");
    expect(actions).not.toContain("indexBase");
    const persist = worker.slice(
      worker.indexOf("async function persistDebugCounters"),
      worker.indexOf("async function flushDebugMax")
    );
    expect(persist).toContain('rpc("merge_ai_flow_debug_counters"');
    expect(persist).not.toContain('.select("context")');
    expect(persist).not.toContain(".update(");
    expect(worker).toContain("function debugMaxActive");
    expect(worker).toContain("resolveDebugLevel(scope.definition?.options");
    const remember = worker.slice(
      worker.indexOf("function rememberDebugFrames"),
      worker.indexOf("function debugMaxBudgetBytes")
    );
    expect(remember).toContain("debugMaxActive(scope)");
    expect(worker).toContain("debugAttemptSeq");
    expect(worker).toContain("persistDebugCounters");
    expect(renderer).toContain("debugActions");
    expect(actions).toContain("opts.capture");
    expect(actions).toContain("function debugActionCapture");
  });
});
