import {
  isHostingerMaintenanceState,
  type HostingerVmRead
} from "./hostinger_vm_state.ts";

/**
 * Auto-recovery for a voice bridge that has been stale across checks.
 *
 * The health cron runs every 5 minutes. The second consecutive
 * voice_bridge_stale check (about 10 minutes) may act:
 *   - Hostinger state "stopped": POST /start. Docker is enabled on boot
 *     and the bridge service is restart: unless-stopped, so the container
 *     comes back with the VM.
 *   - Hostinger state "running": restart the bridge container over SSH.
 *     If that cannot be done, POST /restart on the VM as the last resort.
 *   - Hostinger state "maintenance": do not restart and do not start.
 *     Failover to another box is a separate path, and only that path
 *     may run, after the same stale streak.
 *   - suspended, installing, or any other named state: do not guess.
 *   - an unreadable state (the read failed): restart the bridge over SSH,
 *     then POST /restart, then POST /start. The Edge cron often has no
 *     Hostinger token, so "unknown" used to skip every outage. A hung
 *     or stopped box stays on this path. It does not fail over.
 *   - host metrics missing, or silent for more than 20 minutes, and the VM
 *     is not Hostinger-stopped: do not restart. The outage is the host.
 *     Twenty minutes is past the collector's 15 minute snapshot, so a quiet
 *     healthy box is not dark.
 *   - a gap longer than that 20 minutes, then samples younger than 12
 *     minutes: wait. The box just came back, and docker may still be
 *     starting the bridge. A normal 15 minute gap is not a return.
 *
 * A 30 minute cooldown and a cap of 3 attempts per 24 hours stop a loop.
 * A Hostinger 403 is busy: the email says deferred, the cooldown row
 * stays, and the row does not count toward the daily cap. A bridge
 * restart that returns HTTP 502 does not restart the VM, and the email
 * says failed. Every attempt is logged and the platform owner is emailed,
 * including deferred and failed ones. The email is separate from the
 * throttled health digest.
 */

/** This check plus one prior check. */
export const RECOVERY_MIN_STREAK = 2;
/**
 * A prior voice_bridge_stale row still extends the streak when it is this
 * close to the newer check. Twelve minutes allows one skipped 5-minute cron.
 */
export const RECOVERY_CONSECUTIVE_GAP_MS = 12 * 60 * 1000;
export const RECOVERY_COOLDOWN_MS = 30 * 60 * 1000;
export const RECOVERY_MAX_ATTEMPTS = 3;
export const RECOVERY_ATTEMPT_WINDOW_MS = 24 * 60 * 60 * 1000;
/**
 * No host_metrics row newer than this means the box itself stopped reporting.
 * Must stay above the collector snapshot interval (15 minutes in
 * box-telemetry.sh). A quiet box can go that long with no new row.
 */
export const HOST_REPORT_SILENCE_MS = 20 * 60 * 1000;
/** After a reporting gap, wait before touching the VM again. */
export const HOST_RETURN_GRACE_MS = 12 * 60 * 1000;
/**
 * How far back the health cron reads host_metrics to see the gap. Long
 * enough that the sample from before a real outage is still in the window
 * when snapshots are 15 minutes apart. The query still caps at 40 rows.
 */
export const HOST_REPORT_LOOKBACK_MS = 3 * 60 * 60 * 1000;

export const VOICE_BRIDGE_AUTO_RECOVER_EVENT = "voice_bridge_auto_recover";

export type RecoveryAction =
  | "observing"
  | "no_vm"
  | "vm_unknown"
  | "max_attempts"
  | "cooldown"
  | "none"
  | "start_vm"
  | "restart_bridge"
  | "restart_unknown"
  | "host_dark"
  | "host_grace"
  | "history_unread";

/**
 * How many stale checks in a row end at `nowMs`.
 *
 * `priorCreatedAts` is newest first and does NOT include the check being
 * made right now. This check counts as 1. Each older row extends the streak
 * while it sits within `gapMs` of the newer cursor.
 */
export function staleCheckStreak(
  priorCreatedAts: readonly string[],
  nowMs: number,
  gapMs: number = RECOVERY_CONSECUTIVE_GAP_MS
): number {
  let streak = 1;
  let cursor = nowMs;
  for (const raw of priorCreatedAts) {
    const t = Date.parse(raw);
    if (!Number.isFinite(t)) continue;
    if (cursor - t <= gapMs) {
      streak += 1;
      cursor = t;
    } else {
      break;
    }
  }
  return streak;
}

/**
 * Whether host telemetry says we may touch a box that is not Hostinger-stopped.
 *
 * Empty or silent for more than 20 minutes: the outage is the host (or the
 * path off it), not a bridge process. The same 20 minutes is the gap that
 * counts as a return. A 15 minute snapshot spacing is normal and is not a
 * gap. A real gap, then a fresh sample younger than 12 minutes: the box
 * just came back, so wait out docker's own restart before acting again.
 * No gap in the loaded window means it has been reporting, and a stopped
 * VM is not gated here.
 */
export function hostReportGate(
  metricsAts: readonly string[],
  nowMs: number
): "ok" | "host_dark" | "host_grace" {
  const parsed: number[] = [];
  for (const raw of metricsAts) {
    const t = Date.parse(raw);
    if (Number.isFinite(t)) parsed.push(t);
  }
  parsed.sort((a, b) => b - a);
  if (parsed.length === 0 || nowMs - parsed[0] > HOST_REPORT_SILENCE_MS) return "host_dark";
  let start = parsed[0];
  let sawGap = false;
  for (let i = 1; i < parsed.length; i++) {
    if (parsed[i - 1] - parsed[i] > HOST_REPORT_SILENCE_MS) {
      sawGap = true;
      break;
    }
    start = parsed[i];
  }
  if (sawGap && nowMs - start < HOST_RETURN_GRACE_MS) return "host_grace";
  return "ok";
}

function attemptsInWindow(raws: readonly string[], nowMs: number): number[] {
  const windowStart = nowMs - RECOVERY_ATTEMPT_WINDOW_MS;
  const out: number[] = [];
  for (const raw of raws) {
    const t = Date.parse(raw);
    if (!Number.isFinite(t)) continue;
    if (t < windowStart || t > nowMs) continue;
    out.push(t);
  }
  return out;
}

/**
 * What to do for one tenant on this check. Raw Hostinger `state`, not the
 * alert's collapsed power: "suspended" is powered off in the email and is
 * not something we start.
 *
 * `hostMetricsAts` omitted keeps the older behavior (tests and a caller
 * that has not loaded telemetry). An empty array means the box sent nothing.
 * `capAttemptAts` is the subset that burns the daily cap. A Hostinger 403
 * stays in `attemptAts` for the cooldown and is left out of the cap.
 */
export function planBridgeRecovery(args: {
  streak: number;
  vmId: string | null;
  vmState: string | null;
  attemptAts: readonly string[];
  capAttemptAts?: readonly string[];
  hostMetricsAts?: readonly string[];
  nowMs: number;
}): Exclude<RecoveryAction, "history_unread"> {
  if (args.streak < RECOVERY_MIN_STREAK) return "observing";
  const vmId = (args.vmId ?? "").trim();
  if (!vmId) return "no_vm";
  const state = (args.vmState ?? "").trim().toLowerCase();
  // Maintenance is not a power action. The failover sweep owns it.
  if (isHostingerMaintenanceState(state)) return "none";
  // An empty read is unknown: still act, after the same caps. A named
  // state we do not start (suspended, installing, starting) stays put.
  const actionable = state === "" || state === "stopped" || state === "running";
  if (!actionable) return "none";

  // A stopped VM is dark because it is off. Starting it is the recovery.
  // A running or unreadable VM that is not reporting is a host-side outage:
  // do not restart it.
  if (state !== "stopped" && args.hostMetricsAts !== undefined) {
    const gate = hostReportGate(args.hostMetricsAts, args.nowMs);
    if (gate !== "ok") return gate;
  }

  const capped = attemptsInWindow(args.capAttemptAts ?? args.attemptAts, args.nowMs);
  if (capped.length >= RECOVERY_MAX_ATTEMPTS) return "max_attempts";
  const cooled = attemptsInWindow(args.attemptAts, args.nowMs);
  if (cooled.length > 0) {
    const latest = Math.max(...cooled);
    if (args.nowMs - latest < RECOVERY_COOLDOWN_MS) return "cooldown";
  }

  if (state === "stopped") return "start_vm";
  if (state === "running") return "restart_bridge";
  return "restart_unknown";
}

/**
 * Our route returns HTTP 502 with a JSON body when SSH or docker actually
 * failed. That is a confirmed container failure, and recovery still falls
 * back to a VM restart. An HTML body is a platform error page: the restart
 * never ran, so it must not be called a success and must not reboot the VM.
 */
function unconfirmedPlatform502(detail: string): boolean {
  const marker = "http_502:";
  const at = detail.indexOf(marker);
  if (at < 0) return false;
  return !detail.slice(at + marker.length).trim().startsWith("{");
}

export function formatRecoveryAlert(input: {
  businessId: string;
  vmId: string;
  performed: string;
  ok: boolean;
  detail: string;
}): { subject: string; text: string } {
  // A Hostinger 403 is "busy", not a failed restart. An HTML 502 is an
  // unconfirmed platform page, not a confirmed restart.
  const busy = input.detail.includes("hostinger_busy");
  const unconfirmed = unconfirmedPlatform502(input.detail);
  const result = busy ? "deferred" : input.ok && !unconfirmed ? "succeeded" : "failed";
  const vm = input.vmId.trim() || "unknown";
  return {
    subject: `Voice bridge auto-recovery ${result}: ${input.businessId}`,
    text: [
      `Auto-recovery ${result} for tenant ${input.businessId}.`,
      `VM ${vm}.`,
      `Action: ${input.performed}.`,
      `Detail: ${input.detail}.`
    ].join("\n")
  };
}

function thrownDetail(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

type TextFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string }
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

/**
 * Ask the Next.js app to SSH `docker compose restart voice-bridge`.
 * Edge functions cannot SSH. An empty platform URL or cron bearer is a
 * failed container restart, so the caller can fall back to a VM restart.
 */
export async function requestBridgeContainerRestart(args: {
  businessId: string;
  vmId: string;
  platformBaseUrl: string;
  bearer: string;
  fetchImpl: TextFetch;
}): Promise<{ ok: boolean; detail: string }> {
  const base = args.platformBaseUrl.trim().replace(/\/$/, "");
  const bearer = args.bearer.trim();
  if (!base || !bearer) return { ok: false, detail: "platform_unconfigured" };
  try {
    const res = await args.fetchImpl(`${base}/api/internal/voice-bridge-auto-recover`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ businessId: args.businessId, vmId: args.vmId })
    });
    if (!res.ok) {
      let extra = "";
      try {
        extra = (await res.text()).slice(0, 120);
      } catch {
        extra = "";
      }
      return { ok: false, detail: `http_${res.status}:${extra}` };
    }
    return { ok: true, detail: "container_restart_requested" };
  } catch (err) {
    return { ok: false, detail: thrownDetail(err, "container_restart_threw") };
  }
}

type JsonFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string }
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

function platformUrl(baseUrl: string): string {
  return `${baseUrl.trim().replace(/\/$/, "")}/api/internal/voice-bridge-auto-recover`;
}

/**
 * Ask the Next.js app, which holds HOSTINGER_API_TOKEN, for one VM's state.
 * The health cron runs on Supabase Edge, where that token is not set, so a
 * direct GET from the Edge returns unknown on every tenant.
 */
export async function requestPlatformVmRead(args: {
  businessId: string;
  vmId: string;
  platformBaseUrl: string;
  bearer: string;
  fetchImpl: JsonFetch;
}): Promise<HostingerVmRead> {
  const failed = (reason: string): HostingerVmRead => ({
    power: "unknown",
    state: null,
    reason
  });
  const base = args.platformBaseUrl.trim();
  const bearer = args.bearer.trim();
  if (!base || !bearer) return failed("platform_unconfigured");
  try {
    const res = await args.fetchImpl(platformUrl(base), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        businessId: args.businessId,
        vmId: args.vmId,
        op: "read_state"
      })
    });
    let raw = "";
    try {
      raw = await res.text();
    } catch {
      raw = "";
    }
    if (!res.ok) return failed(`platform_http_${res.status}:${raw.slice(0, 80)}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return failed("platform_unreadable");
    }
    const envelope = parsed && typeof parsed === "object" ? (parsed as { data?: unknown }) : {};
    const data = envelope.data && typeof envelope.data === "object" ? envelope.data : envelope;
    const rec = data as { state?: unknown; power?: unknown; reason?: unknown };
    const state = typeof rec.state === "string" ? rec.state : null;
    const power =
      rec.power === "running" || rec.power === "stopped" || rec.power === "unknown"
        ? rec.power
        : "unknown";
    const reason =
      typeof rec.reason === "string" ? rec.reason : power === "unknown" ? "platform_no_reason" : null;
    return { power, state, reason };
  } catch (err) {
    return failed(`platform_transport:${thrownDetail(err, "threw")}`);
  }
}

/** POST /start or /restart through the Next.js app when the Edge has no token. */
export async function requestPlatformVmPower(args: {
  businessId: string;
  vmId: string;
  action: "start" | "restart";
  platformBaseUrl: string;
  bearer: string;
  fetchImpl: JsonFetch;
}): Promise<{ ok: boolean; status: number }> {
  const base = args.platformBaseUrl.trim();
  const bearer = args.bearer.trim();
  if (!base || !bearer) return { ok: false, status: 0 };
  try {
    const res = await args.fetchImpl(platformUrl(base), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        businessId: args.businessId,
        vmId: args.vmId,
        op: args.action
      })
    });
    let raw = "";
    try {
      raw = await res.text();
    } catch {
      raw = "";
    }
    if (!res.ok) return { ok: false, status: res.status };
    try {
      const parsed = JSON.parse(raw) as { data?: { ok?: unknown; status?: unknown } };
      const data = parsed.data ?? {};
      const status = typeof data.status === "number" ? data.status : res.status;
      return { ok: data.ok === true, status };
    } catch {
      return { ok: false, status: res.status };
    }
  } catch {
    return { ok: false, status: 0 };
  }
}

export type RecoveryPerformed = "start_vm" | "restart_bridge" | "restart_vm" | "none";

export async function performPlannedRecovery(args: {
  action: "start_vm" | "restart_bridge" | "restart_unknown";
  vmId: string;
  postVmAction: (
    vmId: string,
    action: "start" | "restart"
  ) => Promise<{ ok: boolean; status: number }>;
  restartContainer: () => Promise<{ ok: boolean; detail: string }>;
}): Promise<{ performed: Exclude<RecoveryPerformed, "none">; ok: boolean; detail: string }> {
  if (args.action === "start_vm") {
    try {
      const res = await args.postVmAction(args.vmId, "start");
      if (res.status === 403) {
        return { performed: "start_vm", ok: false, detail: "hostinger_busy:403" };
      }
      return {
        performed: "start_vm",
        ok: res.ok,
        detail: res.ok ? "started" : `start_http_${res.status}`
      };
    } catch (err) {
      return { performed: "start_vm", ok: false, detail: thrownDetail(err, "start_threw") };
    }
  }

  let container: { ok: boolean; detail: string };
  try {
    container = await args.restartContainer();
  } catch (err) {
    container = { ok: false, detail: thrownDetail(err, "container_restart_threw") };
  }
  if (container.ok) {
    return { performed: "restart_bridge", ok: true, detail: container.detail };
  }
  // An HTML 502 means the platform never ran the restart. Our own route
  // uses 502 with a JSON body for a real SSH or docker failure, and that
  // still falls through to the VM restart.
  if (unconfirmedPlatform502(container.detail)) {
    return { performed: "restart_bridge", ok: false, detail: container.detail };
  }
  let restartDetail: string;
  let restartOk = false;
  try {
    const res = await args.postVmAction(args.vmId, "restart");
    if (res.status === 403) {
      return {
        performed: "restart_vm",
        ok: false,
        detail: `hostinger_busy:403;container_failed:${container.detail}`
      };
    }
    restartOk = res.ok;
    restartDetail = res.ok
      ? `container_failed:${container.detail}`
      : `container_failed:${container.detail};restart_http_${res.status}`;
  } catch (err) {
    restartDetail = `container_failed:${container.detail};${thrownDetail(err, "restart_threw")}`;
  }
  // A known-running VM stops at the restart. An unknown read also tries
  // start, because the box may be powered off and restart then refuses.
  if (restartOk || args.action !== "restart_unknown") {
    return { performed: "restart_vm", ok: restartOk, detail: restartDetail };
  }
  try {
    const started = await args.postVmAction(args.vmId, "start");
    if (started.status === 403) {
      return {
        performed: "start_vm",
        ok: false,
        detail: `hostinger_busy:403;${restartDetail}`
      };
    }
    return {
      performed: "start_vm",
      ok: started.ok,
      detail: started.ok
        ? `${restartDetail};started`
        : `${restartDetail};start_http_${started.status}`
    };
  } catch (err) {
    return {
      performed: "start_vm",
      ok: false,
      detail: `${restartDetail};${thrownDetail(err, "start_threw")}`
    };
  }
}

export type StaleBridgeRecoveryInput = {
  businessId: string;
  vmId: string | null;
  /** Raw Hostinger state. Null when the read failed or there is no VM id. */
  vmState: string | null;
};

export type RecoveryAttemptRecord = {
  businessId: string;
  vmId: string;
  /** Planned action. `restart_unknown` is the claim; the log row names what ran. */
  performed: Exclude<RecoveryPerformed, "none"> | "restart_unknown";
  ok: boolean;
  detail: string;
};

export type RecoveryLogRecord = RecoveryAttemptRecord & { message: string };

export type RecoveryRunResult = {
  businessId: string;
  action: RecoveryAction;
  performed: RecoveryPerformed;
  ok: boolean;
  detail: string;
  notified: boolean;
};

/**
 * Plan and, when the guards allow, perform recovery for each stale bridge.
 *
 * `loadPriorStaleAts` / `loadAttemptAts` return null when the read failed.
 * A failed read does not recover: acting without the cooldown history could
 * loop. Throws from those loaders are the same as null.
 *
 * The attempt row is written before the VM is touched. If that write throws,
 * the action is skipped. A log or email failure after a claimed attempt does
 * not undo the action. The row is what the cooldown counts.
 */
export async function runStaleBridgeRecoveries(args: {
  bridges: readonly StaleBridgeRecoveryInput[];
  nowMs: number;
  loadPriorStaleAts: (businessId: string) => Promise<string[] | null>;
  loadAttemptAts: (businessId: string) => Promise<string[] | null>;
  /** Attempts that burn the 3-per-day cap. Omit to use every attempt row. */
  loadCapAttemptAts?: (businessId: string) => Promise<string[] | null>;
  /**
   * Newest-first host_metrics times. Null means the read failed.
   * Omit the callback to skip the host-reporting gate.
   */
  loadHostMetricAts?: (businessId: string) => Promise<string[] | null>;
  /** Drop a Hostinger 403 claim from the daily cap. The cooldown row stays. */
  releaseCap?: (businessId: string) => Promise<void>;
  restartContainer: (
    businessId: string,
    vmId: string
  ) => Promise<{ ok: boolean; detail: string }>;
  postVmAction: (
    vmId: string,
    action: "start" | "restart"
  ) => Promise<{ ok: boolean; status: number }>;
  recordAttempt: (row: RecoveryAttemptRecord) => Promise<void>;
  logAttempt: (row: RecoveryLogRecord) => Promise<void>;
  notifyOwner: (message: { subject: string; text: string }) => Promise<void>;
  /** One line from shipped box evidence, appended to the owner email. */
  likelyCause?: (businessId: string) => string | null;
}): Promise<RecoveryRunResult[]> {
  const results: RecoveryRunResult[] = [];
  for (const bridge of args.bridges) {
    results.push(await recoverOne(bridge, args));
  }
  return results;
}

async function recoverOne(
  bridge: StaleBridgeRecoveryInput,
  args: Parameters<typeof runStaleBridgeRecoveries>[0]
): Promise<RecoveryRunResult> {
  const vmId = (bridge.vmId ?? "").trim();
  const skipped = (
    action: RecoveryAction,
    detail: string
  ): RecoveryRunResult => ({
    businessId: bridge.businessId,
    action,
    performed: "none",
    ok: false,
    detail,
    notified: false
  });

  let prior: string[] | null;
  try {
    prior = await args.loadPriorStaleAts(bridge.businessId);
  } catch {
    prior = null;
  }
  if (prior === null) return skipped("history_unread", "stale_history_unread");

  const streak = staleCheckStreak(prior, args.nowMs);
  let attempts: string[] = [];
  let capAttempts: string[] | undefined;
  let hostMetricsAts: string[] | undefined;
  if (streak >= RECOVERY_MIN_STREAK) {
    let loaded: string[] | null;
    try {
      loaded = await args.loadAttemptAts(bridge.businessId);
    } catch {
      loaded = null;
    }
    if (loaded === null) return skipped("history_unread", "attempt_history_unread");
    attempts = loaded;
    if (args.loadCapAttemptAts) {
      let capped: string[] | null;
      try {
        capped = await args.loadCapAttemptAts(bridge.businessId);
      } catch {
        capped = null;
      }
      if (capped === null) return skipped("history_unread", "cap_history_unread");
      capAttempts = capped;
    }
    if (args.loadHostMetricAts) {
      let metrics: string[] | null;
      try {
        metrics = await args.loadHostMetricAts(bridge.businessId);
      } catch {
        metrics = null;
      }
      if (metrics === null) return skipped("history_unread", "host_metrics_unread");
      hostMetricsAts = metrics;
    }
  }

  const action = planBridgeRecovery({
    streak,
    vmId,
    vmState: bridge.vmState,
    attemptAts: attempts,
    capAttemptAts: capAttempts,
    hostMetricsAts,
    nowMs: args.nowMs
  });
  if (action !== "start_vm" && action !== "restart_bridge" && action !== "restart_unknown") {
    return skipped(action, action);
  }

  // Claim the attempt BEFORE starting or restarting. The cooldown and the
  // 3-per-day cap read these rows. If the write fails and we act anyway, the
  // next check sees no attempt and does it again. A missed claim skips the
  // action. The stale-bridge email still goes out, and the next check retries
  // once telemetry accepts a row.
  try {
    await args.recordAttempt({
      businessId: bridge.businessId,
      vmId,
      performed: action,
      ok: false,
      detail: "claimed"
    });
  } catch {
    return skipped("history_unread", "attempt_record_failed");
  }

  const outcome = await performPlannedRecovery({
    action,
    vmId,
    postVmAction: args.postVmAction,
    restartContainer: () => args.restartContainer(bridge.businessId, vmId)
  });
  if (outcome.detail.includes("hostinger_busy") && args.releaseCap) {
    try {
      await args.releaseCap(bridge.businessId);
    } catch {
      // The claim still counts toward the cap. The email still goes out.
    }
  }
  const alert = formatRecoveryAlert({
    businessId: bridge.businessId,
    vmId,
    performed: outcome.performed,
    ok: outcome.ok,
    detail: outcome.detail
  });
  const cause = (args.likelyCause?.(bridge.businessId) ?? "").trim();
  if (cause) {
    alert.text = `${alert.text}\nLikely cause: ${cause}`;
  }
  try {
    await args.logAttempt({
      businessId: bridge.businessId,
      vmId,
      performed: outcome.performed,
      ok: outcome.ok,
      detail: outcome.detail,
      message: `${alert.subject}. ${outcome.detail}`
    });
  } catch {
    // The email is the page. A log failure must not swallow it.
  }
  let notified = false;
  try {
    await args.notifyOwner(alert);
    notified = true;
  } catch {
    notified = false;
  }
  return {
    businessId: bridge.businessId,
    action,
    performed: outcome.performed,
    ok: outcome.ok,
    detail: outcome.detail,
    notified
  };
}

export type FailoverSweepCandidate = {
  businessId: string;
  vmId: string;
  vmState: string | null;
  /** Null when the stale-history read failed. The platform must not open. */
  streak: number | null;
};

/**
 * Ask the Next.js app to advance maintenance failovers.
 * An empty candidate list still runs, so a tenant already on a temp box
 * can fail back after the stale alert has cleared.
 * Stopped and hung boxes are not candidates. The platform rejects them.
 */
export async function requestPlatformFailoverSweep(args: {
  platformBaseUrl: string;
  bearer: string;
  candidates: readonly FailoverSweepCandidate[];
  fetchImpl: JsonFetch;
}): Promise<{ ok: boolean; detail: string }> {
  const base = args.platformBaseUrl.trim().replace(/\/$/, "");
  const bearer = args.bearer.trim();
  if (!base || !bearer) return { ok: false, detail: "platform_unconfigured" };
  try {
    const res = await args.fetchImpl(`${base}/api/internal/vps-failover`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ candidates: args.candidates })
    });
    let raw = "";
    try {
      raw = await res.text();
    } catch {
      raw = "";
    }
    if (!res.ok) return { ok: false, detail: `http_${res.status}:${raw.slice(0, 80)}` };
    return { ok: true, detail: "sweep_requested" };
  } catch (err) {
    return { ok: false, detail: thrownDetail(err, "failover_sweep_threw") };
  }
}
