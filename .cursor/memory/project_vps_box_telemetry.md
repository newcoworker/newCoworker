---
name: vps-box-telemetry
description: Per-box telemetry in vps_box_events, 30 days, redacted, admin timeline, likely-cause line. Full client redeploy for the collector.
metadata:
  type: project
---

# Box telemetry

`vps_box_events` is central, service-role only, privacy exempt, and not a residency moved table. Inserts prune rows older than 30 days. Bodies are redacted again on the server (private keys, bearer tokens, and assignment-shaped secrets).

The box ships once a minute through `POST /api/vps/box-telemetry` (gateway token, same as posture): host CPU, memory, swap, disk, and network; per-container stats; docker events; kernel warnings; failed units; ssh auth counts; NTP offset; disk use and SMART; voice-bridge logs; recent heartbeat failures. `vps/scripts/ensure-box-telemetry.sh` turns on persistent journald, enables `ncw-box-boot.service` and `ncw-box-shutdown.service`, and installs the cron. A boot report is sent once per previous boot id, stamped only after the POST succeeds, with `observed_at` at the end of that boot. The body records `previous_boot_ended`, and `last-shutdown` is removed after that POST so a later crash does not reuse the old stop time. A `boot` or `shutdown` row in the window is a reboot. The words reboot or `reboot_required` in some other row are not.

Hostinger action history, VM state, and the VM fact line (cpu count, memory, disk, bandwidth, plan, no IP) are written by `POST /api/internal/vps-box-history` every 5 minutes and, best effort, by the box POST when that tenant's last snapshot is older than 5 minutes. Each sweep takes the 8 stalest due boxes, not the first 8 in list order. The Hostinger client has no metrics time series. The on-box samples are the per-minute series.

A Hostinger power word is read from the `hostinger_actions` body only, and only when that action line has an `at=` timestamp inside the 6-hour cause window. A missing time, or an old provision start that is still in the latest action list, does not count. A docker `start` or `restart` in the same window is not a VM power action.

Alert emails get a `Likely cause:` line from the last 6 hours of rows. Minute samples (host metrics, container stats, NTP, disk health, bridge logs) are not that window. Boot and shutdown rows have their own limit. Hostinger state is not in that limit: actions are a separate short query, and the duplicate metrics row is not written. SSH, failed units, and docker events keep only a short recent tail. Kernel OOM, panic, and I/O lines are queried across the whole window. The admin card shows 7 days of boots, but its cause line uses the same 6 hours. It spreads two hours of host samples instead of showing only the newest handful. The box POST returns as soon as the rows are stored. The Hostinger snapshot runs after that response, so a slow VM read cannot burn the collector's 15 second curl and skip the boot stamp. `restart_count_increased` is written only when Docker's RestartCount rose since the last sample, and the new baseline is saved only after that POST succeeds. A standing count is not a restart. The phrase is queried across the 6-hour cause window, not only the newest snapshot rows, because the bridge is not stale until five minutes of silence. Empty evidence says none has been shipped yet. The collector stores CPU busy time without idle, posts a boot id only after curl succeeds, and starts the shutdown unit so its stop hook runs. NTP offsets are stored as signed milliseconds.

The collector is `vps/scripts`. Existing boxes need a full client redeploy (`deploy-client`). `redeploy-voice-bridge.ts --all` and `update-all-vps.ts` do not install it. The Hostinger cron does not need a box redeploy. New provisions get the collector from `bootstrap.sh`.
