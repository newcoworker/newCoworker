import { shouldSendAdminAlert } from "./admin_alert_email.ts";
import { likelyOutageCause, type BoxEvidence } from "./box_outage_cause.ts";
import { staleBridgeConditionPhrase, type VmPower } from "./hostinger_vm_state.ts";
import {
  edgeReadMovedRowsOrNull,
  type EdgeDataApiFilter,
  type EdgeReadDeps,
  type EdgeResidencyMovedTable
} from "./residency.ts";

/**
 * Stamp one likely-cause line onto each row. The same business is read once.
 * An empty evidence list still produces a line, so the mail says we looked.
 */
export async function attachLikelyCauses<T extends { business_id: string }>(
  rows: readonly T[],
  readEvidence: (businessId: string) => Promise<readonly BoxEvidence[]>
): Promise<Array<T & { likely_cause: string }>> {
  const cache = new Map<string, string>();
  const out: Array<T & { likely_cause: string }> = [];
  for (const row of rows) {
    let cause = cache.get(row.business_id);
    if (cause === undefined) {
      cause = likelyOutageCause(await readEvidence(row.business_id));
      cache.set(row.business_id, cause);
    }
    out.push({ ...row, likely_cause: cause });
  }
  return out;
}

/**
 * Pure helpers for the `voice-bridge-health-alerts` Edge cron.
 *
 * The Edge entrypoint (`../voice-bridge-health-alerts/index.ts`) is kept
 * deliberately thin: environment read, Supabase client construction, call
 * `findStaleBridges` + `findStuckSettlements`, dispatch alerts. All of the
 * business logic lives here so it can be unit-tested against a mocked
 * Supabase client without spinning up the Deno runtime.
 *
 * What we alert on:
 *   1. Stale bridge heartbeats, any tenant with voice routing enabled whose
 *      `business_telnyx_settings.bridge_last_heartbeat_at` is older than the
 *      threshold (default 5 min, matching the 30s heartbeat cadence × 10).
 *      A stale heartbeat means the voice-bridge container is down or wedged
 *      or not reporting. Inbound calls are forwarded or sent to voicemail
 *      until the heartbeat returns. A stopped Hostinger VM is named
 *      separately from a bridge that simply stopped reporting.
 *      A null heartbeat is not an outage while that tenant's
 *      provisioning_jobs row is still queued or running
 *      (dropNeverHeartbeatWhileProvisioning). After the job leaves that
 *      state, a null heartbeat is still an outage.
 *   2. Stuck voice_settlements, rows whose `first_signal_at` landed earlier
 *      than the grace window (default 30 min) AND `finalized_at IS NULL`.
 *      This is a liveness check on the settlement sweep itself; it should
 *      never find anything if `edge-voice-settlement-sweep` is firing.
 *
 * Alerts are emitted as telemetry_events (always) and optionally POSTed to a
 * Slack-compatible webhook (`ALERT_WEBHOOK_URL`). The webhook posts once per
 * run. The email does not: one mail per outage, a reminder after
 * VOICE_HEALTH_ALERT_THROTTLE_MINUTES, and one recovered mail when the
 * heartbeat returns.
 */

/** Calls, reservations, and missed-call texts since the last heartbeat. */
type BridgeActivityCounts = {
  calls: number | null;
  reservations: number | null;
  missed_call_texts: number | null;
  /** Box reads stop at ACTIVITY_ROW_CAP, so a full page is a floor, not a total. */
  calls_capped?: boolean;
  missed_call_texts_capped?: boolean;
};

/** A bridge whose last heartbeat is older than `stalenessMs`. */
export type StaleBridge = {
  business_id: string;
  bridge_last_heartbeat_at: string | null;
  age_seconds: number;
  /**
   * Hostinger VM power, filled in by the health cron when it can read it.
   * Absent or unknown means we say "bridge stale" rather than guess that
   * the server is off.
   */
  vm_power?: "running" | "stopped" | "unknown";
  /** Raw Hostinger state when the health cron read one. Suspended stays visible. */
  vm_state?: string | null;
  business_name?: string | null;
  /** businesses.tier. The email spells Starter, Standard, and Enterprise. */
  plan?: string | null;
  /**
   * Inbound route while the bridge is down. Undefined: the forward number
   * was not loaded. Null or blank: carrier voicemail (USER_BUSY).
   */
  forward_to_e164?: string | null;
  /** Null when there is no heartbeat to measure from, or the counts were not loaded. */
  activity?: BridgeActivityCounts | null;
  /** One line from shipped box evidence. Absent when the cron did not load it. */
  likely_cause?: string | null;
};

/** A voice_settlements row that never got finalized. */
export type StuckSettlement = {
  call_control_id: string;
  business_id: string;
  first_signal_at: string;
  age_seconds: number;
  business_name?: string | null;
  plan?: string | null;
};

/**
 * Defaults chosen to minimize false-positives while still catching real
 * outages inside 5–10 minutes. Overridable via the `VOICE_HEALTH_*` Edge env.
 */
export const DEFAULT_BRIDGE_STALE_SECONDS = 300; // 5 min, 10 × heartbeat interval
export const DEFAULT_SETTLEMENT_STUCK_SECONDS = 1800; // 30 min, 6 × sweep cadence

export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

/** Return the subset of `rows` whose last heartbeat is older than `stalenessSeconds`. */
export function computeStaleBridges(
  rows: Array<{
    business_id: string;
    bridge_last_heartbeat_at: string | null;
    telnyx_connection_id: string | null;
    bridge_stale_alert_muted?: boolean | null;
  }>,
  nowMs: number,
  stalenessSeconds: number
): StaleBridge[] {
  const cutoffMs = nowMs - stalenessSeconds * 1000;
  const out: StaleBridge[] = [];
  for (const r of rows) {
    // Only page tenants that have actually wired Telnyx up, rows with no
    // `telnyx_connection_id` are shell rows created by onboarding and have
    // never been expected to heartbeat.
    if (!r.telnyx_connection_id) continue;

    // Per-tenant opt-out: internal tenants (e.g. NCW Flow Test) hold a DID
    // for SMS testing but intentionally run no voice bridge.
    if (r.bridge_stale_alert_muted) continue;

    if (r.bridge_last_heartbeat_at == null) {
      // A tenant with voice connected but NO heartbeat ever = bridge never
      // came up. Surface with sentinel age so alert payloads stay readable.
      // The health cron drops this row while provisioning_jobs is still
      // queued or running. See dropNeverHeartbeatWhileProvisioning.
      out.push({
        business_id: r.business_id,
        bridge_last_heartbeat_at: null,
        age_seconds: -1
      });
      continue;
    }

    const hbMs = Date.parse(r.bridge_last_heartbeat_at);
    if (!Number.isFinite(hbMs)) continue;
    if (hbMs < cutoffMs) {
      out.push({
        business_id: r.business_id,
        bridge_last_heartbeat_at: r.bridge_last_heartbeat_at,
        age_seconds: Math.floor((nowMs - hbMs) / 1000)
      });
    }
  }
  return out;
}

/**
 * provisioning_jobs statuses that mean orchestrateProvisioning has not
 * returned. `queued` counts: a failed markRunning write leaves the row
 * queued while the orchestrator is alive and heartbeating it.
 */
function provisioningJobStillOpen(status: string | null | undefined): boolean {
  return status === "queued" || status === "running";
}

/**
 * Drop never-heartbeated bridges whose provisioning job is still open.
 *
 * A signup can have a Telnyx connection and a running VM before the voice
 * bridge process has sent its first heartbeat. That window is the
 * provisioning_jobs row, which stays queued or running until
 * orchestrateProvisioning returns (after remote deploy). A null heartbeat
 * in that window is not an outage: the caller must not log
 * voice_bridge_stale and must not email. Because no outage row is written,
 * the first real heartbeat does not send a recovery mail.
 *
 * A heartbeat that exists and is already stale stays in the list, even
 * while the job is open. Once the job is succeeded, failed, or missing, a
 * bridge that has never heartbeated is a real failure and stays in the
 * list. `loadStatuses` returning null means the ledger could not be read.
 * Keep every bridge and page: hiding an outage on a failed read is worse
 * than one false alarm.
 */
export async function dropNeverHeartbeatWhileProvisioning(
  bridges: readonly StaleBridge[],
  loadStatuses: (businessIds: string[]) => Promise<ReadonlyMap<string, string | null> | null>
): Promise<StaleBridge[]> {
  const neverIds = bridges
    .filter((bridge) => bridge.bridge_last_heartbeat_at == null)
    .map((bridge) => bridge.business_id);
  if (neverIds.length === 0) return [...bridges];
  const statuses = await loadStatuses(neverIds);
  if (statuses === null) return [...bridges];
  return bridges.filter(
    (bridge) =>
      bridge.bridge_last_heartbeat_at != null ||
      !provisioningJobStillOpen(statuses.get(bridge.business_id))
  );
}

/**
 * Return the subset of `rows` that count as "stuck": first signal arrived
 * more than `stuckSeconds` ago and `finalized_at` is still null.
 */
export function computeStuckSettlements(
  rows: Array<{
    call_control_id: string;
    business_id: string;
    first_signal_at: string | null;
    finalized_at: string | null;
  }>,
  nowMs: number,
  stuckSeconds: number
): StuckSettlement[] {
  const cutoffMs = nowMs - stuckSeconds * 1000;
  const out: StuckSettlement[] = [];
  for (const r of rows) {
    if (r.finalized_at != null) continue;
    if (!r.first_signal_at) continue;
    const sigMs = Date.parse(r.first_signal_at);
    if (!Number.isFinite(sigMs)) continue;
    if (sigMs < cutoffMs) {
      out.push({
        call_control_id: r.call_control_id,
        business_id: r.business_id,
        first_signal_at: r.first_signal_at,
        age_seconds: Math.floor((nowMs - sigMs) / 1000)
      });
    }
  }
  return out;
}

/**
 * How long a live transferred call may keep its settlement unfinalized
 * before the maintenance sweeps settle it anyway (the abandoned-transfer
 * backstop in the voice sweep migration). Inside this window an
 * unfinalized settlement with a live handoff session is a call still in
 * progress, not a stuck row.
 */
export const LIVE_TRANSFER_BACKSTOP_SECONDS = 4 * 60 * 60;

/**
 * Transfer state for one call, as read by the health cron: the handoff
 * session statuses (empty when the call has no handoff row) and the
 * single-leg transfer marker from the reservation (nulls when the call
 * never single-leg transferred).
 */
export type LiveTransferState = {
  handoffStatuses: readonly string[];
  singleLegTransferAt: string | null;
  singleLegTransferEndedAt: string | null;
};

/**
 * Drop stuck settlements that belong to a live transferred call.
 *
 * After an AI-to-human transfer the bridge stamps `first_signal_at` when
 * the AI media ends, and the sweep guard deliberately keeps the settlement
 * unfinalized until hangup (or the 4-hour backstop) while the caller and
 * teammate keep talking. Without this filter every post-transfer
 * conversation longer than the stuck threshold pages admins with a false
 * `voice_settlement_stuck` alert. The exclusion mirrors the sweep guard:
 * a handoff session with status other than 'done' and no 'done' handoff
 * row, or a live single-leg transfer marker (recorded, not ended), with
 * the transfer inside the backstop window. The marker window is measured
 * from the later of the marker and `first_signal_at`, matching the
 * sweeps. Past the backstop, once the handoff is done, or once the
 * marker has ended, the row alerts as before. `loadStates` returning
 * null means the transfer ledger could not be read. Keep every row and
 * page: hiding an outage on a failed read is worse than one false alarm.
 */
export async function dropLiveTransferredSettlements(
  stuck: readonly StuckSettlement[],
  nowMs: number,
  loadStates: (
    callControlIds: string[]
  ) => Promise<ReadonlyMap<string, LiveTransferState> | null>
): Promise<StuckSettlement[]> {
  if (stuck.length === 0) return [...stuck];
  const states = await loadStates(stuck.map((settlement) => settlement.call_control_id));
  if (states === null) return [...stuck];
  const backstopMs = nowMs - LIVE_TRANSFER_BACKSTOP_SECONDS * 1000;
  return stuck.filter((settlement) => {
    const state = states.get(settlement.call_control_id);
    if (!state) return true;
    const firstSignalMs = Date.parse(settlement.first_signal_at);
    const liveHandoff =
      state.handoffStatuses.some((status) => status !== "done") &&
      !state.handoffStatuses.some((status) => status === "done");
    if (liveHandoff && !(firstSignalMs < backstopMs)) return false;
    if (state.singleLegTransferAt !== null && state.singleLegTransferEndedAt === null) {
      const markerMs = Date.parse(state.singleLegTransferAt);
      if (Number.isFinite(markerMs)) {
        const anchorMs = Number.isFinite(firstSignalMs)
          ? Math.max(markerMs, firstSignalMs)
          : markerMs;
        if (anchorMs >= backstopMs) return false;
      }
    }
    return true;
  });
}

export type AlertPayload = {
  generated_at: string;
  stale_bridges: StaleBridge[];
  stuck_settlements: StuckSettlement[];
  thresholds: {
    bridge_stale_seconds: number;
    settlement_stuck_seconds: number;
  };
  /** True when every item in this mail is a repeat of an outage already sent. */
  reminder?: boolean;
};

/**
 * system_logs message for one stale bridge. Names "server powered off" when
 * Hostinger says the VM is stopped, and "bridge stale" otherwise.
 */
export function formatStaleBridgeLogMessage(bridge: StaleBridge): string {
  const last = bridge.bridge_last_heartbeat_at ?? "never";
  const phrase = staleBridgeConditionPhrase(bridge.vm_power);
  return (
    `Voice bridge heartbeat stale: ${phrase} (last: ${last}). ` +
    "Inbound calls are being forwarded or sent to voicemail."
  );
}

/**
 * Attach a VM power reading to each stale bridge. One lookup per distinct
 * VM id. A missing id, or a lookup that throws, stays "unknown" so the
 * alert says "bridge stale" instead of inventing a powered-off server.
 * Does not start the VM.
 */
export async function attachVmPowerToStaleBridges(args: {
  bridges: StaleBridge[];
  hostingerVmIdByBusiness: ReadonlyMap<string, string | null>;
  lookup: (vmId: string) => Promise<VmPower>;
}): Promise<StaleBridge[]> {
  const cache = new Map<string, VmPower>();
  const out: StaleBridge[] = [];
  for (const bridge of args.bridges) {
    const vmId = (args.hostingerVmIdByBusiness.get(bridge.business_id) ?? "").trim();
    let vmPower: VmPower = "unknown";
    if (vmId) {
      const cached = cache.get(vmId);
      if (cached) {
        vmPower = cached;
      } else {
        try {
          vmPower = await args.lookup(vmId);
        } catch {
          vmPower = "unknown";
        }
        cache.set(vmId, vmPower);
      }
    }
    out.push({ ...bridge, vm_power: vmPower });
  }
  return out;
}

/** Rows named per section before the body starts counting instead. */
const EMAIL_MAX_ROWS = 10;

/**
 * Box read budget for the counts in the mail. The residency default is 10s,
 * and a stale bridge is often a box that will not answer. The mail already
 * says the count is unknown when the read fails, so a short abort keeps the
 * page from waiting out a dead tunnel.
 */
export const ACTIVITY_BOX_TIMEOUT_MS = 2_000;

/** Production admin page. The apex 308s to www, so the mail uses www. */
const ADMIN_BUSINESS_URL_PREFIX = "https://www.newcoworker.com/admin/"; // pragma: allowlist secret

/**
 * Arizona does not observe daylight saving, so America/Phoenix is MST all
 * year. The label is written out rather than taken from Intl, which on some
 * runtimes prints GMT-7.
 */
const VOICE_ALERT_TIME_ZONE = "America/Phoenix";

/** Missed-call texts the health mail counts. Other SMS sources are not calls. */
const MISSED_CALL_TEXT_SOURCES = ["missed_call_autotext", "voice_missed_live"] as const;

/** Box reads page ids. A full page is reported as "N or more", not as N. */
const ACTIVITY_ROW_CAP = 1000;

const OUTAGE_ALERT_EVENT = "voice_bridge_health_outage_alert";
const OUTAGE_RECOVERED_EVENT = "voice_bridge_health_recovered";
const OUTAGE_HISTORY_LIMIT = 1000;
const OUTAGE_HISTORY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function adminBusinessUrl(businessId: string): string {
  return `${ADMIN_BUSINESS_URL_PREFIX}${businessId}`;
}

function shortBusinessId(businessId: string): string {
  const trimmed = businessId.trim();
  return trimmed.length <= 8 ? trimmed : trimmed.slice(0, 8);
}

/** Starter / Standard / Enterprise. Anything else is shown as stored, or "plan unknown". */
function formatPlanLabel(plan: string | null | undefined): string {
  const raw = (plan ?? "").trim();
  const tier = raw.toLowerCase();
  if (tier === "starter") return "Starter";
  if (tier === "standard") return "Standard";
  if (tier === "enterprise") return "Enterprise";
  if (!raw) return "plan unknown";
  return raw;
}

function cleanDisplayName(name: string | null | undefined, businessId: string): string {
  const cleaned = (name ?? "").replace(/[\r\n]+/g, " ").trim();
  return cleaned || shortBusinessId(businessId);
}

/** Compact duration for subjects. Negative age is a bridge that never reported. */
function formatSilentDuration(ageSeconds: number): string {
  if (ageSeconds < 0) return "never reported";
  const totalMin = Math.max(1, Math.round(ageSeconds / 60));
  if (totalMin < 60) return `${totalMin} min`;
  const hours = Math.floor(totalMin / 60);
  const minutes = totalMin % 60;
  if (minutes === 0) return `${hours} hr`;
  return `${hours} hr ${minutes} min`;
}

/**
 * Mask a forward number down to the last four digits. NANP numbers keep the
 * ***-***-1234 shape. Anything shorter than four digits is not shown at all.
 */
function maskForwardNumber(e164: string): string | null {
  const digits = e164.replace(/\D/g, "");
  if (digits.length < 4) return null;
  const last4 = digits.slice(-4);
  if ((digits.length === 11 && digits.startsWith("1")) || digits.length === 10) {
    return `***-***-${last4}`;
  }
  return `***${last4}`;
}

function formatAlertInstant(iso: string): string | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const local = new Intl.DateTimeFormat("en-US", {
    timeZone: VOICE_ALERT_TIME_ZONE,
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true
  }).format(new Date(ms));
  const utc = new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  return `${local} MST (${utc} UTC)`;
}

function businessLabel(
  name: string | null | undefined,
  businessId: string,
  plan: string | null | undefined
): string {
  return `${cleanDisplayName(name, businessId)} (${shortBusinessId(businessId)}, ${formatPlanLabel(plan)})`;
}

function formatCountPhrase(
  count: number | null,
  capped: boolean | undefined,
  one: string,
  many: string
): string {
  if (count === null) return `${many} unknown`;
  if (capped) return `${count} or more ${many}`;
  if (count === 1) return `1 ${one}`;
  return `${count} ${many}`;
}

function vmPowerLine(bridge: StaleBridge): string {
  const phrase = staleBridgeConditionPhrase(bridge.vm_power);
  const raw = (bridge.vm_state ?? "").trim();
  const power = raw || bridge.vm_power || "unknown";
  return `VM power: ${power}. Condition: ${phrase}.`;
}

function inboundRouteLine(bridge: StaleBridge): string {
  if (bridge.forward_to_e164 == null) {
    return bridge.forward_to_e164 === undefined
      ? "Inbound calls right now: unknown."
      : "Inbound calls right now: voicemail.";
  }
  const raw = bridge.forward_to_e164.trim();
  if (!raw) return "Inbound calls right now: voicemail.";
  const masked = maskForwardNumber(raw);
  if (!masked) return "Inbound calls right now: forwarded to a configured number.";
  return `Inbound calls right now: forwarded to ${masked}.`;
}

function activityLine(bridge: StaleBridge): string {
  if (bridge.bridge_last_heartbeat_at == null) {
    return "Since last heartbeat: not counted (no heartbeat to measure from).";
  }
  const activity = bridge.activity;
  if (!activity) return "Since that heartbeat: not loaded.";
  const calls = formatCountPhrase(activity.calls, activity.calls_capped, "call", "calls");
  const reservations = formatCountPhrase(activity.reservations, false, "voice reservation", "voice reservations");
  const texts = formatCountPhrase(
    activity.missed_call_texts,
    activity.missed_call_texts_capped,
    "missed-call text",
    "missed-call texts"
  );
  return `Since that heartbeat: ${calls}, ${reservations}, ${texts}.`;
}

function formatStaleBlock(bridge: StaleBridge): string {
  const silent =
    bridge.age_seconds < 0 ? "never reported" : formatSilentDuration(bridge.age_seconds);
  const last = bridge.bridge_last_heartbeat_at
    ? (formatAlertInstant(bridge.bridge_last_heartbeat_at) ?? bridge.bridge_last_heartbeat_at)
    : "never";
  return [
    `${businessLabel(bridge.business_name, bridge.business_id, bridge.plan)} has been silent for ${silent}.`,
    `Last heartbeat: ${last}.`,
    vmPowerLine(bridge),
    inboundRouteLine(bridge),
    activityLine(bridge),
    ...(bridge.likely_cause?.trim() ? [`Likely cause: ${bridge.likely_cause.trim()}`] : []),
    `Admin: ${adminBusinessUrl(bridge.business_id)}`,
    "Next step: Verify box, then Redeploy voice bridge."
  ].join("\n");
}

function formatStuckBlock(settlement: StuckSettlement): string {
  const who = businessLabel(settlement.business_name, settlement.business_id, settlement.plan);
  const first = formatAlertInstant(settlement.first_signal_at) ?? settlement.first_signal_at;
  return [
    `${settlement.call_control_id} for ${who}.`,
    `Unfinalized for ${formatSilentDuration(settlement.age_seconds)}. First signal: ${first}.`,
    `Admin: ${adminBusinessUrl(settlement.business_id)}`
  ].join("\n");
}

/**
 * Subject for one outage mail.
 *
 * One silent bridge names the business and how long it has been quiet.
 * Several bridges share one subject so a fleet outage is one thread.
 */
export function formatHealthAlertSubject(args: {
  stale: StaleBridge[];
  stuck: StuckSettlement[];
  reminder: boolean;
}): string {
  const staleCount = args.stale.length;
  const stuckCount = args.stuck.length;
  let core = "Voice bridge health";
  if (staleCount === 1) {
    const bridge = args.stale[0];
    const name = cleanDisplayName(bridge.business_name, bridge.business_id);
    core =
      bridge.age_seconds < 0
        ? `${name} voice bridge silent, never reported`
        : `${name} voice bridge silent ${formatSilentDuration(bridge.age_seconds)}`;
  } else if (staleCount > 1) {
    core = `${staleCount} voice bridges silent`;
  } else if (stuckCount === 1) {
    const settlement = args.stuck[0];
    const name = cleanDisplayName(settlement.business_name, settlement.business_id);
    core = `${name} voice settlement stuck ${formatSilentDuration(settlement.age_seconds)}`;
  } else if (stuckCount > 1) {
    core = `${stuckCount} voice settlements stuck`;
  }
  if (staleCount > 0 && stuckCount > 0) {
    const stuckBit = stuckCount === 1 ? "1 settlement stuck" : `${stuckCount} settlements stuck`;
    core = `${core}, ${stuckBit}`;
  }
  return args.reminder ? `Reminder: ${core}` : core;
}

/**
 * The body of the paging EMAIL, as opposed to the chat blurb above.
 *
 * `formatAlertSummary` is counts and thresholds, which is right for a Slack
 * `text` field sitting beside attachments that carry the identities. Email
 * has no attachments, and since ALERT_WEBHOOK_URL has never been set in this
 * project, email is the only path that reaches a person at all. A stale
 * bridge means one specific tenant's inbound calls are forwarded or sent to
 * voicemail, so the tenant, the clock in MST, and the current route have to
 * be in the message.
 *
 * Capped per section, because a fleet-wide outage would otherwise produce a
 * mail too long to read, and the count in the summary line already carries
 * the magnitude.
 */
export function formatAlertEmailBody(p: AlertPayload): string {
  const lines: string[] = [formatAlertSummary(p), ""];
  if (p.reminder) {
    lines.push("Reminder: this outage is still open.", "");
  }

  if (p.stale_bridges.length > 0) {
    lines.push(
      `Stale bridges (no heartbeat for over ${p.thresholds.bridge_stale_seconds}s).`,
      "Inbound calls are forwarded, or sent to voicemail when no forward number is set.",
      ""
    );
    for (const bridge of p.stale_bridges.slice(0, EMAIL_MAX_ROWS)) {
      lines.push(formatStaleBlock(bridge), "");
    }
    const rest = p.stale_bridges.length - EMAIL_MAX_ROWS;
    if (rest > 0) lines.push(`and ${rest} more`, "");
  }

  if (p.stuck_settlements.length > 0) {
    lines.push(
      `Stuck settlements (unfinalized for over ${p.thresholds.settlement_stuck_seconds}s):`,
      ""
    );
    for (const settlement of p.stuck_settlements.slice(0, EMAIL_MAX_ROWS)) {
      lines.push(formatStuckBlock(settlement), "");
    }
    const rest = p.stuck_settlements.length - EMAIL_MAX_ROWS;
    if (rest > 0) lines.push(`and ${rest} more`, "");
  }

  lines.push(`Generated ${p.generated_at}.`);
  return lines.join("\n");
}

/** Short, chat-friendly summary suitable as a Slack/Discord `text` field. */
export function formatAlertSummary(p: AlertPayload): string {
  const bridgeCount = p.stale_bridges.length;
  const settleCount = p.stuck_settlements.length;
  const parts: string[] = [];
  if (bridgeCount > 0) {
    parts.push(
      `${bridgeCount} stale bridge${bridgeCount === 1 ? "" : "s"} (> ${p.thresholds.bridge_stale_seconds}s)`
    );
  }
  if (settleCount > 0) {
    parts.push(
      `${settleCount} stuck settlement${settleCount === 1 ? "" : "s"} (> ${p.thresholds.settlement_stuck_seconds}s)`
    );
  }
  if (parts.length === 0) return "voice health OK";
  return `voice health issue: ${parts.join(", ")}`;
}

export type WebhookFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string }
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

/**
 * Fire a single webhook POST with a Slack-compatible JSON body. Errors are
 * caught and returned (never thrown) so the caller can record them without
 * failing the whole cron run.
 */
export async function postWebhook(
  fetchImpl: WebhookFetch,
  url: string,
  payload: AlertPayload
): Promise<{ ok: boolean; status: number; error?: string }> {
  try {
    const body = JSON.stringify({
      text: formatAlertSummary(payload),
      attachments: [
        {
          color: "#cc0000",
          fields: [
            {
              title: "Stale bridges",
              value: payload.stale_bridges
                .slice(0, 10)
                .map(
                  (b) =>
                    `• ${b.business_id}, ${b.age_seconds < 0 ? "never" : `${b.age_seconds}s`}, ${staleBridgeConditionPhrase(b.vm_power)}`
                )
                .join("\n") || "none",
              short: false
            },
            {
              title: "Stuck settlements",
              value: payload.stuck_settlements
                .slice(0, 10)
                .map((s) => `• ${s.call_control_id} (biz=${s.business_id}, ${s.age_seconds}s)`)
                .join("\n") || "none",
              short: false
            }
          ]
        }
      ]
    });
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body
    });
    if (!res.ok) {
      const text = await res.text();
      return { ok: false, status: res.status, error: text.slice(0, 500) };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

export type BusinessAlertLabel = {
  name: string | null;
  plan: string | null;
  residency_mode: string | null;
};

/** Stamp name, plan, forward number, and raw VM state onto the stale list. */
export function withStaleAlertContext(
  bridges: StaleBridge[],
  ctx: {
    forwardByBusiness: ReadonlyMap<string, string | null>;
    labelByBusiness: ReadonlyMap<string, BusinessAlertLabel>;
    vmStateByBusiness: ReadonlyMap<string, string | null>;
  }
): StaleBridge[] {
  return bridges.map((bridge) => {
    const label = ctx.labelByBusiness.get(bridge.business_id);
    const hasForward = ctx.forwardByBusiness.has(bridge.business_id);
    return {
      ...bridge,
      business_name: label?.name ?? bridge.business_name ?? null,
      plan: label?.plan ?? bridge.plan ?? null,
      forward_to_e164: hasForward
        ? (ctx.forwardByBusiness.get(bridge.business_id) ?? null)
        : bridge.forward_to_e164,
      vm_state: ctx.vmStateByBusiness.has(bridge.business_id)
        ? (ctx.vmStateByBusiness.get(bridge.business_id) ?? null)
        : (bridge.vm_state ?? null)
    };
  });
}

export function withStuckAlertContext(
  rows: StuckSettlement[],
  labelByBusiness: ReadonlyMap<string, BusinessAlertLabel>
): StuckSettlement[] {
  return rows.map((row) => {
    const label = labelByBusiness.get(row.business_id);
    return {
      ...row,
      business_name: label?.name ?? row.business_name ?? null,
      plan: label?.plan ?? row.plan ?? null
    };
  });
}

/**
 * Raw Hostinger state, keyed by business. A missing VM id stays null so the
 * mail says unknown instead of borrowing another tenant's VM.
 */
export function applyVmState(
  bridges: StaleBridge[],
  vmIdByBusiness: ReadonlyMap<string, string | null>,
  stateByVmId: ReadonlyMap<string, string | null>
): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const bridge of bridges) {
    const vmId = (vmIdByBusiness.get(bridge.business_id) ?? "").trim();
    if (!vmId) {
      out.set(bridge.business_id, null);
      continue;
    }
    out.set(bridge.business_id, stateByVmId.get(vmId) ?? null);
  }
  return out;
}

function staleOutageKey(businessId: string, heartbeatAt: string | null): string {
  return `stale:${businessId}:${heartbeatAt ?? "never"}`;
}

function stuckOutageKey(callControlId: string): string {
  return `stuck:${callControlId}`;
}

type OutageHistoryRow = {
  event_type: string;
  created_at: string;
  payload?: {
    outage_key?: unknown;
    business_id?: unknown;
    kind?: unknown;
    heartbeat_at?: unknown;
    call_control_id?: unknown;
    opened_at?: unknown;
    business_name?: unknown;
    plan?: unknown;
  } | null;
};

export type FreshBridgeRow = {
  business_id: string;
  bridge_last_heartbeat_at: string | null;
  bridge_stale_alert_muted?: boolean | null;
  business_name?: string | null;
  plan?: string | null;
};

type OutageAlertRecord = {
  outage_key: string;
  business_id: string;
  kind: "stale" | "stuck";
  heartbeat_at: string | null;
  call_control_id: string | null;
  opened_at: string;
  business_name: string | null;
  plan: string | null;
};

type PlannedRecovery = {
  outage_key: string;
  business_id: string;
  business_name: string | null;
  plan: string | null;
  silent_heartbeat_at: string | null;
  recovered_heartbeat_at: string;
  downtime_seconds: number;
  /** Heartbeat-to-heartbeat, or from the first alert when the bridge had never reported. */
  downtime_from: "heartbeat" | "alert";
  opened_at: string;
  /**
   * Other open stale keys for this same business. One returning heartbeat
   * closes all of them. The mail names the business once.
   */
  also_close: string[];
  /** One line from shipped box evidence. Absent when the cron did not load it. */
  likely_cause?: string | null;
};

type PlannedOutageEmail = {
  kind: "outage";
  reminder: boolean;
  stale: StaleBridge[];
  stuck: StuckSettlement[];
  records: OutageAlertRecord[];
};

type PlannedRecoveryEmail = {
  kind: "recovered";
  recoveries: PlannedRecovery[];
};

type PlannedHealthEmail = PlannedOutageEmail | PlannedRecoveryEmail;

type LatestOutage = { row: OutageHistoryRow; atMs: number };

function payloadString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function latestOutageByKey(history: OutageHistoryRow[]): Map<string, LatestOutage> {
  const latest = new Map<string, LatestOutage>();
  for (const row of history) {
    const key = payloadString(row.payload?.outage_key);
    if (!key) continue;
    const atMs = Date.parse(row.created_at);
    if (!Number.isFinite(atMs)) continue;
    const prev = latest.get(key);
    if (prev && prev.atMs >= atMs) continue;
    latest.set(key, { row, atMs });
  }
  return latest;
}

function openedAtFrom(latest: LatestOutage | undefined, nowIso: string, reminder: boolean): string {
  if (!reminder || !latest) return nowIso;
  return payloadString(latest.row.payload?.opened_at) ?? nowIso;
}

/**
 * Which emails this sweep should send.
 *
 * An outage is one stale heartbeat (or one stuck call). The same heartbeat
 * does not mail again until `reminderMinutes` have passed. A newer heartbeat
 * is a new outage. A fresh heartbeat is one recovered mail per business,
 * even when several earlier heartbeats each left an open key. Downtime is
 * the longest of those spans, and every open key for that business is closed.
 *
 * `history === null` means the bookkeeping read failed. Current issues are
 * sent (a missed mail is worse than a duplicate) and recoveries are skipped
 * (we cannot tell an open outage from one already closed).
 */
export function planVoiceHealthEmails(args: {
  nowMs: number;
  reminderMinutes: number;
  staleSeconds: number;
  stale: StaleBridge[];
  stuck: StuckSettlement[];
  history: OutageHistoryRow[] | null;
  bridgeRows: FreshBridgeRow[];
}): PlannedHealthEmail[] {
  const nowIso = new Date(args.nowMs).toISOString();
  const latest = args.history === null ? null : latestOutageByKey(args.history);
  const dueStale: StaleBridge[] = [];
  const dueStuck: StuckSettlement[] = [];
  const records: OutageAlertRecord[] = [];
  let anyNew = false;

  const consider = (
    key: string,
    include: () => void,
    record: (openedAt: string) => OutageAlertRecord
  ) => {
    const prior = latest?.get(key);
    const known =
      prior?.row.event_type === OUTAGE_ALERT_EVENT ||
      prior?.row.event_type === OUTAGE_RECOVERED_EVENT;
    const closed = prior?.row.event_type === OUTAGE_RECOVERED_EVENT;
    const due =
      latest === null ||
      !prior ||
      !known ||
      closed ||
      shouldSendAdminAlert(prior.row.created_at, args.nowMs, args.reminderMinutes);
    if (!due) return;
    const reminder = Boolean(prior) && known && !closed && latest !== null;
    if (!reminder) anyNew = true;
    include();
    records.push(record(openedAtFrom(prior, nowIso, reminder)));
  };

  for (const bridge of args.stale) {
    const key = staleOutageKey(bridge.business_id, bridge.bridge_last_heartbeat_at);
    consider(
      key,
      () => dueStale.push(bridge),
      (openedAt) => ({
        outage_key: key,
        business_id: bridge.business_id,
        kind: "stale",
        heartbeat_at: bridge.bridge_last_heartbeat_at,
        call_control_id: null,
        opened_at: openedAt,
        business_name: bridge.business_name ?? null,
        plan: bridge.plan ?? null
      })
    );
  }

  for (const settlement of args.stuck) {
    const key = stuckOutageKey(settlement.call_control_id);
    consider(
      key,
      () => dueStuck.push(settlement),
      (openedAt) => ({
        outage_key: key,
        business_id: settlement.business_id,
        kind: "stuck",
        heartbeat_at: null,
        call_control_id: settlement.call_control_id,
        opened_at: openedAt,
        business_name: settlement.business_name ?? null,
        plan: settlement.plan ?? null
      })
    );
  }

  const planned: PlannedHealthEmail[] = [];
  if (dueStale.length > 0 || dueStuck.length > 0) {
    planned.push({
      kind: "outage",
      reminder: !anyNew,
      stale: dueStale,
      stuck: dueStuck,
      records
    });
  }

  if (latest) {
    const staleKeys = new Set(
      args.stale.map((bridge) => staleOutageKey(bridge.business_id, bridge.bridge_last_heartbeat_at))
    );
    const bridgeById = new Map(args.bridgeRows.map((row) => [row.business_id, row]));
    const recoveries: PlannedRecovery[] = [];
    for (const [key, prior] of latest) {
      if (!key.startsWith("stale:")) continue;
      if (prior.row.event_type !== OUTAGE_ALERT_EVENT) continue;
      if (staleKeys.has(key)) continue;
      const businessId = payloadString(prior.row.payload?.business_id);
      if (!businessId) continue;
      const row = bridgeById.get(businessId);
      if (!row || row.bridge_stale_alert_muted) continue;
      const recoveredAt = row.bridge_last_heartbeat_at;
      if (!recoveredAt) continue;
      const recoveredMs = Date.parse(recoveredAt);
      if (!Number.isFinite(recoveredMs)) continue;
      if (args.nowMs - recoveredMs >= args.staleSeconds * 1000) continue;
      const silentAt = payloadString(prior.row.payload?.heartbeat_at);
      const silentMs = silentAt ? Date.parse(silentAt) : NaN;
      let downtimeSeconds = 0;
      let downtimeFrom: PlannedRecovery["downtime_from"] = "heartbeat";
      if (Number.isFinite(silentMs)) {
        downtimeSeconds = Math.floor((recoveredMs - silentMs) / 1000);
      } else {
        const openedMs = Date.parse(payloadString(prior.row.payload?.opened_at) ?? "");
        if (!Number.isFinite(openedMs)) continue;
        downtimeSeconds = Math.floor((recoveredMs - openedMs) / 1000);
        downtimeFrom = "alert";
      }
      if (downtimeSeconds <= 0) continue;
      const payloadName = payloadString(prior.row.payload?.business_name);
      const payloadPlan = payloadString(prior.row.payload?.plan);
      recoveries.push({
        outage_key: key,
        business_id: businessId,
        business_name: row.business_name ?? payloadName,
        plan: row.plan ?? payloadPlan,
        silent_heartbeat_at: silentAt,
        recovered_heartbeat_at: recoveredAt,
        downtime_seconds: downtimeSeconds,
        downtime_from: downtimeFrom,
        opened_at: payloadString(prior.row.payload?.opened_at) ?? new Date(prior.atMs).toISOString(),
        also_close: []
      });
    }
    const collapsed = collapseRecoveries(recoveries);
    if (collapsed.length > 0) planned.push({ kind: "recovered", recoveries: collapsed });
  }

  return planned;
}

/**
 * One row per business. A bridge that heartbeated again while still stale
 * left more than one open key; the mail reports the longest downtime and
 * the other keys are closed with it.
 */
function collapseRecoveries(rows: PlannedRecovery[]): PlannedRecovery[] {
  const byBusiness = new Map<string, PlannedRecovery>();
  const extras = new Map<string, string[]>();
  for (const row of rows) {
    const prev = byBusiness.get(row.business_id);
    if (!prev) {
      byBusiness.set(row.business_id, row);
      continue;
    }
    const closed = extras.get(row.business_id) ?? [];
    if (row.downtime_seconds > prev.downtime_seconds) {
      extras.set(row.business_id, [...closed, prev.outage_key]);
      byBusiness.set(row.business_id, row);
    } else {
      extras.set(row.business_id, [...closed, row.outage_key]);
    }
  }
  return [...byBusiness.values()].map((row) => ({
    ...row,
    also_close: extras.get(row.business_id) ?? []
  }));
}

export function formatRecoverySubject(rows: PlannedRecovery[]): string {
  if (rows.length === 1) {
    const row = rows[0];
    const name = cleanDisplayName(row.business_name, row.business_id);
    return `${name} voice bridge recovered after ${formatSilentDuration(row.downtime_seconds)}`;
  }
  return `${rows.length} voice bridges recovered`;
}

function formatRecoveryBlock(row: PlannedRecovery): string[] {
  const who = businessLabel(row.business_name, row.business_id, row.plan);
  const down = formatSilentDuration(row.downtime_seconds);
  const recovered = formatAlertInstant(row.recovered_heartbeat_at) ?? row.recovered_heartbeat_at;
  const admin = `Admin: ${adminBusinessUrl(row.business_id)}`;
  if (row.downtime_from === "alert") {
    return [
      `${who} voice bridge is heartbeating again.`,
      `Downtime: ${down} from the first alert (the bridge had not reported a heartbeat before that).`,
      `Recovered heartbeat: ${recovered}.`,
      ...(row.likely_cause?.trim() ? [`Likely cause: ${row.likely_cause.trim()}`] : []),
      admin
    ];
  }
  const silent = row.silent_heartbeat_at
    ? (formatAlertInstant(row.silent_heartbeat_at) ?? row.silent_heartbeat_at)
    : "unknown";
  return [
    `${who} voice bridge is heartbeating again.`,
    `Downtime: ${down}.`,
    `Last silent heartbeat: ${silent}.`,
    `Recovered heartbeat: ${recovered}.`,
    ...(row.likely_cause?.trim() ? [`Likely cause: ${row.likely_cause.trim()}`] : []),
    admin
  ];
}

export function formatRecoveryEmail(rows: PlannedRecovery[], generatedAt: string): string {
  const lines = [
    rows.length === 1
      ? "A voice bridge is heartbeating again."
      : "Voice bridges are heartbeating again.",
    ""
  ];
  for (const row of rows) lines.push(...formatRecoveryBlock(row), "");
  lines.push(`Generated ${generatedAt}.`);
  return lines.join("\n");
}

export function outageAlertTelemetry(record: OutageAlertRecord): {
  event: typeof OUTAGE_ALERT_EVENT;
  payload: Record<string, unknown>;
} {
  return {
    event: OUTAGE_ALERT_EVENT,
    payload: {
      outage_key: record.outage_key,
      business_id: record.business_id,
      kind: record.kind,
      heartbeat_at: record.heartbeat_at,
      call_control_id: record.call_control_id,
      opened_at: record.opened_at,
      business_name: record.business_name,
      plan: record.plan
    }
  };
}

export function recoveredTelemetry(recovery: PlannedRecovery): {
  event: typeof OUTAGE_RECOVERED_EVENT;
  payload: Record<string, unknown>;
} {
  return {
    event: OUTAGE_RECOVERED_EVENT,
    payload: {
      outage_key: recovery.outage_key,
      business_id: recovery.business_id,
      kind: "stale",
      heartbeat_at: recovery.silent_heartbeat_at,
      opened_at: recovery.opened_at,
      business_name: recovery.business_name,
      plan: recovery.plan,
      recovered_heartbeat_at: recovery.recovered_heartbeat_at,
      downtime_seconds: recovery.downtime_seconds
    }
  };
}

type OutageHistoryDb = {
  from(table: string): {
    select(columns: string): {
      in(
        column: string,
        values: readonly string[]
      ): {
        gte(
          column: string,
          value: string
        ): {
          order(
            column: string,
            options: { ascending: boolean }
          ): {
            limit(n: number): PromiseLike<{
              data: OutageHistoryRow[] | null;
              error: { message: string } | null;
            }>;
          };
        };
      };
    };
  };
};

/**
 * Recent outage and recovery rows. Null when the read fails, which the
 * planner treats as "send the current issues, do not announce a recovery".
 */
export async function loadVoiceHealthOutageHistory(
  supabase: OutageHistoryDb,
  nowMs: number
): Promise<OutageHistoryRow[] | null> {
  try {
    const since = new Date(nowMs - OUTAGE_HISTORY_WINDOW_MS).toISOString();
    const { data, error } = await supabase
      .from("telemetry_events")
      .select("event_type, created_at, payload")
      .in("event_type", [OUTAGE_ALERT_EVENT, OUTAGE_RECOVERED_EVENT])
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(OUTAGE_HISTORY_LIMIT);
    if (error) return null;
    return data ?? [];
  } catch {
    return null;
  }
}

type ActivityQuery = {
  table: "voice_call_transcripts" | "voice_reservations" | "sms_outbound_log";
  businessId: string;
  sinceIso: string;
  sinceColumn: "started_at" | "created_at";
  sources?: readonly string[];
};

type MovedActivityQuery = ActivityQuery & {
  table: "voice_call_transcripts" | "sms_outbound_log";
};

type ActivityCount = { count: number; capped: boolean } | null;

type CountResult = { count: number | null; error: { message: string } | null };

type CountFilter = PromiseLike<CountResult> & {
  gte(column: string, value: string): CountFilter;
  in(column: string, values: readonly string[]): CountFilter;
};

type CentralCountDb = {
  from(table: string): {
    select(
      columns: string,
      options: { count: "exact"; head: true }
    ): {
      eq(column: string, value: string): CountFilter;
    };
  };
};

/** Exact central count. Null on a query error or a thrown client. */
export async function countCentralRows(
  supabase: CentralCountDb,
  query: ActivityQuery
): Promise<ActivityCount> {
  try {
    let chain = supabase
      .from(query.table)
      .select("id", { count: "exact", head: true })
      .eq("business_id", query.businessId)
      .gte(query.sinceColumn, query.sinceIso);
    if (query.sources && query.sources.length > 0) {
      chain = chain.in("source", [...query.sources]);
    }
    const { count, error } = await chain;
    if (error || typeof count !== "number") return null;
    return { count, capped: false };
  } catch {
    return null;
  }
}

type ResidencyDb = Parameters<typeof edgeReadMovedRowsOrNull>[0];

/**
 * Count rows on the tenant box. voice_call_transcripts and sms_outbound_log
 * are purged from central for a vps tenant, so a central count would read
 * as zero while the calls were on the box.
 */
export async function countBoxRows(
  supabase: ResidencyDb,
  query: MovedActivityQuery,
  deps: EdgeReadDeps
): Promise<ActivityCount> {
  const filters: EdgeDataApiFilter[] = [
    { column: "business_id", op: "eq", value: query.businessId },
    { column: query.sinceColumn, op: "gte", value: query.sinceIso }
  ];
  if (query.sources && query.sources.length > 0) {
    filters.push({ column: "source", op: "in", value: [...query.sources] });
  }
  const rows = await edgeReadMovedRowsOrNull<{ id: string }>(
    supabase,
    query.businessId,
    {
      table: query.table as EdgeResidencyMovedTable,
      columns: ["id"],
      filters,
      limit: ACTIVITY_ROW_CAP
    },
    deps
  );
  if (!rows) return null;
  return { count: rows.length, capped: rows.length >= ACTIVITY_ROW_CAP };
}

/**
 * Calls and missed-call texts follow residency. Voice reservations stay
 * central for every mode. An unrecognized mode hides the moved counts
 * rather than publishing a central number that a vps purge already deleted.
 */
/**
 * Fill activity on the bridges the mail will print, and leave the rest alone.
 *
 * The body names EMAIL_MAX_ROWS and then says "and N more". Counting the
 * rest would wait on boxes that are already the reason for the page. The
 * shown loads run together, so one dead box costs one timeout, not one per
 * tenant.
 */
export async function withShownBridgeActivity(
  bridges: StaleBridge[],
  load: (
    bridge: StaleBridge & { bridge_last_heartbeat_at: string }
  ) => Promise<NonNullable<StaleBridge["activity"]>>
): Promise<StaleBridge[]> {
  const shown = await Promise.all(
    bridges.slice(0, EMAIL_MAX_ROWS).map(async (bridge) => {
      const since = bridge.bridge_last_heartbeat_at;
      if (!since) return { ...bridge, activity: null };
      return { ...bridge, activity: await load({ ...bridge, bridge_last_heartbeat_at: since }) };
    })
  );
  return [...shown, ...bridges.slice(EMAIL_MAX_ROWS)];
}

export async function loadBridgeActivityCounts(args: {
  businessId: string;
  sinceIso: string;
  residencyMode: string | null | undefined;
  countCentral: (query: ActivityQuery) => Promise<ActivityCount>;
  countBox: (query: MovedActivityQuery) => Promise<ActivityCount>;
}): Promise<BridgeActivityCounts> {
  const mode = args.residencyMode ?? "";
  const moved: "box" | "central" | "unknown" =
    mode === "vps" ? "box" : mode === "supabase" || mode === "dual" || mode === "" ? "central" : "unknown";
  const reservationsQuery: ActivityQuery = {
    table: "voice_reservations",
    businessId: args.businessId,
    sinceIso: args.sinceIso,
    sinceColumn: "created_at"
  };
  const callsQuery: MovedActivityQuery = {
    table: "voice_call_transcripts",
    businessId: args.businessId,
    sinceIso: args.sinceIso,
    sinceColumn: "started_at"
  };
  const textsQuery: MovedActivityQuery = {
    table: "sms_outbound_log",
    businessId: args.businessId,
    sinceIso: args.sinceIso,
    sinceColumn: "created_at",
    sources: MISSED_CALL_TEXT_SOURCES
  };
  const [reservations, calls, texts] = await Promise.all([
    args.countCentral(reservationsQuery),
    moved === "box"
      ? args.countBox(callsQuery)
      : moved === "central"
        ? args.countCentral(callsQuery)
        : Promise.resolve(null),
    moved === "box"
      ? args.countBox(textsQuery)
      : moved === "central"
        ? args.countCentral(textsQuery)
        : Promise.resolve(null)
  ]);
  return {
    calls: calls ? calls.count : null,
    calls_capped: calls?.capped === true,
    reservations: reservations ? reservations.count : null,
    missed_call_texts: texts ? texts.count : null,
    missed_call_texts_capped: texts?.capped === true
  };
}
