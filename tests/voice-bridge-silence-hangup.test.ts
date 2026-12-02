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

describe("bridge pauses the silence timer in machine windows", () => {
  it("reconciles the tracker with voicemail mode and IVR gates", () => {
    expect(BRIDGE_SRC).toContain("syncSilencePause");
    expect(BRIDGE_SRC).toContain("voicemailReachedAccepted || (ivrGate");
  });

  it("never treats machine or IVR audio as caller speech", () => {
    expect(BRIDGE_SRC).toContain("isPaused()");
  });

  it("clears the standalone silence timer in teardown", () => {
    expect(BRIDGE_SRC).toContain("silenceTimer = null");
  });
});
