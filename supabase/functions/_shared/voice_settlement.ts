import {
  resolveAdminAlertConfig,
  sendAdminAlertEmail,
  type AdminAlertEnv,
  type AdminAlertFetch
} from "./admin_alert_email.ts";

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

/** Call ids the maintenance sweep reports as settled after the session was done. */
export function stuckReservationIds(summary: Record<string, unknown> | null | undefined): string[] {
  if (!summary) return [];
  const raw = summary.finished_reservation_ids;
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const id of raw) {
    if (typeof id !== "string") continue;
    const trimmed = id.trim();
    if (trimmed) ids.push(trimmed);
  }
  return ids;
}

function stuckReservationAlertMessage(ids: readonly string[]): { subject: string; text: string } {
  const count = ids.length;
  const noun = count === 1 ? "reservation" : "reservations";
  return {
    subject: `${count} voice ${noun} still active after the call ended`,
    text: [
      `${count} voice ${noun} stayed active after the session was done or past the seconds that were reserved.`,
      "The maintenance sweep settled them so the next warm call is not blocked.",
      "",
      ...ids.map((id) => `• ${id}`)
    ].join("\n")
  };
}

export type StuckReservationAlertResult = "sent" | "unconfigured" | "post_failed" | "none";

/** Page the platform admin when a reservation outlived its call. */
export async function alertStuckReservations(
  env: AdminAlertEnv,
  fetchImpl: AdminAlertFetch,
  callControlIds: readonly string[]
): Promise<StuckReservationAlertResult> {
  if (callControlIds.length === 0) return "none";
  const config = resolveAdminAlertConfig(env);
  if (!config) return "unconfigured";
  const result = await sendAdminAlertEmail(
    fetchImpl,
    config,
    stuckReservationAlertMessage(callControlIds)
  );
  return result === "sent" ? "sent" : "post_failed";
}
