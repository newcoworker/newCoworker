import { describe, expect, it, vi } from "vitest";
import { CALL_SUMMARY_MAX_ATTEMPTS } from "../supabase/functions/_shared/call_summary_sweep";
import {
  CALL_ALERT_BURST_MS,
  CALL_ALERT_LOOKBACK_MS,
  CALL_ALERT_POLL_MS,
  CALL_ALERT_WAIT_MS,
  callSummaryPending,
  prepareOwnerAlertMessage,
  resolveCallAlert,
  type AlertCall
} from "../supabase/functions/_shared/owner_alert_call_summary";
import { CALL_ALERT_MISSING } from "../supabase/functions/_shared/owner_alert_text";

const NOW = Date.parse("2026-11-10T22:07:08Z");
const BIZ = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
const PHONE = "+14805550100";
const ALIAS = "+14805550199";

const AMY_TEMPLATE =
  'FOLLOW-UP REPLY: Pat Garcia (+14805550100) came back to us on the AI follow-up sequence. ' +
  'They inquired about selling a home in the area (source: ReferralExchange). They said: "customer_called"';

const SPOKEN =
  "Pat called to ask if she was speaking with a real person, and asked to be called back tomorrow.";
const SILENT = "The transcript ended before the caller stated a request.";

function at(ms: number): string {
  return new Date(ms).toISOString();
}

function call(partial: Partial<AlertCall> & { id: string; startedAt: string }): AlertCall {
  const startedMs = Date.parse(partial.startedAt);
  return {
    direction: "inbound",
    endedAt: Number.isFinite(startedMs) ? at(startedMs + 20_000) : null,
    summary: null,
    summarizedAt: null,
    summaryAttempts: 0,
    callerTurns: [],
    ...partial
  };
}

type RowResult = { data: unknown; error: { message: string } | null };

function makeDb(byTable: Record<string, RowResult[]>) {
  const queues: Record<string, RowResult[]> = {};
  const last: Record<string, RowResult> = {};
  for (const [table, rows] of Object.entries(byTable)) queues[table] = [...rows];
  const calls: Array<{ table: string; name: string; args: unknown[] }> = [];
  return {
    calls,
    from(table: string) {
      const queued = queues[table]?.shift();
      const result = queued ?? last[table] ?? { data: null, error: null };
      if (queued) last[table] = queued;
      const eqs: Record<string, unknown> = {};
      const builder: Record<string, unknown> = {};
      for (const name of ["select", "in", "is", "gte", "order", "limit", "or"]) {
        builder[name] = (...args: unknown[]) => {
          calls.push({ table, name, args });
          return builder;
        };
      }
      builder.eq = (...args: unknown[]) => {
        calls.push({ table, name: "eq", args });
        if (typeof args[0] === "string") eqs[args[0]] = args[1];
        return builder;
      };
      const filtered = (): RowResult => {
        const id = eqs.transcript_id;
        if (!id || !Array.isArray(result.data)) return result;
        return {
          ...result,
          data: (result.data as Array<{ transcript_id?: string }>).filter(
            (row) => row.transcript_id === undefined || row.transcript_id === id
          )
        };
      };
      builder.maybeSingle = async () => result;
      builder.then = (resolve: (value: RowResult) => unknown, reject?: (err: unknown) => unknown) =>
        Promise.resolve(filtered()).then(resolve, reject);
      return builder;
    }
  };
}

describe("resolveCallAlert", () => {
  it("quotes the earlier call where the person actually spoke, not a later silent redial", () => {
    const spokenAt = NOW - 2 * 60 * 60 * 1000;
    const silentAt = spokenAt + 12 * 60 * 1000;
    const resolved = resolveCallAlert(
      [
        call({
          id: "outbound",
          direction: "outbound",
          startedAt: at(spokenAt - 40 * 60 * 1000),
          summary: "We called Pat and left a voicemail."
        }),
        call({
          id: "silent",
          startedAt: at(silentAt),
          summary: SILENT,
          summarizedAt: at(silentAt + 60_000),
          callerTurns: []
        }),
        call({
          id: "spoken",
          startedAt: at(spokenAt),
          summary: SPOKEN,
          summarizedAt: at(spokenAt + 60_000),
          callerTurns: ["Thank you.", "Is this a real person? Please call me back tomorrow."]
        })
      ],
      NOW
    );
    expect(resolved).toEqual({ kind: "text", text: SPOKEN });
  });

  it("does not let a later hello hide an earlier call where they asked for something", () => {
    const askedAt = NOW - 30 * 60 * 1000;
    const helloAt = askedAt + 8 * 60 * 1000;
    const resolved = resolveCallAlert(
      [
        call({
          id: "hello",
          startedAt: at(helloAt),
          summary: "The caller said hello and hung up.",
          summarizedAt: at(helloAt + 60_000),
          callerTurns: ["Hello?"]
        }),
        call({
          id: "asked",
          startedAt: at(askedAt),
          summary: SPOKEN,
          summarizedAt: at(askedAt + 60_000),
          callerTurns: ["Please call me back about selling the house"]
        })
      ],
      NOW
    );
    expect(resolved).toEqual({ kind: "text", text: SPOKEN });
  });

  it("does not let a silent redial's summary hide an earlier short answer", () => {
    const answeredAt = NOW - 25 * 60 * 1000;
    const silentAt = answeredAt + 6 * 60 * 1000;
    const resolved = resolveCallAlert(
      [
        call({
          id: "silent",
          startedAt: at(silentAt),
          summary: "The transcript ended before the caller stated a request.",
          summarizedAt: at(silentAt + 60_000),
          callerTurns: []
        }),
        call({
          id: "short",
          startedAt: at(answeredAt),
          summary: "They want a callback tomorrow.",
          summarizedAt: at(answeredAt + 60_000),
          callerTurns: ["Yes", "Tomorrow"]
        })
      ],
      NOW
    );
    expect(resolved).toEqual({ kind: "text", text: "They want a callback tomorrow." });
  });

  it("still quotes a hello when that is all the caller said", () => {
    const started = NOW - 20 * 60 * 1000;
    const resolved = resolveCallAlert(
      [
        call({
          id: "only-hello",
          startedAt: at(started),
          summarizedAt: at(started + 60_000),
          summary: null,
          callerTurns: ["Hello?"]
        })
      ],
      NOW
    );
    expect(resolved.kind).toBe("text");
    if (resolved.kind !== "text") return;
    expect(resolved.text).toContain("Hello?");
  });

  it("uses the caller's words when the sweep has not written a summary", () => {
    const started = NOW - 30 * 60 * 1000;
    const resolved = resolveCallAlert(
      [
        call({
          id: "turns",
          startedAt: at(started),
          summary: null,
          callerTurns: ["later ask", "Please call me back about the house"]
        })
      ],
      NOW
    );
    expect(resolved.kind).toBe("text");
    if (resolved.kind !== "text") return;
    expect(resolved.text).toContain("Please call me back about the house");
    expect(resolved.text.startsWith("They called. They said:")).toBe(true);
  });

  it("clips a very long summary", () => {
    const started = NOW - 10 * 60 * 1000;
    const summary = `${"Pat wants a callback. ".repeat(40)}end`;
    const resolved = resolveCallAlert(
      [call({ id: "long", startedAt: at(started), summary, summarizedAt: at(started) })],
      NOW
    );
    expect(resolved.kind).toBe("text");
    if (resolved.kind !== "text") return;
    expect(resolved.text.endsWith("...")).toBe(true);
    expect(resolved.text.length).toBeLessThanOrEqual(500);
  });

  it("waits while the newest call is still open, even if an earlier call has a summary", () => {
    const resolved = resolveCallAlert(
      [
        call({
          id: "older",
          startedAt: at(NOW - 20 * 60 * 1000),
          summary: SPOKEN,
          summarizedAt: at(NOW - 19 * 60 * 1000),
          callerTurns: ["Please call me back about selling the house"]
        }),
        call({
          id: "open",
          startedAt: at(NOW - 60 * 1000),
          endedAt: null,
          summaryAttempts: 0
        })
      ],
      NOW
    );
    expect(resolved).toEqual({ kind: "wait", resumeAtMs: NOW + CALL_ALERT_POLL_MS });
  });

  it("stops waiting once the sweep finished, the attempt cap is hit, or the window passed", () => {
    const recent = at(NOW - 5 * 60 * 1000);
    const stale = at(NOW - CALL_ALERT_WAIT_MS - 1000);
    const openTooLong = at(NOW - CALL_ALERT_WAIT_MS - 1000);
    expect(
      callSummaryPending(
        call({ id: "done", startedAt: recent, summarizedAt: recent, summary: null }),
        NOW
      )
    ).toBe(false);
    expect(
      callSummaryPending(
        call({
          id: "capped",
          startedAt: recent,
          endedAt: null,
          summaryAttempts: CALL_SUMMARY_MAX_ATTEMPTS
        }),
        NOW
      )
    ).toBe(false);
    expect(
      callSummaryPending(call({ id: "old", startedAt: stale, endedAt: stale, summaryAttempts: 1 }), NOW)
    ).toBe(false);
    expect(
      callSummaryPending(
        call({ id: "hung", startedAt: openTooLong, endedAt: null, summaryAttempts: null }),
        NOW
      )
    ).toBe(false);
    expect(
      callSummaryPending(
        call({ id: "skew", startedAt: at(NOW + 30_000), endedAt: null, summaryAttempts: 0 }),
        NOW
      )
    ).toBe(false);
    expect(
      callSummaryPending(
        {
          id: "blank",
          direction: "inbound",
          startedAt: null,
          endedAt: null,
          summary: null,
          summarizedAt: null,
          summaryAttempts: 0,
          callerTurns: []
        },
        NOW
      )
    ).toBe(false);
    expect(
      callSummaryPending(call({ id: "bad-date", startedAt: "not-a-date", endedAt: null }), NOW)
    ).toBe(false);
    expect(
      resolveCallAlert(
        [call({ id: "silent-done", startedAt: recent, summarizedAt: recent, summary: null })],
        NOW
      )
    ).toEqual({ kind: "fallback" });
  });

  it("ignores outbound calls, calls outside the lookback, and a future start", () => {
    const tooOld = NOW - CALL_ALERT_LOOKBACK_MS - 60_000;
    const newestAt = NOW - 5 * 60 * 1000;
    const outsideBurst = newestAt - CALL_ALERT_BURST_MS - 60_000;
    expect(
      resolveCallAlert(
        [
          call({ id: "old", startedAt: at(tooOld), summary: SPOKEN, summarizedAt: at(tooOld) }),
          call({ id: "future", startedAt: at(NOW + 5 * 60 * 1000), summary: SPOKEN }),
          call({ id: "out", direction: "outbound", startedAt: at(NOW - 60_000), summary: "We called." }),
          call({ id: "nostart", startedAt: "not-a-date" }),
          call({ id: "missing-start", startedAt: null as unknown as string })
        ],
        NOW
      )
    ).toEqual({ kind: "fallback" });
    const resolved = resolveCallAlert(
      [
        call({
          id: "far",
          startedAt: at(outsideBurst),
          summary: "Earlier ask.",
          summarizedAt: at(outsideBurst),
          callerTurns: ["Please call me about the listing"]
        }),
        call({
          id: "near-silent",
          direction: null,
          startedAt: at(newestAt),
          summary: SILENT,
          summarizedAt: at(newestAt + 60_000)
        })
      ],
      NOW
    );
    expect(resolved).toEqual({ kind: "text", text: SILENT });
  });
});

describe("prepareOwnerAlertMessage", () => {
  it("substitutes the pipeline summary into the follow-up alert and drops the reason code", async () => {
    const spokenAt = NOW - 2 * 60 * 60 * 1000;
    const silentAt = spokenAt + 12 * 60 * 1000;
    const db = makeDb({
      contacts: [
        {
          data: { customer_e164: PHONE, alias_e164s: [ALIAS] },
          error: null
        }
      ],
      voice_call_transcripts: [
        {
          data: [
            {
              id: "silent",
              direction: "inbound",
              started_at: at(silentAt),
              ended_at: at(silentAt + 7000),
              summary: SILENT,
              summarized_at: at(silentAt + 60_000),
              summary_attempts: 1
            },
            {
              id: "spoken",
              direction: "inbound",
              started_at: at(spokenAt),
              ended_at: at(spokenAt + 15_000),
              summary: SPOKEN,
              summarized_at: at(spokenAt + 60_000),
              summary_attempts: 1
            }
          ],
          error: null
        }
      ],
      voice_call_transcript_turns: [
        {
          data: [
            { transcript_id: "spoken", content: "  Is this a real person? ", turn_index: 1 },
            { transcript_id: "spoken", content: "Please call me back tomorrow", turn_index: 0 },
            { transcript_id: "spoken", content: "One more detail about the house", turn_index: null },
            { transcript_id: "", content: "ignore", turn_index: 2 },
            { transcript_id: "spoken", content: "   ", turn_index: 3 },
            { transcript_id: "silent", content: null, turn_index: null }
          ],
          error: null
        }
      ]
    });
    const prepared = await prepareOwnerAlertMessage(db, {
      businessId: BIZ,
      vars: { phone: "+15550001111", lead_phone: PHONE },
      from: "+15550002222",
      message: AMY_TEMPLATE,
      nowMs: NOW
    });
    expect(prepared.kind).toBe("text");
    if (prepared.kind !== "text") return;
    expect(prepared.text).toContain(SPOKEN);
    expect(prepared.text).toContain("Pat Garcia");
    expect(prepared.text).not.toMatch(/\bcustomer_called\b/);
    const transcriptIn = db.calls.find(
      (call) => call.table === "voice_call_transcripts" && call.name === "in"
    );
    expect(transcriptIn?.args[1]).toEqual(expect.arrayContaining([PHONE, ALIAS]));
    const direction = db.calls.find(
      (call) => call.table === "voice_call_transcripts" && call.name === "or"
    );
    expect(String(direction?.args[0])).toContain("direction.eq.inbound");
    expect(String(direction?.args[0])).toContain("direction.is.null");
    const turnLimits = db.calls.filter(
      (call) => call.table === "voice_call_transcript_turns" && call.name === "limit"
    );
    expect(turnLimits.map((call) => call.args[0])).toEqual([24, 24]);
    const turnOrders = db.calls.filter(
      (call) => call.table === "voice_call_transcript_turns" && call.name === "order"
    );
    expect(turnOrders.every((call) => (call.args[1] as { ascending?: boolean }).ascending === false)).toBe(
      true
    );
  });

  it("quotes the later caller turn, not the greeting, when no summary exists yet", async () => {
    const started = NOW - 20 * 60 * 1000;
    const db = makeDb({
      contacts: [{ data: { customer_e164: PHONE, alias_e164s: [] }, error: null }],
      voice_call_transcripts: [
        {
          data: [
            {
              id: "open-ask",
              direction: "inbound",
              started_at: at(started),
              ended_at: at(started + 60_000),
              summary: null,
              summarized_at: at(started + 30_000),
              summary_attempts: 1
            }
          ],
          error: null
        }
      ],
      voice_call_transcript_turns: [
        {
          data: [
            { content: "Hi there", turn_index: 0 },
            { content: "Please call me back about selling the house", turn_index: 40 },
            { content: "   ", turn_index: 41 }
          ],
          error: null
        }
      ]
    });
    const prepared = await prepareOwnerAlertMessage(db, {
      businessId: BIZ,
      vars: { lead_phone: PHONE },
      message: "customer_called",
      nowMs: NOW
    });
    expect(prepared.kind).toBe("text");
    if (prepared.kind !== "text") return;
    expect(prepared.text).toContain("Please call me back about selling the house");
    expect(prepared.text).not.toMatch(/\bcustomer_called\b/);
    const asked = db.calls.find(
      (call) =>
        call.table === "voice_call_transcript_turns" &&
        call.name === "eq" &&
        call.args[0] === "transcript_id"
    );
    expect(asked?.args[1]).toBe("open-ask");
  });

  it("does not look up a call for ordinary text, a non-call reason code, or test mode", async () => {
    const db = makeDb({});
    const ordinary = await prepareOwnerAlertMessage(db, {
      businessId: BIZ,
      vars: { lead_phone: PHONE },
      message: "Pat asked for a callback tomorrow.",
      nowMs: NOW
    });
    expect(ordinary).toEqual({ kind: "text", text: "Pat asked for a callback tomorrow." });
    const other = await prepareOwnerAlertMessage(db, {
      businessId: BIZ,
      vars: { lead_phone: PHONE },
      message: 'They said: "no_reply"',
      nowMs: NOW
    });
    expect(other).toEqual({ kind: "text", text: 'They said: "they did not reply"' });
    const skipped = await prepareOwnerAlertMessage(db, {
      businessId: BIZ,
      vars: { lead_phone: PHONE },
      message: AMY_TEMPLATE,
      skipLookup: true
    });
    expect(skipped.kind).toBe("text");
    if (skipped.kind !== "text") return;
    expect(skipped.text).toContain(CALL_ALERT_MISSING);
    expect(db.calls).toHaveLength(0);
  });

  it("reads a formatted lead number from the step phone or the known lead vars", async () => {
    const formatted = makeDb({
      contacts: [{ data: null, error: null }],
      voice_call_transcripts: [{ data: [], error: null }]
    });
    await prepareOwnerAlertMessage(formatted, {
      businessId: BIZ,
      vars: { lead_phone: "(480) 555-0100", team_phone: "+15550001111" },
      phone: "not a number",
      message: "customer_called",
      nowMs: NOW
    });
    const lookedUp = formatted.calls.find(
      (call) => call.table === "voice_call_transcripts" && call.name === "in"
    );
    expect(lookedUp?.args[1]).toEqual(["+14805550100"]);

    const explicit = makeDb({
      contacts: [{ data: null, error: null }],
      voice_call_transcripts: [{ data: [], error: null }]
    });
    await prepareOwnerAlertMessage(explicit, {
      businessId: BIZ,
      vars: { lead_phone: "+15550001111" },
      phone: "(480) 555-0199",
      message: "customer_called",
      nowMs: NOW
    });
    const preferred = explicit.calls.find(
      (call) => call.table === "voice_call_transcripts" && call.name === "in"
    );
    expect(preferred?.args[1]).toEqual(["+14805550199"]);

    const undialable = makeDb({});
    const missed = await prepareOwnerAlertMessage(undialable, {
      businessId: BIZ,
      vars: { note: "hi", callback_phone: "x" },
      phone: "nope",
      message: "customer_called",
      nowMs: NOW
    });
    expect(missed).toEqual({ kind: "text", text: CALL_ALERT_MISSING });
    expect(undialable.calls).toHaveLength(0);
  });

  it("uses the triggering phone when the run has no lead phone, and gives up when neither is dialable", async () => {
    const db = makeDb({
      contacts: [{ data: null, error: { message: "down" } }],
      voice_call_transcripts: [{ data: null, error: null }]
    });
    const fromTrigger = await prepareOwnerAlertMessage(db, {
      businessId: BIZ,
      vars: { lead_phone: "none" },
      from: ` ${PHONE} `,
      message: "customer_called",
      nowMs: NOW
    });
    expect(fromTrigger).toEqual({ kind: "text", text: CALL_ALERT_MISSING });
    expect(db.calls.some((call) => call.table === "voice_call_transcripts")).toBe(true);

    const none = await prepareOwnerAlertMessage(makeDb({}), {
      businessId: BIZ,
      vars: { lead_name: "Pat" },
      from: 12,
      message: "customer_called",
      nowMs: NOW
    });
    expect(none).toEqual({ kind: "text", text: CALL_ALERT_MISSING });
  });

  it("waits when the call is in progress and falls back when the read fails", async () => {
    const waiting = makeDb({
      contacts: [{ data: { customer_e164: PHONE, alias_e164s: [] }, error: null }],
      voice_call_transcripts: [
        {
          data: [
            {
              id: "open",
              direction: "inbound",
              started_at: at(NOW - 30_000),
              ended_at: null,
              summary: null,
              summarized_at: null,
              summary_attempts: 1
            }
          ],
          error: null
        }
      ],
      voice_call_transcript_turns: [{ data: null, error: null }]
    });
    const pending = await prepareOwnerAlertMessage(waiting, {
      businessId: BIZ,
      vars: { lead_phone: PHONE },
      message: "customer_called",
      nowMs: NOW
    });
    expect(pending).toEqual({ kind: "wait", resumeAtMs: NOW + CALL_ALERT_POLL_MS });

    const errored = makeDb({
      contacts: [{ data: null, error: null }],
      voice_call_transcripts: [{ data: null, error: { message: "db" } }]
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = await prepareOwnerAlertMessage(errored, {
      businessId: BIZ,
      vars: { lead_phone: PHONE },
      message: "customer_called",
      nowMs: NOW
    });
    expect(failed).toEqual({ kind: "text", text: CALL_ALERT_MISSING });

    const turnFail = makeDb({
      contacts: [{ data: null, error: null }],
      voice_call_transcripts: [
        {
          data: [
            {
              id: "spoke",
              direction: "inbound",
              started_at: at(NOW - 10 * 60 * 1000),
              ended_at: at(NOW - 9 * 60 * 1000),
              summary: SPOKEN,
              summarized_at: at(NOW - 9 * 60 * 1000),
              summary_attempts: 1
            }
          ],
          error: null
        }
      ],
      voice_call_transcript_turns: [{ data: null, error: { message: "turns down" } }]
    });
    const still = await prepareOwnerAlertMessage(turnFail, {
      businessId: BIZ,
      vars: { lead_phone: PHONE },
      message: "customer_called",
      nowMs: NOW
    });
    expect(still).toEqual({ kind: "text", text: SPOKEN });

    const thrown = {
      from() {
        throw new Error("boom");
      }
    };
    const caught = await prepareOwnerAlertMessage(thrown, {
      businessId: BIZ,
      vars: { lead_phone: PHONE },
      message: "customer_called",
      nowMs: NOW
    });
    expect(caught).toEqual({ kind: "text", text: CALL_ALERT_MISSING });
    errSpy.mockRestore();
  });
});
