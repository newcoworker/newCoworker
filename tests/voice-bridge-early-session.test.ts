import { describe, expect, it, vi } from "vitest";
import {
  createChunkHold,
  createEarlySessionRegistry,
  GEMINI_LIVE_PREOPEN_IDLE_BUDGET_MS,
  GEMINI_LIVE_RECONNECT_MARGIN_MS,
  INBOUND_ANSWER_WAIT_MS,
  MIN_USEFUL_CALL_MS,
  OUTBOUND_RING_WAIT_MS,
  parseGoAwayTimeLeftMs,
  shouldPreopenGeminiSession,
  verifyEarlySetupMac,
  type EarlySetupFields
} from "../vps/voice-bridge/src/early-session";
import { signEarlySetup } from "../supabase/functions/_shared/voice_early_setup";

const identity = {
  businessId: "biz-1",
  toE164: "+15551110000",
  fromE164: "+15552220000"
};

function fields(over: Partial<EarlySetupFields> = {}): EarlySetupFields {
  return {
    v: 1,
    action: "early_setup",
    call_control_id: "cc-1",
    business_id: "biz-1",
    to_e164: "+15551110000",
    from_e164: "+15552220000",
    direction: "outbound",
    exp: 1_700_000_000,
    nonce: "abc",
    ...over
  };
}

describe("shouldPreopenGeminiSession", () => {
  it("pre-opens when the cap still leaves a useful call after the ring", () => {
    expect(
      shouldPreopenGeminiSession({
        sessionMaxMs: 14 * 60 * 1000,
        waitBudgetMs: OUTBOUND_RING_WAIT_MS,
        minUsefulCallMs: MIN_USEFUL_CALL_MS
      })
    ).toBe(true);
    expect(
      shouldPreopenGeminiSession({
        sessionMaxMs: INBOUND_ANSWER_WAIT_MS + MIN_USEFUL_CALL_MS,
        waitBudgetMs: INBOUND_ANSWER_WAIT_MS,
        minUsefulCallMs: MIN_USEFUL_CALL_MS
      })
    ).toBe(true);
  });

  it("skips a budget-capped session that would die during the ring", () => {
    expect(
      shouldPreopenGeminiSession({
        sessionMaxMs: 40_000,
        waitBudgetMs: OUTBOUND_RING_WAIT_MS,
        minUsefulCallMs: MIN_USEFUL_CALL_MS
      })
    ).toBe(false);
  });

  it("refuses non-positive caps", () => {
    expect(
      shouldPreopenGeminiSession({
        sessionMaxMs: 0,
        waitBudgetMs: 1,
        minUsefulCallMs: MIN_USEFUL_CALL_MS
      })
    ).toBe(false);
    expect(
      shouldPreopenGeminiSession({
        sessionMaxMs: 60_000,
        waitBudgetMs: 1,
        minUsefulCallMs: 0
      })
    ).toBe(false);
  });
});

describe("parseGoAwayTimeLeftMs", () => {
  it("reads numbers, duration strings, and duration objects", () => {
    expect(parseGoAwayTimeLeftMs(30)).toBe(30_000);
    expect(parseGoAwayTimeLeftMs(15_000)).toBe(15_000);
    expect(parseGoAwayTimeLeftMs("30s")).toBe(30_000);
    expect(parseGoAwayTimeLeftMs("15ms")).toBe(15);
    expect(parseGoAwayTimeLeftMs(" 12 ")).toBe(12_000);
    expect(parseGoAwayTimeLeftMs({ seconds: 2, nanos: 500_000 })).toBe(2_001);
    expect(parseGoAwayTimeLeftMs({ nanos: 2_000_000 })).toBe(2);
  });

  it("returns null for garbage and negative values", () => {
    expect(parseGoAwayTimeLeftMs(-1)).toBeNull();
    expect(parseGoAwayTimeLeftMs("soon")).toBeNull();
    expect(parseGoAwayTimeLeftMs(Number.NaN)).toBeNull();
    expect(parseGoAwayTimeLeftMs({ seconds: "nope" })).toBeNull();
    expect(parseGoAwayTimeLeftMs(null)).toBeNull();
  });
});

describe("createChunkHold", () => {
  it("keeps order and drops the oldest caller frames when full", () => {
    const hold = createChunkHold<string>(2, "drop-oldest");
    expect(hold.push("a")).toBe(0);
    expect(hold.push("b")).toBe(0);
    expect(hold.push("c")).toBe(1);
    expect(hold.size).toBe(2);
    expect(hold.drain()).toEqual(["b", "c"]);
    expect(hold.size).toBe(0);
  });

  it("drops the newest model frame so the greeting start survives", () => {
    const hold = createChunkHold<number>(2, "drop-newest");
    hold.push(1);
    hold.push(2);
    expect(hold.push(3)).toBe(1);
    expect(hold.drain()).toEqual([1, 2]);
  });

  it("drops every chunk when the cap is zero", () => {
    const hold = createChunkHold<number>(0, "drop-oldest");
    expect(hold.push(1)).toBe(1);
    expect(hold.drain()).toEqual([]);
  });
});

describe("verifyEarlySetupMac", () => {
  it("accepts a mac signed by the edge helper and rejects a tamper", async () => {
    const payload = fields();
    const mac = await signEarlySetup(payload, "secret");
    expect(verifyEarlySetupMac(payload, mac, "secret")).toBe(true);
    expect(verifyEarlySetupMac({ ...payload, nonce: "nope" }, mac, "secret")).toBe(false);
    expect(verifyEarlySetupMac(payload, mac, "")).toBe(false);
    expect(verifyEarlySetupMac(payload, "", "secret")).toBe(false);
    expect(verifyEarlySetupMac(payload, "short", "secret")).toBe(false);
  });
});

describe("createEarlySessionRegistry", () => {
  function fakeClock() {
    let t = 1_000;
    const pending: Array<{ at: number; fn: () => void }> = [];
    return {
      now: () => t,
      advance(ms: number) {
        t += ms;
        const due = pending.filter((p) => p.at <= t);
        for (const p of due) {
          const i = pending.indexOf(p);
          if (i >= 0) pending.splice(i, 1);
          p.fn();
        }
      },
      schedule(fn: () => void, ms: number) {
        const entry = { at: t + ms, fn };
        pending.push(entry);
        return {
          cancel: () => {
            const i = pending.indexOf(entry);
            if (i >= 0) pending.splice(i, 1);
          }
        };
      }
    };
  }

  it("opens one session and hands it to the media path", async () => {
    const clock = fakeClock();
    const reg = createEarlySessionRegistry<{ teardown: () => Promise<void> }>({
      now: clock.now,
      schedule: clock.schedule,
      idleBudgetMs: 90_000,
      reconnectMarginMs: 20_000
    });
    let factories = 0;
    const session = { teardown: vi.fn(async () => {}) };
    reg.begin("cc", identity, async () => {
      factories += 1;
      return { ok: true, session };
    });
    reg.begin("cc", identity, async () => {
      factories += 1;
      return { ok: true, session: { teardown: async () => {} } };
    });
    const adopted = await reg.adopt("cc", identity);
    expect(factories).toBe(1);
    expect(adopted).toBe(session);
    expect(await reg.adopt("cc", identity)).toBeNull();
  });

  it("closes a session that never gets media, once", async () => {
    const clock = fakeClock();
    const seen: string[] = [];
    const reg = createEarlySessionRegistry<{
      teardown: () => Promise<void>;
      getUsage: () => { promptTokens: number; outputTokens: number };
    }>({
      now: clock.now,
      schedule: clock.schedule,
      onAbandon: (info) => {
        seen.push(info.reason);
        expect(info.session?.getUsage().promptTokens).toBe(9);
      }
    });
    const session = {
      teardown: vi.fn(async () => {}),
      getUsage: () => ({ promptTokens: 9, outputTokens: 1 })
    };
    reg.begin("cc", identity, async () => ({ ok: true, session }));
    await Promise.resolve();
    const first = await reg.abandon("cc", "remote_cancel");
    const second = await reg.abandon("cc", "remote_cancel");
    expect(first).toEqual({ closed: true });
    expect(second).toEqual({ closed: false });
    expect(session.teardown).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(["remote_cancel"]);
  });

  it("tombstones a cancel that beats setup so a late begin does not connect", async () => {
    const clock = fakeClock();
    const reg = createEarlySessionRegistry({
      now: clock.now,
      schedule: clock.schedule
    });
    expect(await reg.abandon("cc", "remote_cancel")).toEqual({ closed: false });
    let factories = 0;
    reg.begin("cc", identity, async () => {
      factories += 1;
      return { ok: true, session: { teardown: async () => {} } };
    });
    expect(factories).toBe(0);
    expect(await reg.adopt("cc", identity)).toBeNull();
  });

  it("reconnects when the idle budget is nearly spent", async () => {
    const clock = fakeClock();
    const reg = createEarlySessionRegistry<{ teardown: () => Promise<void> }>({
      now: clock.now,
      schedule: clock.schedule,
      idleBudgetMs: GEMINI_LIVE_PREOPEN_IDLE_BUDGET_MS,
      reconnectMarginMs: GEMINI_LIVE_RECONNECT_MARGIN_MS
    });
    const session = { teardown: vi.fn(async () => {}) };
    reg.begin("cc", identity, async () => ({ ok: true, session }));
    await Promise.resolve();
    clock.advance(GEMINI_LIVE_PREOPEN_IDLE_BUDGET_MS - GEMINI_LIVE_RECONNECT_MARGIN_MS + 1);
    expect(await reg.adopt("cc", identity)).toBeNull();
    expect(session.teardown).toHaveBeenCalledTimes(1);
  });

  it("drops a session Gemini already closed or warned with a short GoAway", async () => {
    const clock = fakeClock();
    const reg = createEarlySessionRegistry<{ teardown: () => Promise<void> }>({
      now: clock.now,
      schedule: clock.schedule,
      reconnectMarginMs: 20_000
    });
    const closed = { teardown: vi.fn(async () => {}) };
    reg.begin("closed", identity, async () => ({ ok: true, session: closed }));
    await Promise.resolve();
    reg.noteClosed("closed");
    expect(await reg.adopt("closed", identity)).toBeNull();
    expect(closed.teardown).toHaveBeenCalledTimes(1);

    const going = { teardown: vi.fn(async () => {}) };
    reg.begin("going", identity, async () => ({ ok: true, session: going }));
    await Promise.resolve();
    reg.noteGoAway("going", 1000);
    expect(await reg.adopt("going", identity)).toBeNull();
    expect(going.teardown).toHaveBeenCalledTimes(1);

    const healthy = { teardown: vi.fn(async () => {}) };
    reg.begin("healthy", identity, async () => ({ ok: true, session: healthy }));
    await Promise.resolve();
    reg.noteGoAway("healthy", 60_000);
    reg.noteGoAway("missing", null);
    expect(await reg.adopt("healthy", identity)).toBe(healthy);
    expect(healthy.teardown).not.toHaveBeenCalled();
  });

  it("refuses an identity that does not match the pre-open", async () => {
    const clock = fakeClock();
    const reg = createEarlySessionRegistry<{ teardown: () => Promise<void> }>({
      now: clock.now,
      schedule: clock.schedule
    });
    const session = { teardown: vi.fn(async () => {}) };
    reg.begin("cc", identity, async () => ({ ok: true, session }));
    await Promise.resolve();
    expect(
      await reg.adopt("cc", { ...identity, fromE164: "+15553330000" })
    ).toBeNull();
    expect(session.teardown).toHaveBeenCalledTimes(1);
  });

  it("does not tear down a factory that never opened a session", async () => {
    const clock = fakeClock();
    const reg = createEarlySessionRegistry({
      now: clock.now,
      schedule: clock.schedule
    });
    reg.begin("cc", identity, async () => ({ ok: false }));
    expect(await reg.adopt("cc", identity)).toBeNull();
    expect(await reg.abandon("cc", "remote_cancel")).toEqual({ closed: false });
  });

  it("records setup timing from call start", async () => {
    const clock = fakeClock();
    const reg = createEarlySessionRegistry({
      now: clock.now,
      schedule: clock.schedule
    });
    expect(reg.timing("cc")).toEqual({ msFromCallStartToSetup: null });
    reg.begin("cc", identity, async () => ({ ok: true, session: { teardown: async () => {} } }));
    clock.advance(400);
    reg.noteSetupComplete("cc");
    reg.noteSetupComplete("cc");
    expect(reg.timing("cc")).toEqual({ msFromCallStartToSetup: 400 });
    reg.noteClosed("missing");
  });

  it("closes on the idle timer and survives a throwing teardown", async () => {
    const clock = fakeClock();
    const errors: unknown[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
      errors.push(args);
    });
    const reg = createEarlySessionRegistry<{ teardown: () => Promise<void> }>({
      now: clock.now,
      schedule: clock.schedule,
      idleBudgetMs: 50,
      onAbandon: () => {
        throw new Error("hook");
      }
    });
    const session = {
      teardown: vi.fn(async () => {
        throw new Error("teardown");
      })
    };
    reg.begin("cc", identity, async () => ({ ok: true, session }));
    await Promise.resolve();
    clock.advance(50);
    await Promise.resolve();
    await Promise.resolve();
    expect(session.teardown).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("marks a thrown factory as skipped", async () => {
    const clock = fakeClock();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const reg = createEarlySessionRegistry({
      now: clock.now,
      schedule: clock.schedule
    });
    reg.begin("cc", identity, async () => {
      throw new Error("connect");
    });
    expect(await reg.adopt("cc", identity)).toBeNull();
    vi.restoreAllMocks();
  });

  it("closes a factory that loses to abandon before it resolves", async () => {
    const clock = fakeClock();
    let resolveBoot: (value: { ok: true; session: { teardown: () => Promise<void> } }) => void =
      () => {};
    const session = { teardown: vi.fn(async () => {}) };
    const reg = createEarlySessionRegistry({
      now: clock.now,
      schedule: clock.schedule
    });
    reg.begin(
      "cc",
      identity,
      () =>
        new Promise((resolve) => {
          resolveBoot = resolve;
        })
    );
    const pending = reg.abandon("cc", "remote_cancel");
    resolveBoot({ ok: true, session });
    expect(await pending).toEqual({ closed: true });
    expect(session.teardown).toHaveBeenCalledTimes(1);
  });

  it("tombstones an adopt that beats setup so a late begin opens nothing", async () => {
    const clock = fakeClock();
    const reg = createEarlySessionRegistry({
      now: clock.now,
      schedule: clock.schedule
    });
    // Media attached before early_setup landed: adopt finds no slot.
    expect(await reg.adopt("cc", identity)).toBeNull();
    let factories = 0;
    reg.begin("cc", identity, async () => {
      factories += 1;
      return { ok: true, session: { teardown: async () => {} } };
    });
    expect(factories).toBe(0);
    // The answer path already booted its own session; a duplicate adopt
    // still finds nothing usable.
    expect(await reg.adopt("cc", identity)).toBeNull();
  });

  it("evicts an attached slot after the tombstone window", async () => {
    const clock = fakeClock();
    const reg = createEarlySessionRegistry<{ teardown: () => Promise<void> }>({
      now: clock.now,
      schedule: clock.schedule,
      tombstoneMs: 1000
    });
    const session = { teardown: vi.fn(async () => {}) };
    reg.begin("cc", identity, async () => ({ ok: true, session }));
    await Promise.resolve();
    expect(await reg.adopt("cc", identity)).toBe(session);
    // Inside the window a duplicate adopt or begin is still rejected.
    expect(await reg.adopt("cc", identity)).toBeNull();
    let factories = 0;
    reg.begin("cc", identity, async () => {
      factories += 1;
      return { ok: true, session: { teardown: async () => {} } };
    });
    expect(factories).toBe(0);
    clock.advance(1001);
    reg.begin("cc", identity, async () => {
      factories += 1;
      return { ok: true, session: { teardown: async () => {} } };
    });
    expect(factories).toBe(1);
    expect(session.teardown).not.toHaveBeenCalled();
  });

  it("evicts a slot whose factory failed after adopt attached", async () => {
    const clock = fakeClock();
    const reg = createEarlySessionRegistry({
      now: clock.now,
      schedule: clock.schedule,
      tombstoneMs: 1000
    });
    let resolveBoot: (value: { ok: false }) => void = () => {};
    reg.begin(
      "cc",
      identity,
      () =>
        new Promise((resolve) => {
          resolveBoot = resolve;
        })
    );
    const adoptedP = reg.adopt("cc", identity);
    resolveBoot({ ok: false });
    expect(await adoptedP).toBeNull();
    clock.advance(1001);
    let factories = 0;
    reg.begin("cc", identity, async () => {
      factories += 1;
      return { ok: true, session: { teardown: async () => {} } };
    });
    expect(factories).toBe(1);
  });
});
