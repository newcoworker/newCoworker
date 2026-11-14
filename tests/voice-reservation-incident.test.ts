import { describe, expect, it } from "vitest";
import {
  INCIDENT_STREAK_WINDOW_MS
} from "../supabase/functions/_shared/incident_severity";
import {
  planVoiceReservationIncident,
  shouldRecordVoiceIncident,
  type VoiceHealthLog
} from "../supabase/functions/_shared/voice_settlement";

const NOW = Date.parse("2026-11-12T16:00:00.000Z");
const OPENED = "2026-11-12T15:00:00.000Z";
const ALERT = "voice_reservation_stuck_alert";
const CLEAR = "voice_reservation_stuck_clear";

function alertLog(extra: VoiceHealthLog = {}): VoiceHealthLog {
  return {
    event: ALERT,
    level: "warn",
    createdAt: OPENED,
    id: 2,
    payload: { streak: 1, opened_at: OPENED },
    ...extra
  };
}

describe("planVoiceReservationIncident", () => {
  it("logs a recovered settle at info and warns on the first and second", () => {
    const first = planVoiceReservationIncident({
      settledIds: [" v3:one "],
      unsettledIds: [],
      logs: [],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(first.active).toMatchObject({
      level: "info",
      message: "1 voice reservation settled after the call was already done"
    });
    expect(first.active?.level).not.toBe("error");
    expect(first.alert).toMatchObject({
      level: "warn",
      emailMode: "recovered_warn",
      streak: 1,
      message: "Warning: 1 voice reservation settled after the call was already done"
    });
    expect(first.clear?.level).toBe("info");

    const second = planVoiceReservationIncident({
      settledIds: ["v3:two", "v3:three"],
      unsettledIds: [],
      logs: [alertLog(), { event: CLEAR, createdAt: "2026-11-12T15:10:00.000Z", id: 3 }],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(second.active?.message).toContain("2 voice reservations");
    expect(second.alert).toMatchObject({ level: "warn", streak: 2, emailMode: "recovered_warn" });
    expect(second.alert?.payload).not.toHaveProperty("escalated");
  });

  it("errors on the third recovered incident and resets after 24 hours", () => {
    const third = planVoiceReservationIncident({
      settledIds: ["v3:four"],
      unsettledIds: [],
      logs: [
        alertLog({
          level: "warn",
          payload: { streak: "2", opened_at: OPENED }
        }),
        { event: CLEAR, createdAt: "2026-11-12T15:30:00.000Z", id: 8 }
      ],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(third.active?.level).toBe("info");
    expect(third.alert).toMatchObject({
      level: "error",
      streak: 3,
      emailMode: "recovered_error"
    });
    expect(third.alert?.message).toContain("3 times in a row");
    expect(third.clear).not.toBeNull();

    const stale = new Date(NOW - INCIDENT_STREAK_WINDOW_MS - 1).toISOString();
    const reset = planVoiceReservationIncident({
      settledIds: ["v3:later"],
      unsettledIds: [],
      logs: [
        alertLog({
          createdAt: stale,
          payload: { streak: 5, opened_at: stale }
        }),
        { event: CLEAR, createdAt: stale, id: 9 }
      ],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(reset.alert).toMatchObject({ level: "warn", streak: 1 });
  });

  it("errors immediately when a reservation is still stuck, and stays quiet while that incident is open", () => {
    const stuck = planVoiceReservationIncident({
      settledIds: [],
      unsettledIds: ["v3:stuck"],
      logs: [],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(stuck.active).toBeNull();
    expect(stuck.clear).toBeNull();
    expect(stuck.alert).toMatchObject({
      level: "error",
      emailMode: "still_stuck",
      message: "Alerting: 1 voice reservation stayed active after the call ended"
    });

    const open = planVoiceReservationIncident({
      settledIds: ["v3:other"],
      unsettledIds: ["v3:stuck", "v3:stuck"],
      logs: [alertLog({ level: "error", id: 4, payload: { streak: 1, opened_at: OPENED } })],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(open.alert).toBeNull();
    expect(open.clear).toBeNull();
    expect(open.active?.payload).toEqual({ call_control_ids: ["v3:other"] });

    const sameId = planVoiceReservationIncident({
      settledIds: ["v3:stuck"],
      unsettledIds: ["v3:stuck"],
      logs: [],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(sameId.active).toBeNull();
    expect(sameId.alert?.payload).toMatchObject({ call_control_ids: ["v3:stuck"] });
  });

  it("promotes an open warning once when the reservation is still stuck, then clears", () => {
    const promoted = planVoiceReservationIncident({
      settledIds: ["v3:done"],
      unsettledIds: [" v3:stuck "],
      logs: [
        alertLog({
          payload: { streak: "2", opened_at: OPENED },
          createdAt: OPENED
        }),
        { event: CLEAR, createdAt: "2026-11-12T12:00:00.000Z", id: 1 }
      ],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(promoted.alert).toMatchObject({
      level: "error",
      emailMode: "still_stuck",
      streak: 2
    });
    expect(promoted.alert?.payload).toMatchObject({
      escalated: true,
      opened_at: OPENED,
      recovered: false
    });
    expect(promoted.clear).toBeNull();

    const missingStamp = planVoiceReservationIncident({
      settledIds: [],
      unsettledIds: ["v3:stuck"],
      logs: [alertLog({ payload: { streak: 0 }, createdAt: OPENED, id: Number.NaN })],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(missingStamp.alert).toMatchObject({ level: "error", streak: 1 });
    expect(missingStamp.alert?.payload).toMatchObject({ opened_at: OPENED, escalated: true });

    const cleared = planVoiceReservationIncident({
      settledIds: ["v3:stuck"],
      unsettledIds: [],
      logs: [alertLog({ level: "error", id: 6 })],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(cleared.alert).toBeNull();
    expect(cleared.active?.level).toBe("info");
    expect(cleared.clear?.message).toContain("free again");
  });

  it("ignores an open incident whose level is neither a warning nor an error", () => {
    const quiet = planVoiceReservationIncident({
      settledIds: [],
      unsettledIds: ["v3:stuck"],
      logs: [alertLog({ level: "info", payload: { streak: 1, opened_at: OPENED } })],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(quiet.alert).toBeNull();
    expect(quiet.clear).toBeNull();
  });

  it("counts a still-stuck incident in the streak after the previous one cleared", () => {
    const next = planVoiceReservationIncident({
      settledIds: [],
      unsettledIds: ["v3:a", "v3:b"],
      logs: [
        { event: ALERT, createdAt: "nope", id: 50, level: "warn" },
        alertLog({
          id: "4",
          payload: { streak: "nope", opened_at: "" },
          createdAt: OPENED
        }),
        { event: CLEAR, createdAt: OPENED, id: "12" },
        { event: "other", createdAt: OPENED }
      ],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(next.alert).toMatchObject({
      level: "error",
      streak: 2,
      message: "Alerting: 2 voice reservations stayed active after the call ended"
    });
  });

  it("uses the higher id when two logs share a timestamp", () => {
    const closed = planVoiceReservationIncident({
      settledIds: ["v3:new"],
      unsettledIds: [],
      logs: [
        alertLog({ id: 3, createdAt: "2026-11-12T14:00:00.000Z", level: "error" }),
        alertLog({ id: 1, createdAt: "2026-11-12T13:00:00.000Z" }),
        alertLog({ id: 4, createdAt: "2026-11-12T14:00:00.000Z", payload: { streak: 1, opened_at: OPENED } }),
        alertLog({ id: 2, createdAt: "2026-11-12T14:00:00.000Z" }),
        alertLog({ id: "abc", createdAt: "2026-11-12T14:00:00.000Z" }),
        { event: ALERT, createdAt: "2026-11-12T14:00:00.000Z" },
        { event: ALERT },
        { event: CLEAR, createdAt: OPENED, id: 4 }
      ],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(closed.alert).toMatchObject({ streak: 2, level: "warn" });

    const stillOpen = planVoiceReservationIncident({
      settledIds: [],
      unsettledIds: ["v3:stuck"],
      logs: [
        alertLog({ id: "9", level: "error", createdAt: OPENED }),
        { event: CLEAR, createdAt: OPENED, id: 8 }
      ],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(stillOpen.alert).toBeNull();
  });

  it("closes an open incident when the slot is gone and this check settled nothing", () => {
    const closed = planVoiceReservationIncident({
      settledIds: [],
      unsettledIds: [],
      logs: [alertLog({ level: "error", id: 6 })],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(closed.active).toBeNull();
    expect(closed.alert).toBeNull();
    expect(closed.clear).toMatchObject({
      level: "info",
      payload: { call_control_ids: [] }
    });

    const alreadyClear = planVoiceReservationIncident({
      settledIds: ["", "   "],
      unsettledIds: [],
      logs: [
        alertLog({ level: "error", id: 6 }),
        { event: CLEAR, createdAt: "2026-11-12T15:20:00.000Z", id: 7 }
      ],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(alreadyClear).toEqual({ active: null, alert: null, clear: null });

    const unknown = planVoiceReservationIncident({
      settledIds: [],
      unsettledIds: [],
      logs: [alertLog({ level: "error", id: 6 })],
      nowMs: NOW,
      historyAvailable: false
    });
    expect(unknown).toEqual({ active: null, alert: null, clear: null });
  });

  it("does not let a pre-migration alert suppress a new stuck reservation", () => {
    const legacy = alertLog({
      level: "error",
      payload: { call_control_ids: ["v3:old"] },
      createdAt: OPENED
    });
    const paged = planVoiceReservationIncident({
      settledIds: [],
      unsettledIds: ["v3:new"],
      logs: [legacy],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(paged.alert).toMatchObject({
      level: "error",
      emailMode: "still_stuck",
      message: "Alerting: 1 voice reservation stayed active after the call ended"
    });
    expect(paged.clear).toBeNull();

    const idle = planVoiceReservationIncident({
      settledIds: [],
      unsettledIds: [],
      logs: [legacy],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(idle).toEqual({ active: null, alert: null, clear: null });
  });

  it("retries a still-open page when the email post fails, and keeps a recovered one", () => {
    expect(shouldRecordVoiceIncident("post_failed", true)).toBe(false);
    expect(shouldRecordVoiceIncident("post_failed", false)).toBe(true);
    expect(shouldRecordVoiceIncident("sent", true)).toBe(true);
    expect(shouldRecordVoiceIncident("unconfigured", true)).toBe(true);
    expect(shouldRecordVoiceIncident("none", false)).toBe(true);
  });

  it("does nothing when both id lists are empty", () => {
    expect(
      planVoiceReservationIncident({
        settledIds: ["", "   "],
        unsettledIds: [4 as unknown as string],
        logs: [],
        nowMs: NOW,
        historyAvailable: true
      })
    ).toEqual({ active: null, alert: null, clear: null });
  });

  it("fails loud when history cannot be read, without calling a recovered settle a system error", () => {
    const stuck = planVoiceReservationIncident({
      settledIds: ["v3:done"],
      unsettledIds: ["v3:stuck"],
      logs: [],
      nowMs: NOW,
      historyAvailable: false
    });
    expect(stuck.alert).toMatchObject({ level: "error", emailMode: "still_stuck" });
    expect(stuck.clear).toBeNull();
    expect(stuck.active?.level).toBe("info");

    const recovered = planVoiceReservationIncident({
      settledIds: ["v3:done"],
      unsettledIds: [],
      logs: [alertLog({ level: "error" })],
      nowMs: NOW,
      historyAvailable: false
    });
    expect(recovered.alert).toMatchObject({ level: "warn", emailMode: "recovered_warn" });
    expect(recovered.active?.level).toBe("info");
    expect(recovered.clear?.level).toBe("info");
  });

  it("reads a non-object payload as no streak", () => {
    const plan = planVoiceReservationIncident({
      settledIds: ["v3:one"],
      unsettledIds: [],
      logs: [
        alertLog({ payload: "bad" as unknown as Record<string, unknown>, id: "abc", createdAt: OPENED }),
        { event: CLEAR, createdAt: OPENED, id: 1 }
      ],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(plan.alert).toMatchObject({ level: "warn", streak: 2 });
    const missing = planVoiceReservationIncident({
      settledIds: ["v3:two"],
      unsettledIds: [],
      logs: [
        alertLog({ payload: null, createdAt: OPENED }),
        { event: CLEAR, createdAt: "2026-11-12T15:20:00.000Z", id: 3 }
      ],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(missing.alert).toMatchObject({ level: "warn", streak: 2 });
    const arrayPayload = planVoiceReservationIncident({
      settledIds: ["v3:three"],
      unsettledIds: [],
      logs: [
        alertLog({
          payload: ["nope"] as unknown as Record<string, unknown>,
          createdAt: OPENED
        }),
        { event: CLEAR, createdAt: "2026-11-12T15:30:00.000Z", id: 9 }
      ],
      nowMs: NOW,
      historyAvailable: true
    });
    expect(arrayPayload.alert).toMatchObject({ level: "warn", streak: 2 });
  });
});
