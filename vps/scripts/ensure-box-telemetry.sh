#!/bin/bash
# Journald across reboots, a boot reporter, a shutdown note, and the
# per-minute collector. bootstrap.sh and deploy-client.sh both call this.
# A voice-bridge-only redeploy does not.
set -u

log() { echo "[box-telemetry-install] $*"; }

hb="$(ls -d /opt/*/scripts/heartbeat.sh 2>/dev/null | head -n 1 || true)"
if [[ -z "$hb" ]]; then
  log "WARN: heartbeat.sh is not installed, so the telemetry cron was not scheduled"
  exit 0
fi
dest="$(dirname "$hb")"
src="$(cd "$(dirname "$0")" && pwd)/box-telemetry.sh"
if [[ ! -f "$src" ]]; then
  log "WARN: ${src} missing"
  exit 0
fi
install -m 0755 "$src" "$dest/box-telemetry.sh"

journal_conf="/etc/systemd/journald.conf.d/ncw-journal.conf"
mkdir -p /etc/systemd/journald.conf.d /var/log/journal
new_conf='[Journal]
Storage=persistent
Compress=yes
SystemMaxUse=200M
SystemMaxFileSize=25M
MaxRetentionSec=30day
'
# Command substitution drops trailing newlines on both sides. Comparing the
# raw assignment kept a newline the file did not have, so journald restarted
# on every deploy.
want_cmp="$(printf '%s' "$new_conf")"
have_cmp=""
[[ -f "$journal_conf" ]] && have_cmp="$(cat "$journal_conf" 2>/dev/null || true)"
if [[ "$have_cmp" != "$want_cmp" ]]; then
  printf '%s\n' "$want_cmp" > "$journal_conf"
  if command -v systemd-tmpfiles >/dev/null 2>&1; then
    systemd-tmpfiles --create --prefix /var/log/journal || true
  fi
  systemctl restart systemd-journald || log "WARN: journald did not restart"
fi

cat > /etc/systemd/system/ncw-box-boot.service <<EOF
[Unit]
Description=Report why this box booted
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=${dest}/box-telemetry.sh boot
TimeoutStartSec=30

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/ncw-box-shutdown.service <<EOF
[Unit]
Description=Record why this box is stopping
DefaultDependencies=no
Before=shutdown.target reboot.target halt.target

[Service]
Type=oneshot
ExecStart=/bin/true
ExecStop=${dest}/box-telemetry.sh shutdown
TimeoutStopSec=15
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload || true
systemctl enable ncw-box-boot.service || log "WARN: boot reporter was not enabled"
systemctl enable ncw-box-shutdown.service || log "WARN: shutdown reporter was not enabled"
# ExecStop runs on halt only after the unit has been started. Enable alone
# leaves the first reboot with no shutdown note.
systemctl start ncw-box-shutdown.service || log "WARN: shutdown reporter was not started"
systemctl start ncw-box-boot.service || true

(crontab -l 2>/dev/null || true) | grep -v 'box-telemetry.sh' | {
  cat
  echo "* * * * * ${dest}/box-telemetry.sh sample >> /var/log/box-telemetry.log 2>&1"
} | crontab - || log "WARN: telemetry cron was not installed"

log "journald is persistent and box telemetry is scheduled"
