---
name: vps-reboot-swap-and-sshd
description: Disk swapfile in fstab, zram unit must not cycle with multi-user.target, and sshd -T needs /run/sshd after reboot.
metadata:
  type: project
---

# Swap and sshd after a VPS reboot

ZRAM is RAM. It is gone at power off. The old `zram-setup.service` was both `After=multi-user.target` and `WantedBy=multi-user.target`, so systemd dropped it as a cycle and swap never came back (BA Fitness, 2026-10-17).

`vps/scripts/ensure-host-persistence.sh` writes a 2G `/swapfile` and the fstab line `/swapfile none swap sw,pri=10 0 0`. Zram is activated at priority 100, above the disk file at 10, so the kernel fills compressed RAM before it pages to disk. Equal priorities round-robin onto the disk while zram still has room. The zram unit, on kvm1 and kvm2, is `WantedBy=swap.target` and `Before=swap.target`. A device that is already `/dev/zram0` does not by itself rewrite that unit: kvm4, kvm8, and BYOS already run `zram-config`, and replacing it with the 4G unit fights that package. `VPS_SIZE` is exported before the script runs, so a first bootstrap of kvm1 or kvm2 still writes the unit. An existing `zram-setup.service` file is updated in place. bootstrap.sh and deploy-client.sh both run the script, so a full client redeploy fixes boxes that were already provisioned. A voice-bridge-only redeploy does not.

`sshd -T` fails with "Missing privilege separation directory: /run/sshd" when that directory was not recreated at boot. The posture probe used to discard stderr, so the check looked like a password-auth failure. The script installs `/etc/tmpfiles.d/sshd-privsep.conf`, and heartbeat.sh creates `/run/sshd` before the probe and keeps the stderr text.

BYOS wipe turns `/swapfile` off, deletes the fstab line, and removes the tmpfiles snippet. It does not `swapoff -a`.
