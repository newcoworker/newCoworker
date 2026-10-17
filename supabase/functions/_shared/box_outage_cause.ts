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

/** Written every minute. Kept out of the cause window so a boot or OOM is not pushed off the end. */
export const BOX_CAUSE_SNAPSHOT_KINDS = ["ntp", "disk_health", "container_stats"] as const;

/**
 * One row per boot, stop, or Hostinger snapshot. Query these on their own
 * limit. They must not share a newest-N cap with minute noise.
 */
export const BOX_CAUSE_ANCHOR_KINDS = [
  "shutdown",
  "boot",
  "journal_excerpt",
  "heartbeat_error",
  "hostinger_state",
  "hostinger_actions",
  "hostinger_metrics"
] as const;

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

export function likelyOutageCause(events: readonly BoxEvidence[]): string {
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
  // Power words are read from the Hostinger row only. A docker event in the
  // same window says "start" or "restart" for a container, which is not a VM action.
  const hostinger = hasKind(events, "hostinger_actions");
  if (hostinger && /\b(restart|stop|start|reboot)\b/.test(hostinger.body.toLowerCase())) {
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
