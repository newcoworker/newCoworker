import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The Vercel Deploy job runs e2e-gate.sh before it builds. A non-success
 * Cursor Bugbot used to keep that job closed. Loupe SUCCESS plus zero
 * unresolved threads is now enough to stop treating Bugbot as a blocker,
 * which is what lets mergeStateStatus go CLEAN on the fallback path.
 */

const SCRIPT = join(__dirname, "..", ".github", "scripts", "e2e-gate.sh");
const SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const REPO = "owner/repo";

const sandboxes: string[] = [];
afterEach(() => {
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSandbox(): { dir: string; bin: string } {
  const dir = mkdtempSync(join(tmpdir(), "e2e-gate-"));
  sandboxes.push(dir);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const gh = `#!/usr/bin/env bash
set -euo pipefail
jq_filter=""
next_is_jq=0
endpoint=""
for a in "$@"; do
  if [ "$next_is_jq" = 1 ]; then jq_filter="$a"; next_is_jq=0; continue; fi
  case "$a" in
    --jq|-q) next_is_jq=1 ;;
    graphql) endpoint="graphql" ;;
    repos/*) endpoint="$a" ;;
  esac
done

apply_jq() {
  local raw="$1"
  if [ -n "$jq_filter" ]; then
    jq -r "$jq_filter" <<<"$raw"
  else
    printf '%s' "$raw"
  fi
}

if [ "\$endpoint" = "graphql" ]; then
  apply_jq "\$(cat "$STUB_DIR/graphql.json")"
  exit 0
fi
if [[ "\$endpoint" == *"/check-runs" ]]; then
  apply_jq "\$(cat "$STUB_DIR/check-runs.json")"
  exit 0
fi
if [[ "\$endpoint" == *"/status" ]]; then
  apply_jq "\$(cat "$STUB_DIR/status.json")"
  exit 0
fi
echo "unhandled gh invocation: $*" >&2
exit 1
`;
  writeFileSync(join(bin, "gh"), gh);
  chmodSync(join(bin, "gh"), 0o755);
  return { dir, bin };
}

function writeJson(dir: string, name: string, value: unknown) {
  writeFileSync(join(dir, name), JSON.stringify(value));
}

type CheckRun = {
  name: string;
  status: string;
  conclusion: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  id?: number;
};

function seed(dir: string, checks: Array<CheckRun>, unresolved = false) {
  writeJson(dir, "check-runs.json", { check_runs: checks });
  writeJson(dir, "status.json", { statuses: [], state: "success", total_count: 0 });
  writeJson(dir, "graphql.json", {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: { nodes: [{ isResolved: !unresolved }] }
        }
      }
    }
  });
}

function run(dir: string, bin: string): { status: number | null; out: string } {
  const res = spawnSync("bash", [SCRIPT], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      STUB_DIR: dir,
      GH_TOKEN: "test-token",
      REPO,
      SHA,
      PR: "7",
      GATE_TIMEOUT_MINS: "0",
      POLL_SECONDS: "0"
    }
  });
  return { status: res.status, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

const tests = { name: "Tests", status: "completed", conclusion: "success" };
const bugbot = (conclusion: string | null, status = "completed") => ({
  name: "Cursor Bugbot",
  status,
  conclusion
});
const lupe = (conclusion: string, status = "completed") => ({ name: "lupe", status, conclusion });

describe("e2e-gate.sh Loupe fallback", () => {
  it("opens when Bugbot and every other check succeeded", () => {
    const sb = makeSandbox();
    seed(sb.dir, [tests, bugbot("success"), { name: "lupe-bugbot-wake", status: "completed", conclusion: "skipped" }]);
    const res = run(sb.dir, sb.bin);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/gate open/);
  });

  it("polls a non-success Bugbot instead of failing the deploy before Loupe can finish", () => {
    for (const conclusion of ["neutral", "failure", "cancelled", "skipped"]) {
      const sb = makeSandbox();
      seed(sb.dir, [tests, bugbot(conclusion)]);
      const res = run(sb.dir, sb.bin);
      expect(res.status, conclusion).toBe(1);
      expect(res.out, conclusion).toMatch(/timed out/);
      expect(res.out, conclusion).toMatch(/Cursor Bugbot/);
      expect(res.out, conclusion).not.toMatch(/check\(s\) failed/);
    }
  });

  it("opens when Bugbot is not SUCCESS, lupe succeeded, and threads are resolved", () => {
    for (const conclusion of ["neutral", "failure", "timed_out"]) {
      const sb = makeSandbox();
      seed(sb.dir, [tests, bugbot(conclusion), lupe("success")]);
      const res = run(sb.dir, sb.bin);
      expect(res.status, conclusion).toBe(0);
      expect(res.out, conclusion).toMatch(/gate open/);
    }
  });

  it("stays closed when Loupe succeeded but a review thread is unresolved", () => {
    const sb = makeSandbox();
    seed(sb.dir, [tests, bugbot("neutral"), lupe("success")], true);
    const res = run(sb.dir, sb.bin);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/unresolved review thread/);
  });

  it("opens when the nightly suite failed, because that suite is not a PR bar", () => {
    const sb = makeSandbox();
    seed(sb.dir, [
      tests,
      bugbot("success"),
      { name: "E2E full suite (nightly)", status: "completed", conclusion: "failure" },
      { name: "Decide whether to run nightly e2e", status: "completed", conclusion: "cancelled" }
    ]);
    const res = run(sb.dir, sb.bin);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/gate open/);
    expect(res.out).not.toMatch(/check\(s\) failed/);
  });

  it("fails immediately when the lupe check itself failed", () => {
    const sb = makeSandbox();
    seed(sb.dir, [tests, bugbot("neutral"), lupe("failure")]);
    const res = run(sb.dir, sb.bin);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/check\(s\) failed/);
    expect(res.out).toMatch(/lupe/);
  });
});

describe("e2e-gate.sh in_progress with a success conclusion", () => {
  // PR #2298: the Vercel Deploy job timed out after 20 minutes on a
  // Dependency Audit check whose GitHub-side status was stuck at
  // in_progress even though its conclusion was already success. The
  // conclusion is the verdict; the status flip can lag behind it.
  const audit = (status: string, conclusion: string | null) => ({
    name: "Dependency Audit",
    status,
    conclusion
  });

  it("opens when a check is in_progress with conclusion success", () => {
    const sb = makeSandbox();
    seed(sb.dir, [tests, bugbot("success"), audit("in_progress", "success")]);
    const res = run(sb.dir, sb.bin);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/gate open/);
  });

  it("keeps polling when a check is in_progress with no conclusion yet", () => {
    const sb = makeSandbox();
    seed(sb.dir, [tests, bugbot("success"), audit("in_progress", null)]);
    const res = run(sb.dir, sb.bin);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/timed out/);
    expect(res.out).toMatch(/Dependency Audit/);
    expect(res.out).not.toMatch(/check\(s\) failed/);
  });

  it("hard-fails immediately on a failure conclusion even while in_progress", () => {
    for (const conclusion of ["failure", "cancelled", "timed_out", "skipped", "action_required"]) {
      const sb = makeSandbox();
      seed(sb.dir, [tests, bugbot("success"), audit("in_progress", conclusion)]);
      const res = run(sb.dir, sb.bin);
      expect(res.status, conclusion).toBe(1);
      expect(res.out, conclusion).toMatch(/check\(s\) failed/);
      expect(res.out, conclusion).toMatch(/Dependency Audit/);
      expect(res.out, conclusion).not.toMatch(/timed out/);
    }
  });

  it("lets an in_progress lupe with conclusion success cover a non-success Bugbot", () => {
    const sb = makeSandbox();
    seed(sb.dir, [tests, bugbot("neutral"), lupe("success", "in_progress")]);
    const res = run(sb.dir, sb.bin);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/gate open/);
  });
});

describe("e2e-gate.sh latest run per check name", () => {
  // #2411: Vercel Deploy was blocked because an older cancelled lupe run
  // and a newer successful lupe run share one SHA. They are two workflow
  // runs, not two attempts of one run, so filter=latest returns both and
  // the gate must collapse to the newest run per name itself. Times are the
  // real #2411 lupe runs from Dec 3; ids are synthetic, distinct so the
  // id tiebreaker is deterministic.
  const lupeRun = (
    conclusion: string | null,
    status: string,
    started_at: string | null,
    completed_at: string | null,
    id: number
  ): CheckRun => ({ name: "lupe", status, conclusion, started_at, completed_at, id });
  const oldCancelled = lupeRun("cancelled", "completed", "2026-12-03T21:08:40Z", "2026-12-03T21:08:53Z", 100);
  const newSuccess = lupeRun("success", "completed", "2026-12-03T21:08:57Z", "2026-12-03T21:09:24Z", 101);
  const oldSuccess = lupeRun("success", "completed", "2026-12-03T21:08:40Z", "2026-12-03T21:08:53Z", 100);
  const newFailure = lupeRun("failure", "completed", "2026-12-03T21:08:57Z", "2026-12-03T21:09:24Z", 101);
  const newCancelled = lupeRun("cancelled", "completed", "2026-12-03T21:08:57Z", "2026-12-03T21:09:24Z", 101);
  const newInProgress = lupeRun(null, "in_progress", "2026-12-03T21:08:57Z", null, 101);

  it("opens when an older cancelled lupe is followed by a newer successful lupe", () => {
    const sb = makeSandbox();
    seed(sb.dir, [tests, bugbot("success"), oldCancelled, newSuccess]);
    const res = run(sb.dir, sb.bin);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/gate open/);
    expect(res.out).not.toMatch(/check\(s\) failed/);
  });

  it("hard-fails when a successful lupe is followed by a newer failed lupe", () => {
    const sb = makeSandbox();
    seed(sb.dir, [tests, bugbot("success"), oldSuccess, newFailure]);
    const res = run(sb.dir, sb.bin);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/check\(s\) failed/);
    expect(res.out).toMatch(/lupe/);
  });

  it("hard-fails when a successful lupe is followed by a newer cancelled lupe", () => {
    const sb = makeSandbox();
    seed(sb.dir, [tests, bugbot("success"), oldSuccess, newCancelled]);
    const res = run(sb.dir, sb.bin);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/check\(s\) failed/);
    expect(res.out).toMatch(/lupe/);
  });

  it("hard-fails when the only lupe run is cancelled", () => {
    const sb = makeSandbox();
    seed(sb.dir, [tests, bugbot("success"), oldCancelled]);
    const res = run(sb.dir, sb.bin);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/check\(s\) failed/);
    expect(res.out).toMatch(/lupe/);
  });

  it("opens when there is no lupe run at all", () => {
    const sb = makeSandbox();
    seed(sb.dir, [tests, bugbot("success")]);
    const res = run(sb.dir, sb.bin);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/gate open/);
  });

  it("times out (not hard-fail) when Bugbot is non-success and there is no lupe run", () => {
    const sb = makeSandbox();
    seed(sb.dir, [tests, bugbot("neutral")]);
    const res = run(sb.dir, sb.bin);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/timed out/);
    expect(res.out).toMatch(/Cursor Bugbot/);
    expect(res.out).not.toMatch(/check\(s\) failed/);
  });

  it("does not let an older successful lupe cover a newer queued lupe with a null start time", () => {
    // Bugbot thread (Medium): jq sorts a null started_at before any
    // timestamp, so a newer queued run (started_at null, higher id) lost to
    // an older completed success and the gate opened on the stale success.
    // A queued run has started_at null and completed_at null.
    const newQueued = lupeRun(null, "queued", null, null, 101);
    const sb = makeSandbox();
    seed(sb.dir, [tests, bugbot("neutral"), oldSuccess, newQueued]);
    const res = run(sb.dir, sb.bin);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/timed out/);
    expect(res.out).toMatch(/lupe/);
    expect(res.out).toMatch(/Cursor Bugbot/);
    expect(res.out).not.toMatch(/check\(s\) failed/);
    expect(res.out).not.toMatch(/gate open/);
  });

  it("does not let an older successful lupe cover Bugbot when a newer lupe is still running", () => {
    const sb = makeSandbox();
    seed(sb.dir, [tests, bugbot("neutral"), oldSuccess, newInProgress]);
    const res = run(sb.dir, sb.bin);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/timed out/);
    expect(res.out).toMatch(/Cursor Bugbot/);
    expect(res.out).toMatch(/lupe/);
    expect(res.out).not.toMatch(/check\(s\) failed/);
  });
});
