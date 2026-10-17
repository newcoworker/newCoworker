#!/bin/bash
# Swap and the sshd privilege-separation directory must survive a reboot.
#
# bootstrap.sh calls this on a new box. deploy-client.sh calls it on every
# full client deploy so a box that was provisioned before this script
# existed picks it up without a second bootstrap.
#
# ZRAM lives in RAM, so it is gone at power off. The unit that used to
# bring it back ordered itself After=multi-user.target and was also
# WantedBy=multi-user.target. systemd treats that as a cycle and drops
# the unit, which is why swap was missing after the BA Fitness reboot.
# A disk swapfile listed in fstab is activated by the normal boot swap
# target, and the zram unit is ordered before swap.target instead.
set -euo pipefail

log() { echo "[host-persistence] $*"; }

SWAPFILE=/swapfile
if ! swapon --show=NAME --noheadings 2>/dev/null | grep -qx "$SWAPFILE"; then
  if [[ ! -f "$SWAPFILE" ]]; then
    if ! fallocate -l 2G "$SWAPFILE" 2>/dev/null; then
      dd if=/dev/zero of="$SWAPFILE" bs=1M count=2048 status=none
    fi
  fi
  chmod 600 "$SWAPFILE"
  mkswap "$SWAPFILE"
fi
# pri=10 is below zram (pri=100). Equal priorities make the kernel
# round-robin pages onto the disk while compressed RAM still has room.
swap_prio="$(swapon --show=NAME,PRIO --noheadings 2>/dev/null | awk '$1=="/swapfile" { print $2 }')"
if [[ "$swap_prio" != "10" ]]; then
  if [[ -n "$swap_prio" ]]; then
    swapoff "$SWAPFILE" || true
  fi
  swapon -p 10 "$SWAPFILE"
fi
if [[ ! -f /etc/fstab ]]; then
  touch /etc/fstab
fi
if grep -qE '^/swapfile[[:space:]]' /etc/fstab; then
  if ! grep -qE '^/swapfile[[:space:]].*pri=10([[:space:]]|$)' /etc/fstab; then
    grep -vE '^/swapfile[[:space:]]' /etc/fstab > /tmp/fstab.ncw-swap
    echo '/swapfile none swap sw,pri=10 0 0' >> /tmp/fstab.ncw-swap
    mv /tmp/fstab.ncw-swap /etc/fstab
  fi
else
  echo '/swapfile none swap sw,pri=10 0 0' >> /etc/fstab
fi

write_zram=false
if [[ "${VPS_SIZE:-}" == "kvm1" || "${VPS_SIZE:-}" == "kvm2" ]]; then
  write_zram=true
fi
if [[ -f /etc/systemd/system/zram-setup.service ]]; then
  write_zram=true
fi
if [[ "$write_zram" == "true" ]]; then
  # Ubuntu's zram-config unit and this one both claim /dev/zram0. Whichever
  # starts second fails, and the collector then records unit_failure every
  # minute. Our unit is the one that comes back at pri=100 after reboot.
  systemctl disable --now zram-config.service || true
  DEBIAN_FRONTEND=noninteractive apt-get purge -y zram-config || true
  cat > /etc/systemd/system/zram-setup.service <<'ZRAM_EOF'
[Unit]
Description=ZRAM compressed swap for low-RAM KVM hardware
DefaultDependencies=no
After=systemd-modules-load.service
Before=swap.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/bash -c 'if swapon --show=NAME --noheadings 2>/dev/null | grep -qx /dev/zram0; then exit 0; fi; modprobe zram && echo 1 > /sys/block/zram0/reset && echo lz4 > /sys/block/zram0/comp_algorithm && echo 4G > /sys/block/zram0/disksize && mkswap /dev/zram0 && swapon -p 100 /dev/zram0'

[Install]
WantedBy=swap.target
ZRAM_EOF
  systemctl daemon-reload
  systemctl enable zram-setup.service
  zram_prio="$(swapon --show=NAME,PRIO --noheadings 2>/dev/null | awk '$1=="/dev/zram0" { print $2 }')"
  if [[ "$zram_prio" != "100" ]]; then
    if [[ -n "$zram_prio" ]]; then
      swapoff /dev/zram0 || true
    fi
    swapon -p 100 /dev/zram0 2>/dev/null || systemctl start zram-setup.service || log "WARN: zram-setup did not start"
  fi
  systemctl reset-failed zram-setup.service zram-config.service || true
fi

# sshd -T exits with "Missing privilege separation directory: /run/sshd"
# when that directory was not recreated at boot. The posture probe then
# reports a false failure. tmpfiles.d recreates it on the next boot.
mkdir -p /etc/tmpfiles.d /run/sshd
chmod 0755 /run/sshd
echo 'd /run/sshd 0755 root root -' > /etc/tmpfiles.d/sshd-privsep.conf
if command -v systemd-tmpfiles >/dev/null 2>&1; then
  systemd-tmpfiles --create /etc/tmpfiles.d/sshd-privsep.conf || true
fi

log "swapfile is in fstab and /run/sshd is persistent"
