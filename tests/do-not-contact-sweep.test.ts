import { afterEach, describe, expect, it, vi } from "vitest";
import { processDoNotContactSweep } from "../supabase/functions/_shared/do_not_contact_sweep";

const BIZ = "11111111-1111-4111-8111-111111111111";
const PHONE = "+13025659889";

type DbResult = { data: unknown; error: { message: string } | null };

function client(results: DbResult[]) {
  let i = 0;
  return {
    from() {
      let op = "select";
      const b: Record<string, unknown> = {};
      const self = () => b;
      b.select = self;
      b.eq = self;
      b.is = self;
      b.lt = self;
      b.gte = self;
      b.order = self;
      b.limit = self;
      b.update = () => {
        op = "update";
        return b;
      };
      b.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        const result = results[i++] ?? { data: null, error: { message: `unscripted ${op}` } };
        return Promise.resolve(result).then(resolve, reject);
      };
      return b;
    }
  };
}

const ok = (data: unknown): DbResult => ({ data, error: null });
const bad = (message: string): DbResult => ({ data: null, error: { message } });

const base = {
  platformBaseUrl: "https://app.example/",
  platformBearer: "secret",
  nowMs: Date.parse("2026-10-13T00:00:00.000Z"),
  nowIso: "2026-10-13T00:00:00.000Z",
  clock: () => Date.parse("2026-10-13T00:00:00.000Z")
};

function row(over: Record<string, unknown> = {}) {
  return {
    id: "call-1",
    business_id: BIZ,
    caller_e164: PHONE,
    dnc_attempts: 0,
    ...over
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("processDoNotContactSweep", () => {
  it("uses the defaults and returns an empty batch", async () => {
    const result = await processDoNotContactSweep(client([ok([])]), {
      platformBaseUrl: "https://app.example",
      platformBearer: "secret"
    });
    expect(result).toEqual({
      scanned: 0,
      dispatched: 0,
      flagged: 0,
      clear: 0,
      skipped: 0,
      failed: 0,
      deferred: 0
    });
  });

  it("throws when the scan fails and ignores a row with no id", async () => {
    await expect(
      processDoNotContactSweep(client([bad("scan")]), base)
    ).rejects.toThrow(/do_not_contact_scan: scan/);
    const result = await processDoNotContactSweep(
      client([ok([{ id: 1, business_id: BIZ }, { id: "call-1" }, null])]),
      base
    );
    expect(result.scanned).toBe(0);
  });

  it("treats a non-array scan as empty", async () => {
    const result = await processDoNotContactSweep(client([ok({ id: "x" })]), base);
    expect(result.scanned).toBe(0);
  });

  it("defers the batch when the time budget is already spent", async () => {
    const result = await processDoNotContactSweep(
      client([ok([row(), row({ id: "call-2" })])]),
      { ...base, timeBudgetMs: 0, batchLimit: 2 }
    );
    expect(result).toMatchObject({ scanned: 2, deferred: 2, dispatched: 0 });
  });

  it("stamps a call with no dialable caller or no customer words", async () => {
    const undialable = await processDoNotContactSweep(
      client([
        ok([row({ caller_e164: undefined, dnc_attempts: "nope" })]),
        ok([{ id: "call-1" }]),
        ok([])
      ]),
      base
    );
    expect(undialable).toMatchObject({ clear: 1, dispatched: 0 });

    const empty = await processDoNotContactSweep(
      client([
        ok([row()]),
        ok([{ id: "call-1" }]),
        ok([{ role: "assistant", text: "  " }, { role: "caller", text: 5 }]),
        ok([])
      ]),
      base
    );
    expect(empty).toMatchObject({ clear: 1, dispatched: 0 });
  });

  it("counts a lost claim and a failed claim", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const lost = await processDoNotContactSweep(
      client([ok([row()]), ok([])]),
      base
    );
    expect(lost).toMatchObject({ skipped: 1, failed: 0 });
    const failed = await processDoNotContactSweep(
      client([ok([row()]), bad("claim")]),
      base
    );
    expect(failed).toMatchObject({ failed: 1 });
  });

  it("stamps a turns failure only after the attempt cap", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const retry = await processDoNotContactSweep(
      client([ok([row({ dnc_attempts: 1 })]), ok([{ id: "call-1" }]), bad("turns")]),
      base
    );
    expect(retry).toMatchObject({ failed: 1 });

    const giveUp = await processDoNotContactSweep(
      client([
        ok([row({ dnc_attempts: 2 })]),
        ok([{ id: "call-1" }]),
        bad("turns"),
        bad("stamp")
      ]),
      base
    );
    expect(giveUp).toMatchObject({ failed: 1 });
  });

  it("dispatches the caller's words and stamps a terminal decision", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true, data: { terminal: true, flagged: true } })
    );
    const result = await processDoNotContactSweep(
      client([
        ok([row(), row({ id: "call-2" })]),
        ok([{ id: "call-1" }]),
        ok([{ role: "caller", text: "Please stop calling me" }, { role: "assistant", text: "Sorry" }]),
        ok([]),
        ok([{ id: "call-2" }]),
        ok([{ role: "caller", text: "call me later" }]),
        ok([])
      ]),
      {
        ...base,
        fetchFn: fetchFn as unknown as typeof fetch,
        clock: (() => {
          let n = 0;
          return () => {
            n += 1;
            return n === 1 ? base.nowMs : base.nowMs + 50_000;
          };
        })()
      }
    );
    expect(result).toMatchObject({ dispatched: 1, flagged: 1, deferred: 1 });
    const init = fetchFn.mock.calls[0]?.[1];
    const body = JSON.parse(String(init?.body));
    expect(body.text).toContain("Caller: Please stop calling me");
    expect(String(fetchFn.mock.calls[0]?.[0])).toBe("https://app.example/api/internal/do-not-contact");
  });

  it("counts a clear decision, a non-terminal reply, and a bad payload", async () => {
    const clear = vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true, data: { terminal: true, flagged: false } })
    }));
    const cleared = await processDoNotContactSweep(
      client([
        ok([row()]),
        ok([{ id: "call-1" }]),
        ok([{ role: "caller", text: "call me later" }]),
        ok([])
      ]),
      { ...base, fetchFn: clear as unknown as typeof fetch }
    );
    expect(cleared).toMatchObject({ clear: 1, flagged: 0 });

    const retry = vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true, data: { terminal: false, flagged: false } })
    }));
    const retried = await processDoNotContactSweep(
      client([
        ok([row()]),
        ok([{ id: "call-1" }]),
        ok([{ role: "caller", text: "hello" }])
      ]),
      { ...base, fetchFn: retry as unknown as typeof fetch }
    );
    expect(retried).toMatchObject({ failed: 1, flagged: 0 });

    const weird = vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: false })
    }));
    const odd = await processDoNotContactSweep(
      client([
        ok([row({ dnc_attempts: 2 })]),
        ok([{ id: "call-1" }]),
        ok([{ role: "caller", text: "hello" }]),
        ok([])
      ]),
      { ...base, fetchFn: weird as unknown as typeof fetch }
    );
    expect(odd).toMatchObject({ failed: 1 });

    const flaggedRetry = vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true, data: { terminal: false, flagged: true } })
    }));
    const both = await processDoNotContactSweep(
      client([
        ok([row()]),
        ok([{ id: "call-1" }]),
        ok([{ role: "caller", text: "stop" }])
      ]),
      { ...base, fetchFn: flaggedRetry as unknown as typeof fetch }
    );
    expect(both).toMatchObject({ flagged: 1, failed: 0, clear: 0 });

    const noData = vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true })
    }));
    const bare = await processDoNotContactSweep(
      client([
        ok([row()]),
        ok([{ id: "call-1" }]),
        ok([{ role: "caller", text: "hello" }])
      ]),
      { ...base, fetchFn: noData as unknown as typeof fetch }
    );
    expect(bare).toMatchObject({ failed: 1, flagged: 0 });
  });

  it("fails a non-OK response and a thrown dispatch, and gives up at the cap", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const http = vi.fn(async () => ({ ok: false, json: async () => ({}) }));
    const httpResult = await processDoNotContactSweep(
      client([
        ok([row()]),
        ok([{ id: "call-1" }]),
        ok([{ role: "caller", text: "stop" }])
      ]),
      { ...base, fetchFn: http as unknown as typeof fetch }
    );
    expect(httpResult).toMatchObject({ failed: 1, dispatched: 1 });

    const httpDone = vi.fn(async () => ({ ok: false, json: async () => ({}) }));
    const stamped = await processDoNotContactSweep(
      client([
        ok([row({ dnc_attempts: 2 })]),
        ok([{ id: "call-1" }]),
        ok([{ role: "caller", text: "stop" }]),
        ok([])
      ]),
      { ...base, fetchFn: httpDone as unknown as typeof fetch }
    );
    expect(stamped).toMatchObject({ failed: 1 });

    const boom = vi.fn(async () => {
      throw new Error("network");
    });
    const thrown = await processDoNotContactSweep(
      client([
        ok([row()]),
        ok([{ id: "call-1" }]),
        ok([{ role: "caller", text: "stop" }])
      ]),
      { ...base, fetchFn: boom as unknown as typeof fetch }
    );
    expect(thrown).toMatchObject({ failed: 1 });

    const stringBoom = vi.fn(async () => {
      throw "network";
    });
    const stringThrown = await processDoNotContactSweep(
      client([
        ok([row({ dnc_attempts: 2 })]),
        ok([{ id: "call-1" }]),
        ok([{ role: "caller", text: "stop" }]),
        ok([])
      ]),
      { ...base, fetchFn: stringBoom as unknown as typeof fetch }
    );
    expect(stringThrown).toMatchObject({ failed: 1 });
  });
});
