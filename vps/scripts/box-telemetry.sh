#!/bin/bash
# Ship a redacted slice of this box to POST /api/vps/box-telemetry.
#
# sample: cron, once a minute. boot: previous-boot journal after a restart.
# shutdown: last-gasp note when systemd stops the box.
# Every path exits 0. A collector failure must not block boot or shutdown.
set -u

MODE="${1:-sample}"
OBSERVED_AT=""
SKIP_POST=0
PREV_BOOT_ID=""
ENV_FILE="/opt/chat-worker/.env"
LOCK="/tmp/box-telemetry.lock"
STAGE=""
RESTART_COUNTS_NEXT=""

log() { echo "[box-telemetry] $*"; }

cleanup() {
  if [[ -n "$STAGE" && -d "$STAGE" ]]; then
    rm -rf "$STAGE"
  fi
}
trap cleanup EXIT

# The minute sample yields when another sample holds the lock. Boot and
# shutdown must not: a missed oneshot is not retried, and a sample in
# progress would swallow the only report of that restart.
if [[ "$MODE" != "boot" && "$MODE" != "shutdown" ]]; then
  if ! command -v flock >/dev/null 2>&1; then
    log "WARN: flock missing"
    exit 0
  fi
  exec 9>"$LOCK"
  if ! flock -n 9; then
    exit 0
  fi
fi

read_env() {
  local key="$1"
  [[ -r "$ENV_FILE" ]] || return 0
  grep -m1 "^${key}=" "$ENV_FILE" 2>/dev/null | cut -d= -f2- || true
}

clip() {
  local text="$1"
  local max="$2"
  printf '%s' "$text" | head -c "$max"
}

add_event() {
  local kind="$1"
  local body="$2"
  [[ -n "${body//[[:space:]]/}" ]] || return 0
  local count
  count="$(find "$STAGE" -name '*.kind' 2>/dev/null | wc -l | tr -d ' ')"
  [[ "${count:-0}" -ge 20 ]] && return 0
  local n=$(( ${count:-0} + 1 ))
  printf '%s' "$kind" > "$STAGE/$n.kind"
  printf '%s' "$body" > "$STAGE/$n.body"
}

post_stage() {
  local base token biz
  biz="$(read_env BUSINESS_ID)"
  token="$(read_env ROWBOAT_GATEWAY_TOKEN)"
  base="$(read_env WORKER_VERCEL_BASE_URL)"
  base="${base%/}"
  if [[ -z "$biz" || -z "$token" || -z "$base" ]]; then
    log "WARN: missing business id, gateway token, or platform url"
    return 1
  fi
  if ! command -v python3 >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1; then
    log "WARN: python3 or curl missing"
    return 1
  fi
  local payload
  payload="$(STAGE="$STAGE" BIZ="$biz" OBSERVED_AT="${OBSERVED_AT:-}" python3 - <<'PY'
import json, os, pathlib, re
stage = pathlib.Path(os.environ["STAGE"])
events = []
for kind_path in sorted(stage.glob("*.kind"), key=lambda p: int(p.name.split(".")[0])):
    body = kind_path.with_suffix(".body").read_text(errors="replace")
    body = re.sub(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----", "[redacted key]", body)
    body = re.sub(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{8,}", "bearer [redacted]", body)
    events.append({
        "kind": kind_path.read_text(errors="replace").strip(),
        "observedAt": os.environ.get("OBSERVED_AT") or __import__("datetime").datetime.now(__import__("datetime").timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "body": body[:20000],
    })
print(json.dumps({"businessId": os.environ["BIZ"], "events": events}))
PY
)" || { log "WARN: payload build failed"; return 1; }
  curl -fsS --max-time 15 \
    -H "Authorization: Bearer ${token}" \
    -H "Content-Type: application/json" \
    -d "$payload" \
    "${base}/api/vps/box-telemetry" >/dev/null || { log "WARN: telemetry post failed"; return 1; }
}

sample_host() {
  local load1 load5 load15 mem_total mem_avail swap_total swap_free swap_used
  local cpu_pct="unknown" disk="unknown" rx="0" tx="0"
  read -r load1 load5 load15 _ < /proc/loadavg || true
  mem_total="$(awk '/^MemTotal:/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 0)"
  mem_avail="$(awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 0)"
  swap_total="$(awk '/^SwapTotal:/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 0)"
  swap_free="$(awk '/^SwapFree:/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 0)"
  swap_used=$(( ${swap_total:-0} - ${swap_free:-0} ))
  (( swap_used < 0 )) && swap_used=0
  if [[ -r /proc/stat ]]; then
    local nums busy idle prev_busy prev_idle prev_file="/tmp/box-telemetry-cpu"
    # user nice system irq softirq steal, then idle plus iowait. Idle is not busy.
    nums="$(awk 'NR==1 {print $2+$3+$4+$7+$8+$9, $5+$6}' /proc/stat)"
    busy="${nums%% *}"
    idle="${nums##* }"
    if [[ -r "$prev_file" ]]; then
      read -r prev_busy prev_idle < "$prev_file" || true
      local dbusy didle dtotal
      dbusy=$(( ${busy:-0} - ${prev_busy:-0} ))
      didle=$(( ${idle:-0} - ${prev_idle:-0} ))
      dtotal=$(( dbusy + didle ))
      if (( dtotal > 0 && dbusy >= 0 )); then
        cpu_pct=$(( dbusy * 100 / dtotal ))
      fi
    fi
    printf '%s %s\n' "${busy:-0}" "${idle:-0}" > "$prev_file" || true
  fi
  disk="$(df -P / 2>/dev/null | awk 'NR==2 {gsub(/%/,"",$5); print $5}')"
  rx="$(awk '$1 !~ /lo:/ {rx+=$2} END {print rx+0}' /proc/net/dev 2>/dev/null || echo 0)"
  tx="$(awk '$1 !~ /lo:/ {tx+=$10} END {print tx+0}' /proc/net/dev 2>/dev/null || echo 0)"
  add_event host_metrics "$(printf 'load1=%s load5=%s load15=%s cpu_pct=%s mem_total_mb=%s mem_available_mb=%s swap_total_mb=%s swap_used_mb=%s use%%=%s net_rx_bytes=%s net_tx_bytes=%s' \
    "${load1:-}" "${load5:-}" "${load15:-}" "$cpu_pct" "${mem_total:-0}" "${mem_avail:-0}" "${swap_total:-0}" "$swap_used" "${disk:-unknown}" "$rx" "$tx")"
}

sample_containers() {
  command -v docker >/dev/null 2>&1 || { add_event container_stats "docker=unavailable"; return 0; }
  local stats inspect line name count prev state_dir prev_file next_file
  state_dir="/var/lib/ncw-box"
  prev_file="${state_dir}/restart-counts"
  stats="$(docker stats --no-stream --format '{{.Name}} cpu={{.CPUPerc}} mem={{.MemUsage}} net={{.NetIO}} block={{.BlockIO}}' 2>/dev/null | head -c 6000 || true)"
  inspect=""
  next_file="$(mktemp 2>/dev/null || true)"
  mkdir -p "$state_dir" 2>/dev/null || true
  while IFS= read -r name; do
    [[ -n "$name" ]] || continue
    line="$(docker inspect -f '{{.Name}} restart_count={{.RestartCount}} oomkilled={{.State.OOMKilled}} exit_code={{.State.ExitCode}} status={{.State.Status}}' "$name" 2>/dev/null || true)"
    count="$(printf '%s\n' "$line" | sed -n 's/.*restart_count=\([0-9][0-9]*\).*/\1/p' | head -n 1)"
    prev=""
    if [[ -n "$count" && -r "$prev_file" ]]; then
      prev="$(awk -v n="$name" '$1 == n { print $2; exit }' "$prev_file" 2>/dev/null || true)"
    fi
    # A standing restart_count is not a restart. Flag only a rise since the last sample.
    if [[ "$count" =~ ^[0-9]+$ && "$prev" =~ ^[0-9]+$ ]] && [[ "$count" -gt "$prev" ]]; then
      line="${line} restart_count_increased=1"
    fi
    if [[ -n "$next_file" && "$count" =~ ^[0-9]+$ ]]; then
      printf '%s %s\n' "$name" "$count" >> "$next_file" || true
    fi
    inspect="${inspect}${line}"$'\n'
  done < <(docker ps -a --format '{{.Names}}' 2>/dev/null | head -n 20)
  # Hold the new baseline until the POST succeeds. Saving it now would hide
  # the rise from the next sample when curl fails.
  if [[ -n "$next_file" && -s "$next_file" ]]; then
    RESTART_COUNTS_NEXT="$next_file"
  elif [[ -n "$next_file" ]]; then
    rm -f "$next_file"
  fi
  add_event container_stats "$(clip "${stats}"$'\n'"${inspect}" 8000)"
}

sample_docker_events() {
  command -v docker >/dev/null 2>&1 || return 0
  local events
  events="$(timeout 3 docker events --since 90s --until 0s --filter type=container --format '{{.Time}} {{.Action}} {{.Actor.Attributes.name}}' 2>/dev/null | head -c 4000 || true)"
  add_event docker_event "$(clip "$events" 4000)"
}

sample_kernel() {
  local text
  text="$(journalctl -k -p warning --since '2 min ago' -n 40 --no-pager 2>/dev/null | head -c 6000 || true)"
  add_event kernel_ring "$(clip "$text" 6000)"
}

sample_units() {
  local text
  text="$(systemctl --failed --no-legend --plain 2>/dev/null | head -c 2000 || true)"
  add_event unit_failure "$(clip "$text" 2000)"
}

sample_ssh() {
  local text failed accepted
  text="$(journalctl -u ssh -u sshd --since '2 min ago' -n 80 --no-pager 2>/dev/null || true)"
  failed="$(printf '%s\n' "$text" | grep -c -E 'Failed password|Invalid user|authentication failure' || true)"
  accepted="$(printf '%s\n' "$text" | grep -c -E 'Accepted ' || true)"
  if [[ "${failed:-0}" != "0" || "${accepted:-0}" != "0" ]]; then
    add_event ssh_auth "failed=${failed:-0} accepted=${accepted:-0}"
  fi
}

sample_ntp() {
  local synced offset
  synced="$(timedatectl show -p NTPSynchronized --value 2>/dev/null || echo unknown)"
  # timedatectl prints "+12ms" or "-1.5s". Store a signed integer in milliseconds.
  offset="$(timedatectl timesync-status 2>/dev/null | awk -F: '/Offset:/ {
    v=$2
    gsub(/[[:space:]]/, "", v)
    sub(/^\+/, "", v)
    if (v ~ /us$/) { sub(/us$/, "", v); v = int(v / 1000) }
    else if (v ~ /ms$/) { sub(/ms$/, "", v); v = int(v) }
    else if (v ~ /s$/) { sub(/s$/, "", v); v = int(v * 1000) }
    print v
    exit
  }')"
  add_event ntp "ntp_synchronized=${synced:-unknown} offset_ms=${offset:-0}"
}

sample_disk() {
  local use smart io
  use="$(df -P / 2>/dev/null | awk 'NR==2 {print $5}')"
  smart="unknown"
  if command -v smartctl >/dev/null 2>&1; then
    if smartctl -H /dev/sda 2>/dev/null | grep -qi 'PASSED'; then
      smart="pass"
    elif smartctl -H /dev/sda 2>/dev/null | grep -qi 'FAILED'; then
      smart="fail"
    fi
  fi
  io="$(journalctl -k --since '2 min ago' --no-pager 2>/dev/null | grep -c -E 'I/O error|Buffer I/O error' || true)"
  add_event disk_health "use%=${use:-unknown} smart_health=${smart} io_errors=${io:-0}"
}

sample_bridge() {
  command -v docker >/dev/null 2>&1 || return 0
  local name logs
  name="$(docker ps -a --format '{{.Names}}' 2>/dev/null | grep -m1 'voice-bridge' || true)"
  [[ -n "$name" ]] || return 0
  logs="$(docker logs --since 2m --tail 60 "$name" 2>&1 | head -c 8000 || true)"
  add_event bridge_log "$(clip "$logs" 8000)"
}

sample_heartbeat_error() {
  local logf="/var/log/heartbeat-failures.log"
  [[ -f "$logf" ]] || return 0
  local now mtime
  now="$(date +%s)"
  mtime="$(stat -c %Y "$logf" 2>/dev/null || echo 0)"
  (( now - mtime < 180 )) || return 0
  add_event heartbeat_error "$(clip "$(tail -n 20 "$logf" 2>/dev/null || true)" 2000)"
}

boot_report() {
  local prev oom required marker prev_id ended stamp
  stamp="/var/lib/ncw-box/last-boot-report"
  prev_id="$(journalctl --list-boots --no-pager 2>/dev/null | awk '$1=="-1" {print $2}' || true)"
  if [[ -n "$prev_id" && -f "$stamp" && "$(cat "$stamp" 2>/dev/null || true)" == "$prev_id" ]]; then
    SKIP_POST=1
    return 0
  fi
  prev="$(journalctl -b -1 -p err -n 80 --no-pager 2>/dev/null | head -c 8000 || true)"
  oom="$(journalctl -b -1 -k --no-pager 2>/dev/null | grep -E -i 'out of memory|oom-kill|killed process' | head -n 20 || true)"
  required="no"
  [[ -f /var/run/reboot-required ]] && required="yes"
  marker="$(cat /var/lib/ncw-box/last-shutdown 2>/dev/null || true)"
  ended="$(journalctl -b -1 -o short-iso -n 1 --no-pager 2>/dev/null | awk 'NR==1 {print $1}' || true)"
  if [[ -n "$ended" ]]; then
    OBSERVED_AT="$(date -u -d "$ended" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)"
  fi
  if [[ -z "$prev_id" && -z "$oom" && -z "$marker" && -z "$prev" ]]; then
    SKIP_POST=1
    return 0
  fi
  PREV_BOOT_ID="$prev_id"
  add_event boot "$(clip "packages_pending=${required} previous_shutdown=${marker} previous_boot_ended=${OBSERVED_AT} ${oom}" 4000)"
  add_event journal_excerpt "$(clip "$prev" 8000)"
}

shutdown_report() {
  mkdir -p /var/lib/ncw-box
  date -u +%Y-%m-%dT%H:%M:%SZ > /var/lib/ncw-box/last-shutdown || true
  local jobs
  jobs="$(systemctl list-jobs --no-legend 2>/dev/null | head -n 20 || true)"
  add_event shutdown "$(clip "source=systemd-stop jobs=${jobs}" 2000)"
}

if [[ -f /var/log/box-telemetry.log ]]; then
  size="$(wc -c < /var/log/box-telemetry.log 2>/dev/null || echo 0)"
  if [[ "${size:-0}" -gt 2000000 ]]; then
    tail -c 200000 /var/log/box-telemetry.log > /tmp/box-telemetry.log.trunc 2>/dev/null \
      && mv /tmp/box-telemetry.log.trunc /var/log/box-telemetry.log || true
  fi
fi

STAGE="$(mktemp -d)"
case "$MODE" in
  boot) boot_report ;;
  shutdown) shutdown_report ;;
  *)
    sample_kernel || true
    sample_units || true
    sample_ssh || true
    sample_ntp || true
    sample_disk || true
    sample_docker_events || true
    sample_containers || true
    sample_bridge || true
    sample_heartbeat_error || true
    sample_host || true
    ;;
esac
if [[ "$SKIP_POST" != "1" ]]; then
  if post_stage; then
    if [[ -n "$PREV_BOOT_ID" ]]; then
      mkdir -p /var/lib/ncw-box
      printf '%s' "$PREV_BOOT_ID" > /var/lib/ncw-box/last-boot-report || true
    fi
    # The marker was included in this report. Leave it in place and a later
    # crash still looks like that older clean stop.
    if [[ "$MODE" == "boot" ]]; then
      rm -f /var/lib/ncw-box/last-shutdown || true
    fi
    if [[ -n "$RESTART_COUNTS_NEXT" ]]; then
      mkdir -p /var/lib/ncw-box
      mv "$RESTART_COUNTS_NEXT" /var/lib/ncw-box/restart-counts 2>/dev/null || rm -f "$RESTART_COUNTS_NEXT"
      RESTART_COUNTS_NEXT=""
    fi
  fi
fi
if [[ -n "$RESTART_COUNTS_NEXT" ]]; then
  rm -f "$RESTART_COUNTS_NEXT"
fi
exit 0
