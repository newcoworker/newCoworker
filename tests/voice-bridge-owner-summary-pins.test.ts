/**
 * Source pins for the exactly-one owner summary per finished call
 * (vps/voice-bridge/src/index.ts, NCPO #2290 rework item 2).
 *
 * The bug these pin: the close handler's finalize block re-runs when
 * Telnyx fires a second close event for one callControlId, and
 * sendIntakeLeadSms had no memory of the first run, so the owner got the
 * same "New clinic lead" summary twice. A non-cap send failure also only
 * logged, leaving the owner with no summary at all.
 *
 * The bridge runtime is not importable by the unit suite (index.ts starts
 * a server on import), so these pins are the CI guard for the wiring,
 * matching the style of tests/voice-bridge-voicemail-cut-short.test.ts.
 * The pure pieces (key, claim, durable check, fallback post, log rows)
 * have their own unit tests in tests/voice-bridge-owner-summary.test.ts.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const index = readFileSync("vps/voice-bridge/src/index.ts", "utf8");

/** sendIntakeLeadSms's body, sliced off the next function. */
const fnStart = index.indexOf("async function sendIntakeLeadSms");
const fnEnd = index.indexOf("\nasync function ", fnStart + 1);
const fn = index.slice(fnStart, fnEnd);

describe("owner summary: exactly one per finished call", () => {
  it("imports the idempotency helpers from owner-summary", () => {
    expect(fnStart).toBeGreaterThan(-1);
    for (const name of [
      "claimOwnerSummary",
      "fallbackOwnerSummary",
      "ownerSummaryAlreadyHandled",
      "ownerSummaryIdempotencyKey",
      "recordOwnerSummarySent",
      "releaseOwnerSummary"
    ]) {
      expect(index).toContain(name);
    }
    expect(index).toContain('from "./owner-summary.js"');
    expect(index).toContain("fitOwnerSummarySms");
    expect(index).toContain("isTelnyxMessageTooLarge");
    expect(index).toContain("retriedTooLarge");
  });

  it("claims the key and checks the durable record before composing", () => {
    const keyAt = fn.indexOf("const summaryKey = ownerSummaryIdempotencyKey(callControlId, notifyE164);");
    expect(keyAt).toBeGreaterThan(-1);
    expect(fn).toContain("if (!claimOwnerSummary(summaryKey)) {");
    expect(fn).toContain(
      "if (await ownerSummaryAlreadyHandled(supabase, businessId, summaryKey)) {"
    );
    // The claim and the durable check sit before the transcript read and
    // the compose: a duplicate close event must not redo that work either.
    const transcriptAt = fn.indexOf("voice_call_transcripts");
    expect(keyAt).toBeLessThan(transcriptAt);
  });

  it("falls back to email/push/dashboard on a non-cap failure", () => {
    const fallbackAt = fn.indexOf("await fallbackOwnerSummary(supabase, {");
    expect(fallbackAt).toBeGreaterThan(-1);
    const fallbackSlice = fn.slice(fallbackAt, fallbackAt + 600);
    expect(fallbackSlice).toContain("detail: `Telnyx ${res.status}:");
    expect(fallbackSlice).toContain("notifyUrl: CAP_ALERT_NOTIFY_URL");
    expect(fn).toContain("fitOwnerSummarySms(headerText)");
    expect(fn).toContain("isTelnyxMessageTooLarge(res.status, res.body)");
    // The fallback lives in the non-cap failure branch, not the cap branch.
    const cappedAt = fn.indexOf("if (res.capped && !retriedTooLarge) {");
    const failedAt = fn.indexOf("} else if (!res.ok) {");
    expect(cappedAt).toBeGreaterThan(-1);
    expect(failedAt).toBeGreaterThan(cappedAt);
    expect(fallbackAt).toBeGreaterThan(failedAt);
  });

  it("records the sent row on success, and never falls back at the cap", () => {
    const sentAt = fn.indexOf("await recordOwnerSummarySent(supabase, {");
    expect(sentAt).toBeGreaterThan(-1);
    const sentSlice = fn.slice(sentAt, sentAt + 300);
    expect(sentSlice).toContain("key: summaryKey,");
    // The cap branch only warns; the once-per-window cap alert already
    // fired inside the delivery path. A 40302 retry that later hits the
    // cap is not this branch: the first send already failed, so fallback
    // still has to run.
    const cappedBranch = fn.slice(
      fn.indexOf("if (res.capped && !retriedTooLarge) {"),
      fn.indexOf("} else if (!res.ok) {")
    );
    expect(cappedBranch).not.toContain("fallbackOwnerSummary");
    expect(fn).toContain("retriedTooLarge = true");
  });

  it("releases the in-process claim when the fallback post itself fails (D5)", () => {
    // The durable check treats that row as not handled, so a later close
    // event may retry. The in-process claim must not block it in this
    // process either, or the retry would stop at the duplicate-close
    // skip. The release lives in the non-cap failure branch, next to the
    // fallback call, and only on post_failed: a delivered fallback keeps
    // the claim, so the retry cannot email the summary twice.
    const fallbackAt = fn.indexOf('if (fallbackResult === "post_failed") {');
    expect(fallbackAt).toBeGreaterThan(-1);
    const releaseSlice = fn.slice(fallbackAt, fallbackAt + 600);
    expect(releaseSlice).toContain("releaseOwnerSummary(summaryKey);");
    const failedAt = fn.indexOf("} else if (!res.ok) {");
    expect(fallbackAt).toBeGreaterThan(failedAt);
  });

  it("releases the claim when anything after the claim throws, so a second close event retries (round 6)", () => {
    // The claim is taken before the durable check and the delivery, with
    // no durable row yet. A throw from any of those (delivery, fallback
    // post, sent-row write) used to leave the in-process claim held, so
    // the owner never got the summary. Everything after the claim now
    // runs inside one try; the catch releases the claim and never
    // rethrows, so a second close event sends the summary.
    const claimAt = fn.indexOf("if (!claimOwnerSummary(summaryKey)) {");
    expect(claimAt).toBeGreaterThan(-1);
    const afterClaim = fn.slice(claimAt);
    const deliverAt = afterClaim.indexOf("await deliverBridgeOperationalSms");
    expect(deliverAt).toBeGreaterThan(-1);
    // The outer catch is the LAST catch in the function: the transcript
    // read has its own inner catch earlier, and the outer one sits after
    // the delivery call.
    const catchAt = afterClaim.lastIndexOf("} catch (err) {");
    expect(catchAt).toBeGreaterThan(deliverAt);
    const catchBlock = afterClaim.slice(catchAt, catchAt + 400);
    expect(catchBlock).toContain("releaseOwnerSummary(summaryKey)");
    expect(catchBlock).toContain("console.error");
    expect(catchBlock).not.toContain("throw ");
  });
});
