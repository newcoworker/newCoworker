import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..");

function source(rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

describe("box telemetry collector", () => {
  const collector = source("vps/scripts/box-telemetry.sh");
  const install = source("vps/scripts/ensure-box-telemetry.sh");

  it("lets boot and shutdown run while a sample holds the lock", () => {
    const gate = collector.indexOf('if [[ "$MODE" != "boot" && "$MODE" != "shutdown" ]]; then');
    const flock = collector.indexOf("flock -n 9");
    expect(gate).toBeGreaterThan(-1);
    expect(flock).toBeGreaterThan(gate);
    const post = collector.slice(collector.indexOf("post_stage()"), collector.indexOf("sample_host()"));
    expect(post).toContain("return 1");
    expect(post).not.toContain("return 0");
  });

  it("counts CPU busy time without idle, and stores a signed NTP offset", () => {
    expect(collector).toContain("$2+$3+$4+$7+$8+$9, $5+$6");
    expect(collector).not.toContain("$2+$3+$4+$5+$6+$7+$8");
    expect(collector).toContain('sub(/^\\+/, "", v)');
    expect(collector).toContain("v = int(v * 1000)");
    expect(collector).toContain("previous_boot_ended=");
    expect(collector).toContain("rm -f /var/lib/ncw-box/last-shutdown");
  });

  it("restarts journald only when the file changed, and starts the shutdown unit", () => {
    expect(install).toContain('want_cmp="$(printf \'%s\' "$new_conf")"');
    expect(install).toContain('have_cmp="$(cat "$journal_conf"');
    expect(install).toContain("systemctl start ncw-box-shutdown.service");
  });
});
