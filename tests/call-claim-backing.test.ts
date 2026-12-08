import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock the residency reads so the evidence helper's vps-box arm is
// coverable without a live box (same pattern as tests/contact-context.test.ts).
vi.mock("../supabase/functions/_shared/residency", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../supabase/functions/_shared/residency")>();
  return {
    ...actual,
    edgeIsVpsReadMode: vi.fn(),
    edgeReadMovedRowsOrNull: vi.fn()
  };
});

import {
  edgeIsVpsReadMode,
  edgeReadMovedRowsOrNull
} from "../supabase/functions/_shared/residency";
import { STOP_SUFFIX } from "../supabase/functions/_shared/ai_flows/compliance";
import {
  CALL_CLAIM_RECENT_MINUTES,
  guardLeadOutboundSms,
  hasCallClaimBacking,
  leadAskedForCall,
  smsBodyCallClaim
} from "../supabase/functions/_shared/sms_outbound_guard";

/**
 * Call-claim guard (Joseph Fellenz, Amy Laidlaw, Dec 3 2026): after Joseph
 * texted "No response?" the coworker told him Amy was stepping in right now
 * to give him a call directly. No platform call to him was placed or
 * scheduled at that time. A lead must never be told someone called, is
 * calling, or will call unless a real call record, scheduled task, booking,
 * or agreed-callback to-do backs it.
 */

const BIZ = "biz-call-claim";
const LEAD = "+14802988069";
const JOSEPH_LINE = "Amy is stepping in right now to give you a call directly.";

type ReadResult = { data: unknown; error: { message: string } | null };

function chain(result: ReadResult | "throw" | "throw-string") {
  const settle = () => {
    if (result === "throw") throw new Error("down");
    if (result === "throw-string") throw "down";
    return result;
  };
  const api: Record<string, (...args: unknown[]) => unknown> = {};
  for (const m of ["select", "eq", "in", "gte", "is", "or", "ilike", "order", "limit"]) {
    api[m] = (..._args: unknown[]) => api;
  }
  api["maybeSingle"] = () => Promise.resolve().then(settle);
  // A thenable's `then` must call reject when the settle throws, or the
  // await never settles (the return value of `then` is ignored by await).
  api["then"] = (...args: unknown[]) => {
    const [resolve, reject] = args as [
      (v: unknown) => unknown,
      ((reason: unknown) => unknown) | undefined
    ];
    return Promise.resolve()
      .then(settle)
      .then(resolve, reject);
  };
  return api;
}

function db(tables: Record<string, ReadResult | "throw" | "throw-string">) {
  return {
    from(table: string) {
      return chain(tables[table] ?? { data: [], error: null });
    }
  };
}

/** Fake client that records every query-builder call per table. */
function capturingDb(
  captures: Array<{ table: string; method: string; args: unknown[] }>,
  results: Record<string, ReadResult>
) {
  return {
    from(table: string) {
      const api: Record<string, (...args: unknown[]) => unknown> = {};
      for (const m of ["select", "eq", "in", "gte", "is", "or", "ilike", "limit"]) {
        api[m] = (...args: unknown[]) => {
          captures.push({ table, method: m, args });
          return api;
        };
      }
      api["maybeSingle"] = () => Promise.resolve(results[table] ?? { data: [], error: null });
      api["then"] = (...args: unknown[]) => {
        const [resolve] = args as [(v: unknown) => unknown];
        return Promise.resolve(results[table] ?? { data: [], error: null }).then(resolve);
      };
      return api;
    }
  };
}

beforeEach(() => {
  vi.mocked(edgeIsVpsReadMode).mockResolvedValue(false);
  vi.mocked(edgeReadMovedRowsOrNull).mockResolvedValue(null);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("smsBodyCallClaim", () => {
  it("catches the Joseph line, with or without the owner's name supplied", () => {
    expect(smsBodyCallClaim(JOSEPH_LINE, { personNames: ["Amy"] })).toBe("call_claim");
    expect(smsBodyCallClaim(JOSEPH_LINE)).toBe("call_claim");
  });

  it("catches will-call, is-calling, and going-to-call promises", () => {
    expect(smsBodyCallClaim("The owner will call you tomorrow.")).toBe("call_claim");
    expect(smsBodyCallClaim("I will call you at 3pm.")).toBe("call_claim");
    expect(smsBodyCallClaim("I'll call you back.")).toBe("call_claim");
    expect(smsBodyCallClaim("Someone from the team will call you.")).toBe("call_claim");
    expect(smsBodyCallClaim("He is calling you right now.")).toBe("call_claim");
    expect(smsBodyCallClaim("I am going to call you.")).toBe("call_claim");
    expect(smsBodyCallClaim("We will give you a call tomorrow.")).toBe("call_claim");
  });

  it("catches named call promises when the name is supplied", () => {
    expect(smsBodyCallClaim("Amy will call you tomorrow.", { personNames: ["Amy"] })).toBe(
      "call_claim"
    );
    expect(smsBodyCallClaim("Amy will give you a call.", { personNames: ["Amy"] })).toBe(
      "call_claim"
    );
    expect(smsBodyCallClaim("Expect a call from Amy tomorrow.", { personNames: ["Amy"] })).toBe(
      "call_claim"
    );
  });

  it("catches past-tense claims that someone already called", () => {
    expect(smsBodyCallClaim("I called you earlier today.")).toBe("call_claim");
    expect(smsBodyCallClaim("We tried calling you this morning.")).toBe("call_claim");
    expect(smsBodyCallClaim("Amy called you yesterday.", { personNames: ["Amy"] })).toBe(
      "call_claim"
    );
  });

  it("does not match requests, questions, invitations, or negations", () => {
    expect(smsBodyCallClaim("Please call me when you can.")).toBeNull();
    expect(smsBodyCallClaim("Can you call me back?")).toBeNull();
    expect(smsBodyCallClaim("Call us at 555-1234.")).toBeNull();
    expect(smsBodyCallClaim("Amy will not call you.", { personNames: ["Amy"] })).toBeNull();
    expect(smsBodyCallClaim("I won't call you.")).toBeNull();
    expect(smsBodyCallClaim("Give me a call tomorrow.")).toBeNull();
    expect(smsBodyCallClaim("You can call Amy at 555-1234.", { personNames: ["Amy"] })).toBeNull();
    expect(smsBodyCallClaim("Thanks for calling.")).toBeNull();
    expect(smsBodyCallClaim("Should I give you a call tomorrow?")).toBeNull();
    expect(smsBodyCallClaim("Would you like me to call you?")).toBeNull();
    expect(smsBodyCallClaim("I will text you tomorrow.")).toBeNull();
    expect(smsBodyCallClaim("")).toBeNull();
  });

  it("does not match negated bare call patterns", () => {
    // The bare patterns have no auxiliary to break on, so they need a
    // negation check that only counts a negation directly governing the
    // phrase (see GOVERNED_NEGATION_BEFORE).
    expect(smsBodyCallClaim("Don't expect a call from us.")).toBeNull();
    expect(smsBodyCallClaim("I'm not stepping in to give you a call.")).toBeNull();
    expect(smsBodyCallClaim("Never expect a call from us.")).toBeNull();
    // A negation that governs the bare phrase through filler words
    // (Bugbot, "Bare negation misses real denials").
    expect(smsBodyCallClaim("I'm not currently stepping in to give you a call.")).toBeNull();
    expect(smsBodyCallClaim("No one is stepping in to give you a call.")).toBeNull();
    expect(smsBodyCallClaim("Nobody is stepping in to give you a call.")).toBeNull();
    expect(
      smsBodyCallClaim("We are not currently stepping in to give you a call.")
    ).toBeNull();
    expect(smsBodyCallClaim("We're not yet stepping in to give you a call.")).toBeNull();
    // Unnegated bare patterns still match.
    expect(smsBodyCallClaim("Expect a call from Amy tomorrow.", { personNames: ["Amy"] })).toBe(
      "call_claim"
    );
    expect(smsBodyCallClaim(JOSEPH_LINE, { personNames: ["Amy"] })).toBe("call_claim");
  });

  it("does not let a courtesy no suppress a bare call pattern", () => {
    // A courtesy "no" ("no worries", "no problem", "no rush") does not
    // govern the claim, so the bare pattern still matches.
    expect(
      smsBodyCallClaim("No worries, Amy is stepping in to give you a call.", {
        personNames: ["Amy"]
      })
    ).toBe("call_claim");
    expect(
      smsBodyCallClaim("No problem, expect a call from Amy tomorrow.", {
        personNames: ["Amy"]
      })
    ).toBe("call_claim");
    expect(
      smsBodyCallClaim("No rush, Amy is stepping in to give you a call.", {
        personNames: ["Amy"]
      })
    ).toBe("call_claim");
    // A negation that directly governs the phrase still suppresses it.
    expect(smsBodyCallClaim("I won't expect a call from Amy.", { personNames: ["Amy"] })).toBeNull();
    expect(
      smsBodyCallClaim("Amy is not stepping in to give you a call.", { personNames: ["Amy"] })
    ).toBeNull();
    expect(smsBodyCallClaim("We will not expect a call from you.")).toBeNull();
  });

  it("does not match calls addressed to someone else or conditional offers", () => {
    expect(smsBodyCallClaim("I can call the vendor.")).toBeNull();
    expect(smsBodyCallClaim("Amy will call the supplier.", { personNames: ["Amy"] })).toBeNull();
    expect(smsBodyCallClaim("She is calling the supplier right now.")).toBeNull();
    expect(smsBodyCallClaim("I am going to call the vendor.")).toBeNull();
    expect(smsBodyCallClaim("I called the vendor.")).toBeNull();
    expect(smsBodyCallClaim("We can call you if you'd like.")).toBeNull();
    expect(smsBodyCallClaim("We will call you if you want.")).toBeNull();
    // Addressed to the lead, unconditional, still match.
    expect(smsBodyCallClaim("I will call you tomorrow.")).toBe("call_claim");
    expect(smsBodyCallClaim("I'll call back.")).toBe("call_claim");
    expect(smsBodyCallClaim("He is calling you right now.")).toBe("call_claim");
    expect(smsBodyCallClaim("We will call you if you don't answer.")).toBe("call_claim");
  });
});

describe("leadAskedForCall", () => {
  it("catches explicit requests for the business to call the lead", () => {
    expect(leadAskedForCall("Can you call me at 3pm?")).toBe(true);
    expect(leadAskedForCall("Please call me at 3.")).toBe(true);
    expect(leadAskedForCall("Call me back tomorrow.")).toBe(true);
    expect(leadAskedForCall("Call me later.")).toBe(true);
    expect(leadAskedForCall("Will you call me?")).toBe(true);
    expect(leadAskedForCall("You can call me anytime.")).toBe(true);
    expect(leadAskedForCall("Give me a call when you're free.")).toBe(true);
    expect(leadAskedForCall("I need a call.")).toBe(true);
    expect(leadAskedForCall("I want a call tomorrow.")).toBe(true);
    expect(leadAskedForCall("Can I get a call back tomorrow?")).toBe(true);
    expect(leadAskedForCall("Can I get a callback tomorrow?")).toBe(true);
  });

  it("finds the request in a later sentence", () => {
    expect(leadAskedForCall("Hi, I saw your listing. Call me at 3pm please.")).toBe(true);
    expect(leadAskedForCall("I'll call you at 3pm. Can you call me back if I miss you?")).toBe(
      true
    );
  });

  it("does not match the lead calling the business", () => {
    expect(leadAskedForCall("I'll call you at 3pm.")).toBe(false);
    expect(leadAskedForCall("I will call you again when I'm ready.")).toBe(false);
    expect(leadAskedForCall("I can call you tomorrow.")).toBe(false);
  });

  it("does not match refusals of calls", () => {
    expect(leadAskedForCall("Don't call me.")).toBe(false);
    expect(leadAskedForCall("Do not call me.")).toBe(false);
    expect(leadAskedForCall("Never call me again.")).toBe(false);
    expect(leadAskedForCall("Stop calling me.")).toBe(false);
  });

  it("does not match non-call messages", () => {
    expect(leadAskedForCall("No response?")).toBe(false);
    expect(leadAskedForCall("Can you text me the details?")).toBe(false);
    expect(leadAskedForCall("Thanks for calling.")).toBe(false);
    expect(leadAskedForCall("")).toBe(false);
  });

  it("keeps the request when the refusal attaches to something else", () => {
    expect(leadAskedForCall("Don't text me, call me.")).toBe(true);
  });

  it("does not match the lead calling us back or refusing a callback", () => {
    expect(leadAskedForCall("I'll call back.")).toBe(false);
    expect(leadAskedForCall("I'll callback.")).toBe(false);
    expect(leadAskedForCall("I will call back tomorrow.")).toBe(false);
    expect(leadAskedForCall("No callback.")).toBe(false);
    expect(leadAskedForCall("Don't callback.")).toBe(false);
    expect(leadAskedForCall("I don't want a callback.")).toBe(false);
    // The open form counts too ("no call back", "I don't want a call
    // back"): the exclusions must use call\s?back, not callback only.
    expect(leadAskedForCall("No call back.")).toBe(false);
    expect(leadAskedForCall("Don't call back.")).toBe(false);
    expect(leadAskedForCall("I don't want a call back.")).toBe(false);
    expect(leadAskedForCall("Never call back.")).toBe(false);
    // Real requests still match.
    expect(leadAskedForCall("Call me back tomorrow.")).toBe(true);
    expect(leadAskedForCall("Can I get a callback tomorrow?")).toBe(true);
  });
});

describe("hasCallClaimBacking", () => {
  it("counts an upcoming booking as backing without touching the database", async () => {
    const client = db({});
    expect(
      await hasCallClaimBacking(client, {
        businessId: BIZ,
        contactE164: LEAD,
        hasUpcomingBooking: true
      })
    ).toBe(true);
  });

  it("counts a recent call transcript as backing", async () => {
    const out = await hasCallClaimBacking(
      db({ voice_call_transcripts: { data: [{ id: "t1" }], error: null } }),
      { businessId: BIZ, contactE164: LEAD }
    );
    expect(out).toBe(true);
  });

  it("counts a just-placed outbound dial as backing", async () => {
    const out = await hasCallClaimBacking(
      db({ voice_outbound_dial_log: { data: [{ id: "d1" }], error: null } }),
      { businessId: BIZ, contactE164: LEAD }
    );
    expect(out).toBe(true);
  });

  it("counts an open agreed-callback to-do as backing", async () => {
    const out = await hasCallClaimBacking(
      db({
        contacts: { data: { id: "c1" }, error: null },
        todos: { data: [{ id: "todo1" }], error: null }
      }),
      { businessId: BIZ, contactE164: LEAD }
    );
    expect(out).toBe(true);
  });

  it("counts the lead's own request this turn as backing without touching the database", async () => {
    const client = db({});
    expect(
      await hasCallClaimBacking(client, {
        businessId: BIZ,
        contactE164: LEAD,
        leadAskedForCallThisTurn: true
      })
    ).toBe(true);
    expect(vi.mocked(edgeReadMovedRowsOrNull)).not.toHaveBeenCalled();
  });

  it("returns false when nothing backs the claim", async () => {
    const out = await hasCallClaimBacking(db({}), { businessId: BIZ, contactE164: LEAD });
    expect(out).toBe(false);
  });

  it("fails closed when a backing read errors", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const out = await hasCallClaimBacking(db({ voice_call_transcripts: "throw" }), {
        businessId: BIZ,
        contactE164: LEAD
      });
      expect(out).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("fails closed when backing reads return error results", async () => {
    const out = await hasCallClaimBacking(
      db({
        voice_call_transcripts: { data: null, error: { message: "boom" } },
        voice_outbound_dial_log: { data: null, error: { message: "boom" } },
        contacts: { data: null, error: { message: "boom" } }
      }),
      { businessId: BIZ, contactE164: LEAD }
    );
    expect(out).toBe(false);
  });

  it("fails closed when backing reads return null data", async () => {
    const out = await hasCallClaimBacking(
      db({
        voice_call_transcripts: { data: null, error: null },
        voice_outbound_dial_log: { data: null, error: null },
        contacts: { data: null, error: null }
      }),
      { businessId: BIZ, contactE164: LEAD }
    );
    expect(out).toBe(false);
  });

  it("fails closed when the dial read throws", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const out = await hasCallClaimBacking(db({ voice_outbound_dial_log: "throw" }), {
        businessId: BIZ,
        contactE164: LEAD
      });
      expect(out).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("fails closed when a backing read throws a non-Error", async () => {
    // The catch logs String(err) for a non-Error throw; each arm needs
    // one, or the coverage gate drops below 100%.
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        await hasCallClaimBacking(db({ voice_call_transcripts: "throw-string" }), {
          businessId: BIZ,
          contactE164: LEAD
        })
      ).toBe(false);
      expect(
        await hasCallClaimBacking(db({ voice_outbound_dial_log: "throw-string" }), {
          businessId: BIZ,
          contactE164: LEAD
        })
      ).toBe(false);
      expect(
        await hasCallClaimBacking(
          db({
            contacts: { data: { id: "c1" }, error: null },
            todos: "throw-string"
          }),
          { businessId: BIZ, contactE164: LEAD }
        )
      ).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("fails closed when the to-do read throws", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const out = await hasCallClaimBacking(
        db({
          contacts: { data: { id: "c1" }, error: null },
          todos: "throw"
        }),
        { businessId: BIZ, contactE164: LEAD }
      );
      expect(out).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("fails closed when the to-do read returns an error result", async () => {
    const out = await hasCallClaimBacking(
      db({
        contacts: { data: { id: "c1" }, error: null },
        todos: { data: null, error: { message: "boom" } }
      }),
      { businessId: BIZ, contactE164: LEAD }
    );
    expect(out).toBe(false);
  });

  it("falls through to the to-do when the vps dial log is empty", async () => {
    vi.mocked(edgeIsVpsReadMode).mockResolvedValue(true);
    vi.mocked(edgeReadMovedRowsOrNull)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const out = await hasCallClaimBacking(
      db({
        contacts: { data: { id: "c1" }, error: null },
        todos: { data: [{ id: "todo1" }], error: null }
      }),
      { businessId: BIZ, contactE164: LEAD }
    );
    expect(out).toBe(true);
  });

  it("reads call records from the box for a vps tenant", async () => {
    vi.mocked(edgeIsVpsReadMode).mockResolvedValue(true);
    vi.mocked(edgeReadMovedRowsOrNull).mockResolvedValue([{ id: "t1" }]);
    const out = await hasCallClaimBacking(db({}), { businessId: BIZ, contactE164: LEAD });
    expect(out).toBe(true);
    expect(vi.mocked(edgeReadMovedRowsOrNull).mock.calls[0][2]).toMatchObject({
      table: "voice_call_transcripts"
    });
  });

  it("falls through to the dial log when the vps transcript read finds nothing", async () => {
    vi.mocked(edgeIsVpsReadMode).mockResolvedValue(true);
    vi.mocked(edgeReadMovedRowsOrNull)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "d1" }]);
    const out = await hasCallClaimBacking(db({}), { businessId: BIZ, contactE164: LEAD });
    expect(out).toBe(true);
    expect(vi.mocked(edgeReadMovedRowsOrNull).mock.calls[1][2]).toMatchObject({
      table: "voice_outbound_dial_log"
    });
  });

  it("fails closed when a vps box read returns null", async () => {
    vi.mocked(edgeIsVpsReadMode).mockResolvedValue(true);
    vi.mocked(edgeReadMovedRowsOrNull).mockResolvedValue(null);
    const out = await hasCallClaimBacking(db({}), { businessId: BIZ, contactE164: LEAD });
    expect(out).toBe(false);
  });

  it("the just-placed window is one hour", () => {
    expect(CALL_CLAIM_RECENT_MINUTES).toBe(60);
  });

  it("quotes the ISO timestamp in the transcript .or() filter", async () => {
    const captures: Array<{ table: string; method: string; args: unknown[] }> = [];
    const out = await hasCallClaimBacking(capturingDb(captures, {}), {
      businessId: BIZ,
      contactE164: LEAD
    });
    expect(out).toBe(false);
    const orCall = captures.find(
      (c) => c.table === "voice_call_transcripts" && c.method === "or"
    );
    expect(orCall).toBeDefined();
    const filter = String(orCall?.args[0]);
    expect(filter).toContain("status.eq.in_progress");
    // The ISO timestamp carries . and : which break the PostgREST filter
    // grammar unquoted, so it must be double-quoted (same as
    // missedCallbackDueOrFilter in src/lib/missed-callback/reminders.ts).
    expect(filter).toMatch(/created_at\.gte\."[^"]+"/);
  });

  it("logs a transcript query error instead of silently returning empty", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const out = await hasCallClaimBacking(
        db({ voice_call_transcripts: { data: null, error: { message: "bad or filter" } } }),
        { businessId: BIZ, contactE164: LEAD }
      );
      expect(out).toBe(false);
      expect(err).toHaveBeenCalledWith(
        expect.stringContaining("voice_call_transcripts"),
        expect.stringContaining("bad or filter")
      );
    } finally {
      err.mockRestore();
    }
  });

  it("only counts an [agreed-callback] to-do, not any to-do titled Call ...", async () => {
    const captures: Array<{ table: string; method: string; args: unknown[] }> = [];
    const out = await hasCallClaimBacking(
      capturingDb(captures, {
        contacts: { data: { id: "c1" }, error: null },
        todos: { data: [{ id: "todo1" }], error: null }
      }),
      { businessId: BIZ, contactE164: LEAD }
    );
    expect(out).toBe(true);
    // A to-do merely titled "Call ..." must not count: the marker lives in
    // details (see recordAgreedCallback), so the query filters details only.
    const todoOr = captures.find((c) => c.table === "todos" && c.method === "or");
    expect(todoOr).toBeUndefined();
    const ilike = captures.find((c) => c.table === "todos" && c.method === "ilike");
    expect(ilike?.args).toEqual(["details", "%[agreed-callback]%"]);
  });
});

describe("guardLeadOutboundSms call-claim refusal", () => {
  it("refuses the Joseph line with no backing", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: BIZ,
      toE164: LEAD,
      body: JOSEPH_LINE,
      personNames: ["Amy"]
    });
    expect(out).toEqual({ ok: false, reason: "call_claim" });
  });

  it("sends a first-time callback reply when the lead asked for a call this turn", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: BIZ,
      toE164: LEAD,
      body: "I'll call you at 3pm.",
      leadAskedForCallThisTurn: true
    });
    expect(out).toEqual({ ok: true, text: `I'll call you at 3pm. ${STOP_SUFFIX}` });
  });

  it("sends the prompt-line wording when the lead asked for a call this turn", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: BIZ,
      toE164: LEAD,
      body: "Someone from the team will call you at 3pm.",
      leadAskedForCallThisTurn: true
    });
    expect(out).toEqual({
      ok: true,
      text: `Someone from the team will call you at 3pm. ${STOP_SUFFIX}`
    });
  });

  it("still refuses the Joseph line when the lead asked for no call this turn", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: BIZ,
      toE164: LEAD,
      body: JOSEPH_LINE,
      leadAskedForCallThisTurn: false,
      personNames: ["Amy"]
    });
    expect(out).toEqual({ ok: false, reason: "call_claim" });
  });

  it("sends a will-call text when a booking is on file", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: BIZ,
      toE164: LEAD,
      body: "Amy will call you at 3pm tomorrow.",
      hasUpcomingBooking: true,
      personNames: ["Amy"]
    });
    expect(out).toEqual({ ok: true, text: `Amy will call you at 3pm tomorrow. ${STOP_SUFFIX}` });
  });

  it("sends the Joseph line when a recent call record backs it", async () => {
    const out = await guardLeadOutboundSms(
      db({ voice_call_transcripts: { data: [{ id: "t1" }], error: null } }),
      { businessId: BIZ, toE164: LEAD, body: JOSEPH_LINE, personNames: ["Amy"] }
    );
    expect(out).toEqual({ ok: true, text: `${JOSEPH_LINE} ${STOP_SUFFIX}` });
  });

  it("sends the Joseph line when an agreed-callback to-do backs it", async () => {
    const out = await guardLeadOutboundSms(
      db({
        contacts: { data: { id: "c1" }, error: null },
        todos: { data: [{ id: "todo1" }], error: null }
      }),
      { businessId: BIZ, toE164: LEAD, body: JOSEPH_LINE, personNames: ["Amy"] }
    );
    expect(out).toEqual({ ok: true, text: `${JOSEPH_LINE} ${STOP_SUFFIX}` });
  });

  it("skips the check for an internal recipient (skipFooter)", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: BIZ,
      toE164: LEAD,
      body: JOSEPH_LINE,
      skipFooter: true,
      personNames: ["Amy"]
    });
    expect(out).toEqual({ ok: true, text: JOSEPH_LINE });
  });

  it("sends a body with no call claim without reading call backing evidence", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: BIZ,
      toE164: LEAD,
      body: "See you tomorrow."
    });
    expect(out).toEqual({ ok: true, text: `See you tomorrow. ${STOP_SUFFIX}` });
    // The footer history read is the only box read here: no call-claim
    // evidence lookup ran for a body that makes no call claim.
    expect(vi.mocked(edgeReadMovedRowsOrNull)).not.toHaveBeenCalled();
  });

  it("requires backing for every recipient of a group text", async () => {
    const both = await guardLeadOutboundSms(
      db({ voice_call_transcripts: { data: [{ id: "t1" }], error: null } }),
      { businessId: BIZ, toE164: [LEAD, "+15552220000"], body: JOSEPH_LINE }
    );
    expect(both.ok).toBe(true);

    // The fake answers the same canned rows for both recipients, so a mixed
    // outcome needs a client that only backs the first number.
    const mixed = {
      from(table: string) {
        if (table === "voice_call_transcripts") {
          let inValues: unknown[] = [];
          const api: Record<string, (...args: unknown[]) => unknown> = {};
          api["select"] = () => api;
          api["eq"] = () => api;
          api["in"] = (...args: unknown[]) => {
            const values = args[1];
            inValues = Array.isArray(values) ? values : [];
            return api;
          };
          api["is"] = () => api;
          api["or"] = () => api;
          api["limit"] = () => ({
            then: (resolve: (v: unknown) => unknown) =>
              Promise.resolve({
                data: inValues.includes(LEAD) ? [{ id: "t1" }] : [],
                error: null
              }).then(resolve)
          });
          return api;
        }
        return chain({ data: [], error: null });
      }
    };
    const out = await guardLeadOutboundSms(mixed, {
      businessId: BIZ,
      toE164: [LEAD, "+15552220000"],
      body: JOSEPH_LINE
    });
    expect(out).toEqual({ ok: false, reason: "call_claim" });
  });
});
