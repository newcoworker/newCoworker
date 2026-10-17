import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const script = join(__dirname, "../vps/scripts/box-telemetry.sh");

function bash(body: string): string {
  const seen = mkdtempSync(join(tmpdir(), "ncw-seen-"));
  const stage = mkdtempSync(join(tmpdir(), "ncw-stage-"));
  const program = `
set +e
export BOX_TELEMETRY_SOURCE_ONLY=1
export BOX_TELEMETRY_SEEN_DIR='${seen}'
export STAGE='${stage}'
export MODE=sample
source '${script}'
STAGE='${stage}'
MODE=sample
${body}
`;
  return execFileSync("bash", ["-c", program], { encoding: "utf8" });
}

const host = (swap: number, extra = "cpu_pct=2 mem_available_mb=4300 use%=24 load1=0.2 net_rx_bytes=10 net_tx_bytes=20 swap_used_mb=0") =>
  `load1=0.20 load5=0.00 load15=0.00 ${extra} swap_total_mb=${swap}`;

describe("box telemetry emit decisions", () => {
  it("stores a snapshot on change and again after 15 minutes, not every minute", () => {
    const out = bash(`
body='${host(6143)}'
BOX_TELEMETRY_NOW=1000000
if should_emit host_metrics "$body"; then echo first; else echo skip1; fi
commit_seen
BOX_TELEMETRY_NOW=1000060
if should_emit host_metrics "$body"; then echo minute; else echo skip2; fi
BOX_TELEMETRY_NOW=1000899
if should_emit host_metrics "$body"; then echo early; else echo skip3; fi
BOX_TELEMETRY_NOW=1000900
if should_emit host_metrics "$body"; then echo quarter; else echo skip4; fi
commit_seen
BOX_TELEMETRY_NOW=1000901
if should_emit host_metrics '${host(2047)}'; then echo swap; else echo skip5; fi
`);
    expect(out.trim().split("\n")).toEqual(["first", "skip2", "skip3", "quarter", "swap"]);
  });

  it("ignores byte counters and small cpu noise, and keeps a container restart", () => {
    const out = bash(`
BOX_TELEMETRY_NOW=2000000
a='load1=0.10 cpu_pct=3 mem_available_mb=4000 use%=20 swap_total_mb=6143 swap_used_mb=0 net_rx_bytes=1 net_tx_bytes=2'
b='load1=0.40 cpu_pct=20 mem_available_mb=4090 use%=20 swap_total_mb=6143 swap_used_mb=10 net_rx_bytes=999 net_tx_bytes=888'
if should_emit host_metrics "$a"; then echo first; fi
commit_seen
if should_emit host_metrics "$b"; then echo noise; else echo quiet; fi
c1='voice-bridge cpu=1.2% mem=10MiB net=1B block=2B
/voice-bridge restart_count=1 oomkilled=false status=running'
c2='voice-bridge cpu=80% mem=400MiB net=9GB block=8GB
/voice-bridge restart_count=1 oomkilled=false status=running'
c3='voice-bridge cpu=80% mem=400MiB net=9GB block=8GB
/voice-bridge restart_count=2 oomkilled=false status=running restart_count_increased=1'
if should_emit container_stats "$c1"; then echo c1; fi
commit_seen
if should_emit container_stats "$c2"; then echo c2; else echo cquiet; fi
if should_emit container_stats "$c3"; then echo c3; fi
`);
    expect(out.trim().split("\n")).toEqual(["first", "quiet", "c1", "cquiet", "c3"]);
  });

  it("emits a repeated error once, again when it changes, and again after it clears", () => {
    const out = bash(`
BOX_TELEMETRY_NOW=3000000
line='zram-setup.service loaded failed failed'
if should_emit unit_failure "$line"; then echo once; fi
commit_seen
if should_emit unit_failure "$line"; then echo again; else echo held; fi
if should_emit unit_failure "$line extra"; then echo changed; fi
commit_seen
note_quiet unit_failure
commit_seen
if should_emit unit_failure "$line extra"; then echo returned; else echo stuck; fi
`);
    expect(out.trim().split("\n")).toEqual(["once", "held", "changed", "returned"]);
  });

  it("always records boot and shutdown, including a repeated body", () => {
    const out = bash(`
BOX_TELEMETRY_NOW=4000000
MODE=boot
add_event boot 'previous_shutdown='
add_event boot 'previous_shutdown='
MODE=shutdown
add_event shutdown 'source=systemd-stop'
find "$STAGE" -name '*.kind' | wc -l | tr -d ' '
`);
    expect(out.trim()).toBe("3");
  });
});
