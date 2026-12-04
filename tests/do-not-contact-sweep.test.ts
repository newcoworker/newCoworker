import { afterEach, describe, expect, it, vi } from "vitest";
import { processDoNotContactSweep } from "../supabase/functions/_shared/do_not_contact_sweep";

const BIZ = "11111111-1111-4111-8111-111111111111";
const PHONE = "+13025659889";

type DbResult = { data: unknown; error: { message: string } | null };

type Call = { table: string; op: string; payload?: unknown };

function client(results: DbResult[]) {
  let i = 0;
  const calls: Call[] = [];
  return {
    calls,
    from(table: string) {
      let op = "select";
      let payload: unknown;
      const b: Record<string, unknown> = {};
      const self = () => b;
      b.select = self;
      b.eq = self;
      b.is = self;
      b.lt = self;
      b.gte = self;
      b.order = self;
      b.limit = self;
      b.in = self;
      b.or = self;
      b.update = (value: unknown) => {
        op = "update";
        payload = value;
        return b;
      };
      b.insert = (value: unknown) => {
        op = "insert";
        payload = value;
        return b;
      };
      b.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        const result = results[i++] ?? { data: null, error: { message: `unscripted ${op}` } };
        calls.push({ table, op, payload });
        if (typeof result === "string") throw result;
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

/** Results consumed by applyDoNotContact for a new contact with no runs. */
function applyResults(): DbResult[] {
  return [
    ok([]), // findContact: no existing contact
    ok([{ id: "c-new" }]), // contacts insert: flag written
    ok([]), // cancelRuns: no pending runs
    ok([]), // cancelScheduled: nothing queued
    ok([]), // unsubscribeProspects by contact
    ok([]) // unsubscribeProspects by phone
  ];
}

/** A scripted client for one call whose turns hit the deterministic path. */
function spokenOptOutDb(turns: unknown[]) {
  return client([
    ok([row()]),
    ok([{ id: "call-1" }]),
    ok(turns),
    ...applyResults(),
    ok([]) // stamp dnc_checked_at
  ]);
}

/** True when the sweep stamped the transcript as checked. */
function wasStamped(db: ReturnType<typeof client>): boolean {
  return db.calls.some(
    (c) =>
      c.table === "voice_call_transcripts" &&
      c.op === "update" &&
      typeof c.payload === "object" &&
      c.payload !== null &&
      "dnc_checked_at" in (c.payload as Record<string, unknown>)
  );
}

function flagInsert(db: ReturnType<typeof client>): Record<string, unknown> | undefined {
  const found = db.calls.find((c) => c.table === "contacts" && c.op === "insert");
  return found?.payload as Record<string, unknown> | undefined;
}

/** A scripted result that makes the mock client throw instead of answering. */
function throws(value: unknown): DbResult {
  return value as unknown as DbResult;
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
        ok([{ role: "assistant", content: "  " }, { role: "caller", content: 5 }]),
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
        ok([{ role: "caller", content: "I have a question about the listing" }, { role: "assistant", content: "Sorry" }]),
        ok([]),
        ok([{ id: "call-2" }]),
        ok([{ role: "caller", content: "call me later" }]),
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
    expect(body.text).toContain("Caller: I have a question about the listing");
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
        ok([{ role: "caller", content: "call me later" }]),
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
        ok([{ role: "caller", content: "hello" }])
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
        ok([{ role: "caller", content: "hello" }]),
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
        ok([{ role: "caller", content: "stop" }])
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
        ok([{ role: "caller", content: "hello" }])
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
        ok([{ role: "caller", content: "stop" }])
      ]),
      { ...base, fetchFn: http as unknown as typeof fetch }
    );
    expect(httpResult).toMatchObject({ failed: 1, dispatched: 1 });

    const httpDone = vi.fn(async () => ({ ok: false, json: async () => ({}) }));
    const stamped = await processDoNotContactSweep(
      client([
        ok([row({ dnc_attempts: 2 })]),
        ok([{ id: "call-1" }]),
        ok([{ role: "caller", content: "stop" }]),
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
        ok([{ role: "caller", content: "stop" }])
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
        ok([{ role: "caller", content: "stop" }]),
        ok([])
      ]),
      { ...base, fetchFn: stringBoom as unknown as typeof fetch }
    );
    expect(stringThrown).toMatchObject({ failed: 1 });
  });

  it("flags a spoken already sold plus cancel directly and never dispatches it", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true, data: { terminal: true, flagged: false } })
    );
    // Barry, Dec 2 10:06 AM. The caller sold the house and asks to cancel.
    // The assistant offering to remove him must not be what triggers the flag.
    const db = spokenOptOutDb([
      { role: "caller", content: "I didn't already sold it. Cancel, please." },
      {
        role: "assistant",
        content: "I'll record that you've sold it and remove you from our contact list."
      }
    ]);
    const result = await processDoNotContactSweep(db, {
      ...base,
      fetchFn: fetchFn as unknown as typeof fetch
    });
    expect(result).toMatchObject({ dispatched: 0, flagged: 1, clear: 0, failed: 0 });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(flagInsert(db)).toMatchObject({
      do_not_contact: true,
      do_not_contact_source: "voice_call",
      do_not_contact_source_id: "call-1"
    });
    expect(String(flagInsert(db)?.do_not_contact_quote)).toContain("Cancel, please.");
    expect(wasStamped(db)).toBe(true);
  });

  it("flags the repeated take me off your list call directly", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true, data: { terminal: true, flagged: false } })
    );
    // Barry, Dec 3 12:43 PM.
    const db = spokenOptOutDb([
      {
        role: "caller",
        content: "Please take me off your list. Please take me off your list. Stop calling."
      }
    ]);
    const result = await processDoNotContactSweep(db, {
      ...base,
      fetchFn: fetchFn as unknown as typeof fetch
    });
    expect(result).toMatchObject({ dispatched: 0, flagged: 1, clear: 0, failed: 0 });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(flagInsert(db)).toMatchObject({
      do_not_contact: true,
      do_not_contact_source: "voice_call"
    });
    expect(String(flagInsert(db)?.do_not_contact_quote)).toContain("take me off your list");
    expect(wasStamped(db)).toBe(true);
  });

  it("flags remove me from your list directly", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true, data: { terminal: true, flagged: false } })
    );
    const db = spokenOptOutDb([
      { role: "assistant", content: "Hi, this is Amy's office calling about the listing." },
      { role: "caller", content: "Please remove me from your list." }
    ]);
    const result = await processDoNotContactSweep(db, {
      ...base,
      fetchFn: fetchFn as unknown as typeof fetch
    });
    expect(result).toMatchObject({ dispatched: 0, flagged: 1, clear: 0, failed: 0 });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(flagInsert(db)).toMatchObject({
      do_not_contact: true,
      do_not_contact_source: "voice_call"
    });
    expect(String(flagInsert(db)?.do_not_contact_quote)).toContain("remove me from your list");
    expect(wasStamped(db)).toBe(true);
  });

  it("ignores blank and non-string caller turns when checking for a spoken opt-out", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true, data: { terminal: true, flagged: false } })
    );
    const db = spokenOptOutDb([
      { role: "caller", content: "  " },
      { role: "caller", content: 5 },
      { role: "caller", content: "Please remove me from your list." }
    ]);
    const result = await processDoNotContactSweep(db, {
      ...base,
      fetchFn: fetchFn as unknown as typeof fetch
    });
    expect(result).toMatchObject({ dispatched: 0, flagged: 1, clear: 0, failed: 0 });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("still dispatches a call with no spoken opt-out", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({ ok: true, data: { terminal: true, flagged: false } })
    );
    const result = await processDoNotContactSweep(
      client([
        ok([row()]),
        ok([{ id: "call-1" }]),
        ok([
          { role: "caller", content: "call me later" },
          { role: "caller", content: "I'm busy right now" }
        ]),
        ok([])
      ]),
      { ...base, fetchFn: fetchFn as unknown as typeof fetch }
    );
    expect(result).toMatchObject({ dispatched: 1, clear: 1, flagged: 0 });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("does not flag an opt-out the assistant offered but the caller never said", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({ ok: true, data: { terminal: true, flagged: false } })
    );
    const result = await processDoNotContactSweep(
      client([
        ok([row()]),
        ok([{ id: "call-1" }]),
        ok([
          { role: "assistant", content: "I'll remove you from our contact list." },
          { role: "caller", content: "Thanks, that helps." }
        ]),
        ok([])
      ]),
      { ...base, fetchFn: fetchFn as unknown as typeof fetch }
    );
    expect(result).toMatchObject({ dispatched: 1, clear: 1, flagged: 0 });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("counts a failed local apply as failed and retries next sweep", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchFn = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true, data: { terminal: true, flagged: false } })
    );
    const retryDb = client([
      ok([row()]),
      ok([{ id: "call-1" }]),
      ok([{ role: "caller", content: "Please stop calling me" }]),
      ok([]),
      bad("flag write")
    ]);
    const retry = await processDoNotContactSweep(retryDb, {
      ...base,
      fetchFn: fetchFn as unknown as typeof fetch
    });
    expect(retry).toMatchObject({ failed: 1, flagged: 0, dispatched: 0 });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(wasStamped(retryDb)).toBe(false);

    const giveUpDb = client([
      ok([row({ dnc_attempts: 2 })]),
      ok([{ id: "call-1" }]),
      ok([{ role: "caller", content: "Please stop calling me" }]),
      ok([]),
      bad("flag write"),
      ok([])
    ]);
    const giveUp = await processDoNotContactSweep(giveUpDb, {
      ...base,
      fetchFn: fetchFn as unknown as typeof fetch
    });
    expect(giveUp).toMatchObject({ failed: 1, flagged: 0 });
    expect(wasStamped(giveUpDb)).toBe(true);
  });

  it("counts a thrown local apply as failed and retries next sweep", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchFn = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true, data: { terminal: true, flagged: false } })
    );
    const retryDb = client([
      ok([row()]),
      ok([{ id: "call-1" }]),
      ok([{ role: "caller", content: "Please stop calling me" }]),
      bad("lookup boom")
    ]);
    const retry = await processDoNotContactSweep(retryDb, {
      ...base,
      fetchFn: fetchFn as unknown as typeof fetch
    });
    expect(retry).toMatchObject({ failed: 1, flagged: 0, dispatched: 0 });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(wasStamped(retryDb)).toBe(false);

    // A non-Error throw and the attempt cap both land in the same catch.
    const giveUpDb = client([
      ok([row({ dnc_attempts: 2 })]),
      ok([{ id: "call-1" }]),
      ok([{ role: "caller", content: "Please stop calling me" }]),
      throws("lookup boom"),
      ok([])
    ]);
    const giveUp = await processDoNotContactSweep(giveUpDb, {
      ...base,
      fetchFn: fetchFn as unknown as typeof fetch
    });
    expect(giveUp).toMatchObject({ failed: 1, flagged: 0 });
    expect(wasStamped(giveUpDb)).toBe(true);
  });
});
