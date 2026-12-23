import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Loupe reviews every pull request. Bugbot SUCCESS does not skip the model
 * and does not short-circuit the gate. Drafts, forks, Dependabot, and a
 * stale head still skip. The wake script dispatches that review when Bugbot
 * finishes non-success after the pull_request run has already exited.
 */

const GATE = join(__dirname, "..", ".github", "scripts", "lupe-fallback-gate.sh");
const WAKE = join(__dirname, "..", ".github", "scripts", "lupe-bugbot-wake.sh");
const DISPATCH_CHECK = join(__dirname, "..", ".github", "scripts", "lupe-dispatch-check.sh");
const LOCKFILE_REVIEWED = join(__dirname, "..", ".github", "scripts", "lupe-lockfile-reviewed.sh");
const LUPE_WORKFLOW = join(__dirname, "..", ".github", "workflows", "lupe.yml");
const WAKE_WORKFLOW = join(__dirname, "..", ".github", "workflows", "lupe-bugbot-wake.yml");
const LUPE_CONFIG = join(__dirname, "..", ".lupe.yaml");

const SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const REPO = "owner/repo";

const sandboxes: string[] = [];
afterEach(() => {
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSandbox(): { dir: string; bin: string } {
  const dir = mkdtempSync(join(tmpdir(), "lupe-fallback-"));
  sandboxes.push(dir);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const gh = `#!/usr/bin/env bash
set -euo pipefail
{
  printf '%s' "$1"
  for a in "\${@:2}"; do printf '\\t%s' "$a"; done
  printf '\\n'
} >> "$STUB_DIR/gh.log"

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

if [ "\${1:-}" = "workflow" ] && [ "\${2:-}" = "run" ]; then
  printf '%s\\n' "$*" >> "$STUB_DIR/workflow-runs.txt"
  exit 0
fi

if [ "\${1:-}" = "pr" ] && [ "\${2:-}" = "view" ]; then
  if [ -f "$STUB_DIR/pr.json" ]; then
    apply_jq "\$(cat "$STUB_DIR/pr.json")"
  else
    apply_jq '{"headRefName":"","headRefOid":"","isDraft":false,"isCrossRepository":false}'
  fi
  exit 0
fi

if [[ "\$endpoint" == *"/pulls/"*"/files" ]]; then
  apply_jq "\$(cat "$STUB_DIR/pr-files.json")"
  exit 0
fi

if [[ "\$endpoint" == *"/issues/"*"/comments" ]]; then
  if [ -f "$STUB_DIR/issue-comments.json" ]; then
    apply_jq "\$(cat "$STUB_DIR/issue-comments.json")"
  else
    apply_jq '[]'
  fi
  exit 0
fi

if [[ "\$endpoint" == *"/issues/comments/"* ]]; then
  apply_jq '{"id": 99}'
  exit 0
fi

if [[ "\$endpoint" == *"/statuses/"* ]]; then
  apply_jq '{"state": "success"}'
  exit 0
fi

if [[ "\$endpoint" == *"/pulls/"* ]]; then
  apply_jq "\$(cat "$STUB_DIR/pr-api.json")"
  exit 0
fi

if [[ "\$endpoint" == *"/check-runs/"* ]]; then
  apply_jq '{"id": 1, "status": "completed", "conclusion": "success"}'
  exit 0
fi

if [[ "\$endpoint" == *"/check-runs" ]]; then
  n=\$(cat "$STUB_DIR/check-calls" 2>/dev/null || echo 0)
  n=\$((n + 1))
  echo "\$n" > "$STUB_DIR/check-calls"
  f="$STUB_DIR/check-runs-\${n}.json"
  if [ ! -f "\$f" ]; then f="$STUB_DIR/check-runs.json"; fi
  if [ ! -f "\$f" ]; then
    apply_jq '{"check_runs":[]}'
    exit 0
  fi
  apply_jq "\$(cat "\$f")"
  exit 0
fi

if [[ "\$endpoint" == *"/pulls" ]]; then
  apply_jq "\$(cat "$STUB_DIR/commit-pulls.json")"
  exit 0
fi

if [[ "\$endpoint" == *"/actions/workflows/"*"/runs"* ]]; then
  if [ -f "$STUB_DIR/workflow-runs-api.json" ]; then
    apply_jq "\$(cat "$STUB_DIR/workflow-runs-api.json")"
  else
    apply_jq '{"workflow_runs":[]}'
  fi
  exit 0
fi

if [[ "\$endpoint" == *"/actions/runs/"*"/jobs" ]]; then
  apply_jq "\$(cat "$STUB_DIR/jobs.json")"
  exit 0
fi

if [[ "\$endpoint" == */status ]]; then
  if [ -f "$STUB_DIR/commit-status.json" ]; then
    apply_jq "\$(cat "$STUB_DIR/commit-status.json")"
  else
    apply_jq '{"state":"pending","statuses":[],"total_count":0}'
  fi
  exit 0
fi

if [[ "\$endpoint" == *"/contents/"* ]]; then
  if [ -f "$STUB_DIR/contents-missing" ]; then
    echo "HTTP 404: Not Found" >&2
    exit 1
  fi
  apply_jq '{"path":".github/workflows/lupe.yml"}'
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

function runScript(
  script: string,
  dir: string,
  bin: string,
  env: Record<string, string>,
  args: string[] = []
): { status: number | null; stdout: string; stderr: string; workflows: string; log: string } {
  const res = spawnSync("bash", [script, ...args], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      STUB_DIR: dir,
      GH_TOKEN: "test-token",
      REPO,
      DEFAULT_BRANCH: "main",
      ...env
    }
  });
  const read = (name: string) => {
    try {
      return readFileSync(join(dir, name), "utf8");
    } catch {
      return "";
    }
  };
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: `${res.stderr ?? ""}`,
    workflows: read("workflow-runs.txt"),
    log: read("gh.log")
  };
}

function openPr(overrides: Record<string, unknown> = {}) {
  return {
    isDraft: false,
    isCrossRepository: false,
    headRefOid: SHA,
    ...overrides
  };
}

describe("lupe-fallback-gate.sh", () => {
  it("skips a draft without reading checks", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "pr.json", openPr({ isDraft: true }));
    const res = runScript(GATE, sb.dir, sb.bin, { PR: "10", WAIT_SECONDS: "0" });
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("skip");
    expect(res.stderr).toMatch(/draft/);
    expect(res.log).not.toMatch(/check-runs/);
  });

  it("skips a fork pull request", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "pr.json", openPr({ isCrossRepository: true }));
    const res = runScript(GATE, sb.dir, sb.bin, { PR: "11", WAIT_SECONDS: "0" });
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("skip");
    expect(res.stderr).toMatch(/fork/);
  });

  it("skips Dependabot by author or branch without reading checks", () => {
    for (const view of [
      openPr({ author: { login: "app/dependabot" }, headRefName: "dependabot/npm/left-pad-1.0.0" }),
      openPr({ author: { login: "someone" }, headRefName: "dependabot/github_actions/actions-checkout-5" })
    ]) {
      const sb = makeSandbox();
      writeJson(sb.dir, "pr.json", view);
      const res = runScript(GATE, sb.dir, sb.bin, { PR: "18", WAIT_SECONDS: "0" });
      expect(res.status).toBe(0);
      expect(res.stdout.trim()).toBe("skip");
      expect(res.stderr).toMatch(/Dependabot/);
      expect(res.log).not.toMatch(/check-runs/);
    }
  });

  it("skips a stale head SHA", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "pr.json", openPr());
    const res = runScript(GATE, sb.dir, sb.bin, {
      PR: "12",
      SHA: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      WAIT_SECONDS: "0"
    });
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("skip");
    expect(res.stderr).toMatch(/Stale run/);
  });

  it("reviews when Cursor Bugbot concluded success, without reading checks", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "pr.json", openPr());
    writeJson(sb.dir, "check-runs.json", {
      check_runs: [{ name: "Cursor Bugbot", status: "completed", conclusion: "success" }]
    });
    const res = runScript(GATE, sb.dir, sb.bin, { PR: "13", SHA });
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("review");
    expect(res.stderr).toMatch(/will review/);
    expect(res.stderr).not.toMatch(/skipping Loupe/);
    expect(res.log).not.toMatch(/check-runs/);
  });

  it("reviews when Cursor Bugbot is missing, neutral, failed, or still running", () => {
    const cases: Array<string | null> = [
      null,
      "neutral",
      "failure",
      "cancelled",
      "timed_out",
      "skipped",
      "in_progress"
    ];
    for (const conclusion of cases) {
      const sb = makeSandbox();
      writeJson(sb.dir, "pr.json", openPr());
      writeJson(
        sb.dir,
        "check-runs.json",
        conclusion === null
          ? { check_runs: [{ name: "Tests", status: "completed", conclusion: "success" }] }
          : {
              check_runs: [
                {
                  name: "Cursor Bugbot",
                  status: conclusion === "in_progress" ? "in_progress" : "completed",
                  conclusion: conclusion === "in_progress" ? null : conclusion
                }
              ]
            }
      );
      const res = runScript(GATE, sb.dir, sb.bin, { PR: "14", SHA, WAIT_SECONDS: "30", POLL_SECONDS: "0" });
      expect(res.status, String(conclusion)).toBe(0);
      expect(res.stdout.trim(), String(conclusion)).toBe("review");
      expect(res.stderr, String(conclusion)).not.toMatch(/skipping Loupe/);
      expect(res.log, String(conclusion)).not.toMatch(/check-runs/);
    }
  });
});

describe("lupe-bugbot-wake.sh", () => {
  it("does nothing when the commit has no open PR", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "commit-pulls.json", []);
    const res = runScript(WAKE, sb.dir, sb.bin, { HEAD_SHA: SHA, PR_NUMBER: "", HEAD_BRANCH: "" });
    expect(res.status).toBe(0);
    expect(res.stderr).toMatch(/No open PR/);
    expect(res.workflows).toBe("");
  });

  it("dispatches lupe.yml on the default branch", () => {
    const sb = makeSandbox();
    const res = runScript(WAKE, sb.dir, sb.bin, {
      HEAD_SHA: SHA,
      PR_NUMBER: "44",
      HEAD_BRANCH: "cursor/example-a8f4"
    });
    expect(res.status).toBe(0);
    expect(res.workflows).toMatch(/workflow run lupe.yml/);
    // The review definition always comes from main: dispatching on the PR
    // branch would let a PR that edits lupe.yml change its own review.
    expect(res.workflows).toMatch(/--ref main/);
    expect(res.workflows).not.toMatch(/--ref cursor\/example-a8f4/);
    expect(res.workflows).toMatch(/pr_number=44/);
    // -f would POST the contents lookup, and that endpoint 404s even when
    // the file is on the branch. The ref has to ride the query string.
    expect(res.log).toMatch(
      /api\trepos\/owner\/repo\/contents\/\.github\/workflows\/lupe\.yml\?ref=main\t--jq\t\.path/
    );
  });

  it("resolves the PR from the commit when the payload omitted it", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "commit-pulls.json", [{ state: "open", number: 45 }]);
    writeJson(sb.dir, "pr.json", { headRefName: "cursor/from-sha-a8f4" });
    const res = runScript(WAKE, sb.dir, sb.bin, { HEAD_SHA: SHA, PR_NUMBER: "null", HEAD_BRANCH: "null" });
    expect(res.status).toBe(0);
    expect(res.workflows).toMatch(/--ref main/);
    expect(res.workflows).not.toMatch(/--ref cursor\/from-sha-a8f4/);
    expect(res.workflows).toMatch(/pr_number=45/);
  });

  it("does not dispatch when a lupe check is already in progress for this head", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "check-runs.json", {
      check_runs: [{ name: "lupe", status: "in_progress", conclusion: null }]
    });
    const res = runScript(WAKE, sb.dir, sb.bin, {
      HEAD_SHA: SHA,
      PR_NUMBER: "51",
      HEAD_BRANCH: "cursor/example-a8f4"
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toMatch(/already in progress/);
    expect(res.workflows).toBe("");
  });

  it("does not dispatch when the loupe-reviewed status is success", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "check-runs.json", {
      check_runs: [{ name: "lupe", status: "completed", conclusion: "success" }]
    });
    writeJson(sb.dir, "commit-status.json", {
      state: "success",
      statuses: [{ context: "loupe-reviewed", state: "success" }],
      total_count: 1
    });
    const res = runScript(WAKE, sb.dir, sb.bin, {
      HEAD_SHA: SHA,
      PR_NUMBER: "52",
      HEAD_BRANCH: "cursor/example-a8f4"
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toMatch(/already reviewed/);
    expect(res.workflows).toBe("");
  });

  it("dispatches when the lupe check succeeded but loupe-reviewed was never written", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "check-runs.json", {
      check_runs: [{ name: "lupe", status: "completed", conclusion: "success" }]
    });
    writeJson(sb.dir, "workflow-runs-api.json", {
      workflow_runs: [{ id: 88, status: "completed", conclusion: "success" }]
    });
    writeJson(sb.dir, "jobs.json", {
      jobs: [{ steps: [{ name: "Loupe review", conclusion: "success" }] }]
    });
    const res = runScript(WAKE, sb.dir, sb.bin, {
      HEAD_SHA: SHA,
      PR_NUMBER: "56",
      HEAD_BRANCH: "cursor/example-a8f4"
    });
    expect(res.status).toBe(0);
    expect(res.workflows).toMatch(/pr_number=56/);
    expect(res.log).not.toMatch(/\/jobs/);
  });

  it("does not dispatch a stale Bugbot SHA over the current head", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "pr.json", { headRefOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" });
    const res = runScript(WAKE, sb.dir, sb.bin, {
      HEAD_SHA: SHA,
      PR_NUMBER: "53",
      HEAD_BRANCH: "cursor/example-a8f4"
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toMatch(/not dispatching/);
    expect(res.workflows).toBe("");
  });

  it("dispatches again when the only lupe check for this head failed", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "check-runs.json", {
      check_runs: [{ name: "lupe", status: "completed", conclusion: "failure" }]
    });
    const res = runScript(WAKE, sb.dir, sb.bin, {
      HEAD_SHA: SHA,
      PR_NUMBER: "54",
      HEAD_BRANCH: "cursor/example-a8f4"
    });
    expect(res.status).toBe(0);
    expect(res.workflows).toMatch(/pr_number=54/);
  });

  it("does not dispatch when a dispatched lupe run for this PR is already running", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "workflow-runs-api.json", {
      workflow_runs: [
        { id: 9, status: "in_progress", conclusion: null, display_title: "lupe review for PR #47" }
      ]
    });
    const res = runScript(WAKE, sb.dir, sb.bin, {
      HEAD_SHA: SHA,
      PR_NUMBER: "47",
      HEAD_BRANCH: "cursor/example-a8f4"
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toMatch(/already running/);
    expect(res.workflows).toBe("");
  });

  it("does not dispatch when a queued pull_request_target run for this head is waiting", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "workflow-runs-api.json", {
      workflow_runs: [
        { id: 12, status: "queued", conclusion: null, head_sha: SHA, display_title: "Add the thing" }
      ]
    });
    const res = runScript(WAKE, sb.dir, sb.bin, {
      HEAD_SHA: SHA,
      PR_NUMBER: "47",
      HEAD_BRANCH: "cursor/example-a8f4"
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toMatch(/already running/);
    expect(res.workflows).toBe("");
  });

  it("does not dispatch when a dispatched run for this PR is queued past the newest page", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "workflow-runs-api.json", {
      workflow_runs: [
        {
          id: 13,
          status: "queued",
          conclusion: null,
          head_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          display_title: "lupe review for PR #47"
        }
      ]
    });
    const res = runScript(WAKE, sb.dir, sb.bin, {
      HEAD_SHA: SHA,
      PR_NUMBER: "47",
      HEAD_BRANCH: "cursor/example-a8f4"
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toMatch(/already running/);
    expect(res.workflows).toBe("");
    // Unfinished runs are queried by status, not the newest 30, so an old
    // queued run is still seen.
    expect(res.log).toMatch(/status=queued/);
    expect(res.log).toMatch(/per_page=100/);
    expect(res.log).not.toMatch(/per_page=30/);
  });

  it("dispatches when the only in-flight run is for another PR", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "workflow-runs-api.json", {
      workflow_runs: [
        { id: 9, status: "in_progress", conclusion: null, display_title: "lupe review for PR #48" }
      ]
    });
    const res = runScript(WAKE, sb.dir, sb.bin, {
      HEAD_SHA: SHA,
      PR_NUMBER: "47",
      HEAD_BRANCH: "cursor/example-a8f4"
    });
    expect(res.status).toBe(0);
    expect(res.workflows).toMatch(/pr_number=47/);
  });

  it("does not match a longer PR number sharing the prefix", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "workflow-runs-api.json", {
      workflow_runs: [
        { id: 9, status: "in_progress", conclusion: null, display_title: "lupe review for PR #471" }
      ]
    });
    const res = runScript(WAKE, sb.dir, sb.bin, {
      HEAD_SHA: SHA,
      PR_NUMBER: "47",
      HEAD_BRANCH: "cursor/example-a8f4"
    });
    expect(res.status).toBe(0);
    expect(res.workflows).toMatch(/pr_number=47/);
  });

  it("dispatches when the run for this PR already completed", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "workflow-runs-api.json", {
      workflow_runs: [
        { id: 9, status: "completed", conclusion: "success", display_title: "lupe review for PR #47" }
      ]
    });
    const res = runScript(WAKE, sb.dir, sb.bin, {
      HEAD_SHA: SHA,
      PR_NUMBER: "47",
      HEAD_BRANCH: "cursor/example-a8f4"
    });
    expect(res.status).toBe(0);
    expect(res.workflows).toMatch(/pr_number=47/);
  });

  it("dispatches when a succeeded lupe check only skipped the review step", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "check-runs.json", {
      check_runs: [{ name: "lupe", status: "completed", conclusion: "success" }]
    });
    writeJson(sb.dir, "workflow-runs-api.json", {
      workflow_runs: [{ id: 11, status: "completed", conclusion: "success" }]
    });
    writeJson(sb.dir, "jobs.json", {
      jobs: [{ steps: [{ name: "Loupe review", conclusion: "skipped" }] }]
    });
    const res = runScript(WAKE, sb.dir, sb.bin, {
      HEAD_SHA: SHA,
      PR_NUMBER: "55",
      HEAD_BRANCH: "cursor/example-a8f4"
    });
    expect(res.status).toBe(0);
    expect(res.workflows).toMatch(/pr_number=55/);
  });

  it("dispatches when the earlier Loupe run skipped the review step", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "workflow-runs-api.json", {
      workflow_runs: [{ id: 9, status: "completed", conclusion: "success" }]
    });
    writeJson(sb.dir, "jobs.json", {
      jobs: [{ steps: [{ name: "Loupe review", conclusion: "skipped" }] }]
    });
    const res = runScript(WAKE, sb.dir, sb.bin, {
      HEAD_SHA: SHA,
      PR_NUMBER: "49",
      HEAD_BRANCH: "cursor/example-a8f4"
    });
    expect(res.status).toBe(0);
    expect(res.workflows).toMatch(/pr_number=49/);
  });

  it("does not dispatch a Dependabot branch", () => {
    const sb = makeSandbox();
    const res = runScript(WAKE, sb.dir, sb.bin, {
      HEAD_SHA: SHA,
      PR_NUMBER: "50",
      HEAD_BRANCH: "dependabot/npm/left-pad-1.0.0"
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toMatch(/Dependabot/);
    expect(res.workflows).toBe("");
  });

  it("fails when lupe.yml is not on the default branch", () => {
    const sb = makeSandbox();
    writeFileSync(join(sb.dir, "contents-missing"), "1");
    const res = runScript(WAKE, sb.dir, sb.bin, {
      HEAD_SHA: SHA,
      PR_NUMBER: "46",
      HEAD_BRANCH: "cursor/old-a8f4"
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/not on main/);
    expect(res.workflows).toBe("");
  });
});

describe("lupe-dispatch-check.sh", () => {
  it("creates a lupe check-run on the target head SHA and prints its id", () => {
    const sb = makeSandbox();
    writeJson(sb.dir, "check-runs.json", { id: 12345 });
    const res = runScript(DISPATCH_CHECK, sb.dir, sb.bin, {}, ["create", SHA]);
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("12345");
    expect(res.log).toMatch(/--method\tPOST/);
    expect(res.log).toMatch(/repos\/owner\/repo\/check-runs/);
    expect(res.log).toMatch(/-f\tname=lupe/);
    expect(res.log).toMatch(new RegExp(`-f\\thead_sha=${SHA}`));
    expect(res.log).toMatch(/-f\tstatus=in_progress/);
    // The head SHA comes from the workflow's resolved target, never from
    // the run's own GITHUB_SHA (which is main's SHA for a dispatch).
    expect(res.log).not.toMatch(/GITHUB_SHA/);
  });

  it("refuses to create a check-run without a full head SHA", () => {
    const sb = makeSandbox();
    const res = runScript(DISPATCH_CHECK, sb.dir, sb.bin, {}, ["create", "not-a-sha"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/No pull request head SHA/);
    expect(res.log).not.toMatch(/check-runs/);
  });

  it("completes the check as failure for a failed review", () => {
    const sb = makeSandbox();
    const res = runScript(DISPATCH_CHECK, sb.dir, sb.bin, {}, ["complete", "12345", "failure"]);
    expect(res.status).toBe(0);
    expect(res.log).toMatch(/--method\tPATCH/);
    expect(res.log).toMatch(/repos\/owner\/repo\/check-runs\/12345/);
    expect(res.log).toMatch(/-f\tstatus=completed/);
    expect(res.log).toMatch(/-f\tconclusion=failure/);
  });

  it("completes the check as failure for a cancelled review, never success", () => {
    const sb = makeSandbox();
    const res = runScript(DISPATCH_CHECK, sb.dir, sb.bin, {}, ["complete", "12345", "cancelled"]);
    expect(res.status).toBe(0);
    expect(res.log).toMatch(/-f\tconclusion=failure/);
    expect(res.log).not.toMatch(/conclusion=cancelled/);
    expect(res.log).not.toMatch(/conclusion=success/);
  });

  it("completes the check as success for a successful review", () => {
    const sb = makeSandbox();
    const res = runScript(DISPATCH_CHECK, sb.dir, sb.bin, {}, ["complete", "12345", "success"]);
    expect(res.status).toBe(0);
    expect(res.log).toMatch(/-f\tconclusion=success/);
  });

  it("refuses an unknown job status instead of completing with it", () => {
    const sb = makeSandbox();
    const res = runScript(DISPATCH_CHECK, sb.dir, sb.bin, {}, ["complete", "12345", "bogus"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/Unknown job status/);
    expect(res.log).not.toMatch(/conclusion=bogus/);
  });
});


describe("lupe-lockfile-reviewed.sh", () => {
  function lockfileSandbox(prOverrides: Record<string, unknown> = {}, files: unknown = [{ filename: "package-lock.json" }]) {
    const sb = makeSandbox();
    writeJson(sb.dir, "pr-api.json", {
      changed_files: Array.isArray(files) ? files.length : 0,
      draft: false,
      user: { login: "someone" },
      head: { sha: SHA, ref: "muse/deps", repo: { full_name: REPO } },
      ...prOverrides
    });
    writeJson(sb.dir, "pr-files.json", files);
    writeFileSync(join(sb.dir, "lupe-review.log"), "lupe: no reviewable changes.\n");
    return sb;
  }
  function runLockfile(sb: { dir: string; bin: string }, env: Record<string, string> = {}) {
    return runScript(LOCKFILE_REVIEWED, sb.dir, sb.bin, {
      PR: "2563",
      SHA,
      GATE_DECISION: "review",
      FORK_SKIP: "",
      DEPENDABOT_SKIP: "",
      REVIEW_CONCLUSION: "success",
      LUPE_LOG: join(sb.dir, "lupe-review.log"),
      COST_PRESENT: "false",
      ANTHROPIC_API_KEY: "test-key",
      ...env
    });
  }

  it("records the sticky and loupe-reviewed for a lockfile-only diff", () => {
    const sb = lockfileSandbox();
    const res = runLockfile(sb);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/Recorded loupe-reviewed for lockfile-only head/);
    expect(res.log).toMatch(/--method\tPOST\trepos\/owner\/repo\/issues\/2563\/comments/);
    expect(res.log).toContain("<!-- lupe-summary -->");
    expect(res.log).toContain(`"lastReviewedSha":"${SHA}"`);
    expect(res.log).toMatch(/--method\tPOST\trepos\/owner\/repo\/statuses\//);
    expect(res.log).toContain("context=loupe-reviewed");
  });

  it("updates the existing bot sticky instead of creating a second one", () => {
    const sb = lockfileSandbox();
    writeJson(sb.dir, "issue-comments.json", [
      { id: 42, user: { login: "github-actions[bot]", type: "Bot" }, body: "<!-- lupe-summary --> old" },
      { id: 43, user: { login: "someone", type: "User" }, body: "<!-- lupe-summary --> forged" }
    ]);
    const res = runLockfile(sb);
    expect(res.status).toBe(0);
    expect(res.log).toMatch(/--method\tPATCH\trepos\/owner\/repo\/issues\/comments\/42/);
    expect(res.log).not.toMatch(/issues\/2563\/comments\t-f/);
  });

  it("does not record a mixed lockfile plus source diff, an empty diff, or a rename from source", () => {
    for (const files of [
      [{ filename: "package-lock.json" }, { filename: "src/index.ts" }],
      [],
      [{ filename: "package-lock.json", previous_filename: "src/index.ts" }]
    ]) {
      const sb = lockfileSandbox({}, files);
      const res = runLockfile(sb);
      expect(res.status).toBe(0);
      expect(res.stdout).toMatch(/Not recording loupe-reviewed/);
      expect(res.log).not.toContain("context=loupe-reviewed");
      expect(res.log).not.toContain("lupe-state:");
    }
  });

  it("does not record when the file list is truncated below changed_files", () => {
    // The pulls files API stops at 3000 files; a listed set of lockfiles
    // with a larger changed_files could hide a reviewable file.
    const sb = lockfileSandbox({ changed_files: 3001 }, [{ filename: "package-lock.json" }]);
    const res = runLockfile(sb);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/Not recording loupe-reviewed/);
    expect(res.stdout).toMatch(/truncated/);
    expect(res.log).not.toContain("context=loupe-reviewed");
    expect(res.log).not.toContain("lupe-state:");
  });

  it("does not record draft, fork, Dependabot, or stale-head pull requests", () => {
    const cases: Array<Record<string, unknown>> = [
      { draft: true },
      { head: { sha: SHA, ref: "muse/deps", repo: { full_name: "elsewhere/repo" } } },
      { user: { login: "dependabot[bot]" } },
      { head: { sha: SHA, ref: "dependabot/npm/x", repo: { full_name: REPO } } },
      { head: { sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", ref: "muse/deps", repo: { full_name: REPO } } }
    ];
    for (const overrides of cases) {
      const sb = lockfileSandbox(overrides);
      const res = runLockfile(sb);
      expect(res.status).toBe(0);
      expect(res.stdout).toMatch(/Not recording loupe-reviewed/);
      expect(res.log).not.toContain("context=loupe-reviewed");
    }
  });

  it("does not record without credentials, a review gate, a successful review, or the log line", () => {
    const envCases: Array<Record<string, string>> = [
      { ANTHROPIC_API_KEY: "" },
      { GATE_DECISION: "skip" },
      { REVIEW_CONCLUSION: "failure" },
      { REVIEW_CONCLUSION: "cancelled" },
      { COST_PRESENT: "true" },
      { PR: "" },
      { FORK_SKIP: "true" },
      { DEPENDABOT_SKIP: "true" }
    ];
    for (const env of envCases) {
      const sb = lockfileSandbox();
      const res = runLockfile(sb, env);
      expect(res.status, JSON.stringify(env)).toBe(0);
      expect(res.stdout).toMatch(/Not recording loupe-reviewed/);
      expect(res.log).not.toContain("context=loupe-reviewed");
    }
    const sb = lockfileSandbox();
    writeFileSync(join(sb.dir, "lupe-review.log"), "Loupe skipped for another reason.\n");
    const res = runLockfile(sb);
    expect(res.stdout).toMatch(/Not recording loupe-reviewed/);
    expect(res.log).not.toContain("context=loupe-reviewed");
  });

  it("is wired into the workflow only for a successful no-cost no-reviewable review", () => {
    const workflow = readFileSync(LUPE_WORKFLOW, "utf8");
    expect(workflow).toContain("bash .github/scripts/lupe-lockfile-reviewed.sh");
    expect(workflow).toContain("steps.loupe.outputs.no_reviewable == 'true'");
    expect(workflow).toContain("steps.loupe.outputs.reviewed != 'true'");
    expect(workflow).toContain('tee "$RUNNER_TEMP/lupe-review.log"');
    expect(workflow).toContain("GATE_DECISION: ${{ steps.gate.outputs.decision }}");
  });
});

describe("Dispatched lupe check-run on the pull request head", () => {
  it("creates exactly one lupe check on the resolved head, dispatch only", () => {
    const workflow = readFileSync(LUPE_WORKFLOW, "utf8");
    const wakeScript = readFileSync(WAKE, "utf8");
    // The review job needs checks: write to create and complete the
    // check-run. Job permissions override the top-level block, so the job
    // repeats the full set. The top level stays checks: read.
    expect(workflow).toContain("checks: write");
    expect(workflow).toContain("checks: read");
    // One create step and one complete step, both dispatch-only.
    expect(workflow.match(/lupe-dispatch-check\.sh create/g)?.length).toBe(1);
    expect(workflow.match(/lupe-dispatch-check\.sh complete/g)?.length).toBe(1);
    expect(workflow).toContain("github.event_name == 'workflow_dispatch'");
    expect(workflow).toContain("bash .github/scripts/lupe-dispatch-check.sh create");
    expect(workflow).toContain("bash .github/scripts/lupe-dispatch-check.sh complete");
    // The head is the resolved target PR head, never the run's own SHA
    // (main's SHA for a dispatch) and never the default branch ref.
    expect(workflow).toContain("SHA: ${{ steps.target.outputs.sha }}");
    expect(workflow).not.toContain("head_sha: ${{ github.sha }}");
    // The workflow itself never calls the check-runs API directly; the
    // helper script owns those calls. pull_request_target therefore cannot
    // create a second lupe check: its own job check is the one on the head.
    expect(workflow).not.toContain("repos/$REPO/check-runs");
    // The completion runs even when an earlier step failed or the run was
    // cancelled, with the job's real conclusion, and only when a check
    // was created by this run.
    expect(workflow).toContain("always()");
    expect(workflow).toContain("JOB_STATUS: ${{ job.status }}");
    expect(workflow).toContain("steps.dispatch-check.outputs.id != ''");
    // The wake header no longer claims the dispatch attaches a fresh lupe
    // check to the PR head: the dispatched run's own job check lands on
    // the default branch SHA, and lupe.yml creates the head check itself.
    expect(wakeScript).not.toContain("attaches a fresh check named lupe to that SHA");
    expect(wakeScript).toContain("lands on the default branch SHA");
  });
});

describe("Loupe workflow pins", () => {
  it("pins the fork Action, Sonnet 5.5, Haiku 4.5, and the pull_request_target versus dispatch settings", () => {
    const workflow = readFileSync(LUPE_WORKFLOW, "utf8");
    const config = readFileSync(LUPE_CONFIG, "utf8");
    const wake = readFileSync(WAKE_WORKFLOW, "utf8");
    const wakeScript = readFileSync(WAKE, "utf8");
    // The pinned Action commit is the single source of truth. Parse it
    // from the LUPE_SHA env and require every other SHA reference to name
    // the same commit, so a bump cannot update the pin without the
    // comment and the config. The tag is only a comment label:
    // v0.2.2-nc.10 is a lightweight tag that can be moved, so it must
    // never be the pin.
    const pin = workflow.match(/LUPE_SHA: ([0-9a-f]{40})/);
    expect(pin).not.toBeNull();
    const pinnedSha = pin![1];
    expect(workflow).toContain(
      `git -C "$dest" fetch -q --depth 1 --filter=blob:none origin "$LUPE_SHA"`
    );
    expect(workflow).toContain(`git -C "$dest" checkout -q "$LUPE_SHA"`);
    expect(workflow).toContain(
      `if [ "$(git -C "$dest" rev-parse HEAD)" != "$LUPE_SHA" ]; then`
    );
    expect(workflow).not.toContain("--branch v");
    expect(workflow).toContain("# v0.2.2-nc.10 also fails a single chunk");
    for (const found of workflow.match(/v\d+\.\d+\.\d+-nc\.\d+/g) ?? []) {
      expect(found).toBe("v0.2.2-nc.10");
    }
    expect(workflow).toContain("https://github.com/newcoworker/lupe.git");
    expect(workflow).toContain("apps/action/dist/index.js");
    expect(workflow).not.toContain("Gigadrive/lupe");
    expect(workflow).not.toContain("uses: newcoworker/lupe");
    expect(workflow).not.toContain("AUTHORIZATION");
    expect(workflow).toContain("INPUT_PROVIDER=anthropic");
    // pull_request_target falls through to chill, thorough false, and $2.
    // workflow_dispatch uses the inputs. max_cost defaults to 10.
    expect(workflow).toContain(
      "LUPE_PROFILE: ${{ github.event_name == 'workflow_dispatch' && inputs.profile || 'chill' }}"
    );
    expect(workflow).toContain(
      "LUPE_THOROUGH: ${{ (github.event_name == 'workflow_dispatch' && (inputs.thorough == 'true' || inputs.thorough == true)) && 'true' || 'false' }}"
    );
    expect(workflow).toContain(
      "LUPE_MAX_COST: ${{ github.event_name == 'workflow_dispatch' && inputs.max_cost || '2' }}"
    );
    // PR 2206 merged, so its $50 cap exception is gone: no 2206
    // reference survives anywhere in the workflow.
    expect(workflow).not.toContain("2206");
    expect(workflow).toContain('max_cost:');
    expect(workflow).toContain('default: "10"');
    expect(workflow).toContain("default: chill");
    expect(workflow).toContain('default: "false"');
    // Dispatch resolves the target PR head. pull_request_target keeps the
    // event SHA so the stale-head guard still skips a moved head. The
    // dispatch fetches the head SHA from the API for the guard only: it
    // never checks that head out, and the lupe check lands on the
    // default branch SHA, not the PR head.
    expect(workflow).toContain('sha="$PR_HEAD"');
    expect(workflow).toContain('gh api "repos/$REPO/pulls/$PR_NUMBER" --jq .head.sha');
    // A dispatched run is stored under the default-branch SHA, so the wake
    // script matches it by run name. The run name carries the PR number
    // for a dispatch and keeps the PR title for pull_request_target.
    expect(workflow).toContain("run-name:");
    expect(workflow).toContain("format('lupe review for PR #{0}', inputs.pr_number)");
    expect(workflow).toContain("github.event.pull_request.title");
    expect(workflow).toContain("SHA: ${{ steps.target.outputs.sha }}");
    expect(workflow).not.toContain("checks out the target PR head");
    expect(workflow).toContain("never checks that head out");
    // The review definition always comes from main: the trigger is
    // pull_request_target, the checkout is the default branch, and the
    // Action runs tool-less with the explicit opt-in. No step checks out
    // the PR head, so PR code never runs with the token and model key.
    expect(workflow).toMatch(
      /^  pull_request_target:\n    types: \[opened, synchronize, reopened, ready_for_review\]/m
    );
    expect(workflow).not.toMatch(/^  pull_request:\n/m);
    expect(workflow).toContain("ref: ${{ github.event.repository.default_branch }}");
    expect(workflow).not.toContain("ref: ${{ steps.target.outputs.sha }}");
    expect(workflow).toContain('"INPUT_ALLOW-UNTRUSTED-CHECKOUT=true"');
    expect(workflow).toContain("github.event_name == 'pull_request_target'");
    expect(workflow).not.toContain("|| github.sha");
    // The node process must inherit the temp event. uses: does not.
    expect(workflow).toContain('export GITHUB_EVENT_PATH="$event_file"');
    expect(workflow).toContain(
      "jq -r '.pull_request.number // \"missing\"' \"$GITHUB_EVENT_PATH\""
    );
    expect(workflow).toContain('.pull_request = $pr[0] | .action = "synchronize"');
    expect(workflow).not.toContain("GITHUB_EVENT_NAME: pull_request");
    expect(workflow).not.toContain("lupe-event.json");
    expect(workflow).toContain("INPUT_FAIL-ON-SEVERITY=none");
    expect(workflow).toContain("INPUT_SKIP-DRAFT=true");
    expect(workflow).toContain("steps.loupe.outputs.reviewed == 'true'");
    expect(workflow).toContain("^cost-usd<<");
    expect(workflow).toContain("GITHUB_TOKEN: ${{ github.token }}");
    expect(workflow).toContain(
      '{"triage":"claude-haiku-4-5","review":"claude-sonnet-5-5","verify":"claude-sonnet-5-5","deep":"claude-sonnet-5-5"}'
    );
    expect(workflow).not.toContain("claude-sonnet-4-6");
    expect(workflow).toContain("context=loupe-reviewed");
    expect(workflow).toContain("statuses: write");
    expect(workflow).toContain("github.actor == 'dependabot[bot]'");
    expect(workflow).toContain("startsWith(github.event.pull_request.head.ref, 'dependabot/')");
    expect(workflow).toContain("steps.dependabot.outputs.skip != 'true'");
    expect(workflow).toContain("ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}");
    expect(workflow).toContain("name: lupe");
    expect(workflow).toContain("contents: read");
    expect(workflow).toContain("pull-requests: write");
    expect(workflow).toContain("checks: read");
    expect(config).toContain("review: claude-sonnet-5-5");
    expect(config).toContain("verify: claude-sonnet-5-5");
    expect(config).toContain("deep: claude-sonnet-5-5");
    expect(config).not.toContain("claude-sonnet-4-6");
    expect(config).toContain("triage: claude-haiku-4-5");
    expect(config).toContain("max_cost_usd: 2");
    expect(config).toContain("profile: chill");
    expect(wake).toContain("github.event.check_run.name == 'Cursor Bugbot'");
    expect(wake).toContain("github.event.check_run.conclusion != 'success'");
    expect(wake).toContain("name: lupe-bugbot-wake");
    expect(wake).toContain("statuses: read");
    // The wake dispatches the review from the default branch, never the PR
    // branch, so a PR that edits lupe.yml cannot change its own review.
    expect(wake).toContain("DEFAULT_BRANCH: ${{ github.event.repository.default_branch }}");
    expect(wakeScript).toContain('context == "loupe-reviewed"');
    expect(wakeScript).not.toContain("Loupe review");
    expect(workflow).toContain("head.repo.full_name != github.repository");
    expect(workflow).toContain("Decide whether Loupe reviews");
    expect(workflow).not.toContain("Skip when Cursor Bugbot already succeeded");
    expect(workflow).not.toContain("WAIT_SECONDS");
    const gate = readFileSync(GATE, "utf8");
    expect(gate).not.toContain("Cursor Bugbot concluded SUCCESS");
    expect(gate).not.toContain("fallback-only");
    expect(gate).toContain("Bugbot SUCCESS does not skip");
    expect(config).toContain(pinnedSha);
    expect(config).toContain("v0.2.2-nc.10");
    for (const found of config.match(/v\d+\.\d+\.\d+-nc\.\d+/g) ?? []) {
      expect(found).toBe("v0.2.2-nc.10");
    }
    expect(config).toContain("provider: anthropic");
    expect(config).not.toContain("when Cursor Bugbot does not conclude SUCCESS");
  });

  it("never checks out the pull request head", () => {
    const workflow = readFileSync(LUPE_WORKFLOW, "utf8");
    // Every checkout in the review workflow must pin the default branch.
    // A checkout of the PR head would hand PR code a writable token and
    // the model key, which is the hole pull_request_target exists to close.
    const checkouts = workflow.split("uses: actions/checkout@v7").slice(1);
    expect(checkouts.length).toBeGreaterThan(0);
    for (const block of checkouts) {
      const stanza = block.split("\n").slice(0, 12).join("\n");
      expect(stanza).toContain("github.event.repository.default_branch");
      expect(stanza).not.toContain("steps.target.outputs.sha");
      expect(stanza).not.toContain("pull_request.head.sha");
    }
    expect(workflow).not.toContain("ref: ${{ steps.target.outputs.sha }}");
  });
});
