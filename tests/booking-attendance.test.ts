import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/ai-flows/goal-hooks", () => ({ fireGoalEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/ai-flows/contact-event-hooks", () => ({
  fireContactEvent: vi.fn(async () => undefined)
}));
vi.mock("@/lib/db/system-logs", () => ({ recordSystemLog: vi.fn() }));
vi.mock("@/lib/db/notifications", () => ({
  getNotifications: vi.fn(),
  insertNotification: vi.fn()
}));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));

import { fireContactEvent } from "@/lib/ai-flows/contact-event-hooks";
import { fireGoalEvent } from "@/lib/ai-flows/goal-hooks";
import {
  addAttendanceTag,
  commitZoomAttendance,
  findAttendanceTarget,
  noteZoomTokenScopes,
  setBookingAttendanceManual,
  warnMissingParticipantScope
} from "@/lib/bookings/attendance";
import {
  ZOOM_ATTENDANCE_SCOPE_KIND,
  ZOOM_PAST_PARTICIPANT_SCOPE
} from "@/lib/bookings/attendance-core";
import { logger } from "@/lib/logger";

const BIZ = "11111111-1111-4111-8111-111111111111";
const PHONE = "+14805550123";

type ScriptResult = {
  data?: unknown;
  error?: { message: string } | null;
  reject?: unknown;
};

function scriptClient(results: ScriptResult[]) {
  let i = 0;
  const tables: string[] = [];
  const selects: string[] = [];
  const next = () => results[i++] ?? { data: null, error: null };
  const from = vi.fn((table: string) => {
    tables.push(table);
    const b: Record<string, unknown> = {};
    for (const method of ["select", "eq", "not", "or", "is", "update", "gte", "lt", "order", "limit"]) {
      b[method] = () => b;
    }
    b.select = (columns: string) => {
      selects.push(columns);
      return b;
    };
    const take = () => {
      const result = next();
      if ("reject" in result) return Promise.reject(result.reject);
      return Promise.resolve(result);
    };
    b.maybeSingle = () => take();
    b.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      take().then(resolve, reject);
    return b;
  });
  return { client: { from } as never, tables, selects };
}

function contact(tags: string[]) {
  return {
    customer_e164: PHONE,
    tags,
    alias_e164s: []
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("findAttendanceTarget", () => {
  it("does not query when the meeting id is blank", async () => {
    const { client, tables } = scriptClient([]);
    expect(await findAttendanceTarget(BIZ, "  ", "uuid", null, client)).toEqual({
      kind: "no_booking"
    });
    expect(tables).toEqual([]);
  });

  it("reports a read error, and no booking when every row is unusable", async () => {
    const failed = scriptClient([{ data: null, error: { message: "down" } }]);
    expect(await findAttendanceTarget(BIZ, "99", "uuid", null, failed.client)).toEqual({
      kind: "error"
    });

    const empty = scriptClient([
      {
        data: [
          { id: "", attendee_key: "phone:+1", start_at: "2026-10-22T15:00:00Z" },
          { id: "1", attendee_key: "anonymous", start_at: "2026-10-22T15:00:00Z" },
          { id: "2", attendee_key: "  ", start_at: "2026-10-22T15:00:00Z" },
          { id: "3", attendee_key: "phone:+1", start_at: "" },
          { id: 4, attendee_key: "phone:+1", start_at: "2026-10-22T15:00:00Z" },
          { id: "5", attendee_key: 5, start_at: "2026-10-22T15:00:00Z" },
          { id: "6", attendee_key: "phone:+1", start_at: 6 }
        ],
        error: null
      }
    ]);
    expect(await findAttendanceTarget(BIZ, "99", "uuid", null, empty.client)).toEqual({
      kind: "no_booking"
    });
    expect(await findAttendanceTarget(BIZ, "99", "uuid", null, scriptClient([{ data: null, error: null }]).client)).toEqual({
      kind: "no_booking"
    });
  });

  it("keeps a manual row, treats the same uuid as a duplicate, and otherwise is ready", async () => {
    const base = {
      id: "row-1",
      attendee_key: `phone:${PHONE}`,
      start_at: "2026-10-22T15:00:00Z"
    };
    const manual = scriptClient([
      {
        data: [{ ...base, attendance_status: "attended", attendance_source: "manual", attendance_zoom_uuid: "uuid" }],
        error: null
      }
    ]);
    expect((await findAttendanceTarget(BIZ, "99", "uuid", null, manual.client)).kind).toBe(
      "manual_kept"
    );

    for (const status of ["attended", "no_show", "unknown"] as const) {
      const dup = scriptClient([
        {
          data: [{ ...base, attendance_status: status, attendance_source: "zoom", attendance_zoom_uuid: "uuid" }],
          error: null
        }
      ]);
      const found = await findAttendanceTarget(BIZ, "99", "uuid", null, dup.client);
      expect(found.kind).toBe("duplicate");
    }

    const ready = scriptClient([
      {
        data: [
          {
            ...base,
            attendance_status: "nope",
            attendance_source: "nope",
            attendance_zoom_uuid: "  "
          }
        ],
        error: null
      }
    ]);
    const found = await findAttendanceTarget(BIZ, "99", "other-uuid", "2026-10-22T15:00:00Z", ready.client);
    expect(found.kind).toBe("ready");
    const sameUuid = scriptClient([
      {
        data: [{ ...base, attendance_status: null, attendance_source: "zoom", attendance_zoom_uuid: "uuid" }],
        error: null
      }
    ]);
    expect((await findAttendanceTarget(BIZ, "99", "uuid", null, sameUuid.client)).kind).toBe("ready");

    const otherUuid = scriptClient([
      {
        data: [
          {
            ...base,
            attendance_status: "attended",
            attendance_source: "zoom",
            attendance_zoom_uuid: "other"
          }
        ],
        error: null
      }
    ]);
    expect((await findAttendanceTarget(BIZ, "99", "uuid", null, otherUuid.client)).kind).toBe(
      "duplicate"
    );
    if (found.kind === "ready") {
      expect(found.row.attendanceStatus).toBeNull();
      expect(found.row.attendanceSource).toBeNull();
      expect(found.row.attendanceZoomUuid).toBeNull();
    }
  });

  it("picks the booking whose start is closest to the meeting", async () => {
    const { client } = scriptClient([
      {
        data: [
          { id: "early", attendee_key: `phone:${PHONE}`, start_at: "2026-10-22T12:00:00Z" },
          { id: "close", attendee_key: `phone:${PHONE}`, start_at: "2026-10-22T15:02:00Z" }
        ],
        error: null
      }
    ]);
    const found = await findAttendanceTarget(BIZ, "99", "uuid", "2026-10-22T15:00:00Z", client);
    expect(found.kind).toBe("ready");
    if (found.kind === "ready") expect(found.row.id).toBe("close");
  });

  it("loads the booked email and name, and ignores a blank or non-string value", async () => {
    const present = scriptClient([
      {
        data: [
          {
            id: "row-1",
            attendee_key: `phone:${PHONE}`,
            start_at: "2026-10-22T15:00:00Z",
            attendee_email: " Fred@Example.com ",
            attendee_name: " Fred "
          }
        ],
        error: null
      }
    ]);
    const found = await findAttendanceTarget(BIZ, "99", "uuid", null, present.client);
    expect(present.selects[0]).toContain("attendee_email");
    expect(present.selects[0]).toContain("attendee_name");
    expect(found.kind).toBe("ready");
    if (found.kind === "ready") {
      expect(found.row.attendeeEmail).toBe("Fred@Example.com");
      expect(found.row.attendeeName).toBe("Fred");
    }

    const blank = scriptClient([
      {
        data: [
          {
            id: "row-1",
            attendee_key: `phone:${PHONE}`,
            start_at: "2026-10-22T15:00:00Z",
            attendee_email: "  ",
            attendee_name: 4
          }
        ],
        error: null
      }
    ]);
    const empty = await findAttendanceTarget(BIZ, "99", "uuid", null, blank.client);
    if (empty.kind === "ready") {
      expect(empty.row.attendeeEmail).toBeNull();
      expect(empty.row.attendeeName).toBeNull();
    }
  });
});

describe("addAttendanceTag", () => {
  it("emits tag_changed when the tag is new, and stays quiet when it is already there", async () => {
    const { client } = scriptClient([
      { data: contact([]), error: null },
      { data: [{ customer_e164: PHONE }], error: null }
    ]);
    expect(await addAttendanceTag(BIZ, `phone:${PHONE}`, "no_show", client)).toBe("tagged");
    expect(fireContactEvent).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ kind: "tag_changed", tag: "No-show", change: "added" })
    );
    expect(fireGoalEvent).toHaveBeenCalledWith(
      BIZ,
      PHONE,
      expect.objectContaining({ kind: "tag_added", tag: "No-show" })
    );

    vi.mocked(fireContactEvent).mockClear();
    const again = scriptClient([{ data: contact(["no-show"]), error: null }]);
    expect(await addAttendanceTag(BIZ, `phone:${PHONE}`, "no_show", again.client)).toBe("already");
    expect(fireContactEvent).not.toHaveBeenCalled();
  });

  it("tags Call Done for an attended guest", async () => {
    const { client } = scriptClient([
      { data: { customer_e164: PHONE }, error: null },
      { data: [{ customer_e164: PHONE }], error: null }
    ]);
    expect(await addAttendanceTag(BIZ, `phone:${PHONE}`, "attended", client)).toBe("tagged");
    expect(fireContactEvent).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ tag: "Call Done", change: "added" })
    );
  });

  it("skips unknown, a nameless attendee, and a missing contact", async () => {
    const { client, tables } = scriptClient([]);
    expect(await addAttendanceTag(BIZ, `phone:${PHONE}`, "unknown", client)).toBe("already");
    expect(await addAttendanceTag(BIZ, "name:Pat", "no_show", client)).toBe("no_contact");
    expect(tables).toEqual([]);

    const missing = scriptClient([{ data: null, error: null }]);
    expect(await addAttendanceTag(BIZ, `phone:${PHONE}`, "no_show", missing.client)).toBe(
      "no_contact"
    );
  });

  it("reports the tag cap without writing", async () => {
    const tags = Array.from({ length: 25 }, (_, n) => `tag-${n}`);
    const { client, tables } = scriptClient([{ data: contact(tags), error: null }]);
    expect(await addAttendanceTag(BIZ, `phone:${PHONE}`, "no_show", client)).toBe("cap");
    expect(tables).toEqual(["contacts"]);
  });

  it("retries when the contact read or the tag write fails", async () => {
    const readError = scriptClient([{ data: null, error: { message: "read" } }]);
    expect(await addAttendanceTag(BIZ, `phone:${PHONE}`, "no_show", readError.client)).toBe(
      "failed"
    );
    const readThrow = scriptClient([{ reject: "disk" }]);
    expect(await addAttendanceTag(BIZ, `phone:${PHONE}`, "no_show", readThrow.client)).toBe(
      "failed"
    );
    const writeError = scriptClient([
      { data: contact([]), error: null },
      { data: null, error: { message: "write" } }
    ]);
    expect(await addAttendanceTag(BIZ, `phone:${PHONE}`, "no_show", writeError.client)).toBe(
      "failed"
    );
    const zero = scriptClient([
      { data: contact([]), error: null },
      { data: [], error: null }
    ]);
    expect(await addAttendanceTag(BIZ, `phone:${PHONE}`, "no_show", zero.client)).toBe("failed");
    const notArray = scriptClient([
      { data: contact([]), error: null },
      { data: null, error: null }
    ]);
    expect(await addAttendanceTag(BIZ, `phone:${PHONE}`, "no_show", notArray.client)).toBe(
      "failed"
    );
  });
});

describe("commitZoomAttendance", () => {
  const booking = {
    id: "row-1",
    attendeeKey: `phone:${PHONE}`,
    startAt: "2026-10-22T15:00:00Z",
    attendanceStatus: null,
    attendanceSource: null,
    attendanceZoomUuid: null
  };

  it("writes the status and the tag", async () => {
    const { client } = scriptClient([
      { data: [{ id: "row-1" }], error: null },
      { data: contact([]), error: null },
      { data: [{ customer_e164: PHONE }], error: null }
    ]);
    expect(await commitZoomAttendance(BIZ, booking, "attended", "uuid-1", client)).toBe("applied");
    expect(fireContactEvent).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ tag: "Call Done" })
    );
  });

  it("does not tag unknown, and retries when the tag write fails", async () => {
    const unknown = scriptClient([{ data: [{ id: "row-1" }], error: null }]);
    expect(await commitZoomAttendance(BIZ, booking, "unknown", "uuid-1", unknown.client)).toBe(
      "applied"
    );
    expect(fireContactEvent).not.toHaveBeenCalled();

    const tagFailed = scriptClient([
      { data: [{ id: "row-1" }], error: null },
      { data: null, error: { message: "read" } }
    ]);
    expect(await commitZoomAttendance(BIZ, booking, "no_show", "uuid-1", tagFailed.client)).toBe(
      "retry"
    );
  });

  it("keeps a manual value that won the race, and retries a failed write", async () => {
    const raced = scriptClient([{ data: [], error: null }]);
    expect(await commitZoomAttendance(BIZ, booking, "no_show", "uuid-1", raced.client)).toBe(
      "manual_kept"
    );
    const missing = scriptClient([{ data: null, error: null }]);
    expect(await commitZoomAttendance(BIZ, booking, "no_show", "uuid-1", missing.client)).toBe(
      "manual_kept"
    );
    const failed = scriptClient([{ data: null, error: { message: "down" } }]);
    expect(await commitZoomAttendance(BIZ, booking, "no_show", "uuid-1", failed.client)).toBe(
      "retry"
    );
  });
});

describe("setBookingAttendanceManual", () => {
  it("writes the override and adds the tag for attended and no-show", async () => {
    const noShow = scriptClient([
      { data: [{ id: "row-1", attendee_key: `phone:${PHONE}` }], error: null },
      { data: contact([]), error: null },
      { data: [{ customer_e164: PHONE }], error: null }
    ]);
    expect(await setBookingAttendanceManual(BIZ, "row-1", "no_show", noShow.client)).toEqual({
      ok: true
    });

    const attended = scriptClient([
      { data: [{ id: "row-1", attendee_key: `phone:${PHONE}` }], error: null },
      { data: contact(["No-show"]), error: null },
      { data: [{ customer_e164: PHONE }], error: null }
    ]);
    expect(await setBookingAttendanceManual(BIZ, "row-1", "attended", attended.client)).toEqual({
      ok: true
    });
    expect(fireContactEvent).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ tag: "Call Done" })
    );
  });

  it("does not tag unknown, a blank attendee, or a non-string attendee", async () => {
    const unknown = scriptClient([
      { data: [{ id: "row-1", attendee_key: `phone:${PHONE}` }], error: null }
    ]);
    expect(await setBookingAttendanceManual(BIZ, "row-1", "unknown", unknown.client)).toEqual({
      ok: true
    });
    expect(unknown.tables).toEqual(["calendar_booking_dedupe"]);

    const blank = scriptClient([{ data: [{ id: "row-1", attendee_key: "" }], error: null }]);
    expect(await setBookingAttendanceManual(BIZ, "row-1", "no_show", blank.client)).toEqual({
      ok: true
    });
    const numeric = scriptClient([{ data: [{ id: "row-1", attendee_key: 12 }], error: null }]);
    expect(await setBookingAttendanceManual(BIZ, "row-1", "attended", numeric.client)).toEqual({
      ok: true
    });
    expect(fireContactEvent).not.toHaveBeenCalled();
  });

  it("returns not_found when the row is gone, and throws on a database error", async () => {
    expect(
      await setBookingAttendanceManual(BIZ, "row-1", "unknown", scriptClient([{ data: [], error: null }]).client)
    ).toEqual({ ok: false, reason: "not_found" });
    expect(
      await setBookingAttendanceManual(
        BIZ,
        "row-1",
        "unknown",
        scriptClient([{ data: [{}], error: null }]).client
      )
    ).toEqual({ ok: false, reason: "not_found" });
    expect(
      await setBookingAttendanceManual(
        BIZ,
        "row-1",
        "unknown",
        scriptClient([{ data: null, error: null }]).client
      )
    ).toEqual({ ok: false, reason: "not_found" });
    await expect(
      setBookingAttendanceManual(
        BIZ,
        "row-1",
        "unknown",
        scriptClient([{ data: null, error: { message: "boom" } }]).client
      )
    ).rejects.toThrow("setBookingAttendanceManual: boom");
  });
});

describe("warnMissingParticipantScope", () => {
  const now = Date.parse("2026-10-22T12:00:00Z");

  it("logs and notifies once a day", async () => {
    const logSystem = vi.fn(async () => undefined);
    const listNotifications = vi.fn(async () => []);
    const insert = vi.fn(async () => undefined);
    const warnDeps = {
      logSystem,
      listNotifications,
      insertNotification: insert,
      now
    } as unknown as Parameters<typeof warnMissingParticipantScope>[1];
    await warnMissingParticipantScope(BIZ, warnDeps);
    expect(logSystem).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "zoom_attendance_scope_missing",
        level: "warn",
        payload: { scope: ZOOM_PAST_PARTICIPANT_SCOPE }
      })
    );
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        business_id: BIZ,
        delivery_channel: "dashboard",
        status: "sent",
        kind: ZOOM_ATTENDANCE_SCOPE_KIND
      })
    );

    listNotifications.mockResolvedValue([
      { kind: "other", created_at: new Date(now).toISOString() },
      { kind: ZOOM_ATTENDANCE_SCOPE_KIND, created_at: "not-a-date" },
      {
        kind: ZOOM_ATTENDANCE_SCOPE_KIND,
        created_at: new Date(now - 24 * 60 * 60 * 1000).toISOString()
      },
      { kind: ZOOM_ATTENDANCE_SCOPE_KIND, created_at: new Date(now - 60_000).toISOString() }
    ] as never);
    insert.mockClear();
    logSystem.mockClear();
    await warnMissingParticipantScope(BIZ, warnDeps);
    expect(insert).not.toHaveBeenCalled();
    expect(logSystem).not.toHaveBeenCalled();
  });

  it("notes a token whose scope list omits past participants", async () => {
    const logSystem = vi.fn(async () => undefined);
    const listNotifications = vi.fn(async () => []);
    const insert = vi.fn(async () => undefined);
    const warnDeps = {
      logSystem,
      listNotifications,
      insertNotification: insert,
      now
    } as unknown as Parameters<typeof noteZoomTokenScopes>[2];
    await noteZoomTokenScopes(BIZ, null, warnDeps);
    await noteZoomTokenScopes(BIZ, undefined, warnDeps);
    await noteZoomTokenScopes(BIZ, "meeting:read:list_past_participants", warnDeps);
    expect(logSystem).not.toHaveBeenCalled();

    await noteZoomTokenScopes(BIZ, "meeting:read:list_meetings", warnDeps);
    expect(logSystem).toHaveBeenCalledWith(
      expect.objectContaining({ source: "zoom-connection", level: "warn" })
    );
  });

  it("still inserts when the lookup fails, and swallows an insert failure", async () => {
    const insert = vi.fn(async () => undefined);
    await warnMissingParticipantScope(BIZ, {
      logSystem: async () => undefined,
      listNotifications: async () => {
        throw new Error("list");
      },
      insertNotification: insert,
      now
    } as unknown as Parameters<typeof warnMissingParticipantScope>[1]);
    await warnMissingParticipantScope(BIZ, {
      logSystem: async () => undefined,
      listNotifications: async () => {
        throw "list";
      },
      insertNotification: insert,
      now
    } as unknown as Parameters<typeof warnMissingParticipantScope>[1]);
    expect(insert).toHaveBeenCalledTimes(2);

    await warnMissingParticipantScope(BIZ, {
      logSystem: async () => undefined,
      listNotifications: async () => [],
      insertNotification: async () => {
        throw new Error("insert");
      },
      now
    } as unknown as Parameters<typeof warnMissingParticipantScope>[1]);
    await warnMissingParticipantScope(BIZ, {
      logSystem: async () => undefined,
      listNotifications: async () => [],
      insertNotification: async () => {
        throw "insert";
      }
    } as unknown as Parameters<typeof warnMissingParticipantScope>[1]);
    expect(logger.warn).toHaveBeenCalled();
  });
});
