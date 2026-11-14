import {
  resolveAdminAlertConfig,
  sendAdminAlertEmail,
  type AdminAlertEnv,
  type AdminAlertFetch
} from "./admin_alert_email.ts";
import {
  nextIncidentStreak,
  severityForStreak,
  type IncidentSeverity
} from "./incident_severity.ts";

/**
 * Settlement skip for a call that never connected.
 *
 * Telnyx still sends call.hangup after a mid-ring abandon (code 90018).
 * Writing a voice_settlements row for that is wrong: inbound already
 * released the reservation, finalize used to refuse `reservation_released`,
 * and the health cron then paged a stuck settlement that could never close.
 */

export type SettlementReservation = {
  ws_connected_at?: string | null;
  answer_issued_at?: string | null;
};

function stampPresent(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim() !== "";
}

/** True when no answer was issued and no media websocket ever attached. */
export function isNeverAnsweredReservation(
  resv: SettlementReservation | null | undefined
): boolean {
  if (!resv) return false;
  return resv.ws_connected_at == null && resv.answer_issued_at == null;
}

/**
 * Answered, but the media websocket never attached.
 *
 * A bridged warm-call lead leg is this shape: voice_mark_answer_issued
 * flipped the reservation to active, and there is no Gemini stream to
 * stamp ws_connected_at or bridge_media_ended_at. Two-sided finalize waits
 * forever. One-sided finalize closes the slot.
 */
export function answeredWithoutMediaStream(
  resv: SettlementReservation | null | undefined
): boolean {
  if (!resv) return false;
  return stampPresent(resv.answer_issued_at) && !stampPresent(resv.ws_connected_at);
}

function stringIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const id of raw) {
    if (typeof id !== "string") continue;
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    ids.push(trimmed);
  }
  return ids;
}

/** Call ids the maintenance sweep reports as settled after the session was done. */
export function stuckReservationIds(summary: Record<string, unknown> | null | undefined): string[] {
  if (!summary) return [];
  return stringIds(summary.finished_reservation_ids);
}

/**
 * Call ids that matched the finished-call predicate and stayed active.
 * Finalize returned not ok, or threw, so the slot is still stuck.
 */
export function unsettledReservationIds(
  summary: Record<string, unknown> | null | undefined
): string[] {
  if (!summary) return [];
  return stringIds(summary.unsettled_reservation_ids);
}

export type VoiceEmailMode = "still_stuck" | "recovered_warn" | "recovered_error";

function reservationNoun(count: number): string {
  return count === 1 ? "reservation" : "reservations";
}

function stuckReservationAlertMessage(
  ids: readonly string[],
  mode: VoiceEmailMode,
  streak: number | null
): { subject: string; text: string } {
  const count = ids.length;
  const noun = reservationNoun(count);
  const lines = ids.map((id) => `• ${id}`);
  if (mode === "recovered_warn") {
    return {
      subject: `Warning: ${count} voice ${noun} settled after the call ended`,
      text: [
        `${count} voice ${noun} stayed active after the call ended, and the maintenance sweep settled them.`,
        "This is a warning. A third time within 24 hours is a system error.",
        "",
        ...lines
      ].join("\n")
    };
  }
  if (mode === "recovered_error") {
    const which =
      typeof streak === "number" && Number.isFinite(streak)
        ? `This is recovered stuck reservation ${streak} within 24 hours, so it is a system error.`
        : "This keeps happening within 24 hours, so it is a system error.";
    return {
      subject: `${count} voice ${noun} settled after the call ended, and this keeps happening`,
      text: [`${count} voice ${noun} were settled after the call ended.`, which, "", ...lines].join(
        "\n"
      )
    };
  }
  return {
    subject: `${count} voice ${noun} still active after the call ended`,
    text: [
      `${count} voice ${noun} stayed active after the call ended, and the maintenance sweep could not settle them.`,
      "The slot can block the next warm call until it closes.",
      "",
      ...lines
    ].join("\n")
  };
}

export type StuckReservationAlertResult = "sent" | "unconfigured" | "post_failed" | "none";

/** Page the platform admin when a reservation outlived its call. */
export async function alertStuckReservations(
  env: AdminAlertEnv,
  fetchImpl: AdminAlertFetch,
  callControlIds: readonly string[],
  mode: VoiceEmailMode = "still_stuck",
  streak: number | null = null
): Promise<StuckReservationAlertResult> {
  if (callControlIds.length === 0) return "none";
  const config = resolveAdminAlertConfig(env);
  if (!config) return "unconfigured";
  const result = await sendAdminAlertEmail(
    fetchImpl,
    config,
    stuckReservationAlertMessage(callControlIds, mode, streak)
  );
  return result === "sent" ? "sent" : "post_failed";
}

/**
 * Whether this check should write the alert (and a same-check clear).
 *
 * A still-open incident is logged only after the email is sent, or when
 * this deployment cannot send one. A failed post is not logged, so the
 * next sweep retries while the reservation is still stuck. A recovered
 * incident is logged even if the post fails: the slot is already free,
 * so the next sweep will not see those ids again.
 */
export function shouldRecordVoiceIncident(
  emailResult: StuckReservationAlertResult,
  incidentStaysOpen: boolean
): boolean {
  return !(emailResult === "post_failed" && incidentStaysOpen);
}

export type VoiceHealthLog = {
  event?: string;
  level?: string | null;
  createdAt?: string | null;
  id?: number | string | null;
  payload?: Record<string, unknown> | null;
};

export type VoiceReservationAlert = {
  level: IncidentSeverity;
  message: string;
  payload: Record<string, unknown>;
  emailMode: VoiceEmailMode;
  streak: number;
};

export type VoiceReservationPlan = {
  /** Successful settle. Info, so it stays off the System Errors card. */
  active: { level: "info"; message: string; payload: Record<string, unknown> } | null;
  alert: VoiceReservationAlert | null;
  /** Closes an open incident, or a recovered one opened in this same check. */
  clear: { level: "info"; message: string; payload: Record<string, unknown> } | null;
};

const VOICE_ALERT_EVENT = "voice_reservation_stuck_alert";
const VOICE_CLEAR_EVENT = "voice_reservation_stuck_clear";

function logTime(log: VoiceHealthLog): number | null {
  if (!log.createdAt) return null;
  const ms = Date.parse(log.createdAt);
  return Number.isFinite(ms) ? ms : null;
}

function logId(log: VoiceHealthLog): number {
  if (typeof log.id === "number" && Number.isFinite(log.id)) return log.id;
  if (typeof log.id === "string" && /^[0-9]+$/.test(log.id)) return Number(log.id);
  return 0;
}

function isNewer(candidate: VoiceHealthLog, current: VoiceHealthLog): boolean {
  const next = logTime(candidate) as number;
  const prev = logTime(current) as number;
  if (next !== prev) return next > prev;
  return logId(candidate) > logId(current);
}

function newestLog(logs: readonly VoiceHealthLog[], event: string): VoiceHealthLog | null {
  let best: VoiceHealthLog | null = null;
  for (const log of logs) {
    if (log.event !== event) continue;
    if (logTime(log) === null) continue;
    if (!best || isNewer(log, best)) best = log;
  }
  return best;
}

function payloadRecord(log: VoiceHealthLog | null): Record<string, unknown> {
  const payload = log?.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return {};
  return payload;
}

function payloadStreak(log: VoiceHealthLog | null): number | null {
  const raw = payloadRecord(log).streak;
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  return Number.isFinite(n) ? n : null;
}

function payloadOpenedAt(log: VoiceHealthLog | null): string | null {
  const raw = payloadRecord(log).opened_at;
  return typeof raw === "string" && raw ? raw : null;
}

function positiveStreak(value: number | null): number {
  return value !== null && value >= 1 ? value : 1;
}

/**
 * Alerts written by this incident protocol store streak and opened_at.
 * A pre-migration voice_reservation_stuck_alert has only call ids. It is
 * not an open incident: treating it as one would silence the next real page.
 */
function isTrackedIncident(log: VoiceHealthLog): boolean {
  return payloadOpenedAt(log) !== null || "streak" in payloadRecord(log);
}

function incidentIsOpen(alert: VoiceHealthLog | null, clear: VoiceHealthLog | null): boolean {
  if (!alert || !isTrackedIncident(alert)) return false;
  if (!clear) return true;
  return isNewer(alert, clear);
}

function activeLog(ids: readonly string[]): VoiceReservationPlan["active"] {
  if (ids.length === 0) return null;
  const noun = reservationNoun(ids.length);
  return {
    level: "info",
    message: `${ids.length} voice ${noun} settled after the call was already done`,
    payload: { call_control_ids: [...ids] }
  };
}

function clearLog(ids: readonly string[]): VoiceReservationPlan["clear"] {
  return {
    level: "info",
    message: "The voice reservation slot is free again.",
    payload: { call_control_ids: [...ids] }
  };
}

/**
 * One platform incident for reservations that outlived the call.
 *
 * Settled ids are a successful cleanup and are logged at info. If nothing
 * is still active, that cleanup is a recovered incident: warning on the
 * first and second within 24 hours, system error on the third, then closed
 * in the same check so it is not escalated later.
 *
 * Unsettled ids are still stuck. That is a system error immediately. An
 * open warning is promoted once. An open error stays quiet until a later
 * check finds nothing unsettled, or nothing at all, and writes the clear.
 * Nothing at all still closes it: the webhook or the stale-reservation
 * sweep can free the slot without this check settling it.
 *
 * When the history read failed, a still-stuck set is an error (a missed
 * page costs more than a repeat) and a recovered settle stays a warning
 * so a successful cleanup is not shown as a system error.
 */
export function planVoiceReservationIncident(args: {
  settledIds: readonly string[];
  unsettledIds: readonly string[];
  logs: readonly VoiceHealthLog[];
  nowMs: number;
  historyAvailable: boolean;
}): VoiceReservationPlan {
  const unsettled = stringIds(args.unsettledIds);
  const settled = stringIds(args.settledIds).filter((id) => !unsettled.includes(id));
  const empty: VoiceReservationPlan = { active: null, alert: null, clear: null };
  if (settled.length === 0 && unsettled.length === 0) {
    if (!args.historyAvailable) return empty;
    const priorAlert = newestLog(args.logs, VOICE_ALERT_EVENT);
    const priorClear = newestLog(args.logs, VOICE_CLEAR_EVENT);
    if (!incidentIsOpen(priorAlert, priorClear)) return empty;
    return { active: null, alert: null, clear: clearLog([]) };
  }

  const active = activeLog(settled);
  if (!args.historyAvailable) {
    if (unsettled.length > 0) {
      return {
        active,
        alert: voiceAlert({
          level: "error",
          ids: unsettled,
          streak: 1,
          openedAt: new Date(args.nowMs).toISOString(),
          recovered: false,
          escalated: false,
          emailMode: "still_stuck"
        }),
        clear: null
      };
    }
    return {
      active,
      alert: voiceAlert({
        level: "warn",
        ids: settled,
        streak: 1,
        openedAt: new Date(args.nowMs).toISOString(),
        recovered: true,
        escalated: false,
        emailMode: "recovered_warn"
      }),
      clear: clearLog(settled)
    };
  }

  const alertLog = newestLog(args.logs, VOICE_ALERT_EVENT);
  const clearLogRow = newestLog(args.logs, VOICE_CLEAR_EVENT);
  const open = incidentIsOpen(alertLog, clearLogRow);

  if (unsettled.length > 0) {
    if (open && alertLog?.level === "error") return { active, alert: null, clear: null };
    if (open && alertLog?.level === "warn") {
      const row = alertLog as VoiceHealthLog;
      const fromPayload = payloadOpenedAt(row);
      const openedAt = fromPayload ? fromPayload : String(row.createdAt);
      return {
        active,
        alert: voiceAlert({
          level: "error",
          ids: unsettled,
          streak: positiveStreak(payloadStreak(alertLog)),
          openedAt,
          recovered: false,
          escalated: true,
          emailMode: "still_stuck"
        }),
        clear: null
      };
    }
    if (open) return { active, alert: null, clear: null };
    const streak = nextIncidentStreak({
      nowMs: args.nowMs,
      previousOpenedAt: payloadOpenedAt(alertLog) ?? alertLog?.createdAt ?? null,
      previousStreak: payloadStreak(alertLog)
    });
    return {
      active,
      alert: voiceAlert({
        level: "error",
        ids: unsettled,
        streak,
        openedAt: new Date(args.nowMs).toISOString(),
        recovered: false,
        escalated: false,
        emailMode: "still_stuck"
      }),
      clear: null
    };
  }

  if (open) return { active, alert: null, clear: clearLog(settled) };

  const streak = nextIncidentStreak({
    nowMs: args.nowMs,
    previousOpenedAt: payloadOpenedAt(alertLog) ?? alertLog?.createdAt ?? null,
    previousStreak: payloadStreak(alertLog)
  });
  const level = severityForStreak(streak);
  return {
    active,
    alert: voiceAlert({
      level,
      ids: settled,
      streak,
      openedAt: new Date(args.nowMs).toISOString(),
      recovered: true,
      escalated: false,
      emailMode: level === "warn" ? "recovered_warn" : "recovered_error"
    }),
    clear: clearLog(settled)
  };
}

function voiceAlert(args: {
  level: IncidentSeverity;
  ids: readonly string[];
  streak: number;
  openedAt: string;
  recovered: boolean;
  escalated: boolean;
  emailMode: VoiceEmailMode;
}): VoiceReservationAlert {
  const count = args.ids.length;
  const noun = reservationNoun(count);
  let message: string;
  if (!args.recovered) {
    message = `Alerting: ${count} voice ${noun} stayed active after the call ended`;
  } else if (args.level === "warn") {
    message = `Warning: ${count} voice ${noun} settled after the call was already done`;
  } else {
    message = `${count} voice ${noun} settled after the call was already done. This has now happened ${args.streak} times in a row.`;
  }
  return {
    level: args.level,
    message,
    emailMode: args.emailMode,
    streak: args.streak,
    payload: {
      call_control_ids: [...args.ids],
      streak: args.streak,
      opened_at: args.openedAt,
      severity: args.level,
      recovered: args.recovered,
      ...(args.escalated ? { escalated: true } : {})
    }
  };
}
