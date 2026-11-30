import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * Clever live transfer false success (Nov 27 2026): a carrier voicemail
 * pickup on the transfer leg read as a human answer, so the owner got a
 * "successful warm transfer" text for a call nobody took.
 *
 * The Edge webhook wiring lives in the Deno edge functions, which vitest
 * cannot execute; these tests assert on the wired source the same way the
 * ai-flow-worker tests do, while the branch-free decisions live in
 * supabase/functions/_shared and are covered by direct unit tests.
 */

const inbound = readFileSync("supabase/functions/telnyx-voice-inbound/index.ts", "utf8");
const callEnd = readFileSync("supabase/functions/telnyx-voice-call-end/index.ts", "utf8");

describe("runBlindTransfer: ring timeout + AMD", () => {
  it("passes a ring timeout and premium AMD on the blind transfer", () => {
    // The remaining blind transfers used to bridge with neither, so a
    // voicemail pickup bridged the caller straight into the greeting and
    // the chain never advanced. Round 3: the 20 s cap now applies only to
    // the Clever cue claim transfer; caller-rule transfers follow the
    // receptionist path (Telnyx default, leg left up on a machine verdict).
    const start = inbound.indexOf("const runBlindTransfer");
    expect(start).toBeGreaterThan(-1);
    const block = inbound.slice(start, start + 4000);
    const call = block.indexOf("telnyxTransferCall(apiKey, callControlId, toDst, {");
    expect(call).toBeGreaterThan(-1);
    const opts = block.slice(call, call + 400);
    expect(opts).toContain("timeoutSecs:");
    expect(opts).toContain('answeringMachineDetection: "premium"');
  });
});

/** Slice of `src` starting at the first `anchor`, for block-scoped assertions. */
function block(src: string, anchor: string, length = 5000): string {
  const at = src.indexOf(anchor);
  expect(at, `anchor missing: ${anchor}`).toBeGreaterThan(-1);
  return src.slice(at, at + length);
}

describe("wt: machine verdict (handleMachineDetection)", () => {
  it("routes a wt: leg to its own machine handler", () => {
    const blk = block(callEnd, "async function handleMachineDetection");
    expect(blk).toContain("parseWtClientState");
    expect(blk).toContain("handleWtAmd");
  });

  it("records a machine-answered wt: leg as failed, never success, and hangs it up", () => {
    const blk = block(callEnd, "async function handleWtAmd");
    expect(blk).toContain('outcome: "failed"');
    expect(blk).not.toContain('outcome: "success"');
    expect(blk).toContain("telnyxHangupCall");
    // The failure claim uses the leg's dedup key, so the delayed success
    // send and the hangup success send both find it already claimed.
    expect(blk).toContain("wtMachineDedupeKey");
  });

  it("leaves a human or unknown wt: verdict alone", () => {
    const blk = block(callEnd, "async function handleWtAmd");
    expect(blk).toContain("classifyWtAmdEvent");
    expect(blk).toContain("amd_wt_ignored");
  });
});

describe("delayed success text", () => {
  it("delays the wt: success text past the machine-verdict window", () => {
    // call.bridged used to text success immediately, so a voicemail pickup
    // (bridge, then verdict seconds later) had already told the owner the
    // transfer succeeded. The text now waits out WT_SUCCESS_DELAY_MS in a
    // background task; a machine verdict in that window claims the dedup
    // key first and the delayed send finds it taken.
    const blk = block(callEnd, "async function handleWarmTransferLifecycle", 6000);
    expect(blk).toContain("scheduleDelayedWtSuccess");
    // No synchronous success send left in the bridged branch: the text only
    // goes out from the delayed scheduler, after the verdict window.
    expect(blk).not.toContain('outcome: "success"');
    expect(callEnd).toContain("WT_SUCCESS_DELAY_MS");
    expect(callEnd).toContain("waitUntil");
  });

  it("delays the handoff-chain success text the same way", () => {
    const blk = block(callEnd, "async function handleHandoffLifecycle", 3500);
    expect(blk).toContain("scheduleDelayedHlSuccess");
    expect(blk).not.toContain('outcome: "success"');
  });
});

describe("machine legs are never metered or stored as answered", () => {
  it("does not record an answer at bridge time on a wt: leg", () => {
    const blk = block(callEnd, "async function handleWarmTransferLifecycle", 6000);
    expect(blk).not.toContain('outcome: "answered"');
  });

  it("decides the hangup outcome from the claimed notification, and meters only a human answer", () => {
    const blk = block(callEnd, "async function handleWarmTransferLifecycle", 9000);
    expect(blk).toContain("decideWtHangup");
    expect(blk).toContain("decision.meter");
    expect(blk).not.toContain("answered || recStatus");
  });
});

describe("terminal no-answer: missed callback", () => {
  it("speaks the callback message and texts every ladder target when armed", () => {
    const blk = block(callEnd, "async function advanceHandoff", 12000);
    expect(blk).toContain("missed_callback === true");
    expect(blk).toContain("MISSED_CALLBACK_MESSAGE");
    expect(blk).toContain("telnyxSpeak");
    expect(blk).toContain("buildMissedTransferMessage");
  });

  it("leaves the legacy terminal path alone when the callback is not armed", () => {
    // Ring chains and opted-out transfer ladders keep the old behavior:
    // per-step failed notices, then hang up.
    const blk = block(callEnd, "async function advanceHandoff", 12000);
    expect(blk).toContain('outcome: "failed"');
  });
});

describe("round 1: missed-callback terminal branch", () => {
  // Slice of advanceHandoff starting at the terminal missed-callback branch.
  // Anchored on its claim comment, not on the first `missed_callback === true`
  // (round 4 added the same gate to the transfer branch's failure exits).
  function terminalBlock(): string {
    const blk = block(callEnd, "async function advanceHandoff", 16000);
    const at = blk.indexOf("Claim the terminal step FIRST");
    expect(at, "terminal missed-callback branch missing").toBeGreaterThan(-1);
    return blk.slice(at);
  }

  it("texts the owner copy on a one-target ladder (item 1)", () => {
    // The old branch broadcast with skipOwnerCopy and skipped the per-step
    // failed notice that carried the owner copy, so a one-target ladder to
    // a teammate never texted the owner at all.
    const terminal = terminalBlock();
    expect(terminal).toContain("planMissedCallbackTexts");
    expect(terminal).toContain("forward_to_e164");
  });

  it("resolves the caller name for the terminal text (item 3)", () => {
    // The old branch called labelFor("", from) so the text read "Missed live
    // transfer for +15550100050 at ...". It now resolves the contact name
    // with the same lookup the warm-transfer notifier uses.
    const terminal = terminalBlock();
    expect(terminal).toContain('wtLookupName');
    expect(terminal).toContain('"contacts"');
    expect(terminal).toContain("labelFor(callerName");
    expect(terminal).not.toContain('labelFor("", sess.from_e164');
  });

  it("claims the terminal step before speaking (item 4)", () => {
    // The old branch spoke, waited, texted, and only then claimed done, so
    // a redelivered/concurrent hangup webhook could speak twice. The claim
    // now comes first and the loser bails out.
    const terminal = terminalBlock();
    const claim = terminal.indexOf('claimStep(deps, aLeg, failedStep, { status: "done" })');
    expect(claim).toBeGreaterThan(-1);
    expect(claim).toBeLessThan(terminal.indexOf("telnyxSpeak"));
    expect(terminal).toContain("handoff_already_advanced");
  });
});

describe("round 1: per-step notices on a missed-callback ladder (item 2)", () => {
  it("skips the per-step failed notice while advancing a missed-callback ladder", () => {
    // A per-step notice after step 0 plus the terminal broadcast was 4 texts
    // for one missed call on a two-target ladder. Only the terminal
    // broadcast goes out now.
    const blk = block(callEnd, "async function advanceHandoff", 12000);
    const transfer = blk.slice(
      blk.indexOf('if (plan.kind === "transfer")'),
      blk.indexOf('if (plan.kind === "ai_takeover"')
    );
    expect(transfer).toContain("shouldSendPerStepMiss");
  });

  it("keeps the per-step failed notice on the AI-takeover path", () => {
    // These ladders never reach ai_takeover, and a ladder that does take over
    // never reaches the terminal broadcast, so its per-step notice is the
    // only notice and stays.
    const blk = block(callEnd, "async function advanceHandoff", 12000);
    const takeover = blk.slice(blk.indexOf('if (plan.kind === "ai_takeover"'));
    expect(takeover).toContain('outcome: "failed"');
  });
});

describe("round 1: success delay shares the AMD yank window (item 5)", () => {
  it("derives the success delay from the same constant as the yank window", () => {
    // WT_SUCCESS_DELAY_MS was 11 s, HANDOFF_AMD_YANK_WINDOW_MS 15 s, so a
    // verdict landing 11-15 s sent "success" then "missed". Both now come
    // from one shared constant.
    expect(callEnd).toContain("HANDOFF_AMD_YANK_WINDOW_MS");
    expect(callEnd).not.toContain("const HANDOFF_AMD_YANK_WINDOW_MS = 15_000");
  });
});

describe("round 1: receptionist legs stay up on a machine verdict", () => {
  it("leaves a voice-bridge leg up so the caller can leave a voicemail", () => {
    // A machine verdict on a bridge transfer_to_owner leg records the failure
    // but does not hang the leg up; the caller can still leave the owner a
    // voicemail. Any other blind-transfer leg is hung up as before.
    const blk = block(callEnd, "async function handleWtAmd");
    expect(blk).toContain('wt.kind !== "bridge"');
    expect(blk).toContain("telnyxHangupCall");
  });
});

describe("round 3: caller-rule transfers follow the receptionist path", () => {
  it("flags the two runBlindTransfer callers explicitly", () => {
    // The caller-rule transfer (rule.to_e164) follows the AI receptionist
    // path; only the Clever cue claim transfer keeps the 20 s cap plus
    // hang-up on voicemail. One flag at the call site tells them apart.
    const ruleCall = inbound.indexOf("runBlindTransfer(rule.to_e164");
    expect(ruleCall, "caller-rule call site missing").toBeGreaterThan(-1);
    expect(inbound.slice(ruleCall, ruleCall + 200)).toContain("callerRule: true");
    const cueCall = inbound.indexOf("runBlindTransfer(claimed.to_e164");
    expect(cueCall, "Clever cue call site missing").toBeGreaterThan(-1);
    expect(inbound.slice(cueCall, cueCall + 200)).toContain("callerRule: false");
  });

  it("omits the 20 s cap and marks the leg caller_rule on the caller-rule path", () => {
    // No ring cap means the Telnyx default applies, so the caller can
    // still leave a voicemail; the :caller_rule marker tells the edge to
    // leave the leg up on a machine verdict, like a bridge leg.
    const start = inbound.indexOf("const runBlindTransfer");
    expect(start).toBeGreaterThan(-1);
    const blk = inbound.slice(start, start + 4500);
    expect(blk).toContain("callerRule ? {} : { timeoutSecs: 20 }");
    expect(blk).toContain('kind: "caller_rule"');
    expect(blk).toContain('answeringMachineDetection: "premium"');
  });

  it("leaves a caller_rule leg up on a machine verdict", () => {
    // A machine verdict on a caller-rule leg records the failure but does
    // not hang the leg up; the caller can still leave a voicemail. The
    // Clever cue leg is hung up as before.
    const blk = block(callEnd, "async function handleWtAmd");
    expect(blk).toContain('wt.kind !== "caller_rule"');
    expect(blk).toContain("telnyxHangupCall");
  });
});

describe("round 3: caller hangs up mid-ladder", () => {
  // Slice of handleHandoffLifecycle covering the inbound A-leg hangup
  // (no client_state), from its comment to the next top-level function.
  function aLegHangupBlock(): string {
    const start = callEnd.indexOf("No client_state: the inbound A-leg may be hanging up");
    expect(start, "A-leg hangup branch missing").toBeGreaterThan(-1);
    const end = callEnd.indexOf("\nasync function wtLookupName", start);
    expect(end, "end of handleHandoffLifecycle missing").toBeGreaterThan(-1);
    return callEnd.slice(start, end);
  }

  it("claims the terminal step before texting on a ringing missed_callback ladder", () => {
    // The caller hung up while the ladder was still ringing: the terminal
    // missed text goes out once, and the same claim stops a later step-end
    // or a redelivery from sending anything more. Round 4 moved the text
    // sending into sendMidLadderMissedTexts (shared with the advance path);
    // the claim still comes first and the loser bails out.
    const blk = aLegHangupBlock();
    expect(blk).toContain("missed_callback === true");
    expect(blk).toContain('priorStatus === "ringing"');
    const claim = blk.indexOf("claimStep(deps, callControlId,");
    expect(claim, "terminal claim missing from the hangup branch").toBeGreaterThan(-1);
    expect(blk).toContain('{ status: "done" }');
    const plan = blk.indexOf("sendMidLadderMissedTexts");
    expect(plan, "mid-ladder send missing from the hangup branch").toBeGreaterThan(-1);
    expect(claim).toBeLessThan(plan);
  });

  it("texts the rungs reached so far, plus the owner, with the terminal text", () => {
    // Same body and recipients as a full ring-out, but only for the rungs
    // that actually rang; later rungs never rang, so they get no text.
    // Round 4 moved the send into sendMidLadderMissedTexts (shared with
    // the advance path); the helper holds the plan, the message, and the
    // owner lookup.
    const blk = aLegHangupBlock();
    expect(blk).toContain("sendMidLadderMissedTexts");
    const helper = block(callEnd, "async function sendMidLadderMissedTexts", 4000);
    expect(helper).toContain("planMidLadderMissedTexts");
    expect(helper).toContain("buildMissedTransferMessage");
    expect(helper).toContain("forward_to_e164");
  });

  it("does not speak to a caller who already hung up", () => {
    // The callback message is only for a caller still on the line (the
    // terminal branch in advanceHandoff). A hung-up caller gets the texts
    // and nothing spoken.
    const blk = aLegHangupBlock();
    expect(blk).not.toContain("telnyxSpeak");
    expect(blk).not.toContain("MISSED_CALLBACK_MESSAGE");
  });
});

describe("round 4: Clever cue dead air (fix 1)", () => {
  it("tags the Clever cue leg with kind cue and the A-leg id", () => {
    // The B-leg hangup can only end the A-leg when the A-leg id travels in
    // the wt: client_state. The caller-rule leg keeps its own kind and no
    // A-leg id: it stays up for voicemail and never gets the A-leg hangup.
    const start = inbound.indexOf("const runBlindTransfer");
    expect(start).toBeGreaterThan(-1);
    const blk = inbound.slice(start, start + 4500);
    expect(blk).toContain('{ kind: "caller_rule" as const }');
    expect(blk).toContain('{ kind: "cue" as const, aLegCallControlId: callControlId }');
  });

  it("hangs the A-leg up once when a cue leg ends with no human answer", () => {
    // The claim admits only the first writer, so a redelivered hangup
    // webhook cannot hang the A-leg up twice.
    const blk = block(callEnd, "async function handleWarmTransferLifecycle", 9000);
    expect(blk).toContain("cueALegHangupTarget(wt, decision.recordOutcome)");
    expect(blk).toContain("wt-a-leg:");
    expect(blk).toContain("telnyxHangupCall(deps.apiKey, aLegTarget)");
  });

  it("never hangs the A-leg up from any other wt: leg", () => {
    // The A-leg hangup is gated on the cue helper: bridge and caller_rule
    // legs never produce a target, and a human-answered cue leg returns
    // null. No other A-leg hangup call lives in the wt: hangup branch.
    const blk = block(callEnd, "async function handleWarmTransferLifecycle", 9000);
    const hangups = blk.match(/telnyxHangupCall\(deps\.apiKey, aLegTarget\)/g) ?? [];
    expect(hangups).toHaveLength(1);
    expect(blk).not.toContain("telnyxHangupCall(deps.apiKey, wt.aLegCallControlId)");
  });
});

describe("round 4: machine verdict survives a missing SMS claim (fix 2)", () => {
  it("stamps the machine marker before any SMS work in handleWtAmd", () => {
    // The failure notice's claim is written only when SMS can send, so in
    // the four no-claim cases the hangup would otherwise read the leg as a
    // human answer. The marker is its own dedup row, so the SMS path's
    // delete-on-send-failure can never remove it.
    const blk = block(callEnd, "async function handleWtAmd");
    const marker = blk.indexOf("wtMachineMarkerKey(bLegCallControlId)");
    expect(marker).toBeGreaterThan(-1);
    const notify = blk.indexOf("sendWarmTransferNotifications");
    expect(notify).toBeGreaterThan(-1);
    expect(marker).toBeLessThan(notify);
    expect(blk).toContain("voice_transfer_notifications");
  });

  it("leaves the leg alone when the marker stamp fails", () => {
    // Hanging up without the marker would manufacture the exact false
    // success this exists to prevent (the handoff path's amd_machine_steps
    // rule). A duplicate stamp (a redelivered AMD event) proceeds.
    const blk = block(callEnd, "async function handleWtAmd");
    expect(blk).toContain("amd_wt_machine_mark_failed");
    expect(blk).toContain('"23505"');
  });

  it("reads the marker before deciding the hangup outcome", () => {
    const blk = block(callEnd, "async function handleWarmTransferLifecycle", 9000);
    const marker = blk.indexOf("wtMachineMarkerKey(legId)");
    expect(marker).toBeGreaterThan(-1);
    const decide = blk.indexOf("decideWtHangup");
    expect(decide).toBeGreaterThan(-1);
    expect(marker).toBeLessThan(decide);
  });

  it("suppresses the delayed success text when the marker is stamped", () => {
    // A machine verdict inside the delay window stamps the marker even when
    // the failure SMS could not claim the dedup key; without this check the
    // delayed send would text success for a machine leg.
    const blk = block(callEnd, "function scheduleDelayedWtSuccess", 3000);
    expect(blk).toContain("wtMachineMarkerKey(legId)");
  });
});

describe("round 5: a redelivered cue hangup never hangs the A-leg up twice", () => {
  it("claims the A-leg hangup first and skips the hangup on a duplicate claim", () => {
    // The claim admits only the first writer, so a redelivered hangup
    // webhook cannot hang the A-leg up twice. The hangup call sits inside
    // the not-already-hung-up branch; any other claim error still hangs
    // up (the caller must not be stranded on a transient ledger failure).
    const blk = block(callEnd, "async function handleWarmTransferLifecycle", 9000);
    const claim = blk.indexOf("wt-a-leg:");
    expect(claim).toBeGreaterThan(-1);
    expect(blk).toContain("aLegAlreadyHungUp");
    expect(blk).toContain('code === "23505"');
    const hangup = blk.indexOf("telnyxHangupCall(deps.apiKey, aLegTarget)");
    expect(hangup).toBeGreaterThan(claim);
    const guard = blk.indexOf("if (!aLegAlreadyHungUp)");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(hangup);
  });
});

describe("round 4: mid-ladder hangup never skips the missed texts (fix 3)", () => {
  function transferBranch(): string {
    const blk = block(callEnd, "async function advanceHandoff", 12000);
    const start = blk.indexOf('if (plan.kind === "transfer")');
    expect(start).toBeGreaterThan(-1);
    const end = blk.indexOf('if (plan.kind === "ai_takeover"', start);
    expect(end).toBeGreaterThan(-1);
    return blk.slice(start, end);
  }

  it("texts the rungs reached so far when the advance transfer fails", () => {
    // The B-leg hangup can arrive first, advance, and fail the transfer on
    // the dead A-leg; the session ends there, so the terminal missed texts
    // must go out from the advance path, not only from the A-leg hangup.
    // Only the rungs that actually rang (0..failedStep) are texted; the
    // rung that could not be dialled never rang.
    const blk = transferBranch();
    expect(blk).toContain("sendMidLadderMissedTexts");
    expect(blk).toContain("currentStep: failedStep");
  });

  it("sends the advance-failure texts only on a missed_callback ladder", () => {
    const blk = transferBranch();
    expect(blk).toContain("ctx.missed_callback === true");
  });

  it("shares one helper between the advance path and the A-leg hangup", () => {
    // Both paths use the same dedupe keys, so whichever ends the session
    // first texts once and the other finds the keys taken.
    const blk = block(callEnd, "async function sendMidLadderMissedTexts", 4000);
    expect(blk).toContain("planMidLadderMissedTexts");
    expect(blk).toContain("buildMissedTransferMessage");
    expect(blk).toContain("forward_to_e164");
    const aLeg = callEnd.indexOf("No client_state: the inbound A-leg may be hanging up");
    expect(callEnd.slice(aLeg, aLeg + 6000)).toContain("sendMidLadderMissedTexts");
  });
});

describe("round 6: short handoff successes keep the SMS", () => {
  // Brief #16: the delayed handoff-chain success text bailed when the
  // session had already gone "done" (a real connect that ends before the
  // delay), so short real connects got no success text at all. The
  // delayed send now decides from facts, not from the session still being
  // bridged.
  function delayedHlBlock(): string {
    return block(callEnd, "function scheduleDelayedHlSuccess", 3000);
  }

  it("no longer bails when the session went done after bridging", () => {
    // The old gate required the session to still be bridged after the
    // delay; a real connect that ends first flips it "done" and lost its
    // success text. The status check is gone from the delayed send.
    expect(delayedHlBlock()).not.toContain('sess.status !== "bridged"');
  });

  it("decides from facts via the shared helper and re-reads current_step", () => {
    // Send unless this step is machine-marked or the session went back to
    // "ringing" for a later step. The re-read selects current_step so the
    // helper can tell whether the chain advanced past the bridged step.
    const blk = delayedHlBlock();
    expect(blk).toContain("shouldSendDelayedHlSuccess(sess, args.step)");
    expect(blk).toContain('"status, context, current_step"');
  });

  it("keeps the shared hl:success dedupe key so a redelivery texts once", () => {
    // The delayed send and the hangup branch claim the same key, so a
    // redelivered webhook finds it taken and sends nothing more.
    expect(delayedHlBlock()).toContain("hlSuccessDedupeKey(args.aLegCallId)");
    const hangup = block(callEnd, "The shared hl:success key makes", 3000);
    expect(hangup).toContain("hlSuccessDedupeKey(parsed.aLegCallId)");
  });
});
