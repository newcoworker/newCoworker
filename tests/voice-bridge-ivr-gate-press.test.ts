import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  decideIvrPress,
  partnerContinuedAfterPress,
  snapshotCallerTurnsAtPress,
  turnsAtPressAfterAccept,
  IVR_REPRESS_COOLDOWN_MS,
  IVR_REFALLBACK_MS,
  IVR_MAX_ACCEPT_PRESSES
} from "../vps/voice-bridge/src/ivr-gate-press";
import { createCallerSpeechLog } from "../vps/voice-bridge/src/caller-speech";
import { resolveClaimConfirmation } from "../vps/voice-bridge/src/intake";

describe("decideIvrPress", () => {
  const base = {
    ended: false,
    hasDtmf: true,
    inFlight: false,
    acceptPressed: false,
    acceptPressCount: 0,
    attemptCount: 0,
    lastPressAtMs: 0,
    nowMs: 10_000,
    source: "model" as const
  };

  it("caps on ATTEMPTS, so failing presses cannot retry unbounded", () => {
    // The old cap keyed on Telnyx-OK presses only: with a partner endpoint
    // 422ing every send_dtmf, acceptPressCount stayed 0 and the failing path
    // retried without bound. Five attempts, zero successes, still denied.
    expect(
      decideIvrPress({
        ...base,
        attemptCount: IVR_MAX_ACCEPT_PRESSES,
        acceptPressCount: 0,
        source: "model"
      })
    ).toEqual({ action: "deny", reason: "max_presses" });
    // A refallback past the attempt cap is denied too.
    expect(
      decideIvrPress({
        ...base,
        acceptPressed: true,
        attemptCount: IVR_MAX_ACCEPT_PRESSES,
        acceptPressCount: 1,
        source: "refallback"
      })
    ).toEqual({ action: "deny", reason: "max_presses" });
  });

  it("allows the first press from model or fallback", () => {
    expect(decideIvrPress({ ...base, source: "model" })).toEqual({
      action: "press",
      repress: false
    });
    expect(decideIvrPress({ ...base, source: "fallback" })).toEqual({
      action: "press",
      repress: false
    });
  });

  it("allows a model re-press after a prior OK once the cooldown has elapsed", () => {
    expect(
      decideIvrPress({
        ...base,
        acceptPressed: true,
        acceptPressCount: 1,
        lastPressAtMs: 10_000 - IVR_REPRESS_COOLDOWN_MS,
        nowMs: 10_000,
        source: "model"
      })
    ).toEqual({ action: "press", repress: true });
  });

  it("allows a refallback even inside the model cooldown window", () => {
    expect(
      decideIvrPress({
        ...base,
        acceptPressed: true,
        acceptPressCount: 1,
        lastPressAtMs: 10_000 - 100,
        nowMs: 10_000,
        source: "refallback"
      })
    ).toEqual({ action: "press", repress: true });
  });

  it("allows a spaced refallback after the first OK", () => {
    expect(
      decideIvrPress({
        ...base,
        acceptPressed: true,
        acceptPressCount: 1,
        lastPressAtMs: 0,
        nowMs: IVR_REFALLBACK_MS,
        source: "refallback"
      })
    ).toEqual({ action: "press", repress: true });
  });

  it("suppresses model re-presses inside the cooldown window", () => {
    expect(
      decideIvrPress({
        ...base,
        acceptPressed: true,
        acceptPressCount: 1,
        lastPressAtMs: 10_000 - (IVR_REPRESS_COOLDOWN_MS - 1),
        nowMs: 10_000,
        source: "model"
      })
    ).toEqual({ action: "deny", reason: "cooldown" });
  });

  it("never lets the first fallback fire again after a successful press", () => {
    expect(
      decideIvrPress({
        ...base,
        acceptPressed: true,
        acceptPressCount: 1,
        lastPressAtMs: 0,
        nowMs: 60_000,
        source: "fallback"
      })
    ).toEqual({ action: "deny", reason: "fallback_already_pressed" });
  });

  it("locks out every press once the per-call cap is reached", () => {
    // Five OK presses imply five attempts; the cap keys on attempts.
    expect(
      decideIvrPress({
        ...base,
        acceptPressed: true,
        acceptPressCount: IVR_MAX_ACCEPT_PRESSES,
        attemptCount: IVR_MAX_ACCEPT_PRESSES,
        lastPressAtMs: 0,
        nowMs: 60_000,
        source: "model"
      })
    ).toEqual({ action: "deny", reason: "max_presses" });
    expect(
      decideIvrPress({
        ...base,
        acceptPressCount: IVR_MAX_ACCEPT_PRESSES,
        attemptCount: IVR_MAX_ACCEPT_PRESSES,
        source: "fallback"
      })
    ).toEqual({ action: "deny", reason: "max_presses" });
  });

  it("denies while a press is in flight, ended, or DTMF is missing", () => {
    expect(decideIvrPress({ ...base, inFlight: true })).toEqual({
      action: "deny",
      reason: "in_flight"
    });
    expect(decideIvrPress({ ...base, ended: true })).toEqual({
      action: "deny",
      reason: "ended"
    });
    expect(decideIvrPress({ ...base, hasDtmf: false })).toEqual({
      action: "deny",
      reason: "no_dtmf"
    });
  });
});

/**
 * Whether the partner kept talking after the accept press is the only
 * observable sign it accepted the claim, and the old comparison got it
 * wrong in both directions.
 *
 * completedTurns() excludes the in-flight turn, and the model usually
 * presses while the partner's claim prompt is still being transcribed.
 * When that prompt turn then completes, the length passes the snapshot
 * though the partner said nothing more, so the owner summary said
 * "Claim confirmed: yes" when the outcome was unknown.
 *
 * The kept array is also capped at 20 turns, so with 20 or more stored at
 * press time the length could never exceed the snapshot, and a partner who
 * did continue read as "unclear" forever.
 *
 * The fix snapshots a monotonic completed-turn count plus one for a
 * non-empty pending turn, and partnerContinued is true only when a turn
 * that began after the press completes.
 */
describe("partnerContinuedAfterPress", () => {
  const callerFrame = (text: string, turnComplete = false) => ({
    serverContent: { inputTranscription: { text }, turnComplete }
  });
  const gateOutcome = (log: ReturnType<typeof createCallerSpeechLog>, snapshot: number) => ({
    armed: true,
    pressed: true,
    partnerContinued: partnerContinuedAfterPress({
      acceptPressCount: 1,
      completedCount: log.completedCount(),
      turnsAtLastPress: snapshot
    })
  });
  const snapshot = (log: ReturnType<typeof createCallerSpeechLog>) =>
    snapshotCallerTurnsAtPress({
      completedCount: log.completedCount(),
      pendingTurn: log.pendingTurn()
    });

  it("press mid-announcement, then the announcement turn completes, gives unclear", () => {
    // The model presses while "press 1 to accept" is still being
    // transcribed. That turn closing is pre-press speech, not the partner
    // continuing: the count meets the snapshot but does not pass it.
    const log = createCallerSpeechLog();
    log.ingest(callerFrame("Thank you for calling HomeLight. Press 1 to accept"));
    const atPress = snapshot(log);
    expect(atPress).toBe(1);
    log.ingest(callerFrame("", true));
    expect(log.completedCount()).toBe(1);
    expect(gateOutcome(log, atPress).partnerContinued).toBe(false);
    expect(resolveClaimConfirmation(gateOutcome(log, atPress))).toBe("unclear");
  });

  it("a further partner turn after the announcement gives continued", () => {
    const log = createCallerSpeechLog();
    log.ingest(callerFrame("Thank you for calling HomeLight. Press 1 to accept"));
    const atPress = snapshot(log);
    log.ingest(callerFrame("", true));
    log.ingest(callerFrame("Hi, this is the partner, go ahead", true));
    expect(log.completedCount()).toBe(2);
    expect(gateOutcome(log, atPress).partnerContinued).toBe(true);
    expect(resolveClaimConfirmation(gateOutcome(log, atPress))).toBe("yes");
  });

  it("20 or more stored turns at press time still reaches continued", () => {
    // The kept array caps at 20, so a length-based comparison could never
    // fire here. The monotonic count keeps growing past the cap.
    const log = createCallerSpeechLog();
    for (let i = 0; i < 21; i++) {
      log.ingest(callerFrame(`earlier turn ${i}`, true));
    }
    expect(log.completedTurns()).toHaveLength(20);
    const atPress = snapshot(log);
    expect(atPress).toBe(21);
    log.ingest(callerFrame("Yes, I accept the referral", true));
    expect(log.completedCount()).toBe(22);
    expect(gateOutcome(log, atPress).partnerContinued).toBe(true);
    expect(resolveClaimConfirmation(gateOutcome(log, atPress))).toBe("yes");
  });

  it("press after the announcement completed, and a later turn, gives continued", () => {
    const log = createCallerSpeechLog();
    log.ingest(callerFrame("Thank you for calling HomeLight. Press 1 to accept", true));
    expect(log.pendingTurn()).toBe("");
    const atPress = snapshot(log);
    expect(atPress).toBe(1);
    log.ingest(callerFrame("Connecting you now", true));
    expect(gateOutcome(log, atPress).partnerContinued).toBe(true);
    expect(resolveClaimConfirmation(gateOutcome(log, atPress))).toBe("yes");
  });

  it("needs a press at all, and a snapshot of zero with no speech is not continued", () => {
    expect(
      partnerContinuedAfterPress({ acceptPressCount: 0, completedCount: 1, turnsAtLastPress: 0 })
    ).toBe(false);
    expect(
      partnerContinuedAfterPress({ acceptPressCount: 1, completedCount: 0, turnsAtLastPress: 0 })
    ).toBe(false);
  });
});

/**
 * pressAcceptDigit used to overwrite callerTurnsAtLastPress on EVERY
 * successful press, including the blind 9 s refallback re-press. The
 * confirmation speech between the first press and the re-press was then
 * folded into the pre-press count, so at hangup the completed count only
 * met the snapshot and the summary said "Claim confirmed: unclear" instead
 * of yes. The snapshot is taken on the first accepted press only; later
 * presses keep it.
 */
describe("turnsAtPressAfterAccept", () => {
  const callerFrame = (text: string, turnComplete = false) => ({
    serverContent: { inputTranscription: { text }, turnComplete }
  });

  it("first press, partner speaks, re-press, hangup gives partnerContinued true", () => {
    const log = createCallerSpeechLog();
    log.ingest(callerFrame("Thank you for calling HomeLight. Press 1 to accept"));
    // First press, while the announcement is still being transcribed: the
    // pending prompt counts as pre-press speech.
    let atPress = turnsAtPressAfterAccept({
      priorAcceptPressCount: 0,
      completedCount: log.completedCount(),
      pendingTurn: log.pendingTurn(),
      previousTurnsAtLastPress: 0
    });
    expect(atPress).toBe(1);
    // The announcement turn closes, then the partner confirms out loud.
    log.ingest(callerFrame("", true));
    log.ingest(callerFrame("Thanks, connecting you to the seller now", true));
    expect(log.completedCount()).toBe(2);
    // The blind refallback re-press must NOT move the snapshot.
    atPress = turnsAtPressAfterAccept({
      priorAcceptPressCount: 1,
      completedCount: log.completedCount(),
      pendingTurn: log.pendingTurn(),
      previousTurnsAtLastPress: atPress
    });
    expect(atPress).toBe(1);
    // Hangup: the partner kept talking after the first press.
    const outcome = {
      armed: true,
      pressed: true,
      partnerContinued: partnerContinuedAfterPress({
        acceptPressCount: 2,
        completedCount: log.completedCount(),
        turnsAtLastPress: atPress
      })
    };
    expect(outcome.partnerContinued).toBe(true);
    expect(resolveClaimConfirmation(outcome)).toBe("yes");
  });

  it("a later press keeps the first snapshot even with newer speech pending", () => {
    // A re-press after more turns completed, with a turn still in flight,
    // must not re-snapshot: the first snapshot stands.
    expect(
      turnsAtPressAfterAccept({
        priorAcceptPressCount: 2,
        completedCount: 5,
        pendingTurn: "unfinished",
        previousTurnsAtLastPress: 3
      })
    ).toBe(3);
  });

  it("the bridge routes the press snapshot through turnsAtPressAfterAccept", () => {
    const bridgeSrc = readFileSync(
      join(__dirname, "..", "vps", "voice-bridge", "src", "gemini-telnyx-bridge.ts"),
      "utf8"
    );
    expect(bridgeSrc).toContain("turnsAtPressAfterAccept");
    expect(bridgeSrc).not.toContain("callerTurnsAtLastPress = snapshotCallerTurnsAtPress");
  });
});
