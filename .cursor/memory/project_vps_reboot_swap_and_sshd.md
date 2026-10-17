---
name: vps-reboot-swap-and-sshd
description: Disk swapfile in fstab, zram unit must not cycle with multi-user.target, and sshd -T needs /run/sshd after reboot.
metadata:
  type: project
---

# Swap and sshd after a VPS reboot

ZRAM is RAM. It is gone at power off. The old `zram-setup.service` was both `After=multi-user.target` and `WantedBy=multi-user.target`, so systemd dropped it as a cycle and swap never came back (BA Fitness, 2026-10-17).

`vps/scripts/ensure-host-persistence.sh` writes a 2G `/swapfile` and the fstab line `/swapfile none swap sw,pri=10 0 0`. Zram is activated at priority 100, above the disk file at 10, so the kernel fills compressed RAM before it pages to disk. Equal priorities round-robin onto the disk while zram still has room. The zram unit, on kvm1 and kvm2, is `WantedBy=swap.target` and `Before=swap.target`. `bootstrap.sh` does not install Ubuntu's `zram-config` package. That package and `zram-setup.service` both claim `/dev/zram0`, and whichever starts second fails every minute (`unit_failure` rows for both units). The persistence script disables and purges `zram-config`, then `systemctl reset-failed` on both unit names. ExecStart exits 0 when `/dev/zram0` is already swapping. Otherwise it runs `modprobe zram`, writes `1` to the reset sysfs, sets lz4 and 4G, `mkswap`, and `swapon -p 100`. The disk swapfile line in fstab stays. `VPS_SIZE` is exported before the script runs, so a first bootstrap of kvm1 or kvm2 still writes the unit. An existing `zram-setup.service` file is updated in place. bootstrap.sh and deploy-client.sh both run the script, so a full client redeploy fixes boxes that were already provisioned. A voice-bridge-only redeploy does not.

`sshd -T` fails with "Missing privilege separation directory: /run/sshd" when that directory was not recreated at boot. The posture probe used to discard stderr, so the check looked like a password-auth failure. The script installs `/etc/tmpfiles.d/sshd-privsep.conf`, and heartbeat.sh creates `/run/sshd` before the probe and keeps the stderr text.

BYOS wipe turns `/swapfile` off, deletes the fstab line, and removes the tmpfiles snippet. It does not `swapoff -a`.
