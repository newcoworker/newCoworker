import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..");

function source(rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

describe("host persistence across reboot", () => {
  const persist = source("vps/scripts/ensure-host-persistence.sh");
  const bootstrap = source("vps/scripts/bootstrap.sh");
  const deploy = source("vps/scripts/deploy-client.sh");
  const heartbeat = source("vps/scripts/heartbeat.sh");

  it("puts a swapfile in fstab and does not cycle the zram unit", () => {
    expect(persist).toContain("/swapfile none swap sw,pri=10 0 0");
    expect(persist).toContain("swapon -p 10");
    expect(persist).toContain("swapon -p 100 /dev/zram0");
    expect(bootstrap).toContain("swapon -p 100 /dev/zram0");
    expect(bootstrap).toContain("export VPS_SIZE");
    expect(deploy).toContain("export VPS_SIZE");
    expect(persist).not.toContain("grep -qx '/dev/zram0'");
    const zramBlock = persist.slice(persist.indexOf("write_zram=false"), persist.indexOf("cat > /etc/systemd/system/zram-setup.service"));
    expect(zramBlock).not.toContain("grep -qx");
    expect(zramBlock).toContain("systemctl disable --now zram-config.service || true");
    expect(zramBlock).toContain("systemctl mask --now zram-config.service || true");
    expect(zramBlock).toContain("apt-get purge -y zram-config || true");
    expect(zramBlock).toContain("echo zram > /etc/modules-load.d/ncw-zram.conf");
    const unitStart = persist.indexOf("[Unit]");
    const unit = persist.slice(unitStart, persist.indexOf("ZRAM_EOF", unitStart));
    expect(unit).toContain("WantedBy=swap.target");
    expect(unit).toContain("Before=swap.target");
    expect(unit).toContain("Conflicts=zram-config.service");
    expect(unit).not.toContain("After=multi-user.target");
    expect(unit).not.toContain("WantedBy=multi-user.target");
    expect(persist).toContain("d /run/sshd 0755 root root -");
    expect(bootstrap).toContain("ensure-host-persistence.sh");
    expect(bootstrap).not.toContain("After=multi-user.target");
    expect(deploy).toContain("ensure-host-persistence.sh");
    const apt = bootstrap
      .split("\n")
      .find((line) => line.includes("apt-get") && line.includes("install") && line.includes("fail2ban"));
    expect(apt).toBeDefined();
    expect(apt).not.toContain("zram-config");
    const serviceStart = persist.indexOf("[Service]");
    const exec = persist.slice(serviceStart, persist.indexOf("[Install]", serviceStart));
    expect(exec).toContain("exit 0");
    expect(exec).toContain("grep -qx /dev/zram0");
    expect(exec).toContain("modprobe zram || exit 1");
    expect(exec).toContain("echo 1 > /sys/block/zram0/reset");
    expect(exec).toContain("comp_algorithm");
    expect(exec).toContain("disksize");
    expect(exec).toContain("mkswap /dev/zram0");
    expect(exec).toContain("swapon -p 100 /dev/zram0");
    expect(exec).toContain("swapoff /dev/zram0");
    expect(exec).toContain('while [ "$i" -lt 3 ]');
    expect(persist).toContain("systemctl reset-failed zram-setup.service zram-config.service || true");
    const resetAt = persist.indexOf("systemctl reset-failed zram-setup.service");
    const helperWrite = persist.indexOf("cat > /usr/local/sbin/ncw-ensure-zram-module");
    const helperRun = persist.indexOf("\n  /usr/local/sbin/ncw-ensure-zram-module");
    const activateAt = persist.indexOf(
      "swapon -p 100 /dev/zram0 2>/dev/null || systemctl start zram-setup.service"
    );
    expect(resetAt).toBeGreaterThan(-1);
    expect(helperWrite).toBeGreaterThan(resetAt);
    expect(helperRun).toBeGreaterThan(helperWrite);
    expect(activateAt).toBeGreaterThan(helperRun);
    const helperStart = persist.indexOf("<<'ZRAM_MOD_EOF'");
    const helperEnd = persist.indexOf("\nZRAM_MOD_EOF", helperStart);
    const helper = persist.slice(helperStart, helperEnd);
    expect(helper).toContain(
      "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    );
    expect(persist).toContain('linux-modules-extra-${ver}');
    expect(persist).toContain("DPkg::Lock::Timeout=300");
    expect(persist).toContain("/etc/cron.d/ncw-zram-module");
    expect(persist).toContain("17 * * * * root /usr/local/sbin/ncw-ensure-zram-module");
    expect(bootstrap).toContain('linux-modules-extra-$(uname -r)');
  });

  it("creates /run/sshd and keeps the sshd -T error instead of hiding it", () => {
    expect(heartbeat).toContain("mkdir -p /run/sshd");
    expect(heartbeat).toContain("sshd -T >/tmp/sshd-T.out 2>/tmp/sshd-T.err");
    expect(heartbeat).not.toContain("sshd -T 2>/dev/null");
    expect(heartbeat).toContain("sshd -T probe failed");
  });
});
