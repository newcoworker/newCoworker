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
    const unitStart = persist.indexOf("[Unit]");
    const unit = persist.slice(unitStart, persist.indexOf("ZRAM_EOF", unitStart));
    expect(unit).toContain("WantedBy=swap.target");
    expect(unit).toContain("Before=swap.target");
    expect(unit).not.toContain("After=multi-user.target");
    expect(unit).not.toContain("WantedBy=multi-user.target");
    expect(persist).toContain("d /run/sshd 0755 root root -");
    expect(bootstrap).toContain("ensure-host-persistence.sh");
    expect(bootstrap).not.toContain("After=multi-user.target");
    expect(deploy).toContain("ensure-host-persistence.sh");
  });

  it("creates /run/sshd and keeps the sshd -T error instead of hiding it", () => {
    expect(heartbeat).toContain("mkdir -p /run/sshd");
    expect(heartbeat).toContain("sshd -T >/tmp/sshd-T.out 2>/tmp/sshd-T.err");
    expect(heartbeat).not.toContain("sshd -T 2>/dev/null");
    expect(heartbeat).toContain("sshd -T probe failed");
  });
});
