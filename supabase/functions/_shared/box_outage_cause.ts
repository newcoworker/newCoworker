/**
 * One line for a stale or recovered voice-bridge email, from the box
 * evidence shipped to vps_box_events. The caller already limited the
 * rows to the outage window. Order is most specific first: an OOM that
 * also rebooted the box is an OOM, not "it rebooted".
 */

export type BoxEvidence = {
  kind: string;
  body: string;
};

/** How far back a likely-cause line may look. The admin card can show a longer list. */
export const BOX_CAUSE_WINDOW_MS = 6 * 60 * 60 * 1000;

/**
 * Current state, written every minute. A short tail is enough for disk use
 * and clock drift. A one-shot container restart is not in this tail: that
 * phrase is queried on its own across the whole cause window.
 */
export const BOX_CAUSE_SNAPSHOT_KINDS = ["ntp", "disk_health", "container_stats"] as const;

/**
 * container_stats is also a minute sample. These phrases are the restart
 * the cause function looks for, and they appear on one sample only. The
 * bridge is not called stale until five minutes of silence, so they must
 * not share the newest-8 snapshot cap.
 */
export const BOX_CAUSE_CONTAINER_NEEDLES = [
  "restart_count_increased",
  "exit_code=137",
  "exitcode=137"
] as const;

/**
 * One row per boot or stop. Query these on their own limit. They must not
 * share a newest-N cap with minute noise or with Hostinger snapshots.
 */
export const BOX_CAUSE_ANCHOR_KINDS = [
  "shutdown",
  "boot",
  "journal_excerpt",
  "heartbeat_error"
] as const;

/**
 * The actions body already lists recent VM actions. State and the duplicate
 * fact line are not read by the cause function, so they stay off this query.
 */
export const BOX_CAUSE_HOSTINGER_KINDS = ["hostinger_actions"] as const;

/** Emitted again every minute while the condition is still true. */
export const BOX_CAUSE_REPEAT_KINDS = ["docker_event", "unit_failure", "ssh_auth"] as const;

/**
 * kernel_ring is also repeated. These phrases are the lines the cause
 * function treats as an OOM, a panic, or a disk I/O error, so the query
 * keeps them across the whole window instead of only the newest warnings.
 */
export const BOX_CAUSE_KERNEL_NEEDLES = [
  "out of memory",
  "oom-kill",
  "oomkilled=true",
  "killed process",
  "kernel panic",
  "hung_task",
  "blocked for more than",
  "i/o error",
  "buffer i/o error"
] as const;

/** Anchors, kernel, and the repeating kinds. Do not query this list with one shared limit. */
export const BOX_CAUSE_SIGNAL_KINDS = [
  ...BOX_CAUSE_REPEAT_KINDS,
  "kernel_ring",
  ...BOX_CAUSE_ANCHOR_KINDS
] as const;

/** PostgREST `or` filter. Commas and parentheses would split the filter, so they are stripped. */ // pragma: allowlist secret
export function bodyIlikeOrFilter(needles: readonly string[]): string {
  return needles
    .map((needle) => needle.replace(/[,()]/g, "").trim())
    .filter((needle) => needle.length > 0)
    .map((needle) => `body.ilike.*${needle}*`)
    .join(",");
}

function blob(events: readonly BoxEvidence[]): string {
  return events.map((event) => `${event.kind}\n${event.body}`).join("\n").toLowerCase();
}

function hasKind(events: readonly BoxEvidence[], kind: string): BoxEvidence | undefined {
  return events.find((event) => event.kind === kind && event.body.trim().length > 0);
}

function offsetMs(text: string): number | null {
  const match = /offset_ms=([+-]?\d+)/.exec(text);
  if (!match) return null;
  return Number(match[1]);
}

const HOSTINGER_POWER_WORD = /\b(restart|stop|start|reboot)\b/;

function actionAtMs(line: string): number | null {
  const at = /(?:^|\s)at=(\S+)/.exec(line);
  if (!at) return null;
  const ms = Date.parse(at[1]);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * A snapshot stores Hostinger's latest actions with no time filter, so an
 * old provision start stays in the body. It counts only when that action's
 * own `at=` falls inside the cause window. A missing or unparseable time
 * does not count.
 */
function hostingerPowerInWindow(events: readonly BoxEvidence[], nowMs: number): boolean {
  const since = nowMs - BOX_CAUSE_WINDOW_MS;
  const latest = nowMs + 60_000;
  for (const event of events) {
    if (event.kind !== "hostinger_actions") continue;
    for (const line of event.body.split("\n")) {
      if (!HOSTINGER_POWER_WORD.test(line.toLowerCase())) continue;
      const at = actionAtMs(line);
      if (at === null) continue;
      if (at >= since && at <= latest) return true;
    }
  }
  return false;
}

export function likelyOutageCause(events: readonly BoxEvidence[], nowMs = Date.now()): string {
  if (events.length === 0) return "No box evidence has been shipped yet.";
  const text = blob(events);
  if (/out of memory|oom-kill|oomkilled=true|killed process/.test(text)) {
    return "The kernel OOM killer ran, or a container was OOM-killed.";
  }
  if (/kernel panic|hung_task|blocked for more than/.test(text)) {
    return "The kernel logged a panic or a hung task.";
  }
  if (/no space left on device|disk full|use%=9[5-9]|use%=100/.test(text)) {
    return "The disk was full or nearly full.";
  }
  if (/i\/o error|buffer i\/o error|smart_health=fail/.test(text)) {
    return "The disk reported an I/O or SMART error.";
  }
  // A boot row is written only after a restart, with observed_at at the end of
  // the previous boot. The body does not have to say "reboot": packages_pending
  // and a bare timestamp are the normal text. A shutdown row is the same fact
  // when the stop hook posted before the network dropped.
  if (hasKind(events, "shutdown") || hasKind(events, "boot")) {
    return "The box rebooted.";
  }
  const unit = hasKind(events, "unit_failure");
  if (unit) return "A systemd unit was in the failed state.";
  if (/restart_count_increased|exit_code=137|exitcode=137/.test(text)) {
    return "The voice bridge container restarted.";
  }
  const drift = offsetMs(text);
  if (/ntp_synchronized=no/.test(text) || (drift !== null && Math.abs(drift) > 5000)) {
    return "The clock was not synced, or it had drifted.";
  }
  // Power words are read from the Hostinger row only, and only when that
  // action's timestamp is inside the window. A docker event says "start"
  // or "restart" for a container, which is not a VM action.
  if (hostingerPowerInWindow(events, nowMs)) {
    return "Hostinger recorded a VM power action in this window.";
  }
  const ssh = hasKind(events, "ssh_auth");
  if (ssh && /failed=([1-9]\d*)/.test(ssh.body.toLowerCase())) {
    return "SSH authentication failures were logged.";
  }
  if (hasKind(events, "heartbeat_error")) {
    return "The box heartbeat could not reach the platform.";
  }
  return "No single cause stood out in the shipped evidence.";
}
