import { describe, expect, it, vi } from "vitest";
import { runAttendanceBackstop } from "@/lib/bookings/attendance-backstop";
import type { AttendanceBookingCandidate } from "@/lib/bookings/attendance-core";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));

const BIZ = "11111111-1111-4111-8111-111111111111";
const BIZ2 = "22222222-2222-4222-8222-222222222222";
const NOW = Date.parse("2026-10-23T18:00:00.000Z");
const START = new Date(NOW - 2 * 60 * 60 * 1000).toISOString();

type ScriptResult = {
  data?: unknown;
  error?: { message: string } | null;
  reject?: unknown;
};

function scriptClient(results: ScriptResult[]) {
  let i = 0;
  const orders: unknown[][] = [];
  const ltes: unknown[][] = [];
  const ors: unknown[] = [];
  const updates: unknown[] = [];
  const from = vi.fn(() => {
    const b: Record<string, unknown> = {};
    for (const method of [
      "select",
      "eq",
      "not",
      "or",
      "is",
      "in",
      "gte",
      "lte",
      "lt",
      "order",
      "limit",
      "range",
      "update"
    ]) {
      b[method] = () => b;
    }
    b.order = (column: unknown, opts: unknown) => {
      orders.push([column, opts]);
      return b;
    };
    b.lte = (column: unknown, value: unknown) => {
      ltes.push([column, value]);
      return b;
    };
    b.or = (filter: unknown) => {
      ors.push(filter);
      return b;
    };
    b.update = (payload: unknown) => {
      updates.push(payload);
      return b;
    };
    const take = () => {
      const result = results[i++] ?? { data: [], error: null };
      if ("reject" in result) return Promise.reject(result.reject);
      return Promise.resolve({ data: result.data ?? null, error: result.error ?? null });
    };
    b.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      take().then(resolve, reject);
    return b;
  });
  return { from, orders, ltes, ors, updates };
}

function dueRow(over: Record<string, unknown> = {}) {
  return {
    id: "row-1",
    business_id: BIZ,
    attendee_key: "phone:+14805550123",
    start_at: START,
    duration_minutes: 30,
    zoom_meeting_id: "898155",
    ...over
  };
}

function booking(over: Partial<AttendanceBookingCandidate> = {}): AttendanceBookingCandidate {
  return {
    id: "row-1",
    attendeeKey: "phone:+14805550123",
    startAt: START,
    attendanceStatus: null,
    attendanceSource: null,
    attendanceZoomUuid: null,
    ...over
  };
}

const guest = [
  { id: "host", userId: "host", email: null, name: "Host", durationSeconds: 600, status: "in_meeting" },
  { id: "g", userId: "g", email: "a@b.co", name: "Guest", durationSeconds: 200, status: "in_meeting" }
];

const hostOnly = [
  { id: "host", userId: "host", email: null, name: "Host", durationSeconds: 600, status: "in_meeting" }
];

const twoStrangers = [
  { id: "a", userId: "a", email: "a@b.co", name: "A", durationSeconds: 400, status: "in_meeting" },
  { id: "b", userId: "b", email: "b@b.co", name: "B", durationSeconds: 400, status: "in_meeting" }
];

function readyReport(over: Record<string, unknown> = {}) {
  return { ok: true as const, uuid: "uuid-1", hostId: "host", startTime: START, ...over };
}

function harness(
  results: ScriptResult[],
  over: Record<string, unknown> = {}
) {
  const client = scriptClient(results);
  const collaborators = {
    client: client as never,
    now: NOW,
    findTarget: vi.fn(async (..._args: unknown[]) => ({ kind: "ready" as const, row: booking() })),
    fetchReport: vi.fn(async () => readyReport()),
    fetchParticipants: vi.fn(async () => ({ ok: true as const, participants: guest })),
    commit: vi.fn(async () => "applied" as const),
    addTag: vi.fn(async () => "tagged" as const),
    warnScope: vi.fn(async () => undefined),
    logSystem: vi.fn(async () => undefined),
    ...over
  };
  return { client, collaborators };
}

function dueAndRepair(due: unknown, repair: unknown = []): ScriptResult[] {
  return [
    { data: due, error: null },
    { data: repair, error: null }
  ];
}

describe("runAttendanceBackstop", () => {
  it("tags Call Done when the guest stayed, and No-show when they did not", async () => {
    const attended = harness(dueAndRepair([dueRow()]));
    const summary = await runAttendanceBackstop(attended.collaborators);
    expect(summary).toMatchObject({
      checked: 1,
      applied: 1,
      attended: 1,
      noShow: 0,
      skipped: 0,
      errors: []
    });
    expect(attended.collaborators.commit).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ id: "row-1" }),
      "attended",
      "uuid-1",
      attended.client
    );
    expect(attended.client.orders).toEqual([
      ["attendance_checked_at", { ascending: true, nullsFirst: true }],
      ["start_at", { ascending: false }]
    ]);
    expect(attended.client.ltes).toEqual([
      ["start_at", new Date(NOW - 21 * 60 * 1000).toISOString()]
    ]);
    expect(attended.client.ors[0]).toBe(
      `attendance_checked_at.is.null,attendance_checked_at.lte."${new Date(NOW - 30 * 60 * 1000).toISOString()}"`
    );
    expect(attended.collaborators.logSystem).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "zoom-attendance-backstop",
        event: "zoom_attendance_applied",
        level: "info",
        payload: expect.objectContaining({ attendanceStatus: "attended", meetingId: "898155" })
      })
    );

    const missed = harness(dueAndRepair([dueRow()]), {
      fetchParticipants: vi.fn(async () => ({ ok: true as const, participants: hostOnly }))
    });
    const noShow = await runAttendanceBackstop(missed.collaborators);
    expect(noShow).toMatchObject({ applied: 1, attended: 0, noShow: 1 });
    expect(missed.collaborators.commit).toHaveBeenCalledWith(
      BIZ,
      expect.anything(),
      "no_show",
      "uuid-1",
      missed.client
    );
  });

  it("no-shows when a note-taker joined and the booked contact did not", async () => {
    const fred = booking({ attendeeEmail: "fred@example.com", attendeeName: "Fred" });
    const run = harness(dueAndRepair([dueRow()]), {
      findTarget: vi.fn(async () => ({ kind: "ready" as const, row: fred })),
      fetchParticipants: vi.fn(async () => ({
        ok: true as const,
        participants: [
          ...hostOnly,
          {
            id: "bot",
            userId: null,
            email: null,
            name: "Fred's Notetaker",
            durationSeconds: 900,
            status: "in_meeting"
          },
          {
            id: "else",
            userId: null,
            email: "else@example.com",
            name: "Someone Else",
            durationSeconds: 900,
            status: "in_meeting"
          }
        ]
      }))
    });
    const summary = await runAttendanceBackstop(run.collaborators);
    expect(summary).toMatchObject({ applied: 1, attended: 0, noShow: 1 });
    expect(run.collaborators.commit).toHaveBeenCalledWith(
      BIZ,
      fred,
      "no_show",
      "uuid-1",
      run.client
    );
  });

  it("counts unknown as applied and does not pick a tag", async () => {
    const run = harness(dueAndRepair([dueRow()]), {
      fetchParticipants: vi.fn(async () => ({ ok: true as const, participants: twoStrangers }))
    });
    const summary = await runAttendanceBackstop(run.collaborators);
    expect(summary).toMatchObject({ applied: 1, attended: 0, noShow: 0, errors: [] });
    expect(run.collaborators.commit).toHaveBeenCalledWith(
      BIZ,
      expect.anything(),
      "unknown",
      "uuid-1",
      run.client
    );
  });

  it("does nothing when Zoom has no past meeting or the participant list is not ready", async () => {
    for (const error of ["never_started", "scope_missing"] as const) {
      const run = harness(dueAndRepair([dueRow()]), {
        fetchReport: vi.fn(async () => ({ ok: false as const, error }))
      });
      const summary = await runAttendanceBackstop(run.collaborators);
      expect(summary).toMatchObject({ checked: 1, skipped: 1, applied: 0, scopeMissing: 0, errors: [] });
      expect(run.collaborators.commit).not.toHaveBeenCalled();
      expect(run.collaborators.addTag).not.toHaveBeenCalled();
      expect(run.collaborators.warnScope).not.toHaveBeenCalled();
      expect(run.collaborators.logSystem).not.toHaveBeenCalled();
      expect(run.collaborators.fetchParticipants).not.toHaveBeenCalled();
      expect(run.client.updates).toEqual([
        { attendance_checked_at: new Date(NOW).toISOString() }
      ]);
    }

    const empty = harness(dueAndRepair([dueRow()]), {
      fetchParticipants: vi.fn(async () => ({ ok: true as const, participants: [] }))
    });
    expect((await runAttendanceBackstop(empty.collaborators)).skipped).toBe(1);
    expect(empty.collaborators.commit).not.toHaveBeenCalled();

    const notReady = harness(dueAndRepair([dueRow()]), {
      fetchParticipants: vi.fn(async () => ({ ok: false as const, error: "not_ready" as const }))
    });
    expect((await runAttendanceBackstop(notReady.collaborators)).skipped).toBe(1);
    expect(notReady.collaborators.commit).not.toHaveBeenCalled();
    expect(notReady.client.updates).toEqual([]);
    expect(empty.client.updates).toEqual([]);
  });

  it("skips a past instance that belongs to a different occurrence", async () => {
    const far = new Date(NOW - 6 * 60 * 60 * 1000).toISOString();
    const run = harness(dueAndRepair([dueRow()]), {
      fetchReport: vi.fn(async () => readyReport({ startTime: far }))
    });
    expect((await runAttendanceBackstop(run.collaborators)).skipped).toBe(1);
    expect(run.collaborators.fetchParticipants).not.toHaveBeenCalled();

    for (const startTime of [null, "not-a-time"]) {
      const aligned = harness(dueAndRepair([dueRow()]), {
        fetchReport: vi.fn(async () => readyReport({ startTime }))
      });
      await runAttendanceBackstop(aligned.collaborators);
      expect(aligned.collaborators.fetchParticipants).toHaveBeenCalled();
    }
  });

  it("warns once per business when the participant read lacks scope", async () => {
    const rows = [dueRow({ id: "a" }), dueRow({ id: "b", business_id: BIZ2 })];
    const run = harness(dueAndRepair(rows), {
      fetchParticipants: vi.fn(async () => ({ ok: false as const, error: "scope_missing" as const }))
    });
    const summary = await runAttendanceBackstop(run.collaborators);
    expect(summary.scopeMissing).toBe(2);
    expect(summary.applied).toBe(0);
    expect(run.collaborators.warnScope).toHaveBeenCalledTimes(2);
    expect(run.collaborators.warnScope).toHaveBeenCalledWith(BIZ, {
      source: "zoom-attendance-backstop"
    });
    expect(run.collaborators.commit).not.toHaveBeenCalled();

    const again = harness(dueAndRepair([dueRow({ id: "a" }), dueRow({ id: "b" })]), {
      fetchParticipants: vi.fn(async () => ({ ok: false as const, error: "scope_missing" as const })),
      warnScope: vi.fn(async () => {
        throw new Error("bell down");
      })
    });
    const threw = await runAttendanceBackstop(again.collaborators);
    expect(threw.scopeMissing).toBe(2);
    expect(again.collaborators.warnScope).toHaveBeenCalledTimes(1);
    expect(threw.errors).toEqual(["a: bell down"]);

    const text = harness(dueAndRepair([dueRow()]), {
      fetchParticipants: vi.fn(async () => ({ ok: false as const, error: "scope_missing" as const })),
      warnScope: vi.fn(async () => {
        throw "bell";
      })
    });
    expect((await runAttendanceBackstop(text.collaborators)).errors).toEqual(["row-1: bell"]);
  });

  it("counts a disconnected Zoom account without paging, and records other read failures", async () => {
    const reportDown = harness(dueAndRepair([dueRow()]), {
      fetchReport: vi.fn(async () => ({ ok: false as const, error: "not_connected" as const }))
    });
    expect(await runAttendanceBackstop(reportDown.collaborators)).toMatchObject({
      unavailable: 1,
      errors: []
    });

    const peopleDown = harness(dueAndRepair([dueRow()]), {
      fetchParticipants: vi.fn(async () => ({ ok: false as const, error: "not_connected" as const }))
    });
    expect(await runAttendanceBackstop(peopleDown.collaborators)).toMatchObject({ unavailable: 1 });

    const reportFailed = harness(dueAndRepair([dueRow()]), {
      fetchReport: vi.fn(async () => ({ ok: false as const, error: "request_failed" as const }))
    });
    expect((await runAttendanceBackstop(reportFailed.collaborators)).errors).toEqual([
      "row-1: request_failed"
    ]);

    const peopleFailed = harness(dueAndRepair([dueRow()]), {
      fetchParticipants: vi.fn(async () => ({ ok: false as const, error: "request_failed" as const }))
    });
    expect((await runAttendanceBackstop(peopleFailed.collaborators)).errors).toEqual([
      "row-1: request_failed"
    ]);

    for (const reject of [new Error("report"), "report"]) {
      const run = harness(dueAndRepair([dueRow()]), {
        fetchReport: vi.fn(async () => {
          throw reject;
        })
      });
      expect((await runAttendanceBackstop(run.collaborators)).errors).toEqual(["row-1: report"]);
    }
    for (const reject of [new Error("people"), "people"]) {
      const run = harness(dueAndRepair([dueRow()]), {
        fetchParticipants: vi.fn(async () => {
          throw reject;
        })
      });
      expect((await runAttendanceBackstop(run.collaborators)).errors).toEqual(["row-1: people"]);
    }
  });

  it("leaves a non-numeric meeting id, a missing booking, and a manual row unmarked", async () => {
    const badId = harness(dueAndRepair([dueRow({ zoom_meeting_id: "abc" })]));
    expect(await runAttendanceBackstop(badId.collaborators)).toMatchObject({
      checked: 1,
      skipped: 1
    });
    expect(badId.collaborators.findTarget).not.toHaveBeenCalled();

    const spaced = harness(dueAndRepair([dueRow({ zoom_meeting_id: "898 155" })]));
    await runAttendanceBackstop(spaced.collaborators);
    expect(spaced.collaborators.findTarget).toHaveBeenCalledWith(
      BIZ,
      "898155",
      "898155",
      START,
      spaced.client
    );
    expect(spaced.collaborators.fetchReport).toHaveBeenCalledWith(BIZ, "898155");

    for (const kind of ["no_booking", "manual_kept"] as const) {
      const run = harness(dueAndRepair([dueRow()]), {
        findTarget: vi.fn(async () =>
          kind === "manual_kept"
            ? { kind, row: booking({ attendanceSource: "manual", attendanceStatus: "attended" }) }
            : { kind }
        )
      });
      expect(await runAttendanceBackstop(run.collaborators)).toMatchObject({ skipped: 1, applied: 0 });
      expect(run.collaborators.fetchReport).not.toHaveBeenCalled();
      expect(run.collaborators.addTag).not.toHaveBeenCalled();
    }

    const lookup = harness(dueAndRepair([dueRow()]), {
      findTarget: vi.fn(async () => ({ kind: "error" as const }))
    });
    expect((await runAttendanceBackstop(lookup.collaborators)).errors).toEqual([
      "row-1: attendance lookup failed"
    ]);

    for (const reject of [new Error("lookup"), "lookup"]) {
      const run = harness(dueAndRepair([dueRow()]), {
        findTarget: vi.fn(async () => {
          throw reject;
        })
      });
      expect((await runAttendanceBackstop(run.collaborators)).errors[0]).toBe("row-1: lookup");
    }
  });

  it("retries a tag on a row that already has a status, and records a tag failure", async () => {
    const tagged = harness(dueAndRepair([dueRow()]), {
      findTarget: vi.fn(async () => ({
        kind: "duplicate" as const,
        row: booking({ attendanceStatus: "no_show", attendanceSource: "zoom" })
      }))
    });
    expect(await runAttendanceBackstop(tagged.collaborators)).toMatchObject({ repaired: 1, applied: 0 });
    expect(tagged.collaborators.fetchReport).not.toHaveBeenCalled();
    expect(tagged.collaborators.addTag).toHaveBeenCalledWith(
      BIZ,
      "phone:+14805550123",
      "no_show",
      tagged.client
    );

    const already = harness(dueAndRepair([dueRow()]), {
      findTarget: vi.fn(async () => ({
        kind: "duplicate" as const,
        row: booking({ attendanceStatus: "attended", attendanceSource: "zoom" })
      })),
      addTag: vi.fn(async () => "already" as const)
    });
    expect(await runAttendanceBackstop(already.collaborators)).toMatchObject({
      repaired: 0,
      errors: []
    });

    const failed = harness(dueAndRepair([dueRow()]), {
      findTarget: vi.fn(async () => ({
        kind: "duplicate" as const,
        row: booking({ attendanceStatus: "attended", attendanceSource: "zoom" })
      })),
      addTag: vi.fn(async () => "failed" as const)
    });
    expect((await runAttendanceBackstop(failed.collaborators)).errors).toEqual(["row-1: tag failed"]);

    const unknown = harness(dueAndRepair([dueRow()]), {
      findTarget: vi.fn(async () => ({
        kind: "duplicate" as const,
        row: booking({ attendanceStatus: "unknown", attendanceSource: "zoom" })
      }))
    });
    await runAttendanceBackstop(unknown.collaborators);
    expect(unknown.collaborators.addTag).not.toHaveBeenCalled();

    for (const reject of [new Error("tag"), "tag"]) {
      const run = harness(dueAndRepair([dueRow()]), {
        findTarget: vi.fn(async () => ({
          kind: "duplicate" as const,
          row: booking({ attendanceStatus: "attended", attendanceSource: "zoom" })
        })),
        addTag: vi.fn(async () => {
          throw reject;
        })
      });
      expect((await runAttendanceBackstop(run.collaborators)).errors).toEqual(["row-1: tag"]);
    }
  });

  it("repairs from the stored status when the write loses a race", async () => {
    const raced = harness(dueAndRepair([dueRow()]), {
      fetchParticipants: vi.fn(async () => ({ ok: true as const, participants: hostOnly })),
      commit: vi.fn(async () => "manual_kept" as const),
      findTarget: vi
        .fn()
        .mockResolvedValueOnce({ kind: "ready", row: booking() })
        .mockResolvedValueOnce({
          kind: "duplicate",
          row: booking({ attendanceStatus: "attended", attendanceSource: "zoom" })
        })
    });
    expect(await runAttendanceBackstop(raced.collaborators)).toMatchObject({
      applied: 0,
      repaired: 1
    });
    expect(raced.collaborators.commit).toHaveBeenCalledWith(
      BIZ,
      expect.anything(),
      "no_show",
      "uuid-1",
      raced.client
    );
    expect(raced.collaborators.addTag).toHaveBeenCalledWith(
      BIZ,
      "phone:+14805550123",
      "attended",
      raced.client
    );

    const manual = harness(dueAndRepair([dueRow()]), {
      commit: vi.fn(async () => "manual_kept" as const),
      addTag: vi.fn(async () => "already" as const),
      findTarget: vi
        .fn()
        .mockResolvedValueOnce({ kind: "ready", row: booking() })
        .mockResolvedValueOnce({
          kind: "manual_kept",
          row: booking({ attendanceStatus: "no_show", attendanceSource: "manual" })
        })
    });
    expect(await runAttendanceBackstop(manual.collaborators)).toMatchObject({ repaired: 0, errors: [] });
    expect(manual.collaborators.addTag).toHaveBeenCalledWith(
      BIZ,
      "phone:+14805550123",
      "no_show",
      manual.client
    );

    const quiet = harness(dueAndRepair([dueRow()]), {
      commit: vi.fn(async () => "manual_kept" as const),
      findTarget: vi
        .fn()
        .mockResolvedValueOnce({ kind: "ready", row: booking() })
        .mockResolvedValueOnce({
          kind: "duplicate",
          row: booking({ attendanceStatus: "unknown", attendanceSource: "zoom" })
        })
    });
    await runAttendanceBackstop(quiet.collaborators);
    expect(quiet.collaborators.addTag).not.toHaveBeenCalled();

    const readyAgain = harness(dueAndRepair([dueRow()]), {
      commit: vi.fn(async () => "manual_kept" as const),
      findTarget: vi
        .fn()
        .mockResolvedValueOnce({ kind: "ready", row: booking() })
        .mockResolvedValueOnce({ kind: "ready", row: booking() })
    });
    expect(await runAttendanceBackstop(readyAgain.collaborators)).toMatchObject({
      applied: 0,
      errors: []
    });

    const missing = harness(dueAndRepair([dueRow()]), {
      commit: vi.fn(async () => "manual_kept" as const),
      findTarget: vi
        .fn()
        .mockResolvedValueOnce({ kind: "ready", row: booking() })
        .mockResolvedValueOnce({ kind: "no_booking" })
    });
    expect((await runAttendanceBackstop(missing.collaborators)).errors).toEqual([]);

    const reread = harness(dueAndRepair([dueRow()]), {
      commit: vi.fn(async () => "manual_kept" as const),
      findTarget: vi
        .fn()
        .mockResolvedValueOnce({ kind: "ready", row: booking() })
        .mockResolvedValueOnce({ kind: "error" })
    });
    expect((await runAttendanceBackstop(reread.collaborators)).errors).toEqual([
      "row-1: attendance reread failed"
    ]);

    for (const reject of [new Error("reread"), "reread"]) {
      const run = harness(dueAndRepair([dueRow()]), {
        commit: vi.fn(async () => "manual_kept" as const),
        findTarget: vi
          .fn()
          .mockResolvedValueOnce({ kind: "ready", row: booking() })
          .mockRejectedValueOnce(reject)
      });
      expect((await runAttendanceBackstop(run.collaborators)).errors).toEqual(["row-1: reread"]);
    }
  });

  it("records a write that asks for another pass, and a write that throws", async () => {
    const retry = harness(dueAndRepair([dueRow()]), {
      commit: vi.fn(async () => "retry" as const)
    });
    const summary = await runAttendanceBackstop(retry.collaborators);
    expect(summary.applied).toBe(0);
    expect(summary.errors).toEqual(["row-1: attendance write needs another pass"]);
    expect(retry.collaborators.logSystem).not.toHaveBeenCalled();

    for (const reject of [new Error("write"), "write"]) {
      const run = harness(dueAndRepair([dueRow()]), {
        commit: vi.fn(async () => {
          throw reject;
        })
      });
      expect((await runAttendanceBackstop(run.collaborators)).errors).toEqual(["row-1: write"]);
    }
  });

  it("still counts an apply when the receipt log throws", async () => {
    const errorRun = harness(dueAndRepair([dueRow()]), {
      logSystem: vi.fn(async () => {
        throw new Error("log");
      })
    });
    expect(await runAttendanceBackstop(errorRun.collaborators)).toMatchObject({
      applied: 1,
      errors: ["row-1: log"]
    });

    const text = harness(dueAndRepair([dueRow()]), {
      logSystem: vi.fn(async () => {
        throw "log";
      })
    });
    expect((await runAttendanceBackstop(text.collaborators)).errors).toEqual(["row-1: log"]);
  });

  it("clips a long error and ignores rows that are not due yet", async () => {
    const run = harness(dueAndRepair([dueRow()]), {
      findTarget: vi.fn(async () => {
        throw "x".repeat(600);
      })
    });
    const summary = await runAttendanceBackstop(run.collaborators);
    expect(summary.errors[0]?.length).toBe(500);
    expect(summary.errors[0]?.startsWith("row-1: ")).toBe(true);

    const start40 = new Date(NOW - 40 * 60 * 1000).toISOString();
    const start50 = new Date(NOW - 50 * 60 * 1000).toISOString();
    const start60 = new Date(NOW - 60 * 60 * 1000).toISOString();
    const start9h = new Date(NOW - 9 * 60 * 60 * 1000).toISOString();
    const start50h = new Date(NOW - 50 * 60 * 60 * 1000).toISOString();
    const future = new Date(NOW + 60 * 60 * 1000).toISOString();
    const rows = [
      null,
      1,
      { id: "" },
      { id: 4, business_id: BIZ, attendee_key: "phone:+1", start_at: START, zoom_meeting_id: "1" },
      dueRow({ id: "soon", start_at: start40, duration_minutes: null }),
      dueRow({ id: "zero", start_at: start40, duration_minutes: 0 }),
      dueRow({ id: "nan", start_at: start40, duration_minutes: Number.NaN }),
      dueRow({ id: "text", start_at: start50, duration_minutes: "45" }),
      dueRow({ id: "forty-five", start_at: start50, duration_minutes: 45 }),
      dueRow({ id: "old", start_at: start50h, duration_minutes: 30 }),
      dueRow({ id: "future", start_at: future, duration_minutes: 30 }),
      dueRow({ id: "bad-start", start_at: "nope", duration_minutes: 30 }),
      dueRow({ id: "default-due", start_at: start60, duration_minutes: null }),
      dueRow({ id: "capped", start_at: start9h, duration_minutes: 10000 })
    ];
    const filtered = harness(dueAndRepair(rows));
    const kept = await runAttendanceBackstop(filtered.collaborators);
    // "45" stored as text uses the 30 minute default, so a start 50 minutes
    // ago is already due. A numeric 45 at that same start is not.
    expect(kept.checked).toBe(3);
    expect(filtered.collaborators.findTarget.mock.calls.map((call) => call[3])).toEqual([
      start50,
      start60,
      start9h
    ]);
  });

  it("processes at most 20 due bookings per run", async () => {
    const rows = Array.from({ length: 21 }, (_, index) =>
      dueRow({ id: `row-${index}`, zoom_meeting_id: String(1000 + index) })
    );
    const run = harness(dueAndRepair(rows), {
      findTarget: vi.fn(async () => ({ kind: "no_booking" as const }))
    });
    const summary = await runAttendanceBackstop(run.collaborators);
    expect(summary.checked).toBe(20);
    expect(summary.skipped).toBe(20);
    expect(run.collaborators.findTarget).toHaveBeenCalledTimes(20);
  });

  it("returns before the repair query when the due read fails", async () => {
    const failed = harness([{ data: null, error: { message: "due down" } }]);
    expect(await runAttendanceBackstop(failed.collaborators)).toMatchObject({
      checked: 0,
      errors: ["due: due down"]
    });
    expect(failed.client.from).toHaveBeenCalledTimes(1);

    for (const reject of [new Error("due"), "due"]) {
      const run = harness([{ reject }]);
      expect(await runAttendanceBackstop(run.collaborators)).toMatchObject({
        errors: ["due: due"]
      });
      expect(run.client.from).toHaveBeenCalledTimes(1);
    }
  });

  it("still marks due rows when the repair read fails, and retries a recent tag", async () => {
    const errorRow = harness([
      { data: [dueRow()], error: null },
      { data: null, error: { message: "repair down" } }
    ]);
    expect(await runAttendanceBackstop(errorRow.collaborators)).toMatchObject({
      applied: 1,
      errors: ["repair: repair down"]
    });

    for (const reject of [new Error("repair"), "repair"]) {
      const run = harness([{ data: [dueRow()], error: null }, { reject }]);
      const summary = await runAttendanceBackstop(run.collaborators);
      expect(summary.applied).toBe(1);
      expect(summary.errors).toEqual(["repair: repair"]);
    }

    const repair = harness([
      { data: null, error: null },
      {
        data: [
          null,
          { id: 4, business_id: 4, attendee_key: 4, attendance_status: "attended" },
          { id: "", business_id: BIZ, attendee_key: "phone:+1", attendance_status: "no_show" },
          {
            id: "fix",
            business_id: BIZ,
            attendee_key: "phone:+14805550199",
            attendance_status: "no_show"
          },
          {
            id: "odd",
            business_id: BIZ,
            attendee_key: "phone:+14805550198",
            attendance_status: "unknown"
          }
        ],
        error: null
      }
    ]);
    expect(await runAttendanceBackstop(repair.collaborators)).toMatchObject({
      checked: 0,
      repaired: 1,
      errors: []
    });
    expect(repair.collaborators.addTag).toHaveBeenCalledTimes(1);
    expect(repair.collaborators.addTag).toHaveBeenCalledWith(
      BIZ,
      "phone:+14805550199",
      "no_show",
      repair.client
    );

    const notArray = harness([
      { data: { nope: true }, error: null },
      { data: { nope: true }, error: null }
    ]);
    expect(await runAttendanceBackstop(notArray.collaborators)).toMatchObject({
      checked: 0,
      repaired: 0,
      errors: []
    });
  });

  it("reads past meetings that are not due yet and stops at the batch", async () => {
    const notDue = Array.from({ length: 100 }, (_, index) =>
      dueRow({
        id: `soon-${index}`,
        start_at: new Date(NOW - 30 * 60 * 1000).toISOString(),
        duration_minutes: 60,
        zoom_meeting_id: String(2000 + index)
      })
    );
    const oldStart = new Date(NOW - 3 * 60 * 60 * 1000).toISOString();
    const run = harness([
      { data: notDue, error: null },
      { data: [dueRow({ id: "old-due", start_at: oldStart, zoom_meeting_id: "898155" })], error: null },
      { data: [], error: null }
    ]);
    const summary = await runAttendanceBackstop(run.collaborators);
    expect(summary).toMatchObject({ checked: 1, applied: 1, errors: [] });
    expect(run.collaborators.findTarget).toHaveBeenCalledWith(BIZ, "898155", "898155", oldStart, run.client);

    const full = Array.from({ length: 100 }, (_, index) =>
      dueRow({ id: `due-${index}`, zoom_meeting_id: String(4000 + index) })
    );
    const capped = harness(
      [
        { data: full, error: null },
        { data: [dueRow({ id: "next-page" })], error: null }
      ],
      { findTarget: vi.fn(async () => ({ kind: "no_booking" as const })) }
    );
    expect((await runAttendanceBackstop(capped.collaborators)).checked).toBe(20);
    // One due page, the repair read, and a check stamp for each of the 20.
    // The queued next page is the repair result, so it was not scanned.
    expect(capped.client.from).toHaveBeenCalledTimes(22);
    expect(capped.collaborators.findTarget).toHaveBeenCalledTimes(20);
  });

  it("stops after 500 rows and keeps a later page failure from dropping rows already read", async () => {
    const notDue = () =>
      Array.from({ length: 100 }, (_, index) =>
        dueRow({
          id: `soon-${index}`,
          start_at: new Date(NOW - 30 * 60 * 1000).toISOString(),
          duration_minutes: 60,
          zoom_meeting_id: String(3000 + index)
        })
      );
    const walked = harness([
      { data: notDue(), error: null },
      { data: notDue(), error: null },
      { data: notDue(), error: null },
      { data: notDue(), error: null },
      { data: notDue(), error: null },
      { data: [dueRow({ id: "should-not-run" })], error: null }
    ]);
    expect(await runAttendanceBackstop(walked.collaborators)).toMatchObject({ checked: 0, errors: [] });
    expect(walked.client.from).toHaveBeenCalledTimes(6);
    expect(walked.collaborators.findTarget).not.toHaveBeenCalled();

    const mixed = notDue();
    mixed[0] = dueRow({ id: "kept", zoom_meeting_id: "777" });
    const failed = harness(
      [
        { data: mixed, error: null },
        { data: null, error: { message: "page down" } },
        { data: [], error: null }
      ],
      { findTarget: vi.fn(async () => ({ kind: "no_booking" as const })) }
    );
    expect(await runAttendanceBackstop(failed.collaborators)).toMatchObject({
      checked: 1,
      errors: ["due: page down"]
    });

    for (const reject of [new Error("page"), "page"]) {
      const run = harness([{ data: notDue(), error: null }, { reject }, { data: [], error: null }]);
      expect(await runAttendanceBackstop(run.collaborators)).toMatchObject({
        checked: 0,
        errors: ["due: page"]
      });
    }
  });

  it("records a failed check stamp and still skips a meeting that never started", async () => {
    const never = { fetchReport: vi.fn(async () => ({ ok: false as const, error: "never_started" as const })) };
    const error = harness(
      [
        { data: [dueRow()], error: null },
        { data: [], error: null },
        { data: null, error: { message: "stamp down" } }
      ],
      never
    );
    expect(await runAttendanceBackstop(error.collaborators)).toMatchObject({
      skipped: 1,
      errors: ["row-1: stamp down"]
    });

    for (const reject of [new Error("stamp"), "stamp"]) {
      const run = harness(
        [{ data: [dueRow()], error: null }, { data: [], error: null }, { reject }],
        { fetchReport: vi.fn(async () => ({ ok: false as const, error: "never_started" as const })) }
      );
      expect((await runAttendanceBackstop(run.collaborators)).errors).toEqual(["row-1: stamp"]);
    }
  });
});
