import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CALL_REASON,
  callOutcomeLabel
} from "../supabase/functions/_shared/ai_flows/call_outcome_meta";
import {
  SILENCE_HANGUP_AFTER_SPEECH_MS,
  SILENCE_HANGUP_MS,
  createSilenceHangupTracker
} from "../vps/voice-bridge/src/silence-hangup";

/**
 * Silent 10-minute calls. Amy 621a5b0d: Kyla Bancroft Nov 22 and Nov 25
 * (589 to 590 s) and again Julia McLellan Nov 29 8:01 AM (590 s). Each had
 * 1 AI turn and 0 lead turns. No silence hangup exists in vps/voice-bridge.
 * #2351 only scores these as no-answer.
 *
 * Fix: when no caller speech is detected for 30 seconds (configurable
 * constant), end the call cleanly. A gatekeeper hold can wait longer, capped
 * at 120 s. Record the outcome as no-answer, silent.
 *
 * Synthetic data only (Pat Example style), no prod data.
 */

const ROOT = join(__dirname, "..");
const BRIDGE_SRC = readFileSync(
  join(ROOT, "vps/voice-bridge/src/gemini-telnyx-bridge.ts"),
  "utf8"
);
const CALL_END_SRC = readFileSync(
  join(ROOT, "supabase/functions/telnyx-voice-call-end/index.ts"),
  "utf8"
);

describe("silence hangup constants", () => {
  it("hangs up after about 30 seconds of no caller speech", () => {
    expect(SILENCE_HANGUP_MS).toBe(30_000);
  });

  it("caps a gatekeeper hold at 120 seconds", () => {
    expect(SILENCE_HANGUP_AFTER_SPEECH_MS).toBe(120_000);
  });
});

describe("createSilenceHangupTracker", () => {
  it("a call with one AI turn and no caller audio ends at about 30 s", () => {
    // Pat Example, synthetic: the greeting went out at t=0 and nobody spoke.
    const tracker = createSilenceHangupTracker({ startedAtMs: 0 });
    expect(tracker.hasCallerSpoken()).toBe(false);
    expect(tracker.isDue(29_000)).toBe(false);
    expect(tracker.isDue(30_000)).toBe(true);
    expect(tracker.msUntilHangup(10_000)).toBe(20_000);
  });

  it("a call with caller speech within 30 s continues past 30 s", () => {
    const tracker = createSilenceHangupTracker({ startedAtMs: 0 });
    tracker.noteCallerSpeech(15_000);
    expect(tracker.hasCallerSpoken()).toBe(true);
    expect(tracker.isDue(30_000)).toBe(false);
    expect(tracker.isDue(60_000)).toBe(false);
    expect(tracker.msUntilHangup(60_000)).toBe(75_000);
  });

  it("a gatekeeper hold is not cut at 30 s", () => {
    // Pat Example, synthetic: a gatekeeper offers to fetch the lead at t=10 s,
    // then hold music / silence while they fetch. The 30 s no-speech limit
    // must not cut it; the 120 s hold cap applies instead.
    const tracker = createSilenceHangupTracker({ startedAtMs: 0 });
    tracker.noteCallerSpeech(10_000);
    expect(tracker.isDue(40_000)).toBe(false);
    expect(tracker.isDue(129_000)).toBe(false);
    expect(tracker.isDue(130_000)).toBe(true);
  });

  it("each caller turn restarts the post-speech cap", () => {
    const tracker = createSilenceHangupTracker({ startedAtMs: 0 });
    tracker.noteCallerSpeech(10_000);
    tracker.noteCallerSpeech(100_000);
    expect(tracker.isDue(130_000)).toBe(false);
    expect(tracker.isDue(220_000)).toBe(true);
  });

  it("honors custom thresholds", () => {
    const tracker = createSilenceHangupTracker({
      startedAtMs: 1_000,
      silenceMs: 5_000,
      afterSpeechMs: 9_000
    });
    expect(tracker.isDue(5_999)).toBe(false);
    expect(tracker.isDue(6_000)).toBe(true);
    tracker.noteCallerSpeech(6_000);
    expect(tracker.isDue(14_999)).toBe(false);
    expect(tracker.isDue(15_000)).toBe(true);
  });
});

describe("silence outcome reason", () => {
  it("adds a silent reason to the outcome vocabulary", () => {
    expect(CALL_REASON.SILENT).toBe("silent");
  });

  it("phrases a silent no-answer distinctly from a plain ring-out", () => {
    expect(callOutcomeLabel("no_answer", CALL_REASON.SILENT)).toBe(
      "no answer: nobody spoke"
    );
    expect(callOutcomeLabel("no_answer", CALL_REASON.SILENT)).not.toBe(
      callOutcomeLabel("no_answer")
    );
  });
});

describe("bridge wires the silence hangup", () => {
  it("tracks caller speech and arms a silence timer on outbound calls", () => {
    expect(BRIDGE_SRC).toContain("createSilenceHangupTracker");
    expect(BRIDGE_SRC).toContain("SILENCE_HANGUP_MS");
    expect(BRIDGE_SRC).toContain("noteCallerSpeech");
  });

  it("ends the call cleanly with a silence reason when the timer fires", () => {
    expect(BRIDGE_SRC).toContain('reason: "silence"');
    expect(BRIDGE_SRC).toContain("onSilenceHangup");
  });

  it("only arms the timer on outbound calls", () => {
    // Inbound callers get the full session cap; the 30 s silence hangup is
    // an outbound-ai-call rule (the bug is outbound legs that never engage).
    // The arming itself is gated on direction, not just any outbound check.
    expect(BRIDGE_SRC).toContain('if (opts.direction === "outbound" && !silenceTracker) {');
  });
});

describe("call-end records a silence hangup as no-answer, silent", () => {
  it("passes the silent reason when the bridge stamped the hangup", () => {
    expect(CALL_END_SRC).toContain("silence_hangup");
    expect(CALL_END_SRC).toContain("CALL_REASON.SILENT");
  });
});

describe("silence hangup pauses during machine windows", () => {
  it("a voicemail leave is not cut at 30 s", () => {
    // Pat Example, synthetic: the model called voicemail_reached and the
    // platform is leaving the script. The 30 s clock must not fire while
    // the leg is in voicemail mode, however long the beep + playout take.
    const tracker = createSilenceHangupTracker({ startedAtMs: 0 });
    tracker.pause();
    expect(tracker.isPaused()).toBe(true);
    expect(tracker.isDue(30_000)).toBe(false);
    expect(tracker.isDue(90_000)).toBe(false);
    expect(tracker.msUntilHangup(30_000)).toBe(Number.POSITIVE_INFINITY);
  });

  it("a beep-only mailbox does not count as caller speech", () => {
    // Pat Example, synthetic: a mailbox with no greeting, just a beep.
    // Machine audio transcribed during the pause must not reset the clock
    // and must not mark the caller as having spoken.
    const tracker = createSilenceHangupTracker({ startedAtMs: 0 });
    tracker.pause();
    tracker.noteCallerSpeech(10_000);
    tracker.resume(20_000);
    expect(tracker.isPaused()).toBe(false);
    expect(tracker.hasCallerSpoken()).toBe(false);
    expect(tracker.isDue(49_999)).toBe(false);
    expect(tracker.isDue(50_000)).toBe(true);
  });

  it("an IVR menu is not cut at 30 s", () => {
    // Pat Example, synthetic: the leg hit an IVR menu ("press 1 to
    // accept") and the model is pressing digits. The menu audio and the
    // wait for the digit press must not burn the 30 s, and once the gate
    // clears the caller still gets a fresh 30 s.
    const tracker = createSilenceHangupTracker({ startedAtMs: 0 });
    tracker.pause();
    tracker.resume(25_000);
    expect(tracker.isDue(30_000)).toBe(false);
    expect(tracker.isDue(54_999)).toBe(false);
    expect(tracker.isDue(55_000)).toBe(true);
  });

  it("a gatekeeper hold resumes with the post-speech cap", () => {
    // Pat Example, synthetic: the caller spoke at t=10 s, then the leg
    // entered a machine window. On resume the 120 s hold cap restarts from
    // the resume, not from the pre-pause speech.
    const tracker = createSilenceHangupTracker({ startedAtMs: 0 });
    tracker.noteCallerSpeech(10_000);
    tracker.pause();
    tracker.resume(100_000);
    expect(tracker.hasCallerSpoken()).toBe(true);
    expect(tracker.isDue(219_999)).toBe(false);
    expect(tracker.isDue(220_000)).toBe(true);
  });

  it("isPaused reports the pause state", () => {
    const tracker = createSilenceHangupTracker({ startedAtMs: 0 });
    expect(tracker.isPaused()).toBe(false);
    tracker.pause();
    expect(tracker.isPaused()).toBe(true);
    tracker.resume(10_000);
    expect(tracker.isPaused()).toBe(false);
  });
});

describe("silence tracker reports the last caller speech time", () => {
  it("is null before the caller ever speaks", () => {
    const tracker = createSilenceHangupTracker({ startedAtMs: 0 });
    expect(tracker.lastCallerSpeechAtMs()).toBeNull();
  });

  it("records the speech time and only actual speech moves it", () => {
    // Pat Example, synthetic: the caller spoke at t=10 s, then the leg
    // entered a machine window and resumed at t=100 s. The resume restarts
    // the clock, but it is not caller speech: the reported last-speech time
    // stays at the real speech, so a hangup recheck can tell speech that
    // arrived after the timer fired from speech that predates it.
    const tracker = createSilenceHangupTracker({ startedAtMs: 0 });
    tracker.noteCallerSpeech(10_000);
    expect(tracker.lastCallerSpeechAtMs()).toBe(10_000);
    tracker.pause();
    tracker.resume(100_000);
    expect(tracker.lastCallerSpeechAtMs()).toBe(10_000);
    tracker.noteCallerSpeech(150_000);
    expect(tracker.lastCallerSpeechAtMs()).toBe(150_000);
  });

  it("machine audio during a pause is not caller speech", () => {
    const tracker = createSilenceHangupTracker({ startedAtMs: 0 });
    tracker.pause();
    tracker.noteCallerSpeech(10_000);
    expect(tracker.lastCallerSpeechAtMs()).toBeNull();
    expect(tracker.hasCallerSpoken()).toBe(false);
  });
});

describe("non-deterministic voicemail pauses the silence clock", () => {
  it("a script handover pauses the clock", () => {
    // NCPO fix brief, PR #2388 (1): a tenant without deterministicVoicemail
    // gets a script back from voicemail_reached at 20 s and the model reads
    // it aloud with no caller speech; the 30 s clock must not fire at 30 s
    // while the script plays. The pause lands at acceptance, before the
    // record RPC, and the script handover keeps it; it is never lifted
    // mid-read.
    const setAt = BRIDGE_SRC.indexOf("voicemailScriptGiven = true;");
    expect(setAt).toBeGreaterThan(-1);
    const afterSet = BRIDGE_SRC.slice(setAt, setAt + 600);
    expect(afterSet).toContain("syncSilencePause()");
  });

  it("a lost claim pauses the clock too", () => {
    // NCPO fix brief, PR #2388 (1): when the OTHER path holds the speak
    // claim and is already leaving the message, the leg is in voicemail
    // mode until that side ends the call, so the clock pauses the same way.
    expect(BRIDGE_SRC).toContain("voicemailAlreadyBeingLeft = true;");
    const setAt = BRIDGE_SRC.indexOf("voicemailAlreadyBeingLeft = true;");
    const afterSet = BRIDGE_SRC.slice(setAt, setAt + 300);
    expect(afterSet).toContain("syncSilencePause()");
  });

  it("the machine window covers the script and lost-claim cases", () => {
    const windowAt = BRIDGE_SRC.indexOf("const machineWindow =");
    expect(windowAt).toBeGreaterThan(-1);
    const windowSlice = BRIDGE_SRC.slice(windowAt, windowAt + 300);
    expect(windowSlice).toContain("voicemailScriptGiven");
    expect(windowSlice).toContain("voicemailAlreadyBeingLeft");
  });
});

describe("deterministic voicemail pauses before the record RPC", () => {
  it("pauses synchronously when voicemail_reached is accepted", () => {
    // NCPO fix brief, PR #2388 (2): on the deterministic path the pause
    // only ran after voicemail.execute() resolved, so an armed timer could
    // fire during that call. The pause must land the moment the verdict is
    // accepted, before the async record. Hand case: timer due in 200 ms,
    // execute takes 1 s, hangup must not fire.
    const branchAt = BRIDGE_SRC.indexOf("if (opts.deterministicVoicemail) {");
    expect(branchAt).toBeGreaterThan(-1);
    const asyncAt = BRIDGE_SRC.indexOf("void (async () => {", branchAt);
    expect(asyncAt).toBeGreaterThan(branchAt);
    const beforeAsync = BRIDGE_SRC.slice(branchAt, asyncAt);
    expect(beforeAsync).toContain("voicemailReachedAccepted = true;");
    expect(beforeAsync).toContain("syncSilencePause();");
  });

  it("resumes with a fresh clock when the record fails", () => {
    // NCPO fix brief, PR #2388 (2): a failed record means no voicemail is
    // being left, so the pause must lift and the clock restart fresh, or
    // the leg would sit paused with nothing to leave.
    const detailAt = BRIDGE_SRC.indexOf(
      'detail: "voicemail record failed: say nothing and call end_call now"'
    );
    expect(detailAt).toBeGreaterThan(-1);
    const failureBranch = BRIDGE_SRC.slice(Math.max(0, detailAt - 500), detailAt);
    expect(failureBranch).toContain("voicemailReachedAccepted = false;");
    expect(failureBranch).toContain("syncSilencePause();");
  });
});

describe("non-deterministic voicemail pauses before the record RPC", () => {
  it("pauses synchronously when voicemail_reached is accepted", () => {
    // NCPO fix brief follow-up, PR #2388: on the non-deterministic path the
    // pause only ran after voicemail.execute() resolved, so an armed timer
    // could fire during the record RPC and cut the leg before the script is
    // read. The pause must land the moment the verdict is accepted, before
    // the async record. Hand case: timer due in 200 ms, execute takes 1 s,
    // hangup must not fire.
    const handlerAt = BRIDGE_SRC.indexOf(
      "Answered on its own task so the model's turn completes promptly"
    );
    expect(handlerAt).toBeGreaterThan(-1);
    const asyncAt = BRIDGE_SRC.indexOf("void (async () => {", handlerAt);
    expect(asyncAt).toBeGreaterThan(handlerAt);
    const beforeAsync = BRIDGE_SRC.slice(handlerAt, asyncAt);
    expect(beforeAsync).toContain("voicemailReachedAccepted = true;");
    expect(beforeAsync).toContain("syncSilencePause();");
  });

  it("no-script and failure cases lift the pause with a fresh clock", () => {
    // NCPO fix brief follow-up, PR #2388: when execute() returns no script
    // and no other side is leaving one (or the record fails), no voicemail
    // is being left, so the pause the acceptance set must lift and the
    // clock restart fresh, or the leg would sit paused with nothing to
    // leave and the model's end_call would race a stale timer.
    const setAt = BRIDGE_SRC.indexOf("voicemailAlreadyBeingLeft = true;");
    expect(setAt).toBeGreaterThan(-1);
    const responseAt = BRIDGE_SRC.indexOf(
      "sendToolResponse(call.id, name, {",
      setAt
    );
    expect(responseAt).toBeGreaterThan(setAt);
    const afterSet = BRIDGE_SRC.slice(setAt, responseAt);
    expect(afterSet).toContain("} else {");
    expect(afterSet).toContain("voicemailReachedAccepted = false;");
    expect(afterSet).toContain("syncSilencePause();");
  });
});

describe("silence hangup rechecks after the onSilenceHangup await", () => {
  it("aborts when speech or a pause lands during the await", () => {
    // NCPO fix brief, PR #2388 (3): after the timer fires, the callback
    // awaits onSilenceHangup (a Supabase RPC) then hangs up without
    // rechecking. Hand cases: speech arrives during the await, and a
    // voicemail pause lands during it; neither may hang up.
    const awaitAt = BRIDGE_SRC.indexOf("await opts.onSilenceHangup?.({ atMs })");
    expect(awaitAt).toBeGreaterThan(-1);
    const executeAt = BRIDGE_SRC.indexOf("opts.hangup.execute", awaitAt);
    expect(executeAt).toBeGreaterThan(awaitAt);
    const between = BRIDGE_SRC.slice(awaitAt, executeAt);
    expect(between).toContain("silenceHangupAborted(atMs)");
  });

  it("rechecks immediately before hangup.execute", () => {
    const executeAt = BRIDGE_SRC.indexOf('await opts.hangup.execute({ reason: "silence" })');
    expect(executeAt).toBeGreaterThan(-1);
    const beforeExecute = BRIDGE_SRC.slice(Math.max(0, executeAt - 500), executeAt);
    expect(beforeExecute).toContain("silenceHangupAborted(atMs)");
  });

  it("the recheck covers teardown, paused, speech since the fire, and a live clock", () => {
    // NCPO fix brief, PR #2388 (silence timer vs Live drop): the recheck
    // used to treat `ended` as abort, which made a Live drop mid-wait
    // swallow the hangup. It keys off teardown now, so a dropped Live
    // session still hangs up while a teardown during the await still aborts.
    const helperAt = BRIDGE_SRC.indexOf("function silenceHangupAborted(");
    expect(helperAt).toBeGreaterThan(-1);
    const returnLine = "return silenceTracker.msUntilHangup(Date.now()) > 0;";
    const endAt = BRIDGE_SRC.indexOf(returnLine, helperAt);
    expect(endAt).toBeGreaterThan(helperAt);
    const helper = BRIDGE_SRC.slice(helperAt, endAt + returnLine.length);
    expect(helper).toContain("tornDown");
    expect(helper).not.toContain("ended");
    expect(helper).toContain("isPaused()");
    expect(helper).toContain("lastCallerSpeechAtMs()");
    expect(helper).toContain("msUntilHangup(Date.now())");
  });
});

describe("silence hangup survives a Live session drop", () => {
  it("a Live close mid-wait still reaches the hangup after 30 s of silence", () => {
    // NCPO fix brief, PR #2388: the silence timer is standalone on purpose
    // so it can still hang up the Telnyx leg if the Gemini Live session
    // drops. Live onclose sets ended = true and clears only the shared
    // timers, so the silence timer stays armed, but its callback started
    // with if (ended) return;. That made it a no-op in exactly the
    // Live-drop case it is documented to cover, leaving the caller on a
    // silent line. Hand case: arm the timer, fire Live onclose, advance
    // 30 s, hangup.execute runs once with reason silence.
    const timerAt = BRIDGE_SRC.indexOf("silenceTimer = setTimeout(() => {");
    expect(timerAt).toBeGreaterThan(-1);
    const guardAt = BRIDGE_SRC.indexOf("const atMs = Date.now();", timerAt);
    expect(guardAt).toBeGreaterThan(timerAt);
    const entry = BRIDGE_SRC.slice(timerAt, guardAt);
    expect(entry).not.toContain("if (ended) return;");
    expect(entry).toContain("tornDown");
    // After the guard the callback still reaches all three steps in order.
    const onSilenceAt = BRIDGE_SRC.indexOf(
      "await opts.onSilenceHangup?.({ atMs })",
      guardAt
    );
    expect(onSilenceAt).toBeGreaterThan(guardAt);
    const executeAt = BRIDGE_SRC.indexOf(
      'opts.hangup.execute({ reason: "silence" })',
      onSilenceAt
    );
    expect(executeAt).toBeGreaterThan(onSilenceAt);
    const between = BRIDGE_SRC.slice(onSilenceAt, executeAt);
    expect(between).toContain("silenceHangupAborted(atMs)");
    // And onclose leaves the standalone timer armed: it sets ended and
    // clears only the shared timers, never the silence timer.
    const closeAt = BRIDGE_SRC.indexOf("onclose: (e?: CloseEvent) => {");
    expect(closeAt).toBeGreaterThan(-1);
    const finalizeAt = BRIDGE_SRC.indexOf(
      "void transcriptRecorder.finalize();",
      closeAt
    );
    expect(finalizeAt).toBeGreaterThan(closeAt);
    const closeSlice = BRIDGE_SRC.slice(closeAt, finalizeAt);
    expect(closeSlice).toContain("ended = true;");
    expect(closeSlice).toContain("clearTimers();");
    expect(closeSlice).not.toContain("silenceTimer");
  });

  it("the recheck does not treat a dropped Live session as abort", () => {
    // The recheck helper returned true when ended, so even a callback that
    // survived the entry guard would abort after the onSilenceHangup await
    // whenever Live had dropped. It must key off teardown instead.
    const helperAt = BRIDGE_SRC.indexOf("function silenceHangupAborted(");
    expect(helperAt).toBeGreaterThan(-1);
    const endAt = BRIDGE_SRC.indexOf(
      "return silenceTracker.msUntilHangup(Date.now()) > 0;",
      helperAt
    );
    expect(endAt).toBeGreaterThan(helperAt);
    const helper = BRIDGE_SRC.slice(helperAt, endAt);
    expect(helper).not.toContain("ended");
    expect(helper).toContain("tornDown");
    expect(helper).toContain("isPaused()");
    expect(helper).toContain("lastCallerSpeechAtMs()");
  });

  it("a normal teardown still cancels the timer", () => {
    // The teardown-only guard must not leave a timer pending once the leg
    // is torn down: teardown sets the tornDown flag and clears the
    // standalone timer, so a late fire after teardown is a no-op.
    const teardownAt = BRIDGE_SRC.indexOf("const teardown = async () => {");
    expect(teardownAt).toBeGreaterThan(-1);
    const tornDownAt = BRIDGE_SRC.indexOf("tornDown = true;", teardownAt);
    expect(tornDownAt).toBeGreaterThan(teardownAt);
    const clearAt = BRIDGE_SRC.indexOf(
      "clearTimeout(silenceTimer);",
      teardownAt
    );
    expect(clearAt).toBeGreaterThan(teardownAt);
    expect(BRIDGE_SRC.slice(teardownAt, clearAt)).toContain("tornDown = true;");
    expect(BRIDGE_SRC.slice(teardownAt, clearAt + 60)).toContain(
      "silenceTimer = null;"
    );
  });

  it("the arm comment names the teardown guard, not the ended guard", () => {
    // The armSilenceTimer comment used to say the ended guard makes a late
    // fire a no-op, which is the bug: a Live drop is not a teardown.
    const commentAt = BRIDGE_SRC.indexOf(
      "SILENCE HANGUP. Arms (or re-arms) the standalone silence timer"
    );
    expect(commentAt).toBeGreaterThan(-1);
    const fnAt = BRIDGE_SRC.indexOf("function armSilenceTimer(): void {", commentAt);
    expect(fnAt).toBeGreaterThan(commentAt);
    const comment = BRIDGE_SRC.slice(commentAt, fnAt);
    expect(comment).not.toContain("the `ended` guard makes a late fire a no-op");
    expect(comment).toContain("tornDown");
  });
});

describe("bridge pauses the silence timer in machine windows", () => {
  it("reconciles the tracker with voicemail mode and IVR gates", () => {
    expect(BRIDGE_SRC).toContain("syncSilencePause");
    expect(BRIDGE_SRC).toContain("voicemailReachedAccepted ||");
    expect(BRIDGE_SRC).toContain("voicemailScriptGiven ||");
    expect(BRIDGE_SRC).toContain("voicemailAlreadyBeingLeft ||");
    expect(BRIDGE_SRC).toContain("(ivrGate != null && !acceptPressed)");
  });

  it("never treats machine or IVR audio as caller speech", () => {
    expect(BRIDGE_SRC).toContain("isPaused()");
  });

  it("clears the standalone silence timer in teardown", () => {
    expect(BRIDGE_SRC).toContain("silenceTimer = null");
  });
});
