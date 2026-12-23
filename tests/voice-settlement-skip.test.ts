import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  alertStuckReservations,
  answeredWithoutMediaStream,
  isNeverAnsweredReservation,
  planVoiceReservationIncident,
  stuckReservationIds,
  unsettledReservationIds,
  type VoiceHealthLog
} from "../supabase/functions/_shared/voice_settlement";

const __dirname = dirname(fileURLToPath(import.meta.url));
const callEndSrc = readFileSync(
  join(__dirname, "../supabase/functions/telnyx-voice-call-end/index.ts"),
  "utf8"
);
const sweepSrc = readFileSync(
  join(__dirname, "../supabase/functions/voice-settlement-sweep/index.ts"),
  "utf8"
);

describe("isNeverAnsweredReservation", () => {
  it("is false when there is no reservation row", () => {
    expect(isNeverAnsweredReservation(null)).toBe(false);
    expect(isNeverAnsweredReservation(undefined)).toBe(false);
  });

  it("is true when neither answer nor websocket ever landed", () => {
    expect(isNeverAnsweredReservation({ ws_connected_at: null, answer_issued_at: null })).toBe(
      true
    );
    expect(isNeverAnsweredReservation({})).toBe(true);
  });

  it("is false once answer was issued, even with no websocket", () => {
    expect(
      isNeverAnsweredReservation({
        ws_connected_at: null,
        answer_issued_at: "2026-09-09T20:54:04.000Z"
      })
    ).toBe(false);
  });

  it("is false once the media websocket attached", () => {
    expect(
      isNeverAnsweredReservation({
        ws_connected_at: "2026-09-09T20:54:04.000Z",
        answer_issued_at: null
      })
    ).toBe(false);
  });
});

describe("answeredWithoutMediaStream", () => {
  it("is true only when answer was issued and the media websocket never attached", () => {
    expect(answeredWithoutMediaStream(null)).toBe(false);
    expect(answeredWithoutMediaStream(undefined)).toBe(false);
    expect(answeredWithoutMediaStream({})).toBe(false);
    expect(
      answeredWithoutMediaStream({ answer_issued_at: null, ws_connected_at: null })
    ).toBe(false);
    expect(
      answeredWithoutMediaStream({
        answer_issued_at: "2026-10-20T16:00:00.000Z",
        ws_connected_at: null
      })
    ).toBe(true);
    expect(
      answeredWithoutMediaStream({
        answer_issued_at: "2026-10-20T16:00:00.000Z",
        ws_connected_at: "   "
      })
    ).toBe(true);
    expect(
      answeredWithoutMediaStream({
        answer_issued_at: "2026-10-20T16:00:00.000Z",
        ws_connected_at: "2026-10-20T16:00:01.000Z"
      })
    ).toBe(false);
    expect(
      answeredWithoutMediaStream({
        answer_issued_at: "",
        ws_connected_at: null
      })
    ).toBe(false);
    expect(
      answeredWithoutMediaStream({
        answer_issued_at: null,
        ws_connected_at: "2026-10-20T16:00:01.000Z"
      })
    ).toBe(false);
    // Empty string is not "absent" for the never-answered guard.
    expect(
      isNeverAnsweredReservation({ answer_issued_at: "", ws_connected_at: null })
    ).toBe(false);
  });
});

describe("stuck reservation alerts", () => {
  it("reads only non-blank call ids from the sweep summary", () => {
    expect(stuckReservationIds(null)).toEqual([]);
    expect(stuckReservationIds(undefined)).toEqual([]);
    expect(stuckReservationIds({})).toEqual([]);
    expect(stuckReservationIds({ finished_reservation_ids: "v3:abc" })).toEqual([]);
    expect(
      stuckReservationIds({
        finished_reservation_ids: [" v3:one ", "", "   ", 4, null, "v3:two", "v3:one"]
      })
    ).toEqual(["v3:one", "v3:two"]);
    expect(unsettledReservationIds(null)).toEqual([]);
    expect(unsettledReservationIds(undefined)).toEqual([]);
    expect(unsettledReservationIds({})).toEqual([]);
    expect(unsettledReservationIds({ unsettled_reservation_ids: "v3:abc" })).toEqual([]);
    expect(
      unsettledReservationIds({ unsettled_reservation_ids: [" v3:stuck ", "", 2, "v3:stuck"] })
    ).toEqual(["v3:stuck"]);
  });

  const env = (name: string) =>
    ({
      RESEND_API_KEY: "re_test",
      ADMIN_EMAIL: "admin@example.com",
      MAILER_EMAIL: "alerts@example.com"
    })[name];

  it("emails one or many ids, and reports a missing mailbox or a rejected post", async () => {
    expect(await alertStuckReservations(env, async () => ({ ok: true, status: 200, text: async () => "" }), [])).toBe(
      "none"
    );
    let subject = "";
    const one = await alertStuckReservations(
      env,
      async (_url, init) => {
        subject = (JSON.parse(String(init?.body ?? "{}")) as { subject: string }).subject;
        return { ok: true, status: 200, text: async () => "" };
      },
      ["v3:one"]
    );
    expect(one).toBe("sent");
    expect(subject).toBe("1 voice reservation still active after the call ended");
    const two = await alertStuckReservations(
      env,
      async (_url, init) => {
        subject = (JSON.parse(String(init?.body ?? "{}")) as { subject: string }).subject;
        return { ok: true, status: 200, text: async () => "" };
      },
      ["v3:one", "v3:two"]
    );
    expect(two).toBe("sent");
    expect(subject).toBe("2 voice reservations still active after the call ended");
    let text = "";
    const warned = await alertStuckReservations(
      env,
      async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { subject: string; text: string };
        subject = body.subject;
        text = body.text;
        return { ok: true, status: 200, text: async () => "" };
      },
      ["v3:one"],
      "recovered_warn"
    );
    expect(warned).toBe("sent");
    expect(subject).toBe("Warning: 1 voice reservation settled after the call ended");
    expect(text).toContain("This is a warning");
    const repeated = await alertStuckReservations(
      env,
      async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { subject: string; text: string };
        subject = body.subject;
        text = body.text;
        return { ok: true, status: 200, text: async () => "" };
      },
      ["v3:one", "v3:two"],
      "recovered_error",
      3
    );
    expect(repeated).toBe("sent");
    expect(subject).toContain("keeps happening");
    expect(text).toContain("recovered stuck reservation 3");
    const uncounted = await alertStuckReservations(
      env,
      async (_url, init) => {
        text = (JSON.parse(String(init?.body ?? "{}")) as { text: string }).text;
        return { ok: true, status: 200, text: async () => "" };
      },
      ["v3:one"],
      "recovered_error",
      Number.NaN
    );
    expect(uncounted).toBe("sent");
    expect(text).toContain("keeps happening within 24 hours");
    expect(
      await alertStuckReservations(
        () => undefined,
        async () => ({ ok: true, status: 200, text: async () => "" }),
        ["v3:one"]
      )
    ).toBe("unconfigured");
    expect(
      await alertStuckReservations(
        env,
        async () => ({ ok: false, status: 500, text: async () => "no" }),
        ["v3:one"]
      )
    ).toBe("post_failed");
  });
});

describe("telnyx-voice-call-end skips settlement on never-answered hangup", () => {
  it("selects the connect timestamps and returns skip never_answered", () => {
    expect(callEndSrc).toContain('select("business_id, id, ws_connected_at, answer_issued_at")');
    expect(callEndSrc).toContain("isNeverAnsweredReservation");
    expect(callEndSrc).toContain('skip: "never_answered"');
    expect(callEndSrc).toContain("voice_settlement_skipped_never_answered");
  });

  it("one-side finalizes an answered leg that never opened a media stream", () => {
    expect(callEndSrc).toContain("answeredWithoutMediaStream");
    expect(callEndSrc).toContain("p_allow_one_sided: noMedia");
    expect(callEndSrc).toContain("notifyWarmCallUnplaced");
  });
});

describe("voice-settlement-sweep pages when it closes a stuck reservation", () => {
  it("reads incident history before it writes, and logs a settle at info", () => {
    const lookup = sweepSrc.indexOf(
      'in("event", ["voice_reservation_stuck_alert", "voice_reservation_stuck_clear"])'
    );
    const email = sweepSrc.indexOf("await alertStuckReservations");
    const write = sweepSrc.indexOf('event: "voice_reservation_stuck_alert"');
    expect(lookup).toBeGreaterThan(-1);
    expect(email).toBeGreaterThan(lookup);
    expect(write).toBeGreaterThan(email);
    expect(sweepSrc).toContain("shouldRecordVoiceIncident");
    expect(sweepSrc).toContain("stuckReservationIds");
    expect(sweepSrc).toContain("unsettledReservationIds");
    expect(sweepSrc).toContain("planVoiceReservationIncident");
    expect(sweepSrc).toContain("alertStuckReservations");
    expect(sweepSrc).toContain("voice_reservation_stuck_active");
    expect(sweepSrc).toContain("voice_reservation_stuck_clear");
    expect(sweepSrc).toContain("level: plan.active.level");
    expect(sweepSrc).not.toContain("shouldSendAdminAlert");
  });
});

describe("telnyx-voice-call-end resumes wait_for_call on inbound AI hangup", () => {
  it("selects the session context and resumes when flow_run is present", () => {
    expect(callEndSrc).toContain(
      'select("call_control_id, status, business_id, from_e164, context, current_step")'
    );
    expect(callEndSrc).toContain("priorStatus === \"ai_intake\" && sessEnd.context?.flow_run");
    expect(callEndSrc).toContain(
      'resumeFlowRunWithCallOutcome(supabase, sessEnd.context.flow_run, "answered")'
    );
    expect(callEndSrc).not.toContain("deliberately NOT resumed");
  });
});

describe("single-leg transfer hangup settles the A leg (call-end source pin)", () => {
  it("ends the marker and settles like a normal hangup, guards kept", () => {
    const start = callEndSrc.indexOf("async function settleSingleLegTransferALeg");
    expect(start).toBeGreaterThan(-1);
    const blk = callEndSrc.slice(start, start + 6000);
    // Only a bridge leg carrying the A-leg id can settle; the marker RPC
    // returns true only for the first terminal event on a live marker.
    expect(blk).toContain('wt.kind !== "bridge" || !wt.aLegCallControlId');
    expect(blk).toContain('"voice_end_single_leg_transfer"');
    // A failed B leg holds the marker, never clears it: the AI
    // already detached and the A leg is still live.
    expect(blk).toContain('action === "hold"');
    expect(blk).not.toContain('"voice_clear_single_leg_transfer"');
    expect(blk).toContain("p_attempt_id: wt.transferAttemptId ?? null");
    expect(blk).toContain("if (ended !== true) return;");
    // Normal-hangup settlement write plus finalize, with the
    // never-answered skip and the no-media one-sided finalize.
    expect(blk).toContain("telnyx_ended_at: nowIso");
    expect(blk).toContain('"voice_try_finalize_settlement"');
    expect(blk).toContain("isNeverAnsweredReservation(");
    expect(blk).toContain("answeredWithoutMediaStream(");
    // The B-leg payload duration is not written onto the A-leg
    // settlement, so billing stays at AI media end.
    expect(blk).not.toContain("telnyx_reported_duration_seconds");
  });

  it("runs after the wt notifications, log, metering, and cue handling", () => {
    const handler = callEndSrc.indexOf("async function handleWarmTransferLifecycle");
    expect(handler).toBeGreaterThan(-1);
    const blk = callEndSrc.slice(handler, handler + 9000);
    const settle = blk.indexOf("await settleSingleLegTransferALeg(");
    expect(blk).toContain("singleLegTransferHangupAction({");
    expect(settle).toBeGreaterThan(blk.indexOf("sendWarmTransferNotifications"));
    expect(settle).toBeGreaterThan(blk.indexOf("logForwardedCallOutcome"));
    expect(settle).toBeGreaterThan(blk.indexOf("meterForwardedCallSeconds"));
    expect(settle).toBeGreaterThan(blk.indexOf("cueALegHangupTarget"));
    // Still handled here: the wt response shape is unchanged.
    expect(blk).toContain('"wt_answered_hangup"');
    expect(blk).toContain("handled: true");
  });
});
