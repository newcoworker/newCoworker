import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CALLER_SILENCE_FLUSH_MS,
  createCallerSilenceFlush,
  createSuppressedTurnLatch
} from "../vps/voice-bridge/src/caller-silence-flush";

/**
 * Bugbot on PR #2543: the partial-phrase flush ran on Gemini's model
 * turnComplete, which can land while the caller is still mid-phrase.
 * The flush boundary is caller silence instead: it fires only after
 * the caller transcription has been quiet for the full window, and
 * every new caller fragment restarts the window.
 */
describe("caller silence flush", () => {
  function harness() {
    let now = 0;
    let seq = 0;
    const pending = new Map<number, { at: number; fn: () => void }>();
    const flushes: number[] = [];
    const flush = createCallerSilenceFlush({
      onFlush: () => flushes.push(now),
      schedule: (fn, ms) => {
        const id = ++seq;
        pending.set(id, { at: now + ms, fn });
        return id;
      },
      cancel: (id) => {
        pending.delete(id as number);
      }
    });
    const advance = (ms: number) => {
      now += ms;
      for (const [id, job] of [...pending]) {
        if (job.at <= now) {
          pending.delete(id);
          job.fn();
        }
      }
    };
    return { flush, flushes, advance };
  }

  it("fires only after the full caller-silence window", () => {
    const { flush, flushes, advance } = harness();
    flush.noteCallerText();
    advance(CALLER_SILENCE_FLUSH_MS - 1);
    expect(flushes).toEqual([]);
    advance(1);
    expect(flushes).toHaveLength(1);
    // One flush per silence; nothing repeats without new caller text.
    advance(CALLER_SILENCE_FLUSH_MS * 3);
    expect(flushes).toHaveLength(1);
  });

  it("a new caller fragment restarts the window (mid-phrase never flushes)", () => {
    const { flush, flushes, advance } = harness();
    flush.noteCallerText();
    advance(CALLER_SILENCE_FLUSH_MS - 100);
    // The caller is still speaking: the partial phrase must not flush.
    flush.noteCallerText();
    advance(CALLER_SILENCE_FLUSH_MS - 100);
    expect(flushes).toEqual([]);
    advance(100);
    expect(flushes).toHaveLength(1);
  });

  it("cancel drops a pending flush (teardown)", () => {
    const { flush, flushes, advance } = harness();
    flush.noteCallerText();
    flush.cancel();
    advance(CALLER_SILENCE_FLUSH_MS * 2);
    expect(flushes).toEqual([]);
  });

  it("bridge flushes on caller silence, never on model turnComplete", () => {
    const bridge = readFileSync(
      join(process.cwd(), "vps/voice-bridge/src/gemini-telnyx-bridge.ts"),
      "utf8"
    );
    expect(bridge).toContain("createCallerSilenceFlush");
    expect(bridge).toContain("callerSilenceFlush.noteCallerText()");
    // The model-turnComplete audio block must not release partial
    // caller phrases: turnComplete is the MODEL's turn ending.
    const marker = "Clear only after this message's audio";
    const start = bridge.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    const block = bridge.slice(start, start + 1200);
    expect(block).not.toContain("noteCallerTurnComplete");
  });
});

/**
 * Bugbot on PR #2543: the caller-silence flush exits SCREENER_HOLD
 * and cues a fresh reply, but if Gemini is still streaming a model
 * turn whose earlier chunks were suppressed by the hold, the rest of
 * that in-flight turn is no longer suppressed and leaks over the new
 * answer. The latch keeps an already-suppressed in-flight turn muted
 * until its turnComplete.
 */
describe("suppressed turn latch", () => {
  it("hold exit mid-turn keeps the suppressed in-flight turn muted", () => {
    const latch = createSuppressedTurnLatch();
    latch.noteScreenerSuppressedAudio();
    expect(latch.holdExitedBeforeTurnComplete()).toBe(true);
  });

  it("hold exit with no suppressed audio this turn does not mute", () => {
    const latch = createSuppressedTurnLatch();
    expect(latch.holdExitedBeforeTurnComplete()).toBe(false);
  });

  it("suppressed turn that already completed does not mute the fresh reply", () => {
    const latch = createSuppressedTurnLatch();
    latch.noteScreenerSuppressedAudio();
    latch.noteModelTurnComplete();
    expect(latch.holdExitedBeforeTurnComplete()).toBe(false);
  });

  it("suppression in a later turn latches again", () => {
    const latch = createSuppressedTurnLatch();
    latch.noteScreenerSuppressedAudio();
    latch.noteModelTurnComplete();
    latch.noteScreenerSuppressedAudio();
    expect(latch.holdExitedBeforeTurnComplete()).toBe(true);
    latch.noteModelTurnComplete();
    expect(latch.holdExitedBeforeTurnComplete()).toBe(false);
  });

  it("bridge wires the latch into the flush, audio path, and turnComplete", () => {
    const bridge = readFileSync(
      join(process.cwd(), "vps/voice-bridge/src/gemini-telnyx-bridge.ts"),
      "utf8"
    );
    expect(bridge).toContain("createSuppressedTurnLatch");
    expect(bridge).toContain("noteScreenerSuppressedAudio()");
    expect(bridge).toContain("holdExitedBeforeTurnComplete()");
    expect(bridge).toContain("noteModelTurnComplete()");
    // The flush must latch suppressTurnAudio when the hold exits
    // mid-turn, before cueing the fresh reply.
    const flushStart = bridge.indexOf("const callerSilenceFlush");
    expect(flushStart).toBeGreaterThan(-1);
    const flushBlock = bridge.slice(flushStart, flushStart + 1600);
    expect(flushBlock).toContain("holdExitedBeforeTurnComplete()");
    expect(flushBlock).toContain("suppressTurnAudio = true");
  });
});
