import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/db/employees", () => ({
  listTeamMembers: vi.fn(async () => []),
  listTimeOff: vi.fn(async () => [])
}));
vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { listTeamMembers, listTimeOff } from "@/lib/db/employees";
import { BookingPageValidationError } from "@/lib/booking-page/db";
import {
  claimCapacity,
  createResource,
  deleteResource,
  findDedupeIdByEvent,
  listRequirements,
  listResources,
  loadCapacityForMeeting,
  moveCapacityHolds,
  setMeetingRequirements,
  updateResource
} from "@/lib/booking-page/capacity-store";

const BIZ = "11111111-1111-4111-8111-111111111111";
const mockClientFactory = vi.mocked(createSupabaseServiceClient);

type QueryResult = { data?: unknown; error?: { message: string } | null; count?: number | null };

function fakeDb(results: QueryResult[], rpcResult?: QueryResult) {
  let call = 0;
  const next = () => results[Math.min(call++, results.length - 1)] ?? { data: null, error: null };
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const record = (method: string, args: unknown[]) => calls.push({ method, args });
  function builder(): Record<string, unknown> {
    const b: Record<string, unknown> = {};
    for (const method of [
      "select",
      "eq",
      "is",
      "gt",
      "lt",
      "order",
      "insert",
      "update",
      "delete"
    ]) {
      b[method] = vi.fn((...args: unknown[]) => {
        record(method, args);
        return b;
      });
    }
    b.maybeSingle = vi.fn(() => Promise.resolve(next()));
    b.single = vi.fn(() => Promise.resolve(next()));
    b.then = (resolve: (v: QueryResult) => void) => {
      record("await", []);
      resolve(next());
    };
    return b;
  }
  const rpc = vi.fn(async () => rpcResult ?? { data: null, error: null });
  return { client: { from: vi.fn(() => builder()), rpc } as never, calls, rpc };
}

const RESOURCE = {
  id: "res-1",
  business_id: BIZ,
  name: "Red light bed",
  kind: "equipment",
  quantity: 5,
  employee_id: null,
  calendar_ref: null,
  active: true,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z"
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("resource writes", () => {
  function inserted(clientCalls: { method: string; args: unknown[] }[]) {
    return clientCalls.find((c) => c.method === "insert")?.args[0];
  }

  it("accepts a pool and a named person", async () => {
    const laser = fakeDb([{ data: RESOURCE, error: null }]);
    await createResource(BIZ, { name: "  Laser  ", kind: "equipment", quantity: 1 }, laser.client);
    expect(inserted(laser.calls)).toMatchObject({
      name: "Laser",
      employee_id: null,
      calendar_ref: null,
      active: true
    });

    const ana = fakeDb([{ data: RESOURCE, error: null }]);
    await createResource(
      BIZ,
      {
        name: "Ana",
        kind: "staff",
        quantity: 1,
        employeeId: "emp-1",
        calendarRef: " google:ana ",
        active: false
      },
      ana.client
    );
    expect(inserted(ana.calls)).toMatchObject({
      employee_id: "emp-1",
      calendar_ref: "google:ana",
      active: false
    });

    const pool = fakeDb([{ data: RESOURCE, error: null }]);
    await createResource(
      BIZ,
      { name: "Pool", kind: "staff", quantity: 3, employeeId: "  ", calendarRef: "  " },
      pool.client
    );
    expect(inserted(pool.calls)).toMatchObject({
      employee_id: null,
      calendar_ref: null,
      quantity: 3
    });
  });

  it("rejects names, kinds, quantities, and mismatched links", async () => {
    const bad = [
      { name: " ", kind: "equipment" as const, quantity: 1 },
      { name: "x".repeat(81), kind: "equipment" as const, quantity: 1 },
      { name: "A", kind: "room" as "equipment", quantity: 1 },
      { name: "A", kind: "equipment" as const, quantity: 0 },
      { name: "A", kind: "equipment" as const, quantity: 1.5 },
      { name: "A", kind: "equipment" as const, quantity: 501 },
      { name: "A", kind: "equipment" as const, quantity: 1, employeeId: "emp" },
      { name: "A", kind: "staff" as const, quantity: 2, employeeId: "emp" },
      { name: "A", kind: "equipment" as const, quantity: 1, calendarRef: "r".repeat(201) }
    ];
    for (const input of bad) {
      await expect(createResource(BIZ, input)).rejects.toThrow(BookingPageValidationError);
    }
  });
});

describe("resource rows", () => {
  it("lists resources and requirements, and builds its own client", async () => {
    const listed = fakeDb([{ data: [RESOURCE], error: null }]);
    mockClientFactory.mockResolvedValue(listed.client);
    expect(await listResources(BIZ)).toEqual([RESOURCE]);
    const reqs = fakeDb([{ data: [], error: null }]);
    expect(await listRequirements(BIZ, reqs.client)).toEqual([]);
    const emptyResources = fakeDb([{ data: null, error: null }]);
    expect(await listResources(BIZ, emptyResources.client)).toEqual([]);
    const emptyReqs = fakeDb([{ data: null, error: null }]);
    expect(await listRequirements(BIZ, emptyReqs.client)).toEqual([]);
  });

  it("throws on list errors", async () => {
    const resources = fakeDb([{ data: null, error: { message: "nope" } }]);
    await expect(listResources(BIZ, resources.client)).rejects.toThrow("listResources: nope");
    const reqs = fakeDb([{ data: null, error: { message: "nope" } }]);
    await expect(listRequirements(BIZ, reqs.client)).rejects.toThrow("listRequirements: nope");
  });

  it("creates and updates, mapping a duplicate name", async () => {
    const created = fakeDb([{ data: RESOURCE, error: null }]);
    expect(
      await createResource(BIZ, { name: "Red light bed", kind: "equipment", quantity: 5 }, created.client)
    ).toEqual(RESOURCE);
    const dup = fakeDb([{ data: null, error: { message: "uq_booking_resources_business_name" } }]);
    await expect(
      createResource(BIZ, { name: "Red light bed", kind: "equipment", quantity: 5 }, dup.client)
    ).rejects.toThrow("already exists");
    const other = fakeDb([{ data: null, error: { message: "23505 duplicate" } }]);
    await expect(
      createResource(BIZ, { name: "Laser", kind: "equipment", quantity: 1 }, other.client)
    ).rejects.toThrow("already exists");
    const boom = fakeDb([{ data: null, error: { message: "denied" } }]);
    await expect(
      createResource(BIZ, { name: "Laser", kind: "equipment", quantity: 1 }, boom.client)
    ).rejects.toThrow("createResource: denied");

    const updated = fakeDb([{ data: RESOURCE, error: null }]);
    expect(
      await updateResource(BIZ, RESOURCE.id, { name: "Red light bed", kind: "equipment", quantity: 5 }, updated.client)
    ).toEqual(RESOURCE);
    const missing = fakeDb([{ data: null, error: null }]);
    await expect(
      updateResource(BIZ, RESOURCE.id, { name: "Red light bed", kind: "equipment", quantity: 5 }, missing.client)
    ).rejects.toThrow("not found");
    const updateBoom = fakeDb([{ data: null, error: { message: "denied" } }]);
    await expect(
      updateResource(BIZ, RESOURCE.id, { name: "Red light bed", kind: "equipment", quantity: 5 }, updateBoom.client)
    ).rejects.toThrow("updateResource: denied");
  });

  it("refuses to delete a resource with upcoming bookings", async () => {
    const busy = fakeDb([{ count: 2, error: null }]);
    await expect(deleteResource(BIZ, RESOURCE.id, busy.client)).rejects.toThrow("upcoming bookings");
    const unread = fakeDb([{ count: null, error: { message: "count failed" } }]);
    await expect(deleteResource(BIZ, RESOURCE.id, unread.client)).rejects.toThrow(
      "deleteResource: count failed"
    );
    const gone = fakeDb([
      { count: null, error: null },
      { error: null }
    ]);
    await deleteResource(BIZ, RESOURCE.id, gone.client);
    const deleteBoom = fakeDb([
      { count: 0, error: null },
      { error: { message: "no" } }
    ]);
    await expect(deleteResource(BIZ, RESOURCE.id, deleteBoom.client)).rejects.toThrow(
      "deleteResource: no"
    );
  });
});

describe("setMeetingRequirements", () => {
  it("replaces the list, and clears it", async () => {
    const write = fakeDb([
      { data: { id: "meet-1" }, error: null },
      { data: [RESOURCE], error: null },
      { error: null },
      { error: null }
    ]);
    await setMeetingRequirements(
      BIZ,
      "meet-1",
      [{ resourceId: RESOURCE.id, quantity: 1 }],
      write.client
    );
    const insert = write.calls.find((c) => c.method === "insert");
    expect(insert?.args[0]).toEqual([
      {
        business_id: BIZ,
        meeting_type_id: "meet-1",
        resource_id: RESOURCE.id,
        quantity: 1
      }
    ]);

    const clear = fakeDb([
      { data: { id: "meet-1" }, error: null },
      { data: [RESOURCE], error: null },
      { error: null }
    ]);
    await setMeetingRequirements(BIZ, "meet-1", [], clear.client);
    expect(clear.calls.some((c) => c.method === "insert")).toBe(false);
  });

  it("rejects a missing meeting, a duplicate, an unknown resource, and too many", async () => {
    const missing = fakeDb([{ data: null, error: null }]);
    await expect(setMeetingRequirements(BIZ, "meet-1", [], missing.client)).rejects.toThrow(
      "meeting was not found"
    );
    const unread = fakeDb([{ data: null, error: { message: "x" } }]);
    await expect(setMeetingRequirements(BIZ, "meet-1", [], unread.client)).rejects.toThrow(
      "setMeetingRequirements: x"
    );
    const dup = fakeDb([
      { data: { id: "meet-1" }, error: null },
      { data: [RESOURCE], error: null }
    ]);
    await expect(
      setMeetingRequirements(
        BIZ,
        "meet-1",
        [
          { resourceId: RESOURCE.id, quantity: 1 },
          { resourceId: RESOURCE.id, quantity: 1 }
        ],
        dup.client
      )
    ).rejects.toThrow("once");
    const unknown = fakeDb([
      { data: { id: "meet-1" }, error: null },
      { data: [RESOURCE], error: null }
    ]);
    await expect(
      setMeetingRequirements(BIZ, "meet-1", [{ resourceId: "other", quantity: 1 }], unknown.client)
    ).rejects.toThrow("resource was not found");
    const tooMany = fakeDb([
      { data: { id: "meet-1" }, error: null },
      { data: [RESOURCE], error: null }
    ]);
    await expect(
      setMeetingRequirements(BIZ, "meet-1", [{ resourceId: RESOURCE.id, quantity: 9 }], tooMany.client)
    ).rejects.toThrow("only has 5");
    const fraction = fakeDb([
      { data: { id: "meet-1" }, error: null },
      { data: [RESOURCE], error: null }
    ]);
    await expect(
      setMeetingRequirements(BIZ, "meet-1", [{ resourceId: RESOURCE.id, quantity: 1.5 }], fraction.client)
    ).rejects.toThrow("only has 5");
    const zero = fakeDb([
      { data: { id: "meet-1" }, error: null },
      { data: [RESOURCE], error: null }
    ]);
    await expect(
      setMeetingRequirements(BIZ, "meet-1", [{ resourceId: RESOURCE.id, quantity: 0 }], zero.client)
    ).rejects.toThrow("only has 5");
  });

  it("surfaces delete and insert failures", async () => {
    const del = fakeDb([
      { data: { id: "meet-1" }, error: null },
      { data: [RESOURCE], error: null },
      { error: { message: "del" } }
    ]);
    await expect(
      setMeetingRequirements(BIZ, "meet-1", [{ resourceId: RESOURCE.id, quantity: 1 }], del.client)
    ).rejects.toThrow("setMeetingRequirements: del");
    const ins = fakeDb([
      { data: { id: "meet-1" }, error: null },
      { data: [RESOURCE], error: null },
      { error: null },
      { error: { message: "ins" } }
    ]);
    await expect(
      setMeetingRequirements(BIZ, "meet-1", [{ resourceId: RESOURCE.id, quantity: 1 }], ins.client)
    ).rejects.toThrow("setMeetingRequirements: ins");
  });
});

describe("loadCapacityForMeeting", () => {
  const window = { start: new Date("2026-01-05T00:00:00Z"), end: new Date("2026-01-06T00:00:00Z") };

  it("returns null when the meeting names nothing", async () => {
    const db = fakeDb([{ data: [], error: null }]);
    expect(await loadCapacityForMeeting(BIZ, "meet-1", window, db.client)).toBeNull();
    const missing = fakeDb([{ data: null, error: null }]);
    expect(await loadCapacityForMeeting(BIZ, "meet-1", window, missing.client)).toBeNull();
  });

  it("builds the plan from requirements, holds, and the roster", async () => {
    vi.mocked(listTeamMembers).mockResolvedValueOnce([
      {
        id: "emp-1",
        business_id: BIZ,
        name: "Ana",
        phone_e164: "+13055550100",
        email: null,
        active: true,
        last_offered_at: null,
        weekly_schedule: { mon: [["09:00", "17:00"]] },
        preferred_windows: null,
        routing_enabled: true,
        named_routing_enabled: true,
        named_broadcast_enabled: true,
        team_broadcast_enabled: true,
        created_at: "2026-01-01T00:00:00Z"
      }
    ]);
    vi.mocked(listTimeOff).mockResolvedValueOnce([
      {
        id: "off-1",
        business_id: BIZ,
        member_id: "emp-1",
        starts_on: "2026-01-05",
        ends_on: "2026-01-05",
        note: null,
        calendar_event_id: null,
        created_at: "2026-01-01T00:00:00Z"
      }
    ]);
    const db = fakeDb([
      {
        data: [
          {
            id: "q1",
            business_id: BIZ,
            meeting_type_id: "meet-1",
            resource_id: RESOURCE.id,
            quantity: 1
          }
        ],
        error: null
      },
      { data: [{ ...RESOURCE, calendar_ref: "google:ana" }], error: null },
      {
        data: [
          {
            resource_id: RESOURCE.id,
            quantity: 1,
            start_at: "2026-01-05T15:00:00Z",
            end_at: "2026-01-05T15:30:00Z",
            dedupe_id: "dedupe-1"
          }
        ],
        error: null
      }
    ]);
    const loaded = await loadCapacityForMeeting(BIZ, "meet-1", window, db.client);
    expect(loaded?.plan.requirements).toEqual([{ resourceId: RESOURCE.id, quantity: 1 }]);
    expect(loaded?.plan.holds[0]?.dedupeId).toBe("dedupe-1");
    expect(loaded?.plan.members[0]?.id).toBe("emp-1");
    expect(loaded?.plan.timeOff[0]?.memberId).toBe("emp-1");
    expect(loaded?.resourceRefs).toEqual([{ resourceId: RESOURCE.id, calendarRef: "google:ana" }]);

    const noHolds = fakeDb([
      {
        data: [
          {
            id: "q1",
            business_id: BIZ,
            meeting_type_id: "meet-1",
            resource_id: RESOURCE.id,
            quantity: 1
          }
        ],
        error: null
      },
      { data: [RESOURCE], error: null },
      { data: null, error: null }
    ]);
    vi.mocked(listTeamMembers).mockResolvedValueOnce([]);
    vi.mocked(listTimeOff).mockResolvedValueOnce([]);
    const emptyHolds = await loadCapacityForMeeting(BIZ, "meet-1", window, noHolds.client);
    expect(emptyHolds?.plan.holds).toEqual([]);
  });

  it("throws when the requirement or hold read fails", async () => {
    const req = fakeDb([{ data: null, error: { message: "req" } }]);
    await expect(loadCapacityForMeeting(BIZ, "meet-1", window, req.client)).rejects.toThrow(
      "loadCapacityForMeeting: req"
    );
    const holds = fakeDb([
      {
        data: [
          {
            id: "q1",
            business_id: BIZ,
            meeting_type_id: "meet-1",
            resource_id: RESOURCE.id,
            quantity: 1
          }
        ],
        error: null
      },
      { data: [RESOURCE], error: null },
      { data: null, error: { message: "holds" } }
    ]);
    await expect(loadCapacityForMeeting(BIZ, "meet-1", window, holds.client)).rejects.toThrow(
      "loadCapacityForMeeting: holds"
    );
  });
});

describe("claims", () => {
  const start = new Date("2026-01-05T15:00:00Z");
  const end = new Date("2026-01-05T15:30:00Z");

  it("reads a successful claim and a shortage", async () => {
    const ok = fakeDb([], { data: { ok: true, constrained: true }, error: null });
    expect(await claimCapacity(BIZ, "dedupe-1", "meet-1", start, end, ok.client)).toEqual({
      ok: true,
      constrained: true
    });
    const short = fakeDb([], {
      data: { ok: false, reason: "resource_short", resource: "Laser" },
      error: null
    });
    expect(await claimCapacity(BIZ, "dedupe-1", "meet-1", start, end, short.client)).toEqual({
      ok: false,
      reason: "resource_short",
      resource: "Laser"
    });
    const bare = fakeDb([], { data: {}, error: null });
    expect((await claimCapacity(BIZ, "dedupe-1", "meet-1", start, end, bare.client)).ok).toBe(false);
    const blank = fakeDb([], { data: null, error: null });
    expect((await claimCapacity(BIZ, "dedupe-1", "meet-1", start, end, blank.client)).ok).toBe(
      false
    );
    const down = fakeDb([], { data: null, error: { message: "rpc" } });
    expect(await claimCapacity(BIZ, "dedupe-1", "meet-1", start, end, down.client)).toEqual({
      ok: false,
      reason: "capacity_check_failed"
    });
  });

  it("moves holds and looks up a booking by its calendar event", async () => {
    const moved = fakeDb([], { data: { ok: true, constrained: false }, error: null });
    expect(await moveCapacityHolds("dedupe-1", start, end, moved.client)).toEqual({
      ok: true,
      constrained: false
    });
    const down = fakeDb([], { data: null, error: { message: "rpc" } });
    const movedDown = await moveCapacityHolds("dedupe-1", start, end, down.client);
    expect(movedDown.ok).toBe(false);
    if (!movedDown.ok) expect(movedDown.reason).toBe("capacity_check_failed");
    const found = fakeDb([{ data: { id: "dedupe-1" }, error: null }]);
    expect(await findDedupeIdByEvent(BIZ, "evt-1", found.client)).toBe("dedupe-1");
    const missing = fakeDb([{ data: null, error: null }]);
    expect(await findDedupeIdByEvent(BIZ, "evt-1", missing.client)).toBeNull();
    const unread = fakeDb([{ data: null, error: { message: "no" } }]);
    expect(await findDedupeIdByEvent(BIZ, "evt-1", unread.client)).toBeNull();
  });

  it("builds its own client for every write and claim", async () => {
    const db = fakeDb([
      { data: [], error: null },
      { data: RESOURCE, error: null },
      { data: RESOURCE, error: null },
      { count: 0, error: null },
      { error: null },
      { data: { id: "meet-1" }, error: null },
      { data: [RESOURCE], error: null },
      { error: null },
      { data: [], error: null },
      { data: { id: "dedupe-1" }, error: null }
    ]);
    mockClientFactory.mockResolvedValue(db.client);
    await listRequirements(BIZ);
    await createResource(BIZ, { name: "Red light bed", kind: "equipment", quantity: 5 });
    await updateResource(BIZ, RESOURCE.id, { name: "Red light bed", kind: "equipment", quantity: 5 });
    await deleteResource(BIZ, RESOURCE.id);
    await setMeetingRequirements(BIZ, "meet-1", []);
    expect(await loadCapacityForMeeting(BIZ, "meet-1", { start, end })).toBeNull();
    db.rpc.mockResolvedValueOnce({ data: { ok: true, constrained: false }, error: null });
    expect((await claimCapacity(BIZ, "dedupe-1", "meet-1", start, end)).ok).toBe(true);
    db.rpc.mockResolvedValueOnce({ data: { ok: true, constrained: false }, error: null });
    expect((await moveCapacityHolds("dedupe-1", start, end)).ok).toBe(true);
    expect(await findDedupeIdByEvent(BIZ, "evt-1")).toBe("dedupe-1");
    expect(mockClientFactory).toHaveBeenCalled();
  });
});
