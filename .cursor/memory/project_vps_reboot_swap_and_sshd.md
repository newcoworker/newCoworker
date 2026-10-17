---
name: vps-reboot-swap-and-sshd
description: Disk swapfile in fstab, zram unit must not cycle with multi-user.target, and sshd -T needs /run/sshd after reboot.
metadata:
  type: project
---

# Swap and sshd after a VPS reboot

ZRAM is RAM. It is gone at power off. The old `zram-setup.service` was both `After=multi-user.target` and `WantedBy=multi-user.target`, so systemd dropped it as a cycle and swap never came back (BA Fitness, 2026-10-17).

`vps/scripts/ensure-host-persistence.sh` writes a 2G `/swapfile` and the fstab line `/swapfile none swap sw,pri=10 0 0`. Zram is activated at priority 100, above the disk file at 10, so the kernel fills compressed RAM before it pages to disk. Equal priorities round-robin onto the disk while zram still has room. The zram unit, on kvm1 and kvm2, is `WantedBy=swap.target` and `Before=swap.target`. `bootstrap.sh` does not install Ubuntu's `zram-config` package. That package and `zram-setup.service` both claim `/dev/zram0`. On 2026-10-17 Amy (business `621a5b0d-c2ad-449f-9d74-9d50e7b27fa3`, VM 1863856) rebooted at 20:54 UTC and swap fell from 6143 MB to 2047 MB: the fstab file came back, both units failed, and zram did not. A single `&&` reset dies when the other unit has the device busy. The persistence script disables, masks, and purges `zram-config` (`Conflicts=zram-config.service` on the unit), loads `zram` from `/etc/modules-load.d/ncw-zram.conf`, then `systemctl reset-failed` on both unit names before it starts the unit. ExecStart exits 0 when `/dev/zram0` is already swapping. Otherwise it `swapoff`, writes `1` to the reset sysfs, and retries that chain three times (lz4, 4G, `mkswap`, `swapon -p 100`). The disk swapfile line in fstab stays. `VPS_SIZE` is exported before the script runs, so a first bootstrap of kvm1 or kvm2 still writes the unit. An existing `zram-setup.service` file is updated in place. bootstrap.sh and deploy-client.sh both run the script, so a full client redeploy fixes boxes that were already provisioned. A voice-bridge-only redeploy does not. Do not reboot a customer box just to test this: the script starts the unit when the priority is not 100.

`sshd -T` fails with "Missing privilege separation directory: /run/sshd" when that directory was not recreated at boot. The posture probe used to discard stderr, so the check looked like a password-auth failure. The script installs `/etc/tmpfiles.d/sshd-privsep.conf`, and heartbeat.sh creates `/run/sshd` before the probe and keeps the stderr text.

BYOS wipe turns `/swapfile` off, deletes the fstab line, and removes the tmpfiles snippet. It does not `swapoff -a`.
