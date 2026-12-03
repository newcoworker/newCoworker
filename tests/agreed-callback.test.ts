import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/notifications/dispatch", () => ({
  dispatchUrgentNotification: vi.fn(async () => ({ results: [] }))
}));

import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { hasAgreedCallback, parseAgreedCallback } from "../supabase/functions/_shared/ai_flows/agreed_callback";
import { recordAgreedCallback } from "@/lib/ai-flows/agreed-callback";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CONTACT = "22222222-2222-4222-8222-222222222222";
const OWNER = "33333333-3333-4333-8333-333333333333";
const PHONE = "+15555550199";
const NAME = "Pat Example";
// Nov 23 2026, 12:00 Phoenix (UTC-7, no DST): "tomorrow" in Phoenix is Nov 24.
const NOW = new Date("2026-11-23T19:00:00.000Z");
const TZ = "America/Phoenix";

type Result = { data?: unknown; error?: { message?: string; code?: string } | null };

/**
 * Scripted fake Supabase client. Every maybeSingle / single / awaited
 * builder consumes the next scripted result in order, mirroring the
 * makeDb in tests/inbound-call-completed.test.ts, plus `single` and
 * `ilike` which the to-do write path needs.
 */
function makeDb(results: Result[]) {
  const calls: string[] = [];
  const selects: string[] = [];
  const inserts: unknown[] = [];
  let i = 0;
  const next = () => {
    const row = results[i++] ?? { data: null, error: null };
    return { data: row.data ?? null, error: row.error ?? null };
  };
  const from = (table: string) => {
    calls.push(table);
    const builder: Record<string, unknown> = {};
    for (const m of ["insert", "update", "eq", "neq", "not", "order", "limit", "in", "filter", "is", "ilike", "gte", "or"]) {
      builder[m] = () => builder;
    }
    builder.insert = (row: unknown) => {
      inserts.push(row);
      return builder;
    };
    builder.select = (cols: string) => {
      selects.push(`${table}:${cols}`);
      return builder;
    };
    builder.maybeSingle = async () => next();
    builder.single = async () => next();
    builder.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(next()).then(resolve, reject);
    return builder;
  };
  return { db: { from }, calls, selects, inserts, taken: () => i };
}

const ok = { data: null, error: null };

function businessTz(timezone: string | null = TZ) {
  return { data: { timezone }, error: null };
}

function contactOwner(ownerId: string | null) {
  return { data: { owner_employee_id: ownerId }, error: null };
}

function contactOwnerWithTz(ownerId: string | null, timezone: string | null) {
  return { data: { owner_employee_id: ownerId, timezone }, error: null };
}

function member(active: boolean) {
  return {
    data: {
      id: OWNER,
      business_id: BIZ,
      name: "Amy Owner",
      phone_e164: "+15555550100",
      email: null,
      active,
      last_offered_at: null,
      weekly_schedule: null,
      preferred_windows: null,
      routing_enabled: true,
      named_routing_enabled: true,
      named_broadcast_enabled: true,
      team_broadcast_enabled: true,
      created_at: "2026-01-01T00:00:00.000Z"
    },
    error: null
  };
}

function noDupe() {
  return { data: [], error: null };
}

function dupeRow() {
  return { data: [{ id: "existing-todo" }], error: null };
}

function createdTodo(over: Record<string, unknown> = {}) {
  return {
    data: {
      id: "todo-1",
      business_id: BIZ,
      contact_id: CONTACT,
      deal_id: null,
      title: `Call ${NAME} back`,
      details: "[agreed-callback] Tomorrow morning works. (via call)",
      assignee_employee_id: OWNER,
      due_at: "2026-11-24T16:00:00.000Z",
      completed_at: null,
      completed_by: null,
      created_at: "2026-11-23T19:00:00.000Z",
      updated_at: "2026-11-23T19:00:00.000Z",
      ...over
    },
    error: null
  };
}

function refExists() {
  return { data: { id: "x" }, error: null };
}

describe("parseAgreedCallback", () => {
  it("maps 'tomorrow morning works' to next day 09:00 business time", () => {
    const parsed = parseAgreedCallback(["Tomorrow morning works. I will call you then."], NOW, TZ);
    expect(parsed).not.toBeNull();
    expect(parsed?.dueAt).toBe("2026-11-24T16:00:00.000Z");
    expect(parsed?.agreedText).toContain("Tomorrow morning works");
  });

  it("maps 'tomorrow afternoon' to 14:00 and 'tomorrow evening' to 18:00", () => {
    expect(
      parseAgreedCallback(["I will call you tomorrow afternoon."], NOW, TZ)?.dueAt
    ).toBe("2026-11-24T21:00:00.000Z");
    expect(
      parseAgreedCallback(["I will call you tomorrow evening."], NOW, TZ)?.dueAt
    ).toBe("2026-11-25T01:00:00.000Z");
  });

  it("maps 'tomorrow at H[:MM] am/pm' to that clock time", () => {
    expect(
      parseAgreedCallback(["I will call you tomorrow at 2:30 pm."], NOW, TZ)?.dueAt
    ).toBe("2026-11-24T21:30:00.000Z");
    expect(
      parseAgreedCallback(["I will call you tomorrow at 9 am."], NOW, TZ)?.dueAt
    ).toBe("2026-11-24T16:00:00.000Z");
  });

  it("finds the agreement across several AI turns", () => {
    const parsed = parseAgreedCallback(
      ["Let me check that for you.", "Tomorrow morning works, I will give you a call then."],
      NOW,
      TZ
    );
    expect(parsed?.dueAt).toBe("2026-11-24T16:00:00.000Z");
  });

  it("returns null when the AI never agreed to a callback", () => {
    expect(
      parseAgreedCallback(["Our hours are 9 to 5. Let me know if you have questions."], NOW, TZ)
    ).toBeNull();
  });

  it("returns null for a bare agreement with no time anchor", () => {
    expect(parseAgreedCallback(["I will call you."], NOW, TZ)).toBeNull();
    expect(parseAgreedCallback(["I will call you tomorrow."], NOW, TZ)).toBeNull();
  });

  it("returns null for a weekday agreement (v1 needs a tomorrow anchor)", () => {
    expect(parseAgreedCallback(["I will call you Monday."], NOW, TZ)).toBeNull();
  });

  it("falls back to UTC when the timezone is unknown", () => {
    // The bare "works" line needs a call in the lead's previous message
    // to count (brief 8); the lead asked for a call here, so the UTC
    // fallback itself is what this test exercises.
    const parsed = parseAgreedCallback(["Tomorrow morning works."], NOW, null, {
      leadTexts: ["Can you call me tomorrow morning?"]
    });
    expect(parsed?.dueAt).toBe("2026-11-24T09:00:00.000Z");
  });

  it("falls back to UTC when the timezone is invalid", () => {
    const parsed = parseAgreedCallback(["Tomorrow morning works."], NOW, "Mars/Olympus", {
      leadTexts: ["Can you call me tomorrow morning?"]
    });
    expect(parsed?.dueAt).toBe("2026-11-24T09:00:00.000Z");
  });

  it("returns the sentence holding the agreement, not the whole reply", () => {
    expect(
      parseAgreedCallback(["Hi there. Tomorrow morning works, I will call you back."], NOW, TZ)
        ?.agreedText
    ).toBe("Tomorrow morning works, I will call you back");
    expect(
      parseAgreedCallback(["Tomorrow morning works, I will call you back. See you then."], NOW, TZ)
        ?.agreedText
    ).toBe("Tomorrow morning works, I will call you back");
    expect(
      parseAgreedCallback(["Tomorrow morning works, I will call you back"], NOW, TZ)?.agreedText
    ).toBe("Tomorrow morning works, I will call you back");
  });

  it("returns null for an out-of-range hour or minute in 'tomorrow at H am/pm'", () => {
    expect(parseAgreedCallback(["I will call you tomorrow at 25 am."], NOW, TZ)).toBeNull();
    expect(parseAgreedCallback(["I will call you tomorrow at 0 am."], NOW, TZ)).toBeNull();
    expect(parseAgreedCallback(["I will call you tomorrow at 2:99 pm."], NOW, TZ)).toBeNull();
  });

  it("maps 'tomorrow at 12 am' to midnight and 'tomorrow at 12 pm' to noon", () => {
    expect(parseAgreedCallback(["I will call you tomorrow at 12 am."], NOW, TZ)?.dueAt).toBe(
      "2026-11-24T07:00:00.000Z"
    );
    expect(parseAgreedCallback(["I will call you tomorrow at 12 pm."], NOW, TZ)?.dueAt).toBe(
      "2026-11-24T19:00:00.000Z"
    );
  });

  it("skips empty and non-string turns", () => {
    const parsed = parseAgreedCallback(
      ["", null as unknown as string, "Tomorrow morning works."],
      NOW,
      TZ,
      { leadTexts: ["Can you call me tomorrow morning?"] }
    );
    expect(parsed?.dueAt).toBe("2026-11-24T16:00:00.000Z");
  });
});

describe("parseAgreedCallback brief 8 gaps", () => {
  it("a 'tomorrow ... works' line with no call in it is not an agreement", () => {
    // Brief 8 (1): the showing, appointment and store-visit lines all
    // promise something else, and the bare line promises nothing at all.
    expect(
      parseAgreedCallback(
        ["Tomorrow morning works for a showing, I'll send the booking link."],
        NOW,
        TZ
      )
    ).toBeNull();
    expect(parseAgreedCallback(["Tomorrow morning works!"], NOW, TZ)).toBeNull();
    expect(
      parseAgreedCallback(["Tomorrow afternoon works for an appointment."], NOW, TZ)
    ).toBeNull();
    expect(
      parseAgreedCallback(["Tomorrow evening works for a store visit."], NOW, TZ)
    ).toBeNull();
  });

  it("the 'works' line counts when the lead's previous message asked for a call", () => {
    const parsed = parseAgreedCallback(["Tomorrow morning works!"], NOW, TZ, {
      leadTexts: ["Can you call me tomorrow morning?"]
    });
    expect(parsed?.dueAt).toBe("2026-11-24T16:00:00.000Z");
    expect(parsed?.zoneUsed).toBe(TZ);
  });

  it("the 'works' line does not count when the lead asked about something else", () => {
    expect(
      parseAgreedCallback(["Tomorrow morning works for a showing."], NOW, TZ, {
        leadTexts: ["I need a showing tomorrow morning."]
      })
    ).toBeNull();
  });

  it("the 'works' line counts when the same turn mentions the call", () => {
    const parsed = parseAgreedCallback(
      ["Tomorrow morning works for the call."],
      NOW,
      TZ
    );
    expect(parsed?.dueAt).toBe("2026-11-24T16:00:00.000Z");
  });

  it("ignores non-string lead texts", () => {
    expect(
      parseAgreedCallback(["Tomorrow morning works!"], NOW, TZ, {
        leadTexts: [null as unknown as string]
      })
    ).toBeNull();
  });

  it("uses a zone named in the AI text over the business zone", () => {
    const parsed = parseAgreedCallback(
      ["I will call you tomorrow at 2:30 PM Eastern."],
      NOW,
      TZ
    );
    expect(parsed?.dueAt).toBe("2026-11-24T19:30:00.000Z");
    expect(parsed?.zoneUsed).toBe("America/New_York");
    expect(
      parseAgreedCallback(["I will call you tomorrow at 2:30 PM Pacific."], NOW, TZ)
        ?.dueAt
    ).toBe("2026-11-24T22:30:00.000Z");
    expect(
      parseAgreedCallback(["I will call you tomorrow at 2:30 PM ET."], NOW, TZ)?.dueAt
    ).toBe("2026-11-24T19:30:00.000Z");
  });

  it("a 'Mt.' in an address is not the Mountain zone", () => {
    const parsed = parseAgreedCallback(
      ["I will call you tomorrow at 2 PM. The office is on Mt. Vernon Ave."],
      NOW,
      TZ
    );
    expect(parsed?.dueAt).toBe("2026-11-24T21:00:00.000Z");
    expect(parsed?.zoneUsed).toBe(TZ);
  });

  it("a named zone beats the contact zone", () => {
    const parsed = parseAgreedCallback(
      ["I will call you tomorrow at 2:30 PM Eastern."],
      NOW,
      TZ,
      { contactZone: "America/Los_Angeles" }
    );
    expect(parsed?.dueAt).toBe("2026-11-24T19:30:00.000Z");
    expect(parsed?.zoneUsed).toBe("America/New_York");
  });

  it("falls back to the contact zone when the AI names none", () => {
    const parsed = parseAgreedCallback(
      ["Tomorrow morning works, I will call you then."],
      NOW,
      TZ,
      { contactZone: "America/New_York" }
    );
    expect(parsed?.dueAt).toBe("2026-11-24T14:00:00.000Z");
    expect(parsed?.zoneUsed).toBe("America/New_York");
  });

  it("conditional wording is not an agreement", () => {
    expect(
      parseAgreedCallback(["I will call you tomorrow morning if you are free."], NOW, TZ)
    ).toBeNull();
    expect(
      parseAgreedCallback(["Would you like me to call you tomorrow morning?"], NOW, TZ)
    ).toBeNull();
    expect(
      parseAgreedCallback(["I will call you tomorrow at 2 PM only if that works."], NOW, TZ)
    ).toBeNull();
    expect(
      parseAgreedCallback(["I will call you tomorrow morning unless something comes up."], NOW, TZ)
    ).toBeNull();
  });

  it("a conditional in another sentence does not veto the agreement", () => {
    // "Would you like" in the agreement's own sentence vetoes; "if you"
    // in an unrelated sentence does not. The "for the call" keeps the
    // "works" line an agreement, so the veto is what this test exercises.
    expect(
      parseAgreedCallback(
        ["Tomorrow morning works. Would you like me to call you then?"],
        NOW,
        TZ
      )
    ).toBeNull();
    expect(
      parseAgreedCallback(
        ["Tomorrow morning works for the call. Let me know if you need anything."],
        NOW,
        TZ
      )?.dueAt
    ).toBe("2026-11-24T16:00:00.000Z");
  });

  it("maps 'today at H[:MM] am/pm' to that clock time today", () => {
    expect(
      parseAgreedCallback(["I will call you today at 2 pm."], NOW, TZ)?.dueAt
    ).toBe("2026-11-23T21:00:00.000Z");
    expect(
      parseAgreedCallback(["I will call you today at 2:30 pm."], NOW, TZ)?.dueAt
    ).toBe("2026-11-23T21:30:00.000Z");
  });

  it("maps 'tonight' to 18:00 today", () => {
    expect(parseAgreedCallback(["I will call you tonight."], NOW, TZ)?.dueAt).toBe(
      "2026-11-24T01:00:00.000Z"
    );
  });

  it("returns null for a 'today' time that is already past", () => {
    expect(parseAgreedCallback(["I will call you today at 9 am."], NOW, TZ)).toBeNull();
    expect(
      parseAgreedCallback(["I will call you today at 25 am."], NOW, TZ)
    ).toBeNull();
    expect(
      parseAgreedCallback(["I will call you today at 2:99 pm."], NOW, TZ)
    ).toBeNull();
  });

  it("skips a past 'today' turn and parses a later one", () => {
    const parsed = parseAgreedCallback(
      ["I will call you today at 9 am.", "I will call you tomorrow morning."],
      NOW,
      TZ
    );
    expect(parsed?.dueAt).toBe("2026-11-24T16:00:00.000Z");
  });
});

describe("parseAgreedCallback brief 9 gaps", () => {
  // NCPO's hand cases use now = 1 PM Phoenix, business zone America/Phoenix.
  const NOW_1PM = new Date("2026-11-23T20:00:00.000Z");
  // Morning, so a "today at noon" callback is still in the future.
  const NOW_MORNING = new Date("2026-11-23T15:00:00.000Z");

  it("a zone word far from the clock is not the callback zone", () => {
    // "Central Ave" is a street, "Mountain View" a listing, "PT" physical
    // therapy: none of them is attached to the clock, so all three fall
    // through to the business zone.
    const central = parseAgreedCallback(
      ["I'll call you tomorrow at 3pm about the Central Ave property."],
      NOW_1PM,
      TZ
    );
    expect(central?.dueAt).toBe("2026-11-24T22:00:00.000Z");
    expect(central?.zoneUsed).toBe(TZ);
    const mountain = parseAgreedCallback(
      ["We'll call you tomorrow at 10am to go over the Mountain View listing."],
      NOW_1PM,
      TZ
    );
    expect(mountain?.dueAt).toBe("2026-11-24T17:00:00.000Z");
    expect(mountain?.zoneUsed).toBe(TZ);
    const pt = parseAgreedCallback(
      ["I'll call you tomorrow at 2pm to talk about PT options."],
      NOW_1PM,
      TZ
    );
    expect(pt?.dueAt).toBe("2026-11-24T21:00:00.000Z");
    expect(pt?.zoneUsed).toBe(TZ);
  });

  it("'et cetera' after the clock is not the Eastern zone", () => {
    const parsed = parseAgreedCallback(
      ["I'll call you tomorrow at 3pm, et cetera."],
      NOW_1PM,
      TZ
    );
    expect(parsed?.dueAt).toBe("2026-11-24T22:00:00.000Z");
    expect(parsed?.zoneUsed).toBe(TZ);
  });

  it("a zone word attached to the clock is honored", () => {
    expect(
      parseAgreedCallback(["I will call you tomorrow at 3pm Eastern."], NOW, TZ)
        ?.dueAt
    ).toBe("2026-11-24T20:00:00.000Z");
    expect(
      parseAgreedCallback(["I will call you tomorrow at 3 PM ET."], NOW, TZ)?.zoneUsed
    ).toBe("America/New_York");
    expect(
      parseAgreedCallback(["I will call you tomorrow at 3pm (PT)."], NOW, TZ)?.dueAt
    ).toBe("2026-11-24T23:00:00.000Z");
    expect(
      parseAgreedCallback(
        ["I will call you tomorrow at 3pm Mountain time."],
        NOW,
        TZ
      )?.zoneUsed
    ).toBe("America/Denver");
  });

  it("a zone word attached to the day-part anchor is honored", () => {
    const parsed = parseAgreedCallback(
      ["I will call you tomorrow morning Eastern."],
      NOW,
      TZ
    );
    expect(parsed?.dueAt).toBe("2026-11-24T14:00:00.000Z");
    expect(parsed?.zoneUsed).toBe("America/New_York");
  });

  it("a zone word attached to a noon anchor is honored", () => {
    const parsed = parseAgreedCallback(
      ["I will call you tomorrow at noon Eastern."],
      NOW,
      TZ
    );
    expect(parsed?.dueAt).toBe("2026-11-24T17:00:00.000Z");
    expect(parsed?.zoneUsed).toBe("America/New_York");
  });

  it("maps 'tomorrow at 3 p.m.', 'tomorrow at noon', 'tomorrow at 15:00'", () => {
    expect(
      parseAgreedCallback(["I will call you tomorrow at 3 p.m."], NOW, TZ)?.dueAt
    ).toBe("2026-11-24T22:00:00.000Z");
    expect(
      parseAgreedCallback(["I will call you tomorrow at noon."], NOW, TZ)?.dueAt
    ).toBe("2026-11-24T19:00:00.000Z");
    expect(
      parseAgreedCallback(["I will call you tomorrow at 15:00."], NOW, TZ)?.dueAt
    ).toBe("2026-11-24T22:00:00.000Z");
  });

  it("maps the same clock forms for 'today'", () => {
    expect(
      parseAgreedCallback(["I will call you today at 3 p.m."], NOW_MORNING, TZ)
        ?.dueAt
    ).toBe("2026-11-23T22:00:00.000Z");
    expect(
      parseAgreedCallback(["I will call you today at noon."], NOW_MORNING, TZ)
        ?.dueAt
    ).toBe("2026-11-23T19:00:00.000Z");
    expect(
      parseAgreedCallback(["I will call you today at 15:00."], NOW_MORNING, TZ)
        ?.dueAt
    ).toBe("2026-11-23T22:00:00.000Z");
  });

  it("a bare 12-hour clock with no am/pm is still out of v1", () => {
    expect(parseAgreedCallback(["I will call you tomorrow at 9:00."], NOW, TZ)).toBeNull();
  });
});

describe("parseAgreedCallback NCPO fix brief (Dec 2)", () => {
  it("takes the anchor from the agreement sentence, not a sign-off 'tonight'", () => {
    // "Stay warm tonight!" and "Have a great evening tonight!" are
    // sign-offs, not the callback: the agreement sentence says tomorrow.
    const morning = parseAgreedCallback(
      ["Tomorrow morning works, I'll call you then. Stay warm tonight!"],
      NOW,
      TZ
    );
    expect(morning?.dueAt).toBe("2026-11-24T16:00:00.000Z");
    expect(morning?.agreedText).toBe("Tomorrow morning works, I'll call you then");
    const afternoon = parseAgreedCallback(
      ["Tomorrow afternoon works, I'll call you then. Have a great evening tonight!"],
      NOW,
      TZ
    );
    expect(afternoon?.dueAt).toBe("2026-11-24T21:00:00.000Z");
    expect(afternoon?.agreedText).toBe("Tomorrow afternoon works, I'll call you then");
  });

  it("keeps a 'tomorrow at' anchor when a later sentence says 'tonight'", () => {
    const parsed = parseAgreedCallback(
      ["I'll call you tomorrow at 2 PM. Talk tonight if anything changes."],
      NOW,
      TZ
    );
    expect(parsed?.dueAt).toBe("2026-11-24T21:00:00.000Z");
    expect(parsed?.agreedText).toBe("I'll call you tomorrow at 2 PM");
  });

  it("still maps a bare 'tonight' agreement to 18:00 today", () => {
    expect(parseAgreedCallback(["Great, I'll call you tonight."], NOW, TZ)?.dueAt).toBe(
      "2026-11-24T01:00:00.000Z"
    );
  });

  it("falls back to the whole turn when the agreement sentence has no anchor", () => {
    // The anchor lives in a sentence with no agreement phrase, so the
    // agreement sentence has none and the whole turn is scanned.
    const parsed = parseAgreedCallback(
      ["I'll call you. Tomorrow at 2 PM works for me?"],
      NOW,
      TZ
    );
    expect(parsed?.dueAt).toBe("2026-11-24T21:00:00.000Z");
  });

  it("takes the anchor from a later agreement sentence when the first has none", () => {
    const parsed = parseAgreedCallback(["I'll call you. Tomorrow morning works."], NOW, TZ);
    expect(parsed?.dueAt).toBe("2026-11-24T16:00:00.000Z");
  });
});

describe("parseAgreedCallback NCPO fix brief follow-up (Dec 2)", () => {
  it("gates a bare 'works' line on the immediately preceding caller turn only", () => {
    // The showing case: an earlier caller turn mentioned a call, but the
    // turn right before the AI reply is about the showing, so no callback.
    expect(
      hasAgreedCallback(
        ["Tomorrow morning works for the showing."],
        [],
        () => ["can we do the showing?"]
      )
    ).toBe(false);
    expect(
      parseAgreedCallback(["Tomorrow morning works for the showing."], NOW, TZ, {
        leadTextsForTurn: () => ["can we do the showing?"]
      })
    ).toBeNull();
    // The same line counts when the preceding turn asked for a call.
    const parsed = parseAgreedCallback(["Tomorrow morning works."], NOW, TZ, {
      leadTextsForTurn: () => ["yes call me"]
    });
    expect(parsed?.dueAt).toBe("2026-11-24T16:00:00.000Z");
  });

  it("prefers the anchor after the agreement phrase in one sentence", () => {
    // "today at 3 PM" sits before the agreement phrase; the callback is
    // the "tomorrow morning" after it.
    expect(
      parseAgreedCallback(
        ["It's late today at 3 PM already, but I'll call you tomorrow morning."],
        NOW,
        TZ
      )?.dueAt
    ).toBe("2026-11-24T16:00:00.000Z");
    expect(
      parseAgreedCallback(["Stay warm tonight, I'll call you tomorrow morning."], NOW, TZ)
        ?.dueAt
    ).toBe("2026-11-24T16:00:00.000Z");
  });

  it("still takes an anchor before the agreement phrase when none follows it", () => {
    expect(
      parseAgreedCallback(["Tomorrow morning, I'll call you then."], NOW, TZ)?.dueAt
    ).toBe("2026-11-24T16:00:00.000Z");
  });
});

describe("recordAgreedCallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  const callInput = {
    businessId: BIZ,
    contactId: CONTACT,
    contactE164: PHONE,
    contactName: NAME,
    aiTexts: ["Tomorrow morning works. I will call you then."],
    source: "call" as const,
    sourceId: "44444444-4444-4444-8444-444444444444",
    now: NOW
  };

  it("call variant: creates exactly one dated todo and one owner alert", async () => {
    const { db } = makeDb([
      businessTz(),
      contactOwner(OWNER),
      member(true),
      noDupe(),
      refExists(),
      refExists(),
      createdTodo()
    ]);
    const result = await recordAgreedCallback(db, callInput);
    expect(result.created).toBe(true);
    expect(result.todoId).toBe("todo-1");
    expect(result.dueAt).toBe("2026-11-24T16:00:00.000Z");
    expect(vi.mocked(dispatchUrgentNotification)).toHaveBeenCalledTimes(1);
    const alert = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(alert.kind).toBe("agreed_callback");
    expect(alert.contactE164).toBe(PHONE);
    expect(alert.ctaPath).toBe("/dashboard/todos");
    expect(alert.summary).toContain(NAME);
    expect(alert.payload?.todoId).toBe("todo-1");
  });

  it("SMS variant: creates exactly one dated todo and one owner alert", async () => {
    const { db } = makeDb([
      businessTz(),
      contactOwner(OWNER),
      member(true),
      noDupe(),
      refExists(),
      refExists(),
      createdTodo({ details: "[agreed-callback] Tomorrow morning works. (via sms)" })
    ]);
    const result = await recordAgreedCallback(db, {
      ...callInput,
      source: "sms",
      sourceId: "job-1",
      aiTexts: ["Tomorrow morning works, I will give you a call then."]
    });
    expect(result.created).toBe(true);
    expect(vi.mocked(dispatchUrgentNotification)).toHaveBeenCalledTimes(1);
  });

  it("creates no todo and no alert when the AI did not agree to a callback", async () => {
    const { db } = makeDb([businessTz()]);
    const result = await recordAgreedCallback(db, {
      ...callInput,
      aiTexts: ["Our hours are 9 to 5. Let me know if you have questions."]
    });
    expect(result.created).toBe(false);
    expect(vi.mocked(dispatchUrgentNotification)).not.toHaveBeenCalled();
  });

  it("uses the per-turn lead text when the call source passes one", async () => {
    // The showing case: the preceding caller turn is about the showing,
    // so the bare "works" line is not a callback.
    const showing = makeDb([businessTz()]);
    const showingResult = await recordAgreedCallback(showing.db, {
      ...callInput,
      aiTexts: ["Tomorrow morning works for the showing."],
      leadTextsForTurn: () => ["can we do the showing?"]
    });
    expect(showingResult.created).toBe(false);
    expect(showingResult.reason).toBe("no_agreement");
    expect(vi.mocked(dispatchUrgentNotification)).not.toHaveBeenCalled();

    // The same line counts when the preceding turn asked for a call.
    const { db } = makeDb([
      businessTz(),
      contactOwner(OWNER),
      member(true),
      noDupe(),
      refExists(),
      refExists(),
      createdTodo()
    ]);
    const result = await recordAgreedCallback(db, {
      ...callInput,
      aiTexts: ["Tomorrow morning works."],
      leadTextsForTurn: () => ["yes call me"]
    });
    expect(result.created).toBe(true);
    expect(result.dueAt).toBe("2026-11-24T16:00:00.000Z");
    expect(vi.mocked(dispatchUrgentNotification)).toHaveBeenCalledTimes(1);
  });

  it("a second identical agreement creates no second todo and no second alert", async () => {
    const { db } = makeDb([businessTz(), contactOwner(OWNER), member(true), dupeRow()]);
    const result = await recordAgreedCallback(db, callInput);
    expect(result.created).toBe(false);
    expect(result.reason).toBe("duplicate");
    expect(vi.mocked(dispatchUrgentNotification)).not.toHaveBeenCalled();
  });

  it("assigns the owner when the contact has an active owner, null when unowned", async () => {
    const owned = makeDb([
      businessTz(),
      contactOwner(OWNER),
      member(true),
      noDupe(),
      refExists(),
      refExists(),
      createdTodo()
    ]);
    const ownedResult = await recordAgreedCallback(owned.db, callInput);
    expect(ownedResult.created).toBe(true);

    const unowned = makeDb([
      businessTz(),
      contactOwner(null),
      noDupe(),
      refExists(),
      createdTodo({ assignee_employee_id: null })
    ]);
    const unownedResult = await recordAgreedCallback(unowned.db, callInput);
    expect(unownedResult.created).toBe(true);
    expect(vi.mocked(dispatchUrgentNotification)).toHaveBeenCalledTimes(2);
  });

  it("assigns null when the owner member is inactive", async () => {
    const { db } = makeDb([
      businessTz(),
      contactOwner(OWNER),
      member(false),
      noDupe(),
      refExists(),
      createdTodo({ assignee_employee_id: null })
    ]);
    const result = await recordAgreedCallback(db, callInput);
    expect(result.created).toBe(true);
    expect(vi.mocked(dispatchUrgentNotification)).toHaveBeenCalledTimes(1);
  });

  it("never throws when the database fails", async () => {
    const { db } = makeDb([{ data: null, error: { message: "db down" } }]);
    const result = await recordAgreedCallback(db, callInput);
    expect(result.created).toBe(false);
    expect(vi.mocked(dispatchUrgentNotification)).not.toHaveBeenCalled();
  });

  it("returns an error result when the owner alert fails", async () => {
    vi.mocked(dispatchUrgentNotification).mockRejectedValueOnce(new Error("notify down"));
    const { db } = makeDb([
      businessTz(),
      contactOwner(OWNER),
      member(true),
      noDupe(),
      refExists(),
      refExists(),
      createdTodo()
    ]);
    const result = await recordAgreedCallback(db, callInput);
    expect(result.created).toBe(false);
    expect(result.reason).toBe("error");
  });

  it("returns an error result when the alert fails with a non-Error", async () => {
    vi.mocked(dispatchUrgentNotification).mockRejectedValueOnce("notify down");
    const { db } = makeDb([
      businessTz(),
      contactOwner(OWNER),
      member(true),
      noDupe(),
      refExists(),
      refExists(),
      createdTodo()
    ]);
    const result = await recordAgreedCallback(db, callInput);
    expect(result.created).toBe(false);
    expect(result.reason).toBe("error");
  });

  it("treats a missing business row as UTC and a null dupe result as no duplicate", async () => {
    const { db } = makeDb([
      { data: null, error: null },
      contactOwner(OWNER),
      member(true),
      { data: null, error: null },
      refExists(),
      refExists(),
      createdTodo()
    ]);
    const result = await recordAgreedCallback(db, callInput);
    expect(result.created).toBe(true);
    expect(result.dueAt).toBe("2026-11-24T09:00:00.000Z");
  });

  it("uses the current time when now is not given", async () => {
    const { db } = makeDb([
      businessTz(),
      contactOwner(OWNER),
      member(true),
      noDupe(),
      refExists(),
      refExists(),
      createdTodo()
    ]);
    const result = await recordAgreedCallback(db, { ...callInput, now: undefined });
    expect(result.created).toBe(true);
    expect(typeof result.dueAt).toBe("string");
  });

  it("returns contact_lookup_failed when the contact read fails", async () => {
    const { db } = makeDb([businessTz(), { data: null, error: { message: "db down" } }]);
    const result = await recordAgreedCallback(db, callInput);
    expect(result.created).toBe(false);
    expect(result.reason).toBe("contact_lookup_failed");
  });

  it("returns dedupe_lookup_failed when the dupe read fails", async () => {
    const { db } = makeDb([
      businessTz(),
      contactOwner(OWNER),
      member(true),
      { data: null, error: { message: "db down" } }
    ]);
    const result = await recordAgreedCallback(db, callInput);
    expect(result.created).toBe(false);
    expect(result.reason).toBe("dedupe_lookup_failed");
  });

  it("uses 'the lead' when the contact has no name", async () => {
    const { db } = makeDb([
      businessTz(),
      contactOwner(OWNER),
      member(true),
      noDupe(),
      refExists(),
      refExists(),
      createdTodo()
    ]);
    const result = await recordAgreedCallback(db, { ...callInput, contactName: null });
    expect(result.created).toBe(true);
    const alert = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(alert.summary).toContain("the lead");
  });

  it("skips empty and non-string turns", async () => {
    const { db } = makeDb([
      businessTz(),
      contactOwner(OWNER),
      member(true),
      noDupe(),
      refExists(),
      refExists(),
      createdTodo()
    ]);
    const result = await recordAgreedCallback(db, {
      ...callInput,
      aiTexts: ["", null as unknown as string, "Tomorrow morning works. I will call you then."]
    });
    expect(result.created).toBe(true);
  });

  it("a 'today' time already past creates nothing", async () => {
    // The shape check passes (anchor + agreement), the business and
    // contact reads run, then the parse drops the past due instant.
    const { db } = makeDb([businessTz(), contactOwner(OWNER)]);
    const result = await recordAgreedCallback(db, {
      ...callInput,
      aiTexts: ["I will call you today at 9 am."]
    });
    expect(result.created).toBe(false);
    expect(result.reason).toBe("no_agreement");
    expect(vi.mocked(dispatchUrgentNotification)).not.toHaveBeenCalled();
  });

  it("a bare 'works' line creates nothing without a call in the lead's message", async () => {
    const { db } = makeDb([businessTz()]);
    const result = await recordAgreedCallback(db, {
      ...callInput,
      aiTexts: ["Tomorrow morning works!"]
    });
    expect(result.created).toBe(false);
    expect(result.reason).toBe("no_agreement");
    expect(vi.mocked(dispatchUrgentNotification)).not.toHaveBeenCalled();
  });

  it("a bare 'works' line creates a task when the lead asked for a call", async () => {
    const { db } = makeDb([
      businessTz(),
      contactOwner(OWNER),
      member(true),
      noDupe(),
      refExists(),
      refExists(),
      createdTodo()
    ]);
    const result = await recordAgreedCallback(db, {
      ...callInput,
      aiTexts: ["Tomorrow morning works!"],
      leadTexts: ["Can you call me tomorrow morning?"]
    });
    expect(result.created).toBe(true);
    expect(result.dueAt).toBe("2026-11-24T16:00:00.000Z");
  });

  it("uses the contact zone when the AI names none, and states it in the todo", async () => {
    const { db, inserts } = makeDb([
      businessTz(),
      contactOwnerWithTz(OWNER, "America/New_York"),
      member(true),
      noDupe(),
      refExists(),
      refExists(),
      createdTodo()
    ]);
    const result = await recordAgreedCallback(db, callInput);
    expect(result.created).toBe(true);
    expect(result.dueAt).toBe("2026-11-24T14:00:00.000Z");
    const details = (inserts[0] as { details?: unknown }).details;
    expect(typeof details).toBe("string");
    expect(details as string).toContain("America/New_York");
  });

  it("uses a zone named in the AI text over the contact zone, and states it", async () => {
    const { db, inserts } = makeDb([
      businessTz(),
      contactOwnerWithTz(OWNER, "America/Los_Angeles"),
      member(true),
      noDupe(),
      refExists(),
      refExists(),
      createdTodo()
    ]);
    const result = await recordAgreedCallback(db, {
      ...callInput,
      aiTexts: ["I will call you tomorrow at 2:30 PM Eastern."]
    });
    expect(result.created).toBe(true);
    expect(result.dueAt).toBe("2026-11-24T19:30:00.000Z");
    const details = (inserts[0] as { details?: unknown }).details;
    expect(details as string).toContain("America/New_York");
  });
});
