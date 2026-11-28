import { describe, expect, it } from "vitest";
import { localClock } from "../supabase/functions/_shared/ai_flows/engine";
import { resolveAssignedAgentCopy } from "../supabase/functions/_shared/ai_flows/assigned_agent_copy";
import type { RosterAvailability } from "../supabase/functions/_shared/ai_flows/roster_availability";

/**
 * place_ai_call copySummaryToAssignedAgent: resolve the copy recipient from
 * the callee's assigned agent (contacts.owner_employee_id), honoring that
 * employee's availability and never double-texting the primary recipient.
 *
 * The copy is best-effort: every failure below returns null and the call
 * still places with the owner summary intact. A lookup failure must never
 * fail the call, and an unavailable agent must never be texted a summary
 * about a lead they cannot work right now.
 */

const BIZ = "00000000-0000-0000-0000-000000000001";
const LEAD = "+16026160662";
const DAVE = "+16025245719";
const OWNER = "+16026951142";

/** Monday 2026-11-23 16:00 UTC (verified: a Monday). */
const CLOCK = localClock(new Date("2026-11-23T16:00:00Z"), "UTC");

const memberRow = (over: Record<string, unknown> = {}) => ({
  id: "m1",
  name: "Dave Lane",
  phone_e164: DAVE,
  active: true,
  ...over
});

function availability(over: Partial<RosterAvailability> = {}): RosterAvailability {
  return {
    roster: [memberRow()],
    offIds: new Set<string>(),
    clock: CLOCK,
    ownerE164: OWNER,
    ...over
  };
}

/** Chainable fake client: one scripted result per terminal await. */
type Scripted = { data?: unknown; error?: unknown; throws?: boolean };
function makeDb(results: Scripted[]) {
  const tables: string[] = [];
  const orFilters: string[] = [];
  let idx = 0;
  const from = (table: string) => {
    tables.push(table);
    const builder: Record<string, unknown> = {};
    for (const m of ["select", "eq", "maybeSingle"]) {
      builder[m] = () => builder;
    }
    builder["or"] = (arg: string) => {
      orFilters.push(arg);
      return builder;
    };
    builder["then"] = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
      const r = results[idx++] ?? { data: null, error: null };
      if (r.throws) return Promise.reject(new Error("boom")).catch(reject ?? (() => {}));
      return Promise.resolve({ data: r.data ?? null, error: r.error ?? null }).then(resolve);
    };
    return builder;
  };
  return { db: { from }, tables, orFilters };
}

const owned = { id: "c1", owner_employee_id: "m1" };

function resolve(
  db: { from: (table: string) => unknown },
  input: {
    calleeE164?: string | null;
    notifyE164?: string | null;
    availability?: RosterAvailability;
  } = {}
) {
  return resolveAssignedAgentCopy(db, BIZ, {
    calleeE164: "calleeE164" in input ? (input.calleeE164 ?? null) : LEAD,
    notifyE164: "notifyE164" in input ? (input.notifyE164 ?? null) : OWNER,
    availability: input.availability ?? availability()
  });
}

describe("resolveAssignedAgentCopy", () => {
  it("resolves the assigned agent number from owner_employee_id", async () => {
    const { db, tables, orFilters } = makeDb([{ data: owned }, { data: memberRow() }]);
    expect(await resolve(db)).toBe(DAVE);
    expect(tables).toEqual(["contacts", "ai_flow_team_members"]);
    // The contact is found by the callee's primary number or any alias.
    expect(orFilters).toEqual([`customer_e164.eq.${LEAD},alias_e164s.cs.{${LEAD}}`]);
  });

  it("issues no query at all without a usable callee phone", async () => {
    for (const calleeE164 of ["", "   ", "not a phone", null, undefined]) {
      const { db, tables } = makeDb([]);
      expect(await resolve(db, { calleeE164 })).toBeNull();
      expect(tables).toEqual([]);
    }
  });

  it("resolves the copy even when the primary notify number is blank", async () => {
    const { db } = makeDb([{ data: owned }, { data: memberRow() }]);
    expect(await resolve(db, { notifyE164: "" })).toBe(DAVE);
    const { db: dbNull } = makeDb([{ data: owned }, { data: memberRow() }]);
    expect(await resolve(dbNull, { notifyE164: null })).toBe(DAVE);
  });

  it("returns null when the contact lookup fails or throws", async () => {
    const errored = makeDb([{ data: null, error: { message: "contacts db" } }]);
    expect(await resolve(errored.db)).toBeNull();
    expect(errored.tables).toEqual(["contacts"]);
    const thrown = makeDb([{ throws: true }]);
    expect(await resolve(thrown.db)).toBeNull();
  });

  it("returns null when the contact is not found or nobody owns it", async () => {
    const missing = makeDb([{ data: null }]);
    expect(await resolve(missing.db)).toBeNull();
    expect(missing.tables).toEqual(["contacts"]);
    const unowned = makeDb([{ data: { id: "c1", owner_employee_id: null } }]);
    expect(await resolve(unowned.db)).toBeNull();
    expect(unowned.tables).toEqual(["contacts"]);
  });

  it("returns null when the member lookup fails or throws", async () => {
    const errored = makeDb([{ data: owned }, { data: null, error: { message: "roster db" } }]);
    expect(await resolve(errored.db)).toBeNull();
    const thrown = makeDb([{ data: owned }, { throws: true }]);
    expect(await resolve(thrown.db)).toBeNull();
  });

  it("returns null when the roster row is gone, inactive, or has no phone", async () => {
    for (const member of [
      null,
      memberRow({ active: false }),
      memberRow({ active: null }),
      memberRow({ phone_e164: null }),
      memberRow({ phone_e164: "   " })
    ]) {
      const { db } = makeDb([{ data: owned }, { data: member }]);
      expect(await resolve(db)).toBeNull();
    }
  });

  it("skips the copy when the agent number equals the primary notify number", async () => {
    const { db } = makeDb([{ data: owned }, { data: memberRow() }]);
    // The owner is the assigned agent here (solo-owner shape): the summary
    // already goes to them as the primary recipient, so no copy is sent.
    expect(await resolve(db, { notifyE164: DAVE })).toBeNull();
  });

  it("skips the copy when the agent is on time off", async () => {
    const { db } = makeDb([{ data: owned }, { data: memberRow() }]);
    expect(
      await resolve(db, { availability: availability({ offIds: new Set(["m1"]) }) })
    ).toBeNull();
  });

  it("skips the copy when the agent is outside their weekly schedule", async () => {
    const { db } = makeDb([{ data: owned }, { data: memberRow() }]);
    // Monday 16:00 UTC, but Dave only works Monday 09:00-12:00.
    const offHours = availability({
      roster: [memberRow({ weekly_schedule: { mon: [["09:00", "12:00"]] } })]
    });
    expect(await resolve(db, { availability: offHours })).toBeNull();
  });

  it("skips the copy when the agent opted out of named routing", async () => {
    const { db } = makeDb([{ data: owned }, { data: memberRow() }]);
    const optedOut = availability({
      roster: [memberRow({ named_routing_enabled: false })]
    });
    expect(await resolve(db, { availability: optedOut })).toBeNull();
  });

  it("normalizes a spaced member phone before comparing and returning it", async () => {
    const { db } = makeDb([{ data: owned }, { data: memberRow({ phone_e164: `  ${DAVE} ` }) }]);
    expect(await resolve(db)).toBe(DAVE);
  });
});
