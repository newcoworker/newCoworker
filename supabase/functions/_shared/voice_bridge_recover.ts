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
 *
 * A 30 minute cooldown and a cap of 3 attempts per 24 hours stop a loop.
 * Every attempt is logged and the platform owner is emailed, including
 * failures. The email is separate from the throttled health digest.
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
 * What to do for one tenant on this check. Raw Hostinger `state`, not the
 * alert's collapsed power: "suspended" is powered off in the email and is
 * not something we start.
 */
export function planBridgeRecovery(args: {
  streak: number;
  vmId: string | null;
  vmState: string | null;
  attemptAts: readonly string[];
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

  const windowStart = args.nowMs - RECOVERY_ATTEMPT_WINDOW_MS;
  const inWindow: number[] = [];
  for (const raw of args.attemptAts) {
    const t = Date.parse(raw);
    if (!Number.isFinite(t)) continue;
    if (t < windowStart || t > args.nowMs) continue;
    inWindow.push(t);
  }
  if (inWindow.length >= RECOVERY_MAX_ATTEMPTS) return "max_attempts";
  if (inWindow.length > 0) {
    const latest = Math.max(...inWindow);
    if (args.nowMs - latest < RECOVERY_COOLDOWN_MS) return "cooldown";
  }

  if (state === "stopped") return "start_vm";
  if (state === "running") return "restart_bridge";
  return "restart_unknown";
}

export function formatRecoveryAlert(input: {
  businessId: string;
  vmId: string;
  performed: string;
  ok: boolean;
  detail: string;
}): { subject: string; text: string } {
  const result = input.ok ? "succeeded" : "failed";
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
  let restartDetail: string;
  let restartOk = false;
  try {
    const res = await args.postVmAction(args.vmId, "restart");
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
  if (streak >= RECOVERY_MIN_STREAK) {
    let loaded: string[] | null;
    try {
      loaded = await args.loadAttemptAts(bridge.businessId);
    } catch {
      loaded = null;
    }
    if (loaded === null) return skipped("history_unread", "attempt_history_unread");
    attempts = loaded;
  }

  const action = planBridgeRecovery({
    streak,
    vmId,
    vmState: bridge.vmState,
    attemptAts: attempts,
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
