import { describe, expect, it } from "vitest";
import type { HandoffContext } from "../supabase/functions/_shared/voice_handoff";
import {
  availableHandoffTargets,
  availableSummaryRecipients,
  filterHandoffContext,
  flowAlertRecipients,
  handoffTargetAvailable,
  loadRosterAvailability,
  type AvailabilityDb,
  type RosterPhoneRow
} from "../supabase/functions/_shared/ai_flows/roster_availability";

/**
 * Live-transfer rings, pre-transfer heads-up texts, and call summaries must
 * skip teammates the team text-offer step already skips. These tests pin the
 * pure half of that: filterRosterByAvailability decides who is available,
 * and the owner-alert exception is the only way a person on time off still
 * receives a text.
 */

const CLOCK = { isoDate: "2026-10-20", weekday: "tue" as const, minutes: 10 * 60 };

const DAVE = "+16025245719";
const GABBY = "+14807202013";
const JASON = "+14807039575";
const AMY = "+16026951142";
const EXTERNAL = "+14155550199";

function row(id: string, phone: string, extra: Partial<RosterPhoneRow> = {}): RosterPhoneRow {
  return { id, name: id, phone_e164: phone, ...extra };
}

const ROSTER: RosterPhoneRow[] = [
  row("dave", DAVE),
  row("gabby", GABBY),
  row("jason", JASON),
  row("amy", AMY, {
    routing_enabled: false,
    named_routing_enabled: true,
    named_broadcast_enabled: true,
    team_broadcast_enabled: false
  })
];

describe("availableHandoffTargets", () => {
  it("drops a teammate on time off and keeps ladder order, including the owner", () => {
    const targets = [
      { memberId: "gabby", e164: GABBY, name: "Gabrielle Mota" },
      { memberId: "dave", e164: DAVE, name: "Dave Lane" },
      { memberId: "amy", e164: AMY, name: "Amy Laidlaw" }
    ];
    expect(
      availableHandoffTargets(targets, ROSTER, new Set(["gabby"]), CLOCK).map((t) => t.e164)
    ).toEqual([DAVE, AMY]);
  });

  it("drops Jason and Gabby together when both are out, leaving Dave", () => {
    const targets = [
      { e164: GABBY, name: "Gabrielle Mota" },
      { e164: DAVE, name: "Dave Lane" },
      { e164: JASON, name: "Jason Lane" }
    ];
    expect(
      availableHandoffTargets(targets, ROSTER, new Set(["gabby", "jason"]), CLOCK).map((t) => t.name)
    ).toEqual(["Dave Lane"]);
  });

  it("keeps a saved contact, which has no roster member id, and still drops the teammate on time off", () => {
    expect(
      availableHandoffTargets(
        [
          { memberId: "gabby", e164: GABBY, name: "Gabrielle Mota" },
          { e164: EXTERNAL, name: "answering service" }
        ],
        ROSTER,
        new Set(["gabby"]),
        CLOCK
      ).map((t) => t.e164)
    ).toEqual([EXTERNAL]);
  });

  it("keeps a number that is not on the roster", () => {
    expect(
      availableHandoffTargets(
        [{ e164: EXTERNAL, name: "answering service" }],
        ROSTER,
        new Set(["gabby"]),
        CLOCK
      )
    ).toEqual([{ e164: EXTERNAL, name: "answering service" }]);
  });

  it("drops an employee ref that is not on the active roster", () => {
    expect(
      availableHandoffTargets(
        [{ memberId: "gone", e164: "+16025550000", name: "Former" }],
        ROSTER,
        new Set(),
        CLOCK
      )
    ).toEqual([]);
  });

  it("drops a blank number", () => {
    expect(availableHandoffTargets([{ e164: "  ", name: "nobody" }], ROSTER, new Set(), CLOCK)).toEqual(
      []
    );
  });

  it("drops someone outside their weekly schedule, and someone who opted out of named routing", () => {
    const roster: RosterPhoneRow[] = [
      row("early", DAVE, { weekly_schedule: { mon: [["09:00", "12:00"]] } }),
      row("named-off", GABBY, { named_routing_enabled: false }),
      row("open", JASON)
    ];
    const targets = [
      { memberId: "early", e164: DAVE },
      { memberId: "named-off", e164: GABBY },
      { memberId: "open", e164: JASON }
    ];
    expect(availableHandoffTargets(targets, roster, new Set(), CLOCK).map((t) => t.e164)).toEqual([
      JASON
    ]);
  });

  it("does not let a preferred window reshuffle an authored ladder", () => {
    const roster: RosterPhoneRow[] = [
      row("dave", DAVE),
      row("gabby", GABBY, { preferred_windows: { tue: [["09:00", "12:00"]] } })
    ];
    const targets = [
      { memberId: "dave", e164: DAVE },
      { memberId: "gabby", e164: GABBY }
    ];
    expect(availableHandoffTargets(targets, roster, new Set(), CLOCK).map((t) => t.e164)).toEqual([
      DAVE,
      GABBY
    ]);
  });

  it("matches a hardcoded phone when the target has no member id", () => {
    expect(
      availableHandoffTargets([{ e164: GABBY }], ROSTER, new Set(["gabby"]), CLOCK)
    ).toEqual([]);
  });
});

describe("handoffTargetAvailable", () => {
  it("is false for a roster phone on time off and true for anyone else", () => {
    const availability = {
      roster: ROSTER,
      offIds: new Set(["gabby"]),
      clock: CLOCK,
      ownerE164: AMY
    };
    expect(handoffTargetAvailable(GABBY, availability)).toBe(false);
    expect(handoffTargetAvailable(DAVE, availability)).toBe(true);
    expect(handoffTargetAvailable(EXTERNAL, availability)).toBe(true);
  });
});

describe("availableSummaryRecipients", () => {
  const base = {
    roster: ROSTER,
    offIds: new Set(["gabby", "amy"]),
    clock: CLOCK,
    ownerE164: AMY
  };

  it("keeps the owner when they are the only recipient and on time off", () => {
    expect(availableSummaryRecipients({ ...base, recipients: [AMY] })).toEqual({
      recipients: [AMY],
      ownerKeptDespiteTimeOff: true
    });
  });

  it("drops the owner when another recipient is still available", () => {
    expect(availableSummaryRecipients({ ...base, recipients: [DAVE, AMY] })).toEqual({
      recipients: [DAVE],
      ownerKeptDespiteTimeOff: false
    });
  });

  it("keeps the owner when every other recipient is unavailable", () => {
    expect(availableSummaryRecipients({ ...base, recipients: [GABBY, AMY] })).toEqual({
      recipients: [AMY],
      ownerKeptDespiteTimeOff: true
    });
  });

  it("drops a non-owner who is the only recipient and on time off", () => {
    expect(availableSummaryRecipients({ ...base, recipients: [GABBY] })).toEqual({
      recipients: [],
      ownerKeptDespiteTimeOff: false
    });
  });

  it("keeps an available teammate and ignores blanks and duplicates", () => {
    expect(
      availableSummaryRecipients({
        ...base,
        offIds: new Set(["gabby"]),
        recipients: ["  ", DAVE, DAVE, GABBY]
      })
    ).toEqual({ recipients: [DAVE], ownerKeptDespiteTimeOff: false });
  });

  it("does not treat an available owner as the time-off exception", () => {
    expect(
      availableSummaryRecipients({
        ...base,
        offIds: new Set(),
        recipients: [AMY]
      })
    ).toEqual({ recipients: [AMY], ownerKeptDespiteTimeOff: false });
  });
});

describe("flowAlertRecipients", () => {
  const base = {
    roster: ROSTER,
    offIds: new Set(["gabby"]),
    clock: CLOCK,
    ownerE164: AMY
  };

  it("drops a teammate on time off and keeps everyone else, including the owner", () => {
    expect(flowAlertRecipients({ ...base, recipients: [GABBY, DAVE, AMY] })).toEqual({
      recipients: [DAVE, AMY],
      ownerKeptDespiteTimeOff: false,
      fellBackToOwner: false
    });
  });

  it("keeps the owner when they are the only recipient and on time off", () => {
    expect(
      flowAlertRecipients({
        ...base,
        offIds: new Set(["amy"]),
        recipients: [AMY]
      })
    ).toEqual({
      recipients: [AMY],
      ownerKeptDespiteTimeOff: true,
      fellBackToOwner: false
    });
  });

  it("falls back to the owner when the only recipient is a teammate on time off", () => {
    expect(flowAlertRecipients({ ...base, recipients: [GABBY] })).toEqual({
      recipients: [AMY],
      ownerKeptDespiteTimeOff: false,
      fellBackToOwner: true
    });
  });

  it("drops someone outside their weekly schedule and falls back to the owner", () => {
    const roster: RosterPhoneRow[] = [
      row("early", DAVE, { weekly_schedule: { mon: [["09:00", "12:00"]] } }),
      row("amy", AMY)
    ];
    expect(
      flowAlertRecipients({
        roster,
        offIds: new Set(),
        clock: CLOCK,
        ownerE164: AMY,
        recipients: [DAVE]
      })
    ).toEqual({
      recipients: [AMY],
      ownerKeptDespiteTimeOff: false,
      fellBackToOwner: true
    });
  });

  it("returns nobody when every recipient is unavailable and there is no owner number", () => {
    expect(
      flowAlertRecipients({
        ...base,
        ownerE164: "  ",
        recipients: [GABBY]
      })
    ).toEqual({
      recipients: [],
      ownerKeptDespiteTimeOff: false,
      fellBackToOwner: false
    });
  });
});

describe("filterHandoffContext", () => {
  function ctx(over: Partial<HandoffContext> = {}): HandoffContext {
    return {
      to_e164: "+14159851909",
      steps: [
        { to_e164: DAVE, ring_secs: 20 },
        { to_e164: AMY, ring_secs: 20 }
      ],
      ai_takeover: {
        notify_e164: DAVE,
        also_notify_e164: AMY,
        answer_first: true,
        persona: "office"
      },
      star_alerts: true,
      ...over
    };
  }

  const availability = {
    roster: ROSTER,
    offIds: new Set<string>(),
    clock: CLOCK,
    ownerE164: AMY
  };

  it("leaves an all-available chain unchanged", () => {
    const input = ctx();
    expect(filterHandoffContext(input, availability)).toEqual(input);
  });

  it("drops a vacation ring and that person's summary, and keeps the owner copy", () => {
    const out = filterHandoffContext(ctx(), { ...availability, offIds: new Set(["dave"]) });
    expect(out.steps).toEqual([{ to_e164: AMY, ring_secs: 20 }]);
    expect(out.ai_takeover?.notify_e164).toBe(AMY);
    expect(out.ai_takeover?.also_notify_e164).toBeUndefined();
    expect(out.ai_takeover?.persona).toBe("office");
    expect(out.star_alerts).toBe(true);
  });

  it("still texts the owner when everyone on the chain is on time off", () => {
    const out = filterHandoffContext(ctx(), {
      ...availability,
      offIds: new Set(["dave", "amy"])
    });
    expect(out.steps).toEqual([]);
    expect(out.ai_takeover?.notify_e164).toBe(AMY);
    expect(out.ai_takeover?.also_notify_e164).toBeUndefined();
    expect(out.ai_takeover?.answer_first).toBe(true);
  });

  it("texts the owner when the only summary recipient is a teammate on time off", () => {
    const out = filterHandoffContext(
      ctx({
        ai_takeover: { notify_e164: GABBY, answer_first: true }
      }),
      { ...availability, offIds: new Set(["gabby"]) }
    );
    expect(out.ai_takeover?.notify_e164).toBe(AMY);
  });

  it("clears the summary when nobody is available and the account has no owner number", () => {
    const out = filterHandoffContext(
      ctx({ ai_takeover: { notify_e164: GABBY } }),
      { ...availability, offIds: new Set(["gabby"]), ownerE164: null }
    );
    expect(out.ai_takeover?.notify_e164).toBe("");
    expect(out.ai_takeover?.also_notify_e164).toBeUndefined();
  });

  it("filters rings on a chain with no AI takeover", () => {
    const out = filterHandoffContext(ctx({ ai_takeover: null }), {
      ...availability,
      offIds: new Set(["dave"])
    });
    expect(out.steps).toEqual([{ to_e164: AMY, ring_secs: 20 }]);
    expect(out.ai_takeover).toBeNull();
  });
});

type RowResult = { data: unknown; error: { message: string } | null };

function scriptedDb(tables: Record<string, RowResult>): { db: AvailabilityDb; calls: string[] } {
  const calls: string[] = [];
  const filter = (table: string) => {
    const api = {
      eq(column: string, value: unknown) {
        calls.push(`${table}.eq.${column}=${String(value)}`);
        return api;
      },
      maybeSingle() {
        calls.push(`${table}.maybeSingle`);
        return Promise.resolve(tables[table] ?? { data: null, error: null });
      },
      then(
        onFulfilled: (value: RowResult) => unknown,
        onRejected?: (reason: unknown) => unknown
      ) {
        calls.push(`${table}.list`);
        return Promise.resolve(tables[table] ?? { data: null, error: null }).then(
          onFulfilled,
          onRejected
        );
      }
    };
    return api;
  };
  const db: AvailabilityDb = {
    from(table: string) {
      calls.push(`from:${table}`);
      return { select: () => filter(table) };
    }
  };
  return { db, calls };
}

describe("loadRosterAvailability", () => {
  const now = new Date("2026-10-20T15:00:00Z");

  it("reads the active roster, today's time off in the business timezone, and the owner number", async () => {
    const { db, calls } = scriptedDb({
      businesses: { data: { timezone: "America/Phoenix" }, error: null },
      ai_flow_team_members: {
        data: [
          { id: "gabby", name: "Gabrielle Mota", phone_e164: GABBY },
          { id: " ", name: "blank" },
          null
        ],
        error: null
      },
      employee_time_off: {
        data: [
          { member_id: "gabby", starts_on: "2026-10-15", ends_on: "2026-11-01" },
          { member_id: "old", starts_on: "2026-09-01", ends_on: "2026-10-19" },
          { member_id: "future", starts_on: "2026-10-21", ends_on: "2026-10-22" },
          { starts_on: "2026-10-15", ends_on: "2026-11-01" },
          null
        ],
        error: null
      },
      business_telnyx_settings: { data: { forward_to_e164: `  ${AMY}  ` }, error: null }
    });
    const loaded = await loadRosterAvailability(db, "biz-1", now);
    expect(loaded.clock.isoDate).toBe("2026-10-20");
    expect(loaded.clock.weekday).toBe("tue");
    expect([...loaded.offIds]).toEqual(["gabby"]);
    expect(loaded.roster.map((r) => r.id)).toEqual(["gabby"]);
    expect(loaded.ownerE164).toBe(AMY);
    expect(calls).toContain("ai_flow_team_members.eq.active=true");
    expect(calls).toContain("employee_time_off.eq.business_id=biz-1");
    expect(calls).toContain("businesses.eq.id=biz-1");
  });

  it("uses the business-local date, so a Phoenix evening is still the previous UTC day", async () => {
    const { db } = scriptedDb({
      businesses: { data: { timezone: "America/Phoenix" }, error: null },
      ai_flow_team_members: {
        data: [{ id: "gabby", name: "Gabrielle Mota", phone_e164: GABBY }],
        error: null
      },
      employee_time_off: {
        data: [{ member_id: "gabby", starts_on: "2026-10-19", ends_on: "2026-10-19" }],
        error: null
      },
      business_telnyx_settings: { data: null, error: null }
    });
    // 06:00 UTC is 23:00 the previous day in Phoenix.
    const loaded = await loadRosterAvailability(db, "biz-1", new Date("2026-10-20T06:00:00Z"));
    expect(loaded.clock.isoDate).toBe("2026-10-19");
    expect([...loaded.offIds]).toEqual(["gabby"]);
    expect(loaded.ownerE164).toBeNull();
  });

  it("falls back to UTC when the business has no timezone", async () => {
    const { db } = scriptedDb({
      businesses: { data: { timezone: null }, error: null },
      ai_flow_team_members: { data: [], error: null },
      employee_time_off: { data: null, error: null },
      business_telnyx_settings: { data: { forward_to_e164: "  " }, error: null }
    });
    const loaded = await loadRosterAvailability(db, "biz-1", now);
    expect(loaded.clock.isoDate).toBe("2026-10-20");
    expect(loaded.offIds.size).toBe(0);
    expect(loaded.ownerE164).toBeNull();
  });

  it("evaluates a member's schedule and time off in their own zone, not the business zone", async () => {
    // 2026-10-20T15:00:00Z is 08:00 Tuesday in Phoenix and 11:00 Tuesday in
    // New York. Both members work Tue 09:00-17:00: the New York member is
    // in-window at 11:00, the Phoenix member is not yet at 08:00. The
    // Phoenix member also holds a one-day absence on Oct 20; the New York
    // member holds none.
    const { db } = scriptedDb({
      businesses: { data: { timezone: "America/Phoenix" }, error: null },
      ai_flow_team_members: {
        data: [
          {
            id: "ny",
            name: "Nora York",
            phone_e164: "+12125550101",
            timezone: "America/New_York",
            weekly_schedule: { tue: [["09:00", "17:00"]] }
          },
          {
            id: "phx",
            name: "Pete Phoenix",
            phone_e164: "+16025550102",
            weekly_schedule: { tue: [["09:00", "17:00"]] }
          }
        ],
        error: null
      },
      employee_time_off: {
        data: [{ member_id: "phx", starts_on: "2026-10-20", ends_on: "2026-10-20" }],
        error: null
      },
      business_telnyx_settings: { data: null, error: null }
    });
    const loaded = await loadRosterAvailability(db, "biz-1", now);
    expect(loaded.roster.find((r) => r.id === "ny")?.clock).toEqual({
      isoDate: "2026-10-20",
      weekday: "tue",
      minutes: 11 * 60
    });
    expect(loaded.roster.find((r) => r.id === "phx")?.clock).toEqual({
      isoDate: "2026-10-20",
      weekday: "tue",
      minutes: 8 * 60
    });
    expect([...loaded.offIds]).toEqual(["phx"]);
    expect(
      availableHandoffTargets(
        [
          { memberId: "ny", e164: "+12125550101" },
          { memberId: "phx", e164: "+16025550102" }
        ],
        loaded.roster,
        loaded.offIds,
        loaded.clock
      ).map((t) => t.memberId)
    ).toEqual(["ny"]);
  });

  it("checks time off against the member's own date when the zones straddle midnight", async () => {
    // 2026-10-20T04:00:00Z is 21:00 Monday Oct 19 in Phoenix and 00:00
    // Tuesday Oct 20 in New York. A one-day absence on Oct 19 covers the
    // Phoenix member's today but not the New York member's.
    const { db } = scriptedDb({
      businesses: { data: { timezone: "America/Phoenix" }, error: null },
      ai_flow_team_members: {
        data: [
          { id: "ny", name: "Nora York", phone_e164: "+12125550101", timezone: "America/New_York" },
          { id: "phx", name: "Pete Phoenix", phone_e164: "+16025550102" }
        ],
        error: null
      },
      employee_time_off: {
        data: [
          { member_id: "ny", starts_on: "2026-10-19", ends_on: "2026-10-19" },
          { member_id: "phx", starts_on: "2026-10-19", ends_on: "2026-10-19" }
        ],
        error: null
      },
      business_telnyx_settings: { data: null, error: null }
    });
    const loaded = await loadRosterAvailability(
      db,
      "biz-1",
      new Date("2026-10-20T04:00:00Z")
    );
    expect([...loaded.offIds]).toEqual(["phx"]);
  });

  it("throws when the roster, time off, timezone, or owner lookup fails", async () => {
    const boom = { data: null, error: { message: "down" } };
    const ok = { data: [], error: null };
    const okOne = { data: { timezone: "UTC" }, error: null };
    const cases: Record<string, RowResult>[] = [
      { businesses: boom },
      { businesses: okOne, ai_flow_team_members: boom },
      { businesses: okOne, ai_flow_team_members: ok, employee_time_off: boom },
      {
        businesses: okOne,
        ai_flow_team_members: ok,
        employee_time_off: ok,
        business_telnyx_settings: boom
      }
    ];
    for (const tables of cases) {
      const { db } = scriptedDb(tables);
      await expect(loadRosterAvailability(db, "biz-1", now)).rejects.toThrow(/down/);
    }
  });
});
