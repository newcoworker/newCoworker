import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/db/system-logs", () => ({ recordSystemLog: vi.fn() }));
vi.mock("@/lib/db/zoom-connections", () => ({
  getActiveZoomConnectionSummariesByZoomUserId: vi.fn()
}));
vi.mock("@/lib/bookings/attendance", () => ({
  findAttendanceTarget: vi.fn(),
  commitZoomAttendance: vi.fn(),
  addAttendanceTag: vi.fn(),
  warnMissingParticipantScope: vi.fn()
}));
vi.mock("@/lib/zoom/participants", () => ({ fetchPastMeetingParticipants: vi.fn() }));

import { logger } from "@/lib/logger";
import { handleZoomMeetingEnded } from "@/lib/zoom/meeting-ended";

type MeetingEndedDeps = NonNullable<Parameters<typeof handleZoomMeetingEnded>[1]>;

const BIZ = "11111111-1111-4111-8111-111111111111";
const BIZ2 = "22222222-2222-4222-8222-222222222222";

const row = {
  id: "row-1",
  attendeeKey: "phone:+14805550123",
  startAt: "2026-10-22T15:00:00Z",
  attendanceStatus: null as "attended" | "no_show" | "unknown" | null,
  attendanceSource: null as "zoom" | "manual" | null,
  attendanceZoomUuid: null as string | null
};

function event(object: Record<string, unknown> | null = {}) {
  return { payload: { object: object ?? undefined } };
}

const ended = event({
  host_id: " host-1 ",
  uuid: "uuid-1",
  id: "898 155",
  start_time: "2026-10-22T15:00:00Z"
});

function deps(over: MeetingEndedDeps = {}): MeetingEndedDeps {
  return {
    connectionsByZoomUserId: vi.fn(async () => [{ business_id: BIZ, auto_import_transcripts: true }]),
    findTarget: vi.fn(async () => ({ kind: "ready" as const, row })),
    fetchParticipants: vi.fn(async () => ({
      ok: true as const,
      participants: [
        {
          id: "host-1",
          userId: "host-1",
          email: null,
          name: "Host",
          durationSeconds: 600,
          status: "in_meeting"
        },
        {
          id: "g1",
          userId: null,
          email: "a@b.co",
          name: "Guest",
          durationSeconds: 600,
          status: "in_meeting"
        }
      ]
    })),
    commit: vi.fn(async () => "applied" as const),
    addTag: vi.fn(async () => "tagged" as const),
    warnScope: vi.fn(async () => undefined),
    logSystem: vi.fn(async () => undefined),
    ...over
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("handleZoomMeetingEnded", () => {
  it("ignores a payload that cannot name the meeting", async () => {
    const d = deps();
    for (const body of [
      event(null),
      event({ uuid: "u", id: 1 }),
      event({ host_id: "h", id: 1 }),
      event({ host_id: "h", uuid: "u" }),
      event({ host_id: "h", uuid: "u", id: Number.NaN }),
      event({ host_id: "h", uuid: "u", id: "" }),
      event({ host_id: "h", uuid: "u", id: true })
    ]) {
      expect(await handleZoomMeetingEnded(body, d)).toEqual({
        outcome: "unusable",
        businessId: null,
        bookingMatched: false
      });
    }
    expect(d.connectionsByZoomUserId).not.toHaveBeenCalled();
  });

  it("retries a connection lookup failure and ignores a host with no connection", async () => {
    const boom = deps({
      connectionsByZoomUserId: vi.fn(async () => {
        throw new Error("down");
      })
    });
    expect(await handleZoomMeetingEnded(ended, boom)).toEqual({
      outcome: "retry",
      businessId: null,
      bookingMatched: false
    });
    const text = deps({
      connectionsByZoomUserId: vi.fn(async () => {
        throw "down";
      })
    });
    expect(await handleZoomMeetingEnded(ended, text)).toEqual({
      outcome: "retry",
      businessId: null,
      bookingMatched: false
    });
    expect(logger.warn).toHaveBeenCalled();

    const none = deps({ connectionsByZoomUserId: vi.fn(async () => []) });
    expect(await handleZoomMeetingEnded(ended, none)).toEqual({
      outcome: "no_connection",
      businessId: null,
      bookingMatched: false
    });
  });

  it("marks attended from a guest who stayed, and no-show when they did not", async () => {
    const d = deps();
    expect(await handleZoomMeetingEnded(ended, d)).toEqual({
      outcome: "applied",
      businessId: BIZ,
      bookingMatched: true
    });
    expect(d.findTarget).toHaveBeenCalledWith(BIZ, "898155", "uuid-1", "2026-10-22T15:00:00Z");
    expect(d.commit).toHaveBeenCalledWith(BIZ, row, "attended", "uuid-1");
    expect(d.logSystem).toHaveBeenCalledWith(
      expect.objectContaining({ event: "zoom_attendance_applied", level: "info" })
    );

    const short = deps({
      fetchParticipants: vi.fn(async () => ({
        ok: true as const,
        participants: [
          {
            id: "host-1",
            userId: "host-1",
            email: null,
            name: "Host",
            durationSeconds: 600,
            status: "in_meeting"
          }
        ]
      }))
    });
    await handleZoomMeetingEnded(event({ host_id: "host-1", uuid: "uuid-1", id: 42 }), short);
    expect(short.commit).toHaveBeenCalledWith(BIZ, row, "no_show", "uuid-1");
  });

  it("does not count Fred's Notetaker, or a different person, as the booked contact", async () => {
    const fred = { ...row, attendeeEmail: "fred@example.com", attendeeName: "Fred" };
    const participants = [
      {
        id: "host-1",
        userId: "host-1",
        email: null,
        name: "Host",
        durationSeconds: 600,
        status: "in_meeting"
      },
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
    ];
    const missed = deps({
      findTarget: vi.fn(async () => ({ kind: "ready" as const, row: fred })),
      fetchParticipants: vi.fn(async () => ({ ok: true as const, participants }))
    });
    await handleZoomMeetingEnded(ended, missed);
    expect(missed.commit).toHaveBeenCalledWith(BIZ, fred, "no_show", "uuid-1");

    const stayed = deps({
      findTarget: vi.fn(async () => ({ kind: "ready" as const, row: fred })),
      fetchParticipants: vi.fn(async () => ({
        ok: true as const,
        participants: [
          ...participants,
          {
            id: "fred",
            userId: null,
            email: "fred@example.com",
            name: "Fred",
            durationSeconds: 200,
            status: "in_meeting"
          }
        ]
      }))
    });
    await handleZoomMeetingEnded(ended, stayed);
    expect(stayed.commit).toHaveBeenCalledWith(BIZ, fred, "attended", "uuid-1");
  });

  it("does not tag when the booking is missing, manual, or already unknown", async () => {
    const missing = deps({ findTarget: vi.fn(async () => ({ kind: "no_booking" as const })) });
    expect(await handleZoomMeetingEnded(ended, missing)).toEqual({
      outcome: "no_booking",
      businessId: BIZ,
      bookingMatched: false
    });
    expect(missing.fetchParticipants).not.toHaveBeenCalled();

    const manual = deps({
      findTarget: vi.fn(async () => ({ kind: "manual_kept" as const, row }))
    });
    expect((await handleZoomMeetingEnded(ended, manual)).outcome).toBe("manual_kept");
    expect(manual.fetchParticipants).not.toHaveBeenCalled();

    const dup = deps({
      findTarget: vi.fn(async () => ({
        kind: "duplicate" as const,
        row: { ...row, attendanceStatus: "unknown" as const }
      }))
    });
    expect((await handleZoomMeetingEnded(ended, dup)).outcome).toBe("duplicate");
    expect(dup.addTag).not.toHaveBeenCalled();
  });

  it("repairs a tag that failed on the first delivery, and leaves a tag that stuck", async () => {
    const repair = deps({
      findTarget: vi.fn(async () => ({
        kind: "duplicate" as const,
        row: { ...row, attendanceStatus: "attended" as const }
      })),
      addTag: vi.fn(async () => "failed" as const)
    });
    expect((await handleZoomMeetingEnded(ended, repair)).outcome).toBe("retry");

    const stuck = deps({
      findTarget: vi.fn(async () => ({
        kind: "duplicate" as const,
        row: { ...row, attendanceStatus: "no_show" as const }
      })),
      addTag: vi.fn(async () => "already" as const)
    });
    expect((await handleZoomMeetingEnded(ended, stuck)).outcome).toBe("duplicate");
    expect(stuck.addTag).toHaveBeenCalledWith(BIZ, row.attendeeKey, "no_show");
  });

  it("warns and does not tag when the participant scope is missing", async () => {
    const d = deps({
      fetchParticipants: vi.fn(async () => ({ ok: false as const, error: "scope_missing" as const }))
    });
    expect(await handleZoomMeetingEnded(ended, d)).toEqual({
      outcome: "scope_missing",
      businessId: BIZ,
      bookingMatched: true
    });
    expect(d.warnScope).toHaveBeenCalledWith(BIZ);
    expect(d.commit).not.toHaveBeenCalled();
  });

  it("logs an auth failure without retrying, and retries a report that is not ready", async () => {
    const auth = deps({
      fetchParticipants: vi.fn(async () => ({ ok: false as const, error: "not_connected" as const }))
    });
    expect((await handleZoomMeetingEnded(ended, auth)).outcome).toBe("unavailable");
    expect(auth.logSystem).toHaveBeenCalledWith(
      expect.objectContaining({ event: "zoom_attendance_unavailable" })
    );
    expect(auth.commit).not.toHaveBeenCalled();

    for (const error of ["request_failed", "not_ready"] as const) {
      const d = deps({
        fetchParticipants: vi.fn(async () => ({ ok: false as const, error }))
      });
      expect((await handleZoomMeetingEnded(ended, d)).outcome).toBe("retry");
    }

    const empty = deps({
      fetchParticipants: vi.fn(async () => ({ ok: true as const, participants: [] }))
    });
    expect((await handleZoomMeetingEnded(ended, empty)).outcome).toBe("retry");
    expect(empty.commit).not.toHaveBeenCalled();
  });

  it("retries when a collaborator throws or the write asks for another delivery", async () => {
    const cases: Array<() => MeetingEndedDeps> = [
      () =>
        deps({
          findTarget: vi.fn(async () => {
            throw new Error("lookup");
          })
        }),
      () =>
        deps({
          findTarget: vi.fn(async () => {
            throw "lookup";
          })
        }),
      () => deps({ findTarget: vi.fn(async () => ({ kind: "error" as const })) }),
      () =>
        deps({
          fetchParticipants: vi.fn(async () => {
            throw new Error("fetch");
          })
        }),
      () =>
        deps({
          fetchParticipants: vi.fn(async () => {
            throw "fetch";
          })
        }),
      () =>
        deps({
          commit: vi.fn(async () => {
            throw new Error("write");
          })
        }),
      () =>
        deps({
          commit: vi.fn(async () => {
            throw "write";
          })
        }),
      () => deps({ commit: vi.fn(async () => "retry" as const) })
    ];
    for (const make of cases) {
      expect((await handleZoomMeetingEnded(ended, make())).outcome).toBe("retry");
    }

    const raced = deps({ commit: vi.fn(async () => "manual_kept" as const) });
    expect((await handleZoomMeetingEnded(ended, raced)).outcome).toBe("manual_kept");
    expect(raced.logSystem).not.toHaveBeenCalled();
  });

  it("lets the loudest business decide the delivery", async () => {
    const retryWins = deps({
      connectionsByZoomUserId: vi.fn(async () => [
        { business_id: BIZ, auto_import_transcripts: true },
        { business_id: BIZ2, auto_import_transcripts: true }
      ]),
      findTarget: vi.fn(async (businessId: string) =>
        businessId === BIZ ? { kind: "no_booking" as const } : { kind: "error" as const }
      )
    });
    expect(await handleZoomMeetingEnded(ended, retryWins)).toEqual({
      outcome: "retry",
      businessId: BIZ2,
      bookingMatched: false
    });

    const appliedStays = deps({
      connectionsByZoomUserId: vi.fn(async () => [
        { business_id: BIZ, auto_import_transcripts: true },
        { business_id: BIZ2, auto_import_transcripts: true }
      ]),
      findTarget: vi.fn(async (businessId: string) =>
        businessId === BIZ ? { kind: "error" as const } : { kind: "ready" as const, row }
      )
    });
    expect(await handleZoomMeetingEnded(ended, appliedStays)).toEqual({
      outcome: "retry",
      businessId: BIZ,
      bookingMatched: true
    });

    const matchedWins = deps({
      connectionsByZoomUserId: vi.fn(async () => [
        { business_id: BIZ, auto_import_transcripts: true },
        { business_id: BIZ2, auto_import_transcripts: true }
      ]),
      findTarget: vi.fn(async (businessId: string) =>
        businessId === BIZ ? { kind: "ready" as const, row } : { kind: "no_booking" as const }
      )
    });
    expect(await handleZoomMeetingEnded(ended, matchedWins)).toEqual({
      outcome: "applied",
      businessId: BIZ,
      bookingMatched: true
    });
  });
});
