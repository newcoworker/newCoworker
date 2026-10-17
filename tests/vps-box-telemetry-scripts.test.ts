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
    const lock = collector.slice(collector.indexOf("take_sample_lock()"), collector.indexOf("read_env()"));
    const flock = lock.indexOf("flock -n 9");
    expect(lock).toContain('"$MODE" == "boot"');
    expect(flock).toBeGreaterThan(lock.indexOf("boot"));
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
    expect(collector).toContain('prev_file="${state_dir}/restart-counts"');
    expect(collector).toContain("restart_count_increased=1");
    const containers = collector.slice(
      collector.indexOf("sample_containers()"),
      collector.indexOf("sample_docker_events()")
    );
    expect(containers).toContain('RESTART_COUNTS_NEXT="$next_file"');
    expect(containers).not.toContain("mv ");
    const posted = collector.slice(collector.indexOf("post_stage; then"));
    expect(posted).toContain("commit_seen");
    expect(posted).toContain('mv "$RESTART_COUNTS_NEXT" /var/lib/ncw-box/restart-counts');
    expect(posted).toContain('rm -f "$RESTART_COUNTS_NEXT"');
  });

  it("returns the box POST before the Hostinger snapshot", () => {
    const route = source("src/app/api/vps/box-telemetry/route.ts");
    const afterAt = route.indexOf("after(async () => {");
    const sweepAt = route.indexOf("await runHostingerHistorySweep");
    const respondAt = route.indexOf("return successResponse(saved)");
    expect(afterAt).toBeGreaterThan(-1);
    expect(sweepAt).toBeGreaterThan(afterAt);
    expect(respondAt).toBeGreaterThan(sweepAt);
    expect(route).toContain("export const maxDuration = 60");
    expect(route).not.toContain("...saved, hostinger");
  });

  it("restarts journald only when the file changed, and starts the shutdown unit", () => {
    expect(install).toContain('want_cmp="$(printf \'%s\' "$new_conf")"');
    expect(install).toContain('have_cmp="$(cat "$journal_conf"');
    expect(install).toContain("systemctl start ncw-box-shutdown.service");
  });
});
