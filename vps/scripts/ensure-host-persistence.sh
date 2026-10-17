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
  # Ubuntu's zram-config unit and this one both claim /dev/zram0. On
  # 2026-10-17 Amy's box (VM 1863856) rebooted with both units failed, and
  # swap fell from 6143 MB (4G zram + the 2G file) to 2047 MB. The disk
  # file in fstab came back. zram did not: the loser of the disksize race
  # leaves the device busy, the winner's oneshot has already exited, and
  # neither swap survives. Mask and purge zram-config so only this unit
  # runs. ExecStart leaves an already-swapping zram0 alone, and otherwise
  # swapoff, reset, and retry, because a single && chain dies on the first
  # busy reset.
  #
  # zram.ko is in linux-modules-extra, not linux-modules. Hostinger's
  # image tracks linux-image-virtual, so an unattended kernel upgrade
  # installs the new image without the extra package. After the same
  # reboot the box was on 6.8.0-147-generic, modprobe said "Module zram
  # not found", and swap stayed at the 2G file. Do not install
  # linux-image-generic to pull the module: that package also depends
  # on linux-firmware (hundreds of MB). The helper installs
  # linux-modules-extra for every installed kernel that is missing
  # zram.ko, then starts the unit. The hourly cron repeats that after
  # a later kernel upgrade, including one that already rebooted, so
  # swap comes back without another reboot. Automatic-Reboot is off
  # on these images, and a full client deploy may not land first.
  systemctl disable --now zram-config.service || true
  systemctl mask --now zram-config.service || true
  DEBIAN_FRONTEND=noninteractive apt-get purge -y zram-config || true
  mkdir -p /etc/modules-load.d
  echo zram > /etc/modules-load.d/ncw-zram.conf
  cat > /etc/systemd/system/zram-setup.service <<'ZRAM_EOF'
[Unit]
Description=ZRAM compressed swap for low-RAM KVM hardware
DefaultDependencies=no
After=systemd-modules-load.service
Before=swap.target
Conflicts=zram-config.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/bash -c 'if swapon --show=NAME --noheadings 2>/dev/null | grep -qx /dev/zram0; then exit 0; fi; modprobe zram || exit 1; i=0; while [ "$i" -lt 3 ]; do i=$((i+1)); swapoff /dev/zram0 2>/dev/null || true; echo 1 > /sys/block/zram0/reset && echo lz4 > /sys/block/zram0/comp_algorithm && echo 4G > /sys/block/zram0/disksize && mkswap /dev/zram0 && swapon -p 100 /dev/zram0 && exit 0; sleep 1; done; exit 1'

[Install]
WantedBy=swap.target
ZRAM_EOF
  systemctl daemon-reload
  systemctl reset-failed zram-setup.service zram-config.service || true
  systemctl enable zram-setup.service
  cat > /usr/local/sbin/ncw-ensure-zram-module <<'ZRAM_MOD_EOF'
#!/bin/bash
# Install linux-modules-extra for any installed kernel that has no
# zram.ko, then start zram if it is not already swapping. Safe to run
# every hour: once the module is present this only walks /lib/modules.
set -euo pipefail
# cron.d jobs get PATH=/usr/bin:/bin. dpkg then refuses to install
# because ldconfig and start-stop-daemon live in /usr/sbin, and swapon
# is there too, so the hourly heal would neither install the module
# nor see an existing zram device.
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
log() { echo "[zram-module] $*"; }
APT_LOCK=(-o DPkg::Lock::Timeout=300)
updated=0
shopt -s nullglob
for dir in /lib/modules/*; do
  ver="$(basename "$dir")"
  if find "$dir" -name 'zram.ko*' -print -quit | grep -q .; then
    continue
  fi
  if [[ "$updated" -eq 0 ]]; then
    apt-get "${APT_LOCK[@]}" update -qq || log "WARN: apt-get update failed"
    updated=1
  fi
  if ! apt-cache show "linux-modules-extra-${ver}" >/dev/null 2>&1; then
    log "WARN: no linux-modules-extra-${ver} in the apt cache"
    continue
  fi
  DEBIAN_FRONTEND=noninteractive apt-get "${APT_LOCK[@]}" install -y "linux-modules-extra-${ver}" \
    || log "WARN: linux-modules-extra-${ver} did not install"
done
if ! swapon --show=NAME --noheadings 2>/dev/null | grep -qx /dev/zram0; then
  if systemctl is-enabled --quiet zram-setup.service; then
    systemctl reset-failed zram-setup.service || true
    systemctl start zram-setup.service || log "WARN: zram-setup did not start"
  fi
fi
ZRAM_MOD_EOF
  chmod 0755 /usr/local/sbin/ncw-ensure-zram-module
  echo '17 * * * * root /usr/local/sbin/ncw-ensure-zram-module' > /etc/cron.d/ncw-zram-module
  chmod 0644 /etc/cron.d/ncw-zram-module
  /usr/local/sbin/ncw-ensure-zram-module || log "WARN: zram module ensure failed"
  zram_prio="$(swapon --show=NAME,PRIO --noheadings 2>/dev/null | awk '$1=="/dev/zram0" { print $2 }')"
  if [[ "$zram_prio" != "100" ]]; then
    if [[ -n "$zram_prio" ]]; then
      swapoff /dev/zram0 || true
    fi
    swapon -p 100 /dev/zram0 2>/dev/null || systemctl start zram-setup.service || log "WARN: zram-setup did not start"
  fi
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
