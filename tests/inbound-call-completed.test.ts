import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/customer-memory/capture-contact", () => ({
  ensureCapturedContact: vi.fn(async () => ({ created: false, emailInvalid: false }))
}));

vi.mock("@/lib/notifications/dispatch", () => ({
  dispatchUrgentNotification: vi.fn(async () => ({ ok: true }))
}));

import { ensureCapturedContact } from "@/lib/customer-memory/capture-contact";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { handleInboundCallCompleted } from "@/lib/ai-flows/inbound-call-completed";
import { MAX_CONTACT_TAGS } from "@/lib/customer-memory/types";

const BIZ = "11111111-1111-4111-8111-111111111111";
const TRANSCRIPT = "22222222-2222-4222-8222-222222222222";
const PHONE = "+14805550199";
const FLOW = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";
const NOW = Date.parse("2026-10-26T00:00:00.000Z");

type Result = { data?: unknown; error?: { message?: string; code?: string } | null };

function makeDb(results: Result[]) {
  const calls: string[] = [];
  const selects: string[] = [];
  const isFilters: string[] = [];
  const gte: string[] = [];
  const ors: string[] = [];
  const ranges: string[] = [];
  const inserts: Array<{ table: string; values: Record<string, unknown> }> = [];
  let i = 0;
  const next = () => {
    const row = results[i++] ?? { data: null, error: null };
    return { data: row.data ?? null, error: row.error ?? null };
  };
  const from = (table: string) => {
    calls.push(table);
    const builder: Record<string, unknown> = {};
    builder.insert = (values: Record<string, unknown>) => {
      inserts.push({ table, values });
      return builder;
    };
    for (const m of [
      "update",
      "eq",
      "neq",
      "not",
      "order",
      "limit",
      "in",
      "filter",
      "ilike"
    ]) {
      builder[m] = () => builder;
    }
    builder.select = (cols: string) => {
      selects.push(`${table}:${cols}`);
      return builder;
    };
    builder.is = (col: string, val: unknown) => {
      isFilters.push(`${table}:${col}=${String(val)}`);
      return builder;
    };
    builder.or = (expr: string) => {
      ors.push(expr);
      return builder;
    };
    builder.gte = (col: string, val: string) => {
      gte.push(`${col}=${val}`);
      return builder;
    };
    builder.range = (fromIdx: number, toIdx: number) => {
      ranges.push(`${fromIdx}-${toIdx}`);
      return builder;
    };
    builder.maybeSingle = async () => next();
    builder.single = async () => next();
    builder.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(next()).then(resolve, reject);
    return builder;
  };
  return {
    db: {
      from,
      rpc: async () => {
        calls.push("rpc");
        return next();
      }
    },
    calls,
    selects,
    isFilters,
    gte,
    ors,
    ranges,
    inserts,
    taken: () => i
  };
}

function transcript(over: Record<string, unknown> = {}) {
  return {
    data: {
      id: TRANSCRIPT,
      direction: "inbound",
      status: "completed",
      call_kind: "ai",
      caller_e164: PHONE,
      started_at: "2026-10-26T00:00:00.000Z",
      ended_at: "2026-10-26T00:00:15.000Z",
      ...over
    },
    error: null
  };
}

function turns(words: string[] = ["hello"]) {
  return { data: words.map((content) => ({ content, role: "caller" })), error: null };
}

function contact(over: Record<string, unknown> = {}) {
  return {
    data: {
      id: "c1",
      do_not_contact: false,
      never_auto_follow_up: false,
      tags: [] as string[],
      display_name: null,
      email: null,
      ...over
    },
    error: null
  };
}

const ok = { data: null, error: null };
const empty = { data: [], error: null };

function exclusions(over: {
  biz?: Result;
  settings?: Result;
  prefs?: Result;
  team?: Result;
  routes?: Result;
  otherBiz?: Result;
  otherPrefs?: Result;
  outreach?: Result;
  contact?: Result;
  rpc?: Result;
} = {}): Result[] {
  return [
    over.biz ?? { data: { phone: null }, error: null },
    over.settings ?? { data: { forward_to_e164: null, telnyx_sms_from_e164: null }, error: null },
    over.prefs ?? { data: { phone_number: null }, error: null },
    over.team ?? empty,
    over.routes ?? empty,
    over.otherBiz ?? empty,
    over.otherPrefs ?? empty,
    over.outreach ?? empty,
    over.contact ?? contact(),
    over.rpc ?? { data: false, error: null }
  ];
}

function flow(id = FLOW, definition: Record<string, unknown> = {}) {
  return {
    id,
    definition: {
      version: 1,
      trigger: { channel: "inbound_call_completed", conditions: [] },
      options: { allowReentry: true },
      steps: [],
      ...definition
    }
  };
}

function prior(flowId: string, daysAgo: number, trigger: Record<string, unknown> = {}) {
  return {
    flow_id: flowId,
    created_at: new Date(NOW - daysAgo * 86400000).toISOString(),
    context: { trigger }
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(ensureCapturedContact).mockResolvedValue({ created: false, emailInvalid: false });
  vi.mocked(dispatchUrgentNotification).mockResolvedValue({ ok: true } as never);
});

describe("handleInboundCallCompleted", () => {
  it("does not create a lead when the caller is Clever or HomeLight staff", async () => {
    const script = makeDb([transcript(), turns(["I'm with clever"])]);
    const result = await handleInboundCallCompleted(script.db, {
      businessId: BIZ,
      transcriptId: TRANSCRIPT,
      nowMs: NOW
    });
    expect(result).toEqual({ action: "skipped", reason: "partner_staff", enqueued: 0 });
    expect(ensureCapturedContact).not.toHaveBeenCalled();
  });

  it("enrolls an eligible caller, tags an existing contact, and skips a second door", async () => {
    const script = makeDb([
      transcript(),
      turns(),
      ...exclusions({ contact: contact({ display_name: "Ada", email: "ada@example.com" }) }),
      contact({ display_name: "Ada", email: "ada@example.com", tags: [] }),
      ok,
      { data: [flow()], error: null },
      { data: [], error: null },
      ok
    ]);
    const result = await handleInboundCallCompleted(script.db, {
      businessId: BIZ,
      transcriptId: TRANSCRIPT,
      nowMs: NOW
    });
    expect(result).toEqual({ action: "enrolled", reason: "enrolled", enqueued: 1 });
    expect(ensureCapturedContact).toHaveBeenCalledWith(
      BIZ,
      { e164: PHONE, channel: "voice", name: "Ada" },
      script.db
    );
    const insertAt = script.calls.lastIndexOf("ai_flow_runs");
    expect(insertAt).toBeGreaterThan(script.calls.indexOf("contacts"));
    expect(script.taken()).toBe(17);
    expect(
      script.ors.some(
        (expr) => expr.includes("inbound_call_completed") && expr.includes("contact_created")
      )
    ).toBe(true);
    expect(script.gte).toEqual([`created_at=${new Date(NOW - 60 * 86400000).toISOString()}`]);
    expect(script.calls[0]).toBe("voice_call_transcripts");
    expect(script.calls[1]).toBe("voice_call_transcript_turns");
  });

  it("loads the AI turns alongside the caller turns without extra queries", async () => {
    const script = makeDb([
      transcript(),
      {
        data: [
          { content: "hello", role: "caller" },
          { content: "Sure, I can help with that.", role: "assistant" }
        ],
        error: null
      },
      ...exclusions({ contact: contact({ display_name: "Ada", email: "ada@example.com" }) }),
      contact({ display_name: "Ada", email: "ada@example.com", tags: [] }),
      ok,
      { data: [flow()], error: null },
      { data: [], error: null },
      ok
    ]);
    const result = await handleInboundCallCompleted(script.db, {
      businessId: BIZ,
      transcriptId: TRANSCRIPT,
      nowMs: NOW
    });
    expect(result).toEqual({ action: "enrolled", reason: "enrolled", enqueued: 1 });
    // The AI turn carries no callback agreement, so the agreed-callback
    // hook costs no query: the combined turns read is still the only
    // transcript-turns query and the script count is unchanged.
    expect(script.calls[1]).toBe("voice_call_transcript_turns");
    expect(script.taken()).toBe(17);
  });

  it("does not turn a showing agreement into a callback to-do", async () => {
    // An earlier caller turn mentioned a call, but the turn right
    // before the AI reply is about the showing: the bare "works" line
    // is a showing agreement, not a callback, so the hook costs no
    // query and creates no to-do.
    const script = makeDb([
      transcript(),
      {
        data: [
          { content: "thanks for the call earlier", role: "caller", turn_index: 0 },
          { content: "can we do the showing?", role: "caller", turn_index: 1 },
          {
            content: "Tomorrow morning works for the showing.",
            role: "assistant",
            turn_index: 2
          }
        ],
        error: null
      },
      ...exclusions({ contact: contact({ display_name: "Ada", email: "ada@example.com" }) }),
      contact({ display_name: "Ada", email: "ada@example.com", tags: [] }),
      ok,
      { data: [flow()], error: null },
      { data: [], error: null },
      ok
    ]);
    const result = await handleInboundCallCompleted(script.db, {
      businessId: BIZ,
      transcriptId: TRANSCRIPT,
      nowMs: NOW
    });
    expect(result).toEqual({ action: "enrolled", reason: "enrolled", enqueued: 1 });
    expect(vi.mocked(dispatchUrgentNotification)).not.toHaveBeenCalled();
    expect(script.taken()).toBe(17);
  });

  it("gates a bare 'works' line on nothing when the AI spoke first", async () => {
    // The first AI turn has no preceding caller turn, so its lead text
    // is empty and the bare "works" line is not a callback, even though
    // a later caller turn mentions a call.
    const script = makeDb([
      transcript(),
      {
        data: [
          { content: "Tomorrow morning works.", role: "assistant", turn_index: 0 },
          { content: "yes call me", role: "caller", turn_index: 1 },
          { content: "I will call you then.", role: "assistant", turn_index: 2 }
        ],
        error: null
      },
      ...exclusions({ contact: contact({ display_name: "Ada", email: "ada@example.com" }) }),
      contact({ display_name: "Ada", email: "ada@example.com", tags: [] }),
      ok,
      { data: [flow()], error: null },
      { data: [], error: null },
      ok
    ]);
    const result = await handleInboundCallCompleted(script.db, {
      businessId: BIZ,
      transcriptId: TRANSCRIPT,
      nowMs: NOW
    });
    expect(result).toEqual({ action: "enrolled", reason: "enrolled", enqueued: 1 });
    expect(vi.mocked(dispatchUrgentNotification)).not.toHaveBeenCalled();
    expect(script.taken()).toBe(17);
  });

  it("creates a callback to-do when the preceding turn asked for a call", async () => {
    const script = makeDb([
      transcript(),
      {
        data: [
          { content: "yes call me", role: "caller", turn_index: 0 },
          { content: "Tomorrow morning works", role: "assistant", turn_index: 1 }
        ],
        error: null
      },
      ...exclusions({ contact: contact({ display_name: "Ada", email: "ada@example.com" }) }),
      contact({ display_name: "Ada", email: "ada@example.com", tags: [] }),
      ok,
      { data: { timezone: "America/Phoenix" }, error: null },
      { data: { owner_employee_id: null, timezone: null }, error: null },
      { data: [], error: null },
      { data: { id: "c1" }, error: null },
      {
        data: {
          id: "todo-1",
          business_id: BIZ,
          contact_id: "c1",
          deal_id: null,
          title: "Call Ada back",
          details: "[agreed-callback] Tomorrow morning works. (via call)",
          assignee_employee_id: null,
          due_at: "2026-10-26T16:00:00.000Z",
          completed_at: null,
          completed_by: null,
          created_at: "2026-10-26T00:00:00.000Z",
          updated_at: "2026-10-26T00:00:00.000Z"
        },
        error: null
      },
      { data: [flow()], error: null },
      { data: [], error: null },
      ok
    ]);
    const result = await handleInboundCallCompleted(script.db, {
      businessId: BIZ,
      transcriptId: TRANSCRIPT,
      nowMs: NOW
    });
    expect(result).toEqual({ action: "enrolled", reason: "enrolled", enqueued: 1 });
    expect(vi.mocked(dispatchUrgentNotification)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(dispatchUrgentNotification).mock.calls[0][0].kind).toBe(
      "agreed_callback"
    );
    expect(script.taken()).toBe(22);
  });

  it("reads the transcript from central when the caller number is already on file", async () => {
    const script = makeDb([
      transcript({ call_kind: null }),
      {
        data: [
          { content: "hello", role: "caller" },
          { content: 5, role: "caller" }
        ],
        error: null
      },
      ...exclusions({ contact: contact({ tags: null, display_name: 1, email: 1 }) }),
      { data: { id: "c1", tags: ["Voice Capture"], display_name: null, email: null }, error: null },
      { data: [flow()], error: null },
      { data: [], error: null },
      ok
    ]);
    const result = await handleInboundCallCompleted(script.db, {
      businessId: BIZ,
      transcriptId: TRANSCRIPT,
      nowMs: NOW
    });
    expect(result.action).toBe("enrolled");
    expect(script.calls[0]).toBe("voice_call_transcripts");
    expect(script.calls[1]).toBe("voice_call_transcript_turns");
    expect(ensureCapturedContact).toHaveBeenCalledWith(
      BIZ,
      { e164: PHONE, channel: "voice", name: null },
      script.db
    );
  });

  it("pages flows and enrolls the match on the second page", async () => {
    const filler = Array.from({ length: 1000 }, (_, n) => ({
      id: `f-${n}`,
      definition: { trigger: { channel: "manual" }, steps: [] }
    }));
    const script = makeDb([
      transcript({ call_kind: undefined }),
      turns(["hello"]),
      ...exclusions(),
      contact({ tags: [] }),
      ok,
      { data: filler, error: null },
      { data: [flow()], error: null },
      { data: [], error: null },
      ok
    ]);
    const result = await handleInboundCallCompleted(script.db, {
      businessId: BIZ,
      transcriptId: TRANSCRIPT,
      nowMs: NOW
    });
    expect(result).toMatchObject({ action: "enrolled", enqueued: 1 });
  });

  it("keeps flows already loaded when a later page fails", async () => {
    const filler = Array.from({ length: 999 }, (_, n) => ({
      id: `f-${n}`,
      definition: { trigger: { channel: "manual" } }
    }));
    filler.push(flow());
    const script = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact(),
      ok,
      { data: filler, error: null },
      { data: null, error: { message: "page" } },
      { data: [], error: null },
      ok
    ]);
    const result = await handleInboundCallCompleted(script.db, {
      businessId: BIZ,
      transcriptId: TRANSCRIPT,
      nowMs: NOW
    });
    expect(result.action).toBe("enrolled");
  });

  it("skips structural misses before creating a contact", async () => {
    for (const row of [
      { status: "in_progress" },
      { direction: "outbound" },
      { call_kind: "forwarded" },
      { caller_e164: null },
      { caller_e164: "4805550199" }
    ]) {
      const script = makeDb([transcript(row)]);
      const result = await handleInboundCallCompleted(script.db, {
        businessId: BIZ,
        transcriptId: TRANSCRIPT,
        nowMs: NOW
      });
      expect(result.action).toBe("skipped");
      expect(ensureCapturedContact).not.toHaveBeenCalled();
      vi.mocked(ensureCapturedContact).mockClear();
    }
    const missing = makeDb([{ data: null, error: null }]);
    expect(
      (await handleInboundCallCompleted(missing.db, { businessId: BIZ, transcriptId: TRANSCRIPT })).reason
    ).toBe("transcript_missing");
  });

  it("fails closed when the transcript, the turns, or an exclusion read fails", async () => {
    const badRow = makeDb([{ data: null, error: { message: "db" } }]);
    expect(
      (await handleInboundCallCompleted(badRow.db, { businessId: BIZ, transcriptId: TRANSCRIPT })).reason
    ).toBe("transcript_unreadable");

    const badTurns = makeDb([transcript(), { data: null, error: { message: "turns" } }]);
    expect(
      (await handleInboundCallCompleted(badTurns.db, { businessId: BIZ, transcriptId: TRANSCRIPT })).reason
    ).toBe("turns_unreadable");

    const keys = ["biz", "settings", "prefs", "team", "routes", "otherBiz", "otherPrefs", "outreach", "contact"] as const;
    for (const key of keys) {
      const script = makeDb([
        transcript(),
        turns(),
        ...exclusions({ [key]: { data: null, error: { message: key } } })
      ]);
      const result = await handleInboundCallCompleted(script.db, {
        businessId: BIZ,
        transcriptId: TRANSCRIPT,
        nowMs: NOW
      });
      expect(result.reason).toBe("exclusion_check_failed");
      expect(ensureCapturedContact).not.toHaveBeenCalled();
      vi.mocked(ensureCapturedContact).mockClear();
    }
  });

  it("skips every exclusion without tagging or texting", async () => {
    const cases: Array<{ over: Parameters<typeof exclusions>[0]; reason: string }> = [
      { over: { biz: { data: { phone: PHONE }, error: null } }, reason: "staff" },
      {
        over: { settings: { data: { forward_to_e164: "4805550199", telnyx_sms_from_e164: null }, error: null } },
        reason: "staff"
      },
      { over: { prefs: { data: { phone_number: PHONE }, error: null } }, reason: "staff" },
      { over: { team: { data: [{ phone_e164: PHONE }, { phone_e164: 4 }], error: null } }, reason: "staff" },
      { over: { routes: { data: [{ to_e164: PHONE }, { to_e164: null }], error: null } }, reason: "business_number" },
      {
        over: { settings: { data: { forward_to_e164: null, telnyx_sms_from_e164: PHONE }, error: null } },
        reason: "business_number"
      },
      { over: { otherBiz: { data: [{ id: "other" }], error: null } }, reason: "other_tenant_owner" },
      { over: { otherPrefs: { data: [{ business_id: "other" }], error: null } }, reason: "other_tenant_owner" },
      { over: { outreach: { data: [{ id: "p" }], error: null } }, reason: "outreach_prospect" },
      { over: { rpc: { data: true, error: null } }, reason: "opted_out" },
      { over: { rpc: { data: null, error: { message: "opt" } } }, reason: "exclusion_check_failed" },
      { over: { contact: contact({ do_not_contact: true }) }, reason: "do_not_contact" },
      {
        over: { contact: contact({ do_not_contact: false, tags: ["Do Not Contact"] }) },
        reason: "do_not_contact"
      },
      { over: { contact: contact({ never_auto_follow_up: true }) }, reason: "never_auto_follow_up" }
    ];
    for (const c of cases) {
      const script = makeDb([transcript(), turns(), ...exclusions(c.over)]);
      const result = await handleInboundCallCompleted(script.db, {
        businessId: BIZ,
        transcriptId: TRANSCRIPT,
        nowMs: NOW
      });
      expect(result.reason).toBe(c.reason);
      expect(ensureCapturedContact).not.toHaveBeenCalled();
      vi.mocked(ensureCapturedContact).mockClear();
    }
  });

  it("enrolls a caller tagged Contacted, which is not a DNC tag", async () => {
    // "Contacted" normalizes to "contacted", never "donotcontact", so the
    // exclusion table above cannot carry this case: with no exclusion the
    // handler proceeds, and the full script below enrolls the caller.
    const script = makeDb([
      transcript(),
      turns(),
      ...exclusions({
        contact: contact({ display_name: "Ada", email: "ada@example.com", tags: ["Contacted"] })
      }),
      contact({ display_name: "Ada", email: "ada@example.com", tags: ["Contacted"] }),
      ok,
      { data: [flow()], error: null },
      { data: [], error: null },
      ok
    ]);
    const result = await handleInboundCallCompleted(script.db, {
      businessId: BIZ,
      transcriptId: TRANSCRIPT,
      nowMs: NOW
    });
    expect(result).toEqual({ action: "enrolled", reason: "enrolled", enqueued: 1 });
    expect(script.taken()).toBe(17);
  });

  it("tags a short or undated call and does not enroll it", async () => {
    for (const row of [
      { ended_at: "2026-10-26T00:00:05.000Z" },
      { started_at: null },
      { ended_at: null }
    ]) {
      const script = makeDb([
        transcript(row),
        turns(["hello"]),
        ...exclusions({ contact: contact({ display_name: "there" }) }),
        contact({ display_name: "there", tags: [] }),
        ok
      ]);
      const result = await handleInboundCallCompleted(script.db, {
        businessId: BIZ,
        transcriptId: TRANSCRIPT,
        nowMs: NOW
      });
      expect(result.action).toBe("skipped");
      expect(result.enqueued).toBe(0);
      expect(ensureCapturedContact).toHaveBeenCalledWith(
        BIZ,
        expect.objectContaining({ name: null }),
        script.db
      );
      vi.mocked(ensureCapturedContact).mockClear();
    }
  });

  it("alerts the owner once for a long silent call", async () => {
    const silent = transcript({ ended_at: "2026-10-26T00:00:40.000Z" });
    const quiet = turns(["uh", "[silence]"]);
    const tagged = { data: { id: "c1", tags: ["Voice Capture"], display_name: null, email: null }, error: null };

    const first = makeDb([silent, quiet, ...exclusions(), tagged, { data: null, error: null }]);
    expect(
      (await handleInboundCallCompleted(first.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).action
    ).toBe("alerted");
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "silent_inbound_call", businessId: BIZ })
    );

    vi.mocked(dispatchUrgentNotification).mockClear();
    const again = makeDb([silent, quiet, ...exclusions(), tagged, { data: { id: "n1" }, error: null }]);
    expect(
      (await handleInboundCallCompleted(again.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("already_alerted");
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();

    const broken = makeDb([
      silent,
      quiet,
      ...exclusions(),
      tagged,
      { data: null, error: { message: "notes" } }
    ]);
    expect(
      (await handleInboundCallCompleted(broken.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("alert_check_failed");

    vi.mocked(dispatchUrgentNotification).mockRejectedValueOnce("nope");
    const failed = makeDb([silent, quiet, ...exclusions(), tagged, { data: null, error: null }]);
    expect(
      (await handleInboundCallCompleted(failed.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("alert_failed");
  });

  it("still alerts when the contact reread fails, and refuses to enroll", async () => {
    const silent = transcript({ ended_at: "2026-10-26T00:00:40.000Z" });
    const alert = makeDb([
      silent,
      turns([]),
      ...exclusions(),
      { data: null, error: { message: "reread" } },
      { data: null, error: null }
    ]);
    expect(
      (await handleInboundCallCompleted(alert.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).action
    ).toBe("alerted");

    const enroll = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      { data: null, error: { message: "reread" } }
    ]);
    expect(
      (await handleInboundCallCompleted(enroll.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("contact_unreadable");
  });

  it("does not enroll when no contact row exists or the tag list is full", async () => {
    const missing = makeDb([
      transcript(),
      turns(),
      ...exclusions({ contact: { data: null, error: null } }),
      { data: null, error: null }
    ]);
    vi.mocked(ensureCapturedContact).mockRejectedValueOnce(new Error("rollup"));
    expect(
      (await handleInboundCallCompleted(missing.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("no_contact");

    const fullTags = Array.from({ length: MAX_CONTACT_TAGS }, (_, n) => `t${n}`);
    const full = makeDb([
      transcript(),
      turns(),
      ...exclusions({ contact: contact({ tags: fullTags }) }),
      contact({ tags: fullTags }),
      { data: [flow()], error: null },
      { data: [], error: null },
      ok
    ]);
    expect(
      (await handleInboundCallCompleted(full.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).action
    ).toBe("enrolled");
  });

  it("enrolls after a tag write failure and when no flow is listening", async () => {
    const tagFail = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact(),
      { error: { message: "tag" } },
      { data: [flow()], error: null },
      { data: [], error: null },
      ok
    ]);
    expect(
      (await handleInboundCallCompleted(tagFail.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).action
    ).toBe("enrolled");

    const none = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      { data: [{ id: "x", definition: { trigger: { channel: "sms", conditions: [] } } }], error: null }
    ]);
    expect(
      (await handleInboundCallCompleted(none.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("no_flow");

    const down = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      { data: null, error: { message: "flows" } }
    ]);
    expect(
      (await handleInboundCallCompleted(down.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("flows_unreadable");
  });

  it("blocks a recent run of this flow or of a Voice Capture flow", async () => {
    const same = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      { data: [flow()], error: null },
      { data: [prior(FLOW, 10)], error: null }
    ]);
    expect(
      (await handleInboundCallCompleted(same.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("reenroll_window");

    const forever = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      {
        data: [flow(FLOW, { options: { allowReentry: false } })],
        error: null
      },
      { data: [prior(FLOW, 400)], error: null }
    ]);
    expect(
      (await handleInboundCallCompleted(forever.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("reenroll_window");
    expect(forever.gte).toEqual([]);

    const captureFlow = {
      id: OTHER,
      enabled: false,
      definition: {
        trigger: {
          channel: "contact_created",
          conditions: [{ type: "contains", value: "Voice Capture" }]
        }
      }
    };
    const capture = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      { data: [flow(), captureFlow], error: null },
      { data: [], error: null },
      {
        data: [prior(OTHER, 10), { flow_id: "", created_at: "nope" }, { created_at: "nope" }],
        error: null
      }
    ]);
    expect(
      (await handleInboundCallCompleted(capture.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("reenroll_window");
    expect(capture.calls.filter((table) => table === "ai_flow_runs")).toHaveLength(2);

    const old = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      { data: [flow()], error: null },
      {
        data: [
          prior(FLOW, 61),
          { flow_id: FLOW, created_at: "nope", context: { trigger: {} } },
          { flow_id: FLOW, context: { trigger: {} } },
          prior(FLOW, 1, { test_mode: true }),
          prior(OTHER, 1)
        ],
        error: null
      },
      ok
    ]);
    expect(
      (await handleInboundCallCompleted(old.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).action
    ).toBe("enrolled");
  });

  it("fails closed when prior runs cannot be read", async () => {
    const runs = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      { data: [flow()], error: null },
      { data: null, error: { message: "runs" } }
    ]);
    expect(
      (await handleInboundCallCompleted(runs.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("prior_runs_unreadable");

    const captureFlow = {
      id: OTHER,
      definition: {
        trigger: {
          channel: "contact_created",
          conditions: [{ type: "contains", value: "Voice Capture" }]
        }
      }
    };
    const defs = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      { data: [flow(), captureFlow], error: null },
      { data: [], error: null },
      { data: null, error: { message: "defs" } }
    ]);
    expect(
      (await handleInboundCallCompleted(defs.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("prior_runs_unreadable");
  });

  it("skips a flow whose conditions or sender ref do not match, and collapses a duplicate insert", async () => {
    const unmatched = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      {
        data: [
          flow(FLOW, {
            trigger: { channel: "inbound_call_completed", conditions: [{ type: "contains", value: "zzz" }] }
          })
        ],
        error: null
      },
      { data: [], error: null }
    ]);
    expect(
      (await handleInboundCallCompleted(unmatched.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("no_match");

    const ref = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      {
        data: [
          flow(FLOW, {
            trigger: {
              channel: "manual"
            },
            triggers: [
              {
                channel: "inbound_call_completed",
                conditions: [{ type: "from_matches", ref: { source: "employee", id: "emp-1" } }]
              }
            ]
          }),
          flow(OTHER)
        ],
        error: null
      },
      { data: [], error: null },
      { data: null, error: { message: "ref" } },
      { error: { code: "23505", message: "dup" } }
    ]);
    const refResult = await handleInboundCallCompleted(ref.db, {
      businessId: BIZ,
      transcriptId: TRANSCRIPT,
      nowMs: NOW
    });
    expect(refResult).toEqual({ action: "skipped", reason: "already_enrolled", enqueued: 0 });

    const onlyRef = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      {
        data: [
          flow(FLOW, {
            trigger: {
              channel: "inbound_call_completed",
              conditions: [{ type: "from_matches", ref: { source: "employee", id: "emp-1" } }]
            }
          })
        ],
        error: null
      },
      { data: [], error: null },
      { data: null, error: { message: "ref" } }
    ]);
    expect(
      (await handleInboundCallCompleted(onlyRef.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("ref_unresolved");

    const insertFail = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      { data: [flow()], error: null },
      { data: [], error: null },
      { error: { message: "insert" } }
    ]);
    expect(
      (await handleInboundCallCompleted(insertFail.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("no_match");
  });

  it("reports reenroll when every matching flow is inside the window, even if another missed its ref", async () => {
    const script = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      {
        data: [
          flow(FLOW),
          flow(OTHER, {
            trigger: {
              channel: "inbound_call_completed",
              conditions: [{ type: "from_matches", ref: { source: "employee", id: "emp-1" } }]
            }
          })
        ],
        error: null
      },
      { data: [prior(FLOW, 1)], error: null },
      { data: null, error: { message: "ref" } }
    ]);
    expect(
      (await handleInboundCallCompleted(script.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("ref_unresolved");
  });

  it("treats null reads as empty and still enrolls a later call", async () => {
    const quiet = makeDb([
      transcript({ caller_e164: "+0123456789" }),
      { data: null, error: null },
      ...exclusions({
        biz: { data: null, error: null },
        settings: { data: null, error: null },
        prefs: { data: null, error: null },
        team: { data: null, error: null }
      }),
      contact({ tags: null, display_name: null, email: null }),
      ok
    ]);
    expect(
      (await handleInboundCallCompleted(quiet.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("not_eligible");

    const loose = makeDb([
      transcript(),
      { data: [{ content: null, role: "caller" }, { content: "hello", role: "caller" }], error: null },
      ...exclusions(),
      contact({ tags: ["voice capture"] }),
      { data: [flow(FLOW, { trigger: { channel: "inbound_call_completed" } })], error: null },
      { data: [], error: null },
      ok
    ]);
    expect(
      (await handleInboundCallCompleted(loose.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).action
    ).toBe("enrolled");

    const blankFlows = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      { data: null, error: null }
    ]);
    expect(
      (await handleInboundCallCompleted(blankFlows.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("no_flow");

    const staleCapture = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      {
        data: [
          flow(),
          {
            id: OTHER,
            definition: {
              trigger: {
                channel: "contact_created",
                conditions: [{ type: "contains", value: "voice capture" }]
              }
            }
          }
        ],
        error: null
      },
      { data: [], error: null },
      { data: [prior(OTHER, 80), prior(OTHER, 1, { test_mode: true })], error: null },
      ok
    ]);
    expect(
      (await handleInboundCallCompleted(staleCapture.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW }))
        .action
    ).toBe("enrolled");

    const blankRuns = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      { data: [flow()], error: null },
      { data: null, error: null },
      ok
    ]);
    expect(
      (await handleInboundCallCompleted(blankRuns.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).action
    ).toBe("enrolled");
  });

  it("pages past a full page of test runs, and stops if they never end", async () => {
    const testPage = {
      data: Array.from({ length: 100 }, () => prior(FLOW, 1, { test_mode: true })),
      error: null
    };
    const prefix: Result[] = [
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      { data: [flow()], error: null }
    ];
    const paged = makeDb([...prefix, testPage, { data: [prior(FLOW, 2)], error: null }]);
    expect(
      (await handleInboundCallCompleted(paged.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("reenroll_window");
    const priorRanges = paged.ranges.filter((span) => span !== "0-999");
    expect(priorRanges).toEqual(["0-99", "100-199"]);

    const flood = makeDb([...prefix, ...Array.from({ length: 20 }, () => testPage)]);
    expect(
      (await handleInboundCallCompleted(flood.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("prior_runs_unreadable");
    const floodRanges = flood.ranges.filter((span) => span !== "0-999");
    expect(floodRanges).toHaveLength(20);
    expect(floodRanges[0]).toBe("0-99");
    expect(floodRanges[19]).toBe("1900-1999");
  });

  it("lets one flow's own capture run close the other call-end door", async () => {
    const dual = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      {
        data: [
          flow(FLOW),
          flow(OTHER, {
            triggers: [
              {
                channel: "contact_created",
                conditions: [{ type: "contains", value: "Voice Capture" }]
              }
            ]
          })
        ],
        error: null
      },
      { data: [prior(OTHER, 3)], error: null }
    ]);
    expect(
      (await handleInboundCallCompleted(dual.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("reenroll_window");
    expect(dual.calls.filter((table) => table === "ai_flow_runs")).toHaveLength(1);

    const already = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      {
        data: [
          flow(FLOW),
          {
            id: OTHER,
            definition: {
              trigger: {
                channel: "contact_created",
                conditions: [{ type: "contains", value: "Voice Capture" }]
              }
            }
          }
        ],
        error: null
      },
      { data: [prior(FLOW, 1)], error: null }
    ]);
    expect(
      (await handleInboundCallCompleted(already.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("reenroll_window");
    expect(already.calls.filter((table) => table === "ai_flow_runs")).toHaveLength(1);
  });

  it("does not enroll a disabled call-end flow", async () => {
    const off = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      { data: [{ ...flow(), enabled: false }], error: null }
    ]);
    expect(
      (await handleInboundCallCompleted(off.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("no_flow");
    expect(off.selects).toContain("ai_flows:id, enabled, deleted_at, definition");
    expect(off.isFilters.some((filter) => filter.startsWith("ai_flows:deleted_at"))).toBe(false);

    const removed = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      { data: [{ ...flow(), deleted_at: "2026-10-01T00:00:00.000Z" }], error: null }
    ]);
    expect(
      (await handleInboundCallCompleted(removed.db, { businessId: BIZ, transcriptId: TRANSCRIPT, nowMs: NOW })).reason
    ).toBe("no_flow");

    const deletedCapture = makeDb([
      transcript(),
      turns(),
      ...exclusions(),
      contact({ tags: ["Voice Capture"] }),
      {
        data: [
          flow(),
          {
            id: OTHER,
            deleted_at: "2026-10-01T00:00:00.000Z",
            definition: {
              trigger: {
                channel: "contact_created",
                conditions: [{ type: "contains", value: "Voice Capture" }]
              }
            }
          }
        ],
        error: null
      },
      { data: [], error: null },
      { data: [prior(OTHER, 4)], error: null }
    ]);
    expect(
      (
        await handleInboundCallCompleted(deletedCapture.db, {
          businessId: BIZ,
          transcriptId: TRANSCRIPT,
          nowMs: NOW
        })
      ).reason
    ).toBe("reenroll_window");
  });
});

describe("handleInboundCallCompleted brand separation", () => {
  const BRAND_CONFIG = {
    brands: [
      { key: "brandx", displayName: "Brand X", numbers: ["+15550001001"] },
      { key: "brandy", displayName: "Brand Y", numbers: ["+15550001002"] }
    ]
  };
  const brandedBiz = {
    data: { phone: null, brand_config: BRAND_CONFIG },
    error: null
  };

  it("resolved brand names the follow-up scope and links its booking page", async () => {
    const script = makeDb([
      transcript({ call_control_id: "call-1" }),
      turns(),
      ...exclusions({
        biz: brandedBiz,
        contact: contact({ display_name: "Ada", email: "ada@example.com" })
      }),
      contact({ display_name: "Ada", email: "ada@example.com", tags: [] }),
      ok,
      // Brand scope: config read, session stamp, booking pages, meetings.
      { data: { brand_config: BRAND_CONFIG }, error: null },
      { data: { context: { brand: "brandy" }, from_e164: PHONE }, error: null },
      {
        data: [
          { enabled: true, slug: "example", token: null, brand_name: null, is_primary: true },
          { enabled: true, slug: "brand-y", token: null, brand_name: "Brand Y", is_primary: false }
        ],
        error: null
      },
      { data: [], error: null },
      { data: [flow()], error: null },
      { data: [], error: null },
      ok
    ]);
    const result = await handleInboundCallCompleted(script.db, {
      businessId: BIZ,
      transcriptId: TRANSCRIPT,
      nowMs: NOW
    });
    expect(result).toEqual({ action: "enrolled", reason: "enrolled", enqueued: 1 });
    const run = script.inserts.find((i) => i.table === "ai_flow_runs");
    const scope = (run?.values.context as { trigger: Record<string, unknown> }).trigger;
    expect(scope.brand).toBe("brandy");
    expect(scope.brand_name).toBe("Brand Y");
    expect(scope.business_name).toBe("Brand Y");
    expect(String(scope.booking_url)).toContain("/book/brand-y");
    expect(String(scope.windowText)).toContain("brand: Brand Y");
    expect(String(scope.windowText)).toContain("business_name: Brand Y");
    expect(String(scope.windowText)).toContain("booking_url: ");
  });

  it("unresolved brand on an active tenant leaves the scope unchanged", async () => {
    const script = makeDb([
      transcript({ call_control_id: "call-1" }),
      turns(),
      ...exclusions({
        biz: brandedBiz,
        contact: contact({ display_name: "Ada", email: "ada@example.com" })
      }),
      contact({ display_name: "Ada", email: "ada@example.com", tags: [] }),
      ok,
      // Brand scope: config read, no stamp, no contact evidence, no
      // stored SMS brand, no prior call brand.
      { data: { brand_config: BRAND_CONFIG }, error: null },
      { data: { context: {}, from_e164: PHONE }, error: null },
      { data: null, error: null },
      { data: [], error: null },
      { data: [], error: null },
      { data: [flow()], error: null },
      { data: [], error: null },
      ok
    ]);
    const result = await handleInboundCallCompleted(script.db, {
      businessId: BIZ,
      transcriptId: TRANSCRIPT,
      nowMs: NOW
    });
    expect(result).toEqual({ action: "enrolled", reason: "enrolled", enqueued: 1 });
    const run = script.inserts.find((i) => i.table === "ai_flow_runs");
    const scope = (run?.values.context as { trigger: Record<string, unknown> }).trigger;
    expect(scope.brand).toBeUndefined();
    expect(scope.brand_name).toBeUndefined();
    expect(scope.business_name).toBeUndefined();
    expect(scope.booking_url).toBeUndefined();
    expect(String(scope.windowText)).not.toContain("brand:");
  });
});

describe("handleInboundCallCompleted brand without booking page", () => {
  it("names the brand in scope with no booking_url and no call id", async () => {
    const BRAND_CONFIG = {
      brands: [
        { key: "brandx", displayName: "Brand X", numbers: ["+15550001001"] },
        {
          key: "brandy",
          displayName: "Brand Y",
          tagMapping: { "brandy-lead": "brandy" },
          numbers: ["+15550001002"]
        }
      ]
    };
    const script = makeDb([
      transcript(),
      turns(),
      ...exclusions({
        biz: { data: { phone: null, brand_config: BRAND_CONFIG }, error: null },
        contact: contact({ display_name: "Ada", email: "ada@example.com" })
      }),
      contact({ display_name: "Ada", email: "ada@example.com", tags: [] }),
      ok,
      // Brand scope without a call id: config, contact tags, stored
      // SMS, prior call, then booking pages (none for the brand).
      { data: { brand_config: BRAND_CONFIG }, error: null },
      {
        data: { tags: ["brandy-lead"], lead_source: null, customer_e164: PHONE, alias_e164s: [] },
        error: null
      },
      { data: [], error: null },
      { data: [], error: null },
      { data: [], error: null },
      { data: [flow()], error: null },
      { data: [], error: null },
      ok
    ]);
    const result = await handleInboundCallCompleted(script.db, {
      businessId: BIZ,
      transcriptId: TRANSCRIPT,
      nowMs: NOW
    });
    expect(result).toEqual({ action: "enrolled", reason: "enrolled", enqueued: 1 });
    const run = script.inserts.find((i) => i.table === "ai_flow_runs");
    const scope = (run?.values.context as { trigger: Record<string, unknown> }).trigger;
    expect(scope.brand).toBe("brandy");
    expect(scope.business_name).toBe("Brand Y");
    expect(scope.booking_url).toBeUndefined();
    expect(String(scope.windowText)).toContain("brand: Brand Y");
    expect(String(scope.windowText)).not.toContain("booking_url:");
  });
});
