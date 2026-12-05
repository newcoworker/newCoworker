import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DispatchInput } from "@/lib/notifications/dispatch";
import {
  AGREED_CALLBACK_MARKER,
  MISSED_CALLBACK_CALL_FOUND_MARKER,
  MISSED_CALLBACK_DEFAULT_WINDOW_HOURS,
  MISSED_CALLBACK_REMINDED_MARKER
} from "@/lib/missed-callback/constants";
import {
  buildMissedCallbackSummary,
  hasMissedCallbackMarker,
  isMissedCallbackWindowStale,
  missedCallbackDueOrFilter,
  missedCallbackWindowEndMs,
  resolveWindowHours,
  sweepMissedCallbacks
} from "@/lib/missed-callback/reminders";

// The default client and default dispatch are the route's path: the
// sweep creates its own service client and dispatches through the real
// urgent-notification sender. Both are mocked here so one test can prove
// the defaults wire up without touching a real database or sending a text.
const serverClientHolder = vi.hoisted(() => ({ current: null as unknown }));
const mockDispatch = vi.hoisted(() => vi.fn(async (_args: DispatchInput) => undefined));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => serverClientHolder.current)
}));
vi.mock("@/lib/notifications/dispatch", () => ({
  dispatchUrgentNotification: mockDispatch
}));

// The box read for vps tenants: scripted per test, defaulting to no rows.
const mockReadMovedRows = vi.hoisted(() =>
  vi.fn(async (_businessId: string, _request: unknown) => [] as Array<{ id: string }>)
);
vi.mock("@/lib/residency/read", () => ({
  readMovedRows: mockReadMovedRows
}));

beforeEach(() => {
  mockReadMovedRows.mockReset();
  mockReadMovedRows.mockResolvedValue([]);
});

const BIZ = "11111111-1111-4111-8111-111111111111";
const PHONE = "+14802988069";
const NOW = Date.parse("2026-12-04T12:00:00.000Z");

type DbResult = { data: unknown; error: { message: string } | null };

/**
 * Scripted fake client, the do-not-contact-sweep pattern: results come
 * back in the order the code issues queries, and an unscripted query
 * errors so a test fails loudly instead of passing on a wrong shape.
 * `consumed()` counts how many scripted results were used, so a test
 * can prove a code path issued exactly the queries it should have.
 */
function fakeClient(results: DbResult[]) {
  let i = 0;
  // Every .or() filter string the code passes, in order, so a test can
  // assert the exact filter the sweep sends to PostgREST.
  const orCalls: string[] = [];
  const next = (): DbResult =>
    results[i++] ?? { data: null, error: { message: "unscripted query" } };
  const builder = (): Record<string, unknown> => {
    const b: Record<string, unknown> = {};
    const self = () => b;
    b.select = self;
    b.eq = self;
    b.is = self;
    b.lt = self;
    b.lte = self;
    b.gte = self;
    b.order = self;
    b.limit = self;
    b.ilike = self;
    b.not = self;
    b.in = self;
    b.or = (arg: unknown) => {
      orCalls.push(String(arg));
      return b;
    };
    b.update = self;
    b.maybeSingle = () => Promise.resolve(next());
    b.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(next()).then(resolve, reject);
    return b;
  };
  return {
    from: () => builder(),
    consumed: () => i,
    orCalls
  };
}

const ok = (data: unknown): DbResult => ({ data, error: null });
const bad = (message: string): DbResult => ({ data: null, error: { message } });

function business(over: Record<string, unknown> = {}) {
  return {
    id: BIZ,
    name: "Amy Laidlaw",
    timezone: "America/Phoenix",
    missed_callback_reminder_enabled: true,
    missed_callback_reminder_window_hours: 24,
    ...over
  };
}

function todo(over: Record<string, unknown> = {}) {
  return {
    id: "todo-1",
    business_id: BIZ,
    contact_id: "contact-1",
    title: "Call Joseph Fellenz back",
    details: `${AGREED_CALLBACK_MARKER} I will call you tomorrow morning. (via sms; America/Phoenix)`,
    due_at: "2026-12-03T16:00:00.000Z",
    created_at: "2026-12-02T18:18:00.000Z",
    assignee_employee_id: null,
    ...over
  };
}

function contact(over: Record<string, unknown> = {}) {
  return { id: "contact-1", phone_e164: PHONE, name: "Joseph Fellenz", ...over };
}

describe("resolveWindowHours", () => {
  it("defaults to 24 when unset, zero, negative, or not a number", () => {
    expect(resolveWindowHours(undefined)).toBe(24);
    expect(resolveWindowHours(null)).toBe(24);
    expect(resolveWindowHours(0)).toBe(24);
    expect(resolveWindowHours(-5)).toBe(24);
    expect(resolveWindowHours(Number.NaN)).toBe(24);
    expect(resolveWindowHours("24")).toBe(24);
  });

  it("passes a sane value through and clamps above one week", () => {
    expect(resolveWindowHours(1)).toBe(1);
    expect(resolveWindowHours(48)).toBe(48);
    expect(resolveWindowHours(168)).toBe(168);
    expect(resolveWindowHours(500)).toBe(168);
  });
});

describe("missedCallbackWindowEndMs", () => {
  it("uses the parsed promised time when the to-do has one", () => {
    const end = missedCallbackWindowEndMs(todo(), 24);
    expect(end).toBe(Date.parse("2026-12-03T16:00:00.000Z"));
  });

  it("falls back to agreement time plus the window when no due time was parsed", () => {
    const end = missedCallbackWindowEndMs(todo({ due_at: null }), 24);
    expect(end).toBe(Date.parse("2026-12-02T18:18:00.000Z") + 24 * 60 * 60 * 1000);
  });

  it("treats an unparseable due time the same as a missing one", () => {
    const end = missedCallbackWindowEndMs(todo({ due_at: "not-a-date" }), 24);
    expect(end).toBe(Date.parse("2026-12-02T18:18:00.000Z") + 24 * 60 * 60 * 1000);
  });
});

describe("missedCallbackDueOrFilter", () => {
  it("quotes both timestamps and bounds both arms to the window (9vts, 9to4)", () => {
    expect(missedCallbackDueOrFilter("2026-12-04T12:00:00.000Z", 24)).toBe(
      'and(due_at.lte."2026-12-04T12:00:00.000Z",due_at.gte."2026-12-03T12:00:00.000Z"),' +
        'and(due_at.is.null,created_at.gte."2026-12-02T12:00:00.000Z")'
    );
  });

  it("ties both cutoffs to the business window", () => {
    expect(missedCallbackDueOrFilter("2026-12-04T12:00:00.000Z", 48)).toBe(
      'and(due_at.lte."2026-12-04T12:00:00.000Z",due_at.gte."2026-12-02T12:00:00.000Z"),' +
        'and(due_at.is.null,created_at.gte."2026-11-30T12:00:00.000Z")'
    );
  });

  it("never leaves a timestamp unquoted in the filter", () => {
    const filter = missedCallbackDueOrFilter("2026-12-04T12:00:00.000Z", 24);
    // Every ISO value in the filter is wrapped in double quotes, so no
    // bare . or : from a timestamp can reach the filter grammar.
    expect(filter).not.toMatch(/lte\.[0-9]/);
    expect(filter).not.toMatch(/gte\.[0-9]/);
    expect(filter).toContain('lte."2026-12-04T12:00:00.000Z"');
  });
});

describe("isMissedCallbackWindowStale", () => {
  it("is false while the window end is within the last window", () => {
    expect(isMissedCallbackWindowStale(todo(), 24, NOW)).toBe(false);
  });

  it("is true once the window ended more than a window ago", () => {
    const stale = todo({
      due_at: "2026-11-01T16:00:00.000Z",
      created_at: "2026-10-31T18:18:00.000Z"
    });
    expect(isMissedCallbackWindowStale(stale, 24, NOW)).toBe(true);
  });

  it("is true for a dateless promise whose fallback window ended more than a window ago", () => {
    const stale = todo({ due_at: null, created_at: "2026-10-01T12:00:00.000Z" });
    expect(isMissedCallbackWindowStale(stale, 24, NOW)).toBe(true);
  });

  it("is false for a dateless promise whose fallback window just ended", () => {
    const fresh = todo({ due_at: null, created_at: "2026-12-03T12:00:00.000Z" });
    expect(isMissedCallbackWindowStale(fresh, 24, NOW)).toBe(false);
  });
});

describe("hasMissedCallbackMarker", () => {
  it("is true for either sweep marker and false otherwise", () => {
    expect(hasMissedCallbackMarker(`${AGREED_CALLBACK_MARKER} foo`)).toBe(false);
    expect(hasMissedCallbackMarker(`foo ${MISSED_CALLBACK_REMINDED_MARKER}`)).toBe(true);
    expect(hasMissedCallbackMarker(`foo ${MISSED_CALLBACK_CALL_FOUND_MARKER}`)).toBe(true);
    expect(hasMissedCallbackMarker(null)).toBe(false);
    expect(hasMissedCallbackMarker("")).toBe(false);
  });
});

describe("buildMissedCallbackSummary", () => {
  it("names the lead, the promised time, and the phone, with no em dash", () => {
    const summary = buildMissedCallbackSummary({
      contactName: "Joseph Fellenz",
      contactPhone: PHONE,
      dueAt: "2026-12-03T16:00:00.000Z",
      businessZone: "America/Phoenix",
      now: new Date(NOW)
    });
    expect(summary).toContain("Joseph Fellenz");
    expect(summary).toContain(PHONE);
    expect(summary).toContain("Dec 3");
    expect(summary).toContain("no platform call");
    expect(summary).not.toMatch(/—/);
  });

  it("falls back to the lead and the agreed time when the details are missing", () => {
    const summary = buildMissedCallbackSummary({
      contactName: null,
      contactPhone: PHONE,
      dueAt: null,
      businessZone: null,
      now: new Date(NOW)
    });
    expect(summary).toContain("the lead");
    expect(summary).toContain("the agreed time");
    expect(summary).not.toMatch(/—/);
  });
});

describe("sweepMissedCallbacks", () => {
  it("sends zero reminders when no business has the setting on", async () => {
    const dispatch = vi.fn(async () => undefined);
    const db = fakeClient([ok([])]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 0, remindersSent: 0, callsFound: 0, skipped: 0 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.consumed()).toBe(1);
  });

  it("fires once when the setting is on, a callback was promised, and no call happened", async () => {
    const dispatch = vi.fn(async (_args: DispatchInput) => undefined);
    const db = fakeClient([
      ok([business()]),
      ok([todo()]),
      ok(contact()),
      ok([]),
      ok([{ id: "todo-1" }])
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 1, callsFound: 0, skipped: 0 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    const sent = dispatch.mock.calls[0][0];
    expect(sent.kind).toBe("missed_callback_reminder");
    expect(sent.contactE164).toBe(PHONE);
    expect(sent.summary).toContain("Joseph Fellenz");
    expect(db.consumed()).toBe(5);
  });

  it("does not re-fire for a to-do the sweep already reminded about", async () => {
    const dispatch = vi.fn(async () => undefined);
    const marked = todo({
      details: `${AGREED_CALLBACK_MARKER} I will call you tomorrow morning. ${MISSED_CALLBACK_REMINDED_MARKER}`
    });
    const db = fakeClient([ok([business()]), ok([marked])]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 0, callsFound: 0, skipped: 1 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.consumed()).toBe(2);
  });

  it("sends no reminder when a platform call to the contact happened after the agreement", async () => {
    const dispatch = vi.fn(async () => undefined);
    const db = fakeClient([
      ok([business()]),
      ok([todo()]),
      ok(contact()),
      ok([{ id: "transcript-1" }]),
      ok([{ id: "todo-1" }])
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 0, callsFound: 1, skipped: 0 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.consumed()).toBe(5);
  });

  it("reads the transcripts from the box for a vps tenant and finds the call there", async () => {
    const dispatch = vi.fn(async () => undefined);
    mockReadMovedRows.mockResolvedValueOnce([{ id: "transcript-1" }]);
    const db = fakeClient([
      ok([business({ data_residency_mode: "vps" })]),
      ok([todo()]),
      ok(contact()),
      ok([{ id: "todo-1" }])
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 0, callsFound: 1, skipped: 0 });
    expect(dispatch).not.toHaveBeenCalled();
    // No central transcript query: the call check never touched the fake client.
    expect(db.consumed()).toBe(4);
    expect(mockReadMovedRows).toHaveBeenCalledTimes(1);
    expect(mockReadMovedRows).toHaveBeenCalledWith(BIZ, {
      table: "voice_call_transcripts",
      columns: ["id"],
      filters: [
        { column: "business_id", op: "eq", value: BIZ },
        { column: "caller_e164", op: "eq", value: PHONE },
        { column: "started_at", op: "gte", value: "2026-12-02T18:18:00.000Z" },
        { column: "status", op: "in", value: ["completed", "in_progress"] },
        { column: "deleted_at", op: "is", value: null }
      ],
      limit: 1
    });
  });

  it("reminds a vps tenant when the box has no call for the contact", async () => {
    const dispatch = vi.fn(async () => undefined);
    const db = fakeClient([
      ok([business({ data_residency_mode: "vps" })]),
      ok([todo()]),
      ok(contact()),
      ok([{ id: "todo-1" }])
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 1, callsFound: 0, skipped: 0 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(db.consumed()).toBe(4);
    expect(mockReadMovedRows).toHaveBeenCalledTimes(1);
  });

  it("skips the to-do when the box read fails instead of paging on a silent miss", async () => {
    const dispatch = vi.fn(async () => undefined);
    mockReadMovedRows.mockRejectedValueOnce(new Error("box down"));
    const db = fakeClient([
      ok([business({ data_residency_mode: "vps" })]),
      ok([todo()]),
      ok(contact())
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 0, callsFound: 0, skipped: 1 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.consumed()).toBe(3);
    expect(mockReadMovedRows).toHaveBeenCalledTimes(1);
  });

  it("skips a to-do whose window has not passed yet", async () => {
    const dispatch = vi.fn(async () => undefined);
    const future = todo({ due_at: "2026-12-05T16:00:00.000Z" });
    const db = fakeClient([ok([business()]), ok([future])]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 0, callsFound: 0, skipped: 1 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.consumed()).toBe(2);
  });

  it("skips a to-do with no contact phone and never checks for a call", async () => {
    const dispatch = vi.fn(async () => undefined);
    const db = fakeClient([ok([business()]), ok([todo()]), ok(contact({ phone_e164: null }))]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 0, callsFound: 0, skipped: 1 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.consumed()).toBe(3);
  });

  it("skips when another tick already claimed the to-do and never dispatches", async () => {
    const dispatch = vi.fn(async () => undefined);
    const db = fakeClient([
      ok([business()]),
      ok([todo()]),
      ok(contact()),
      ok([]),
      ok([])
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 0, callsFound: 0, skipped: 1 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.consumed()).toBe(5);
  });

  it("isolates a failed contact read so the next to-do still gets reminded", async () => {
    const dispatch = vi.fn(async () => undefined);
    const second = todo({ id: "todo-2", contact_id: "contact-2" });
    const db = fakeClient([
      ok([business()]),
      ok([todo(), second]),
      bad("contact read failed"),
      ok(contact({ id: "contact-2" })),
      ok([]),
      ok([{ id: "todo-2" }])
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 2, remindersSent: 1, callsFound: 0, skipped: 1 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(db.consumed()).toBe(6);
  });

  it("throws when the business scan fails", async () => {
    const dispatch = vi.fn(async () => undefined);
    const db = fakeClient([bad("business scan failed")]);
    await expect(
      sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch })
    ).rejects.toThrow("business scan failed");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("isolates a failed to-do scan so the other businesses still get swept", async () => {
    const dispatch = vi.fn(async () => undefined);
    const secondBiz = business({
      id: "22222222-2222-4222-8222-222222222222",
      name: "Second Business"
    });
    const db = fakeClient([
      ok([business(), secondBiz]),
      bad("to-do scan failed"),
      ok([todo({ business_id: secondBiz.id })]),
      ok(contact()),
      ok([]),
      ok([{ id: "todo-1" }])
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 1, callsFound: 0, skipped: 0 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(db.consumed()).toBe(6);
  });

  it("skips a to-do with no contact linked and never loads a contact", async () => {
    const dispatch = vi.fn(async () => undefined);
    const db = fakeClient([ok([business()]), ok([todo({ contact_id: null })])]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 0, callsFound: 0, skipped: 1 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.consumed()).toBe(2);
  });

  it("skips a to-do whose contact row is gone", async () => {
    const dispatch = vi.fn(async () => undefined);
    const db = fakeClient([ok([business()]), ok([todo()]), ok(null)]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 0, callsFound: 0, skipped: 1 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.consumed()).toBe(3);
  });

  it("skips when the call check itself errors and never claims or dispatches", async () => {
    const dispatch = vi.fn(async () => undefined);
    const db = fakeClient([
      ok([business()]),
      ok([todo()]),
      ok(contact()),
      bad("call check failed")
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 0, callsFound: 0, skipped: 1 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.consumed()).toBe(4);
  });

  it("skips when the claim write errors and never dispatches", async () => {
    const dispatch = vi.fn(async () => undefined);
    const db = fakeClient([
      ok([business()]),
      ok([todo()]),
      ok(contact()),
      ok([]),
      bad("claim failed")
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 0, callsFound: 0, skipped: 1 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.consumed()).toBe(5);
  });

  it("counts a failed dispatch as skipped and never double-counts it sent", async () => {
    const dispatch = vi.fn(async () => {
      throw new Error("dispatch failed");
    });
    const db = fakeClient([
      ok([business()]),
      ok([todo()]),
      ok(contact()),
      ok([]),
      ok([{ id: "todo-1" }])
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 0, callsFound: 0, skipped: 1 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(db.consumed()).toBe(5);
  });

  it("still reminds a to-do whose details are null, stamping just the marker", async () => {
    const dispatch = vi.fn(async () => undefined);
    const db = fakeClient([
      ok([business()]),
      ok([todo({ details: null })]),
      ok(contact()),
      ok([]),
      ok([{ id: "todo-1" }])
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 1, callsFound: 0, skipped: 0 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(db.consumed()).toBe(5);
  });

  it("treats a null business list the same as an empty one", async () => {
    const dispatch = vi.fn(async () => undefined);
    const db = fakeClient([ok(null)]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 0, remindersSent: 0, callsFound: 0, skipped: 0 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.consumed()).toBe(1);
  });

  it("treats a null to-do list the same as an empty one", async () => {
    const dispatch = vi.fn(async () => undefined);
    const db = fakeClient([ok([business()]), ok(null)]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 0, remindersSent: 0, callsFound: 0, skipped: 0 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.consumed()).toBe(2);
  });

  it("treats a null call list as no call and reminds", async () => {
    const dispatch = vi.fn(async () => undefined);
    const db = fakeClient([
      ok([business()]),
      ok([todo()]),
      ok(contact()),
      ok(null),
      ok([{ id: "todo-1" }])
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 1, callsFound: 0, skipped: 0 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(db.consumed()).toBe(5);
  });

  it("treats a null claim result as a lost claim and never dispatches", async () => {
    const dispatch = vi.fn(async () => undefined);
    const db = fakeClient([
      ok([business()]),
      ok([todo()]),
      ok(contact()),
      ok([]),
      ok(null)
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 0, callsFound: 0, skipped: 1 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.consumed()).toBe(5);
  });

  it("uses the real clock when the caller passes no time", async () => {
    const dispatch = vi.fn(async () => undefined);
    // The fixture is relative to the real clock: due one hour ago, so
    // the window has passed and the promise is still recent enough to
    // remind about (a fixed Dec 3 date would go stale against the real
    // clock and be skipped by the age bound).
    const fresh = todo({
      due_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      created_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
    });
    const db = fakeClient([
      ok([business()]),
      ok([fresh]),
      ok(contact()),
      ok([]),
      ok([{ id: "todo-1" }])
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 1, callsFound: 0, skipped: 0 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(db.consumed()).toBe(5);
  });

  it("logs a non-Error failure as its string instead of crashing the sweep", async () => {
    const dispatch = vi.fn(async () => {
      throw "plain string failure";
    });
    const db = fakeClient([
      ok([business()]),
      ok([todo()]),
      ok(contact()),
      ok([]),
      ok([{ id: "todo-1" }])
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 0, callsFound: 0, skipped: 1 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(db.consumed()).toBe(5);
  });

  it("uses the default client and dispatch when the caller passes neither", async () => {
    mockDispatch.mockClear();
    const db = fakeClient([
      ok([business()]),
      ok([todo()]),
      ok(contact()),
      ok([]),
      ok([{ id: "todo-1" }])
    ]);
    serverClientHolder.current = db;
    const result = await sweepMissedCallbacks({ nowMs: NOW });
    expect(result).toEqual({ scanned: 1, remindersSent: 1, callsFound: 0, skipped: 0 });
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    const sent = mockDispatch.mock.calls[0][0];
    expect(sent.kind).toBe("missed_callback_reminder");
    expect(db.consumed()).toBe(5);
  });

  it("uses the business window hours for the fallback when no due time was parsed", async () => {
    const dispatch = vi.fn(async () => undefined);
    const undated = todo({ due_at: null, created_at: "2026-12-03T12:00:00.000Z" });
    const db = fakeClient([
      ok([business({ missed_callback_reminder_window_hours: 48 })]),
      ok([undated]),
      ok(contact()),
      ok([]),
      ok([{ id: "todo-1" }])
    ]);
    // Created Dec 3 12:00 + 48h = Dec 5 12:00, which is after NOW (Dec 4
    // 12:00), so the window has not passed and the to-do is skipped.
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 0, callsFound: 0, skipped: 1 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.consumed()).toBe(2);
  });

  it("defaults the window to 24 hours when the business row has none stored", () => {
    expect(MISSED_CALLBACK_DEFAULT_WINDOW_HOURS).toBe(24);
    const end = missedCallbackWindowEndMs(
      todo({ due_at: null, created_at: "2026-12-03T12:00:00.000Z" }),
      resolveWindowHours(undefined)
    );
    expect(end).toBe(Date.parse("2026-12-04T12:00:00.000Z"));
  });

  it("quotes the timestamp in the to-do scan filter so the PostgREST .or() parses (9vts)", async () => {
    const dispatch = vi.fn(async () => undefined);
    const db = fakeClient([
      ok([business()]),
      ok([todo()]),
      ok(contact()),
      ok([]),
      ok([{ id: "todo-1" }])
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 1, callsFound: 0, skipped: 0 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(db.orCalls).toHaveLength(1);
    // The ISO value carries . and : which break the filter grammar
    // unquoted, so it must be double-quoted. The scan is also bounded
    // to recent promises (9to4): a due_at within the last window, or,
    // for rows with no due time, a created_at recent enough that the
    // fallback window ended within the last window.
    expect(db.orCalls[0]).toBe(
      'and(due_at.lte."2026-12-04T12:00:00.000Z",due_at.gte."2026-12-03T12:00:00.000Z"),' +
        'and(due_at.is.null,created_at.gte."2026-12-02T12:00:00.000Z")'
    );
  });

  it("does not page for a promise that went overdue more than a window ago (9to4)", async () => {
    const dispatch = vi.fn(async () => undefined);
    const stale = todo({
      due_at: "2026-11-01T16:00:00.000Z",
      created_at: "2026-10-31T18:18:00.000Z"
    });
    const db = fakeClient([
      ok([business()]),
      ok([stale]),
      ok(contact()),
      ok([]),
      ok([{ id: "todo-1" }])
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 0, callsFound: 0, skipped: 1 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.consumed()).toBe(2);
  });

  it("does not page for a dateless promise whose fallback window ended more than a window ago (9to4)", async () => {
    const dispatch = vi.fn(async () => undefined);
    const stale = todo({ due_at: null, created_at: "2026-10-01T12:00:00.000Z" });
    const db = fakeClient([
      ok([business()]),
      ok([stale]),
      ok(contact()),
      ok([]),
      ok([{ id: "todo-1" }])
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 0, callsFound: 0, skipped: 1 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.consumed()).toBe(2);
  });

  it("ties the scan filter cutoffs to the business window (48h) through the sweep", async () => {
    const dispatch = vi.fn(async () => undefined);
    const db = fakeClient([
      ok([business({ missed_callback_reminder_window_hours: 48 })]),
      ok([todo()]),
      ok(contact()),
      ok([]),
      ok([{ id: "todo-1" }])
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 1, callsFound: 0, skipped: 0 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(db.orCalls).toHaveLength(1);
    expect(db.orCalls[0]).toBe(
      'and(due_at.lte."2026-12-04T12:00:00.000Z",due_at.gte."2026-12-02T12:00:00.000Z"),' +
        'and(due_at.is.null,created_at.gte."2026-11-30T12:00:00.000Z")'
    );
    // No timestamp reaches the filter grammar unquoted.
    expect(db.orCalls[0]).not.toMatch(/lte\.[0-9]/);
    expect(db.orCalls[0]).not.toMatch(/gte\.[0-9]/);
    expect(db.consumed()).toBe(5);
  });

  it("reminds a dateless promise whose fallback window just ended (not stale)", async () => {
    const dispatch = vi.fn(async () => undefined);
    const fresh = todo({ due_at: null, created_at: "2026-12-03T12:00:00.000Z" });
    const db = fakeClient([
      ok([business()]),
      ok([fresh]),
      ok(contact()),
      ok([]),
      ok([{ id: "todo-1" }])
    ]);
    const result = await sweepMissedCallbacks({ client: db as never, nowMs: NOW, dispatch });
    expect(result).toEqual({ scanned: 1, remindersSent: 1, callsFound: 0, skipped: 0 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(db.consumed()).toBe(5);
  });
});
