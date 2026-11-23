import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Integration tests for .github/scripts/cursor-automerge.sh, the Cloud Agent
 * sibling of dependabot-automerge.yml. Cloud Agent PRs are opened as the
 * human who started the run, on a head branch in the same repo (any branch;
 * the script's same-repo gate decides), so the Dependabot author + label
 * gate cannot see them. This script squash-merges only when the repo merge
 * policy is satisfied, including the two extras the GitHub ruleset does not
 * require: lupe SUCCESS (Bugbot SUCCESS is not a substitute), and
 * mergeStateStatus CLEAN on two consecutive reads. A pull request whose base
 * is not the default branch is skipped until it targets that branch.
 * Dependabot heads and the Dependabot author are skipped so
 * dependabot-automerge.yml stays their only path.
 *
 * `gh` is stubbed so the real bash runs against scripted API responses.
 */

const SCRIPT = join(__dirname, "..", ".github", "scripts", "cursor-automerge.sh");
const E2E_GATE = join(__dirname, "..", ".github", "scripts", "e2e-gate.sh");
const WORKFLOW = join(__dirname, "..", ".github", "workflows", "cursor-automerge.yml");
const DEPENDABOT_WORKFLOW = join(__dirname, "..", ".github", "workflows", "dependabot-automerge.yml");
const DEV_WORKFLOW = join(__dirname, "..", ".cursor/rules/dev-workflow.mdc");
const MERGE_POLICY = join(__dirname, "..", ".cursor/rules/pr-merge-policy.mdc");

const SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const REPO = "owner/repo";

const sandboxes: string[] = [];
afterEach(() => {
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Sandbox {
  dir: string;
  bin: string;
}

interface PrView {
  headRefOid?: string;
  headRefName?: string;
  baseRefName?: string;
  state?: string;
  isDraft?: boolean;
  mergeStateStatus?: string;
  mergeable?: boolean | null;
  isCrossRepository?: boolean;
  headRepository?: { nameWithOwner?: string };
  author?: { login?: string };
}

function makeSandbox(): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), "cursor-automerge-"));
  sandboxes.push(dir);
  const bin = join(dir, "bin");
  mkdirSync(bin);

  // Dispatches on the gh subcommand. --jq is applied with real jq so the
  // script sees the same filtered stdout it would from the GitHub CLI.
  const gh = `#!/usr/bin/env bash
set -euo pipefail
{
  printf '%s' "$1"
  for a in "\${@:2}"; do printf '\\t%s' "$a"; done
  printf '\\n'
} >> "$STUB_DIR/gh.log"

jq_filter=""
next_is_jq=0
head_branch=""
next_is_head=0
endpoint=""
for a in "$@"; do
  if [ "$next_is_jq" = 1 ]; then jq_filter="$a"; next_is_jq=0; continue; fi
  if [ "$next_is_head" = 1 ]; then head_branch="$a"; next_is_head=0; continue; fi
  case "$a" in
    --jq) next_is_jq=1 ;;
    --head) next_is_head=1 ;;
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

if [ "\${1:-}" = "pr" ] && [ "\${2:-}" = "merge" ]; then
  n=\$(cat "$STUB_DIR/merge-attempts" 2>/dev/null || echo 0)
  n=\$((n + 1))
  echo "\$n" > "$STUB_DIR/merge-attempts"
  if [ -f "$STUB_DIR/merge-fail-until" ]; then
    until=\$(cat "$STUB_DIR/merge-fail-until")
    if [ "\$n" -le "\$until" ]; then
      echo "GraphQL: Base branch was modified. Review and try the merge again." >&2
      exit 1
    fi
  fi
  if [ -f "$STUB_DIR/merge-error.txt" ]; then
    cat "$STUB_DIR/merge-error.txt" >&2
    exit 1
  fi
  printf '%s\\n' "$*" >> "$STUB_DIR/merges.txt"
  exit 0
fi

if [ "\${1:-}" = "pr" ] && [ "\${2:-}" = "view" ]; then
  pr="\${3:-}"
  n=\$(cat "$STUB_DIR/view-count" 2>/dev/null || echo 0)
  n=\$((n + 1))
  echo "\$n" > "$STUB_DIR/view-count"
  if [ "\$jq_filter" = ".state" ] && [ -f "$STUB_DIR/pr-state-late.json" ]; then
    apply_jq "\$(cat "$STUB_DIR/pr-state-late.json")"
    exit 0
  fi
  f="$STUB_DIR/pr-\${pr}-view-\${n}.json"
  [ -f "\$f" ] || f="$STUB_DIR/pr-\${pr}.json"
  apply_jq "\$(cat "\$f")"
  exit 0
fi

if [ "\${1:-}" = "pr" ] && [ "\${2:-}" = "list" ]; then
  if [ -n "\$head_branch" ]; then
    apply_jq "\$(cat "$STUB_DIR/pr-list-head.json")"
  else
    apply_jq "\$(cat "$STUB_DIR/pr-list.json")"
  fi
  exit 0
fi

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

if [[ "\$endpoint" == *"/merge-async/"* ]]; then
  n=\$(cat "$STUB_DIR/async-polls" 2>/dev/null || echo 0)
  n=\$((n + 1))
  echo "\$n" > "$STUB_DIR/async-polls"
  printf '%s\\n' "$*" >> "$STUB_DIR/merges.txt"
  f="$STUB_DIR/merge-async-poll-\${n}.json"
  if [ -f "\$f" ]; then
    cat "\$f"
    exit 0
  fi
  if [ -f "$STUB_DIR/merge-async-poll.json" ]; then
    cat "$STUB_DIR/merge-async-poll.json"
    exit 0
  fi
  printf '%s\\n' '{"status":"merged"}'
  exit 0
fi

if [[ "\$endpoint" == *"/merge-async"* ]]; then
  printf '%s\\n' "$*" >> "$STUB_DIR/merges.txt"
  if [ -f "$STUB_DIR/merge-async-put-status" ]; then
    code=\$(cat "$STUB_DIR/merge-async-put-status")
    cat "$STUB_DIR/merge-async-put.json"
    exit "\$code"
  fi
  if [ -f "$STUB_DIR/merge-async.json" ]; then
    cat "$STUB_DIR/merge-async.json"
  else
    printf '%s\\n' '{"status":"merged","details":{"sha":"merged"}}'
  fi
  exit 0
fi

if [[ "\$endpoint" == *"/pulls" ]]; then
  apply_jq "\$(cat "$STUB_DIR/commit-pulls.json")"
  exit 0
fi

echo "unhandled gh invocation: $*" >&2
exit 1
`;
  writeFileSync(join(bin, "gh"), gh);
  chmodSync(join(bin, "gh"), 0o755);
  return { dir, bin };
}

function writeJson(sb: Sandbox, name: string, value: unknown) {
  writeFileSync(join(sb.dir, name), JSON.stringify(value));
}

function greenChecks(extra: Array<{ name: string; status: string; conclusion: string }> = []) {
  return {
    check_runs: [
      { name: "Tests", status: "completed", conclusion: "success" },
      { name: "Cursor Bugbot", status: "completed", conclusion: "success" },
      { name: "lupe", status: "completed", conclusion: "success" },
      { name: "label-dependabot", status: "completed", conclusion: "skipped" },
      { name: "auto-merge", status: "completed", conclusion: "skipped" },
      { name: "cursor-auto-merge", status: "completed", conclusion: "skipped" },
      { name: "lupe-bugbot-wake", status: "completed", conclusion: "skipped" },
      ...extra
    ]
  };
}

function openCursorPr(overrides: PrView = {}): PrView {
  return {
    headRefOid: SHA,
    headRefName: "cursor/cloud-agent-automerge-a777",
    baseRefName: "main",
    state: "OPEN",
    isDraft: false,
    mergeStateStatus: "CLEAN",
    mergeable: true,
    isCrossRepository: false,
    headRepository: { nameWithOwner: REPO },
    author: { login: "brianlane" },
    ...overrides
  };
}

function seedGreenPr(sb: Sandbox, pr = 1768, view: PrView = {}) {
  writeJson(sb, `pr-${pr}.json`, openCursorPr(view));
  writeJson(sb, "check-runs.json", greenChecks());
  writeJson(sb, "status.json", { state: "success", total_count: 1 });
  writeJson(sb, "graphql.json", {
    data: { repository: { pullRequest: { reviewThreads: { nodes: [{ isResolved: true }] } } } }
  });
  writeJson(sb, "pr-list-head.json", [{ number: pr }]);
  writeJson(sb, "pr-list.json", [
    { number: pr, headRefName: "cursor/cloud-agent-automerge-a777", isDraft: false }
  ]);
  writeJson(sb, "commit-pulls.json", [
    { state: "open", number: pr, head: { sha: SHA } }
  ]);
}

function run(
  sb: Sandbox,
  env: Record<string, string> = {}
): { status: number | null; out: string; merges: string; log: string; workflows: string } {
  const res = spawnSync("bash", [SCRIPT], {
    cwd: sb.dir,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${sb.bin}:${process.env.PATH}`,
      STUB_DIR: sb.dir,
      GH_TOKEN: "test-token",
      REPO,
      EVENT_NAME: "workflow_run",
      HEAD_SHA: SHA,
      HEAD_BRANCH: "cursor/cloud-agent-automerge-a777",
      POLL_SECONDS: "0",
      MERGE_RETRY_SLEEP: "0",
      ...env
    }
  });
  const mergesPath = join(sb.dir, "merges.txt");
  const logPath = join(sb.dir, "gh.log");
  const workflowsPath = join(sb.dir, "workflow-runs.txt");
  return {
    status: res.status,
    out: `${res.stdout}${res.stderr}`,
    merges: readFileSyncExists(mergesPath),
    log: readFileSyncExists(logPath),
    workflows: readFileSyncExists(workflowsPath)
  };
}

function readFileSyncExists(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

describe("cursor-automerge.sh", () => {
  it("exits quietly when there is no candidate PR", () => {
    const sb = makeSandbox();
    writeJson(sb, "pr-list-head.json", []);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/No candidate PRs/);
    expect(res.merges).toBe("");
  });

  it("sweeps open PRs on schedule and skips when the list is empty", () => {
    const sb = makeSandbox();
    writeJson(sb, "pr-list.json", [
      { number: 1, headRefName: "dependabot/npm/left-pad-1.0.0", isDraft: false },
      { number: 2, headRefName: "cursor/still-draft-a777", isDraft: true }
    ]);
    const res = run(sb, { EVENT_NAME: "schedule", HEAD_SHA: "", HEAD_BRANCH: "" });
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/Sweep: considering PR\(s\): <none>/);
    expect(res.merges).toBe("");
  });

  it("sweeps ready cursor/, muse/ and non-prefixed PRs and leaves dependabot and drafts", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 3, { headRefName: "cursor/ready-a777" });
    seedGreenPr(sb, 4, { headRefName: "muse/ready-a777" });
    seedGreenPr(sb, 5, { headRefName: "platform-guards" });
    writeJson(sb, "pr-list.json", [
      { number: 1, headRefName: "dependabot/npm/left-pad-1.0.0", isDraft: false },
      { number: 2, headRefName: "cursor/still-draft-a777", isDraft: true },
      { number: 3, headRefName: "cursor/ready-a777", isDraft: false },
      { number: 4, headRefName: "muse/ready-a777", isDraft: false },
      { number: 5, headRefName: "platform-guards", isDraft: false }
    ]);
    const res = run(sb, { EVENT_NAME: "schedule", HEAD_SHA: "", HEAD_BRANCH: "" });
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/Sweep: considering PR\(s\): 3 4 5/);
    expect(res.merges).toMatch(/pr merge 3 /);
    expect(res.merges).toMatch(/pr merge 4 /);
    expect(res.merges).toMatch(/pr merge 5 /);
    expect(res.merges).not.toMatch(/pr merge 1 /);
    expect(res.merges).not.toMatch(/pr merge 2 /);
  });

  it("skips a draft", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 10, { isDraft: true });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/PR #10 is a draft/);
    expect(res.merges).toBe("");
  });

  it("squash-merges a non-prefixed same-repo branch", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 11, { headRefName: "fix-something" });
    const res = run(sb, { HEAD_BRANCH: "fix-something" });
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/Squash-merging PR #11/);
    expect(res.merges).toMatch(/pr merge 11 .*--squash.*--delete-branch/);
    expect(res.workflows).toMatch(/workflow run CI /);
  });

  it("squash-merges a branch whose name only resembles a prefix", () => {
    for (const headRefName of ["cursoring/not-ours", "museum/not-ours", "cursor", "muse"]) {
      const sb = makeSandbox();
      seedGreenPr(sb, 11, { headRefName });
      const res = run(sb, { HEAD_BRANCH: headRefName });
      expect(res.status, headRefName).toBe(0);
      expect(res.out, headRefName).toMatch(/Squash-merging PR #11/);
      expect(res.merges, headRefName).toMatch(/pr merge 11 /);
    }
  });

  it("squash-merges a muse/ branch under the same gate as cursor/", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 42, { headRefName: "muse/isnt-booking-link-failure" });
    const res = run(sb, { HEAD_BRANCH: "muse/isnt-booking-link-failure" });
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/Squash-merging PR #42/);
    expect(res.out).toMatch(/lupe SUCCESS/);
    expect(res.merges).toMatch(/pr merge 42 .*--squash.*--delete-branch/);
    expect(res.workflows).toMatch(/workflow run CI /);
    expect(res.workflows).toMatch(/--ref main/);
  });

  it("skips a Dependabot head branch", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 43, { headRefName: "dependabot/npm/left-pad-1.0.0" });
    const res = run(sb, { HEAD_BRANCH: "dependabot/npm/left-pad-1.0.0" });
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/Dependabot/);
    expect(res.out).toMatch(/dependabot-automerge\.yml/);
    expect(res.merges).toBe("");
  });

  it("skips a Dependabot author", () => {
    for (const [pr, login] of [
      [44, "app/dependabot"],
      [45, "dependabot[bot]"]
    ] as const) {
      const sb = makeSandbox();
      seedGreenPr(sb, pr, { headRefName: "some-branch", author: { login } });
      const res = run(sb, { HEAD_BRANCH: "some-branch" });
      expect(res.status, login).toBe(0);
      expect(res.out, login).toMatch(/Dependabot/);
      expect(res.out, login).toMatch(/dependabot-automerge\.yml/);
      expect(res.merges, login).toBe("");
    }
  });

  it("skips a pull request whose base is not the default branch", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 45, {
      headRefName: "muse/child",
      baseRefName: "muse/isnt-booking-link-failure"
    });
    const res = run(sb, { HEAD_BRANCH: "muse/child" });
    expect(res.status).toBe(0);
    expect(res.out).toMatch(
      /PR #45 is based on muse\/isnt-booking-link-failure, not main/
    );
    expect(res.out).toMatch(/Skipping/);
    expect(res.out).toMatch(/retarget/);
    expect(res.merges).toBe("");
    expect(res.workflows).toBe("");
  });

  it("skips a cursor/ pull request stacked on another branch the same way", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 46, {
      headRefName: "cursor/booking-claim-apostrophe-negation-162a",
      baseRefName: "muse/isnt-booking-link-failure"
    });
    const res = run(sb, {
      HEAD_BRANCH: "cursor/booking-claim-apostrophe-negation-162a"
    });
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/based on muse\/isnt-booking-link-failure, not main/);
    expect(res.out).toMatch(/Skipping/);
    expect(res.merges).toBe("");
    expect(res.workflows).toBe("");
  });

  it("uses DEFAULT_BRANCH when the repository default is not main", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 47, {
      headRefName: "muse/ready",
      baseRefName: "trunk"
    });
    const merged = run(sb, {
      HEAD_BRANCH: "muse/ready",
      DEFAULT_BRANCH: "trunk"
    });
    expect(merged.status).toBe(0);
    expect(merged.merges).toMatch(/pr merge 47 /);
    expect(merged.workflows).toMatch(/--ref main/);

    const sb2 = makeSandbox();
    seedGreenPr(sb2, 48, {
      headRefName: "muse/ready",
      baseRefName: "main"
    });
    const skipped = run(sb2, {
      HEAD_BRANCH: "muse/ready",
      DEFAULT_BRANCH: "trunk"
    });
    expect(skipped.status).toBe(0);
    expect(skipped.out).toMatch(/based on main, not trunk/);
    expect(skipped.out).toMatch(/Skipping/);
    expect(skipped.merges).toBe("");
  });

  it("skips a fork PR", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 12, {
      isCrossRepository: true,
      headRepository: { nameWithOwner: "someone-else/repo" }
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/from a fork/);
    expect(res.merges).toBe("");
  });

  it("skips a PR whose head repo is not this repo", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 12, {
      isCrossRepository: false,
      headRepository: { nameWithOwner: "someone-else/repo" }
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/head is in someone-else\/repo, not owner\/repo/);
    expect(res.merges).toBe("");
  });

  it("skips when mergeStateStatus is not CLEAN", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 13, { mergeStateStatus: "BLOCKED" });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/mergeStateStatus is BLOCKED/);
    expect(res.merges).toBe("");
  });

  it("polls while mergeStateStatus is UNKNOWN, then squash-merges once it is CLEAN", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 50);
    writeJson(sb, "pr-50-view-1.json", openCursorPr({ mergeStateStatus: "UNKNOWN", mergeable: null }));
    writeJson(sb, "pr-50-view-2.json", openCursorPr());
    const res = run(sb, { UNKNOWN_POLL_BUDGET_SECONDS: "10", UNKNOWN_POLL_SLEEPS: "0" });
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/merge state is not computed yet/);
    expect(res.out).toMatch(/merge state computed: mergeStateStatus=CLEAN/);
    expect(res.out).toMatch(/Squash-merging PR #50/);
    expect(res.merges).toMatch(/pr merge 50 .*--squash.*--delete-branch/);
    expect(res.workflows).toMatch(/workflow run CI /);
    const views = readFileSync(join(sb.dir, "view-count"), "utf8").trim();
    expect(Number(views)).toBeGreaterThanOrEqual(3);
  });

  it("skips when mergeStateStatus stays UNKNOWN past the poll budget", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 51, { mergeStateStatus: "UNKNOWN", mergeable: null });
    const res = run(sb, { UNKNOWN_POLL_BUDGET_SECONDS: "3", UNKNOWN_POLL_SLEEPS: "0" });
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/merge state still uncomputed after 3s/);
    expect(res.out).toMatch(/mergeStateStatus is UNKNOWN, not CLEAN/);
    expect(res.merges).toBe("");
    expect(res.workflows).toBe("");
  });

  it("polls when mergeable is null even though mergeStateStatus already reads CLEAN", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 52);
    writeJson(sb, "pr-52-view-1.json", openCursorPr({ mergeable: null }));
    writeJson(sb, "pr-52-view-2.json", openCursorPr());
    const res = run(sb, { UNKNOWN_POLL_BUDGET_SECONDS: "10", UNKNOWN_POLL_SLEEPS: "0" });
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/merge state computed: mergeStateStatus=CLEAN mergeable=true/);
    expect(res.out).toMatch(/Squash-merging PR #52/);
    expect(res.merges).toMatch(/pr merge 52 /);
  });

  it("does not poll a known non-CLEAN state", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 53, { mergeStateStatus: "BLOCKED" });
    const res = run(sb, { UNKNOWN_POLL_BUDGET_SECONDS: "75" });
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/mergeStateStatus is BLOCKED/);
    expect(res.out).not.toMatch(/polling for up to/);
    expect(res.merges).toBe("");
  });

  it("skips when Cursor Bugbot is missing", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 14);
    writeJson(sb, "check-runs.json", {
      check_runs: [{ name: "Tests", status: "completed", conclusion: "success" }]
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/no lupe SUCCESS/);
    expect(res.out).toMatch(/Bugbot SUCCESS is not a substitute/);
    expect(res.out).toMatch(/Cursor Bugbot: missing/);
    expect(res.out).toMatch(/lupe: missing/);
    expect(res.merges).toBe("");
  });

  it("skips when Cursor Bugbot is NEUTRAL and lupe did not succeed", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 15);
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "completed", conclusion: "success" },
        { name: "Cursor Bugbot", status: "completed", conclusion: "neutral" }
      ]
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/no lupe SUCCESS/);
    expect(res.out).toMatch(/Bugbot SUCCESS is not a substitute/);
    expect(res.out).toMatch(/Cursor Bugbot: completed\/neutral/);
    expect(res.out).toMatch(/lupe: missing/);
    expect(res.merges).toBe("");
  });

  it("squash-merges when Cursor Bugbot is NEUTRAL, lupe is SUCCESS, and threads are resolved", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 30);
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "completed", conclusion: "success" },
        { name: "Cursor Bugbot", status: "completed", conclusion: "neutral" },
        { name: "lupe", status: "completed", conclusion: "success" },
        { name: "lupe-bugbot-wake", status: "completed", conclusion: "skipped" }
      ]
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/lupe SUCCESS/);
    expect(res.out).not.toMatch(/fallback/);
    expect(res.merges).toMatch(/pr merge 30 .*--squash/);
    expect(res.workflows).toMatch(/workflow run CI /);
  });

  it("squash-merges when Cursor Bugbot is missing and lupe is SUCCESS", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 31);
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "completed", conclusion: "success" },
        { name: "lupe", status: "completed", conclusion: "success" }
      ]
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/lupe SUCCESS/);
    expect(res.out).not.toMatch(/fallback/);
    expect(res.merges).toMatch(/pr merge 31 /);
  });

  it("squash-merges when Cursor Bugbot failed or was skipped and lupe is SUCCESS", () => {
    for (const [pr, conclusion] of [
      [32, "failure"],
      [33, "cancelled"],
      [34, "timed_out"],
      [35, "skipped"],
      [36, "action_required"]
    ] as const) {
      const sb = makeSandbox();
      seedGreenPr(sb, pr);
      writeJson(sb, "check-runs.json", {
        check_runs: [
          { name: "Tests", status: "completed", conclusion: "success" },
          { name: "Cursor Bugbot", status: "completed", conclusion },
          { name: "lupe", status: "completed", conclusion: "success" }
        ]
      });
      const res = run(sb);
      expect(res.status, conclusion).toBe(0);
      expect(res.merges, conclusion).toMatch(new RegExp(`pr merge ${pr} `));
    }
  });

  it("does not merge a Loupe fallback while a review thread is unresolved", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 37);
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "completed", conclusion: "success" },
        { name: "Cursor Bugbot", status: "completed", conclusion: "neutral" },
        { name: "lupe", status: "completed", conclusion: "success" }
      ]
    });
    writeJson(sb, "graphql.json", {
      data: {
        repository: {
          pullRequest: { reviewThreads: { nodes: [{ isResolved: false }] } }
        }
      }
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/1 unresolved review thread/);
    expect(res.merges).toBe("");
  });

  it("does not merge a Loupe fallback when another check failed", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 38);
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "completed", conclusion: "failure" },
        { name: "Cursor Bugbot", status: "completed", conclusion: "neutral" },
        { name: "lupe", status: "completed", conclusion: "success" }
      ]
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/non-success check/);
    expect(res.out).toMatch(/Tests: failure/);
    expect(res.merges).toBe("");
  });

  it("does not merge when lupe failed and Cursor Bugbot is NEUTRAL", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 39);
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "completed", conclusion: "success" },
        { name: "Cursor Bugbot", status: "completed", conclusion: "neutral" },
        { name: "lupe", status: "completed", conclusion: "failure" }
      ]
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/no lupe SUCCESS/);
    expect(res.merges).toBe("");
  });

  it("does not treat Cursor Bugbot SUCCESS as a substitute for lupe", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 41);
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "completed", conclusion: "success" },
        { name: "Cursor Bugbot", status: "completed", conclusion: "success" }
      ]
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/no lupe SUCCESS/);
    expect(res.out).toMatch(/Bugbot SUCCESS is not a substitute/);
    expect(res.out).toMatch(/Cursor Bugbot: completed\/success/);
    expect(res.out).toMatch(/lupe: missing/);
    expect(res.merges).toBe("");
  });

  it("does not merge a Loupe fallback while Cursor Bugbot is still running", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 40);
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "completed", conclusion: "success" },
        { name: "Cursor Bugbot", status: "in_progress", conclusion: null },
        { name: "lupe", status: "completed", conclusion: "success" }
      ]
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/still has checks running/);
    expect(res.merges).toBe("");
  });

  it("skips when a review thread is unresolved", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 16);
    writeJson(sb, "graphql.json", {
      data: {
        repository: {
          pullRequest: { reviewThreads: { nodes: [{ isResolved: false }, { isResolved: true }] } }
        }
      }
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/1 unresolved review thread/);
    expect(res.merges).toBe("");
  });

  it("skips while a check is still running", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 17);
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "in_progress", conclusion: null },
        { name: "Cursor Bugbot", status: "completed", conclusion: "success" }
      ]
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/still has checks running/);
    expect(res.merges).toBe("");
  });

  it("does not treat label-dependabot / auto-merge / cursor-auto-merge skips as blockers", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 18);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.merges).toMatch(/pr merge 18 /);
    expect(res.merges).toMatch(/--squash/);
    expect(res.merges).toMatch(/--delete-branch/);
    expect(res.workflows).toMatch(/workflow run CI /);
    expect(res.workflows).toMatch(/--ref main/);
  });

  it("skips a stale HEAD_SHA on an event-driven run", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 19, { headRefOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/Stale run/);
    expect(res.merges).toBe("");
  });

  it("skips when legacy commit statuses are not all green", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 20);
    writeJson(sb, "status.json", { state: "pending", total_count: 1 });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/commit statuses not all green/);
    expect(res.merges).toBe("");
  });

  it("skips a closed PR", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 21, { state: "CLOSED" });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/PR #21 is CLOSED/);
    expect(res.merges).toBe("");
  });

  it("squash-merges after two CLEAN reads when the gate is clear", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 22);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/Squash-merging PR #22/);
    expect(res.out).toMatch(/lupe SUCCESS/);
    expect(res.out).not.toMatch(/fallback/);
    expect(res.out).not.toMatch(/Bugbot SUCCESS,/);
    expect(res.merges).toMatch(/pr merge 22 .*--squash.*--delete-branch/);
    expect(res.workflows).toMatch(/workflow run CI /);
    const views = readFileSync(join(sb.dir, "view-count"), "utf8").trim();
    expect(Number(views)).toBeGreaterThanOrEqual(2);
  });

  it("does not merge when the second CLEAN read fails", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 23);
    writeJson(sb, "pr-23-view-1.json", openCursorPr());
    writeJson(sb, "pr-23-view-2.json", openCursorPr({ mergeStateStatus: "UNSTABLE" }));
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/Second read failed/);
    expect(res.out).toMatch(/UNSTABLE/);
    expect(res.merges).toBe("");
    expect(res.workflows).toBe("");
  });

  it("retries a base-branch race and then squash-merges", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 24);
    writeFileSync(join(sb.dir, "merge-fail-until"), "1");
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/Merge attempt 1\/5/);
    expect(res.out).toMatch(/Merged PR #24 \(attempt 2\/5\)/);
    expect(res.merges).toMatch(/pr merge 24 /);
    expect(res.workflows).toMatch(/workflow run CI /);
  });

  it("squash-merges a stacked PR through the asynchronous merge API", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 27);
    writeFileSync(
      join(sb.dir, "merge-error.txt"),
      "GraphQL: This pull request is part of a stack and must be merged using the asynchronous merge REST API.\n"
    );
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/via asynchronous merge/);
    expect(res.merges).toMatch(/merge-async/);
    expect(res.merges).toMatch(/merge_method=squash/);
    expect(res.merges).toMatch(/merge_action=direct_merge/);
    expect(res.workflows).toMatch(/workflow run CI /);
  });

  it("refuses an async merge when the base is no longer the default branch", () => {
    const sb = makeSandbox();
    // The two gate reads still see main. The merge then reports a stack, and
    // the async-merge guard re-reads a base that is no longer the default.
    seedGreenPr(sb, 28);
    writeJson(sb, "pr-28-view-1.json", openCursorPr());
    writeJson(sb, "pr-28-view-2.json", openCursorPr());
    writeJson(sb, "pr-28-view-3.json", openCursorPr({ baseRefName: "cursor/sms-quota-hard-stop" }));
    writeFileSync(
      join(sb.dir, "merge-error.txt"),
      "GraphQL: This pull request is part of a stack and must be merged using the asynchronous merge REST API.\n"
    );
    const res = run(sb);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/not main/);
    expect(res.out).toMatch(/Refusing the async merge/);
    expect(res.merges).not.toMatch(/merge-async/);
    expect(res.workflows).toBe("");
  });

  it("polls an in-flight async merge and dispatches CI once it merges", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 29);
    writeFileSync(
      join(sb.dir, "merge-error.txt"),
      "GraphQL: This pull request is part of a stack and must be merged using the asynchronous merge REST API.\n"
    );
    writeFileSync(join(sb.dir, "merge-async-put-status"), "1");
    writeJson(sb, "merge-async-put.json", {
      status: "pending",
      details: { uuid: "already-running" }
    });
    writeJson(sb, "merge-async-poll-1.json", { status: "pending" });
    writeJson(sb, "merge-async-poll-2.json", { status: "merged" });
    const res = run(sb, { ASYNC_POLL_LIMIT: "5" });
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/already in flight/);
    expect(res.out).toMatch(/via asynchronous merge/);
    expect(res.workflows).toMatch(/workflow run CI /);
  });

  it("dispatches CI when the async poll times out but the pull request has merged", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 32);
    writeFileSync(
      join(sb.dir, "merge-error.txt"),
      "GraphQL: This pull request is part of a stack and must be merged using the asynchronous merge REST API.\n"
    );
    writeJson(sb, "merge-async.json", {
      status: "pending",
      details: { uuid: "slow-merge" }
    });
    writeJson(sb, "merge-async-poll.json", { status: "pending" });
    writeJson(sb, "pr-state-late.json", { state: "MERGED" });
    const res = run(sb, { ASYNC_POLL_LIMIT: "2" });
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/now MERGED/);
    expect(res.workflows).toMatch(/workflow run CI /);
  });

  it("does not retry a non-retryable merge error", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 25);
    writeFileSync(join(sb.dir, "merge-error.txt"), "HTTP 403: Resource not accessible by integration\n");
    const res = run(sb);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/Non-retryable merge error/);
    expect(res.merges).toBe("");
    expect(res.workflows).toBe("");
  });

  it("resolves the PR from the commit when HEAD_BRANCH is empty", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 26);
    const res = run(sb, { EVENT_NAME: "status", HEAD_BRANCH: "" });
    expect(res.status).toBe(0);
    expect(res.merges).toMatch(/pr merge 26 /);
    expect(res.workflows).toMatch(/workflow run CI /);
  });
});

describe("cursor auto-merge wiring", () => {
  it("excludes cursor-auto-merge from the e2e gate skipped-check list", () => {
    const src = readFileSync(E2E_GATE, "utf8");
    expect(src).toMatch(/"cursor-auto-merge"/);
    expect(src).toMatch(/EXCLUDED_CHECKS=.*cursor-auto-merge/);
    expect(src).toMatch(/lupe-bugbot-wake/);
  });

  it("excludes cursor-auto-merge from the Dependabot automerge gate", () => {
    const src = readFileSync(DEPENDABOT_WORKFLOW, "utf8");
    expect(src).toMatch(/EXCLUDE_CHECKS:.*cursor-auto-merge/);
    expect(src).toMatch(/lupe-bugbot-wake/);
  });

  it("loads the merger script from the default branch, not the PR head", () => {
    const src = readFileSync(WORKFLOW, "utf8");
    expect(src).toContain("ref: ${{ github.event.repository.default_branch }}");
    expect(src).toContain("actions: write");
    expect(src).toContain("name: cursor-auto-merge");
    expect(src).toContain("github.event.check_run.name == 'Cursor Bugbot'");
    expect(src).toContain("github.event.check_run.name == 'lupe'");
    expect(src).toContain("lupe-bugbot-wake");
    expect(src).toContain("DEFAULT_BRANCH:");
    // The prefix list lives in the script. A second startsWith() here would
    // drift the next time a prefix is added.
    expect(src).not.toMatch(/startsWith\(github\.event\.workflow_run\.head_branch/);
  });

  it("re-evaluates on check suite completion and serializes runs per PR", () => {
    const src = readFileSync(WORKFLOW, "utf8");
    expect(src).toContain("check_suite:");
    expect(src).toContain("types: [completed]");
    expect(src).toContain("github.event.check_suite.conclusion == 'success'");
    expect(src).toContain("github.event.check_suite.head_sha");
    expect(src).toContain("github.event.check_suite.head_branch");
    expect(src).toContain("concurrency:");
    // One global group drops a queued run for PR A when PR B arrives:
    // GitHub keeps at most one pending run per group, so the group must
    // be keyed per PR head SHA, with sweeps falling back to a unique
    // run id so they never cancel each other. The head-SHA key also
    // covers status events (Vercel): their github.event.sha is the PR
    // head, so a status run serializes with the same PR's other runs
    // instead of getting a run_id group of its own.
    expect(src).toContain(
      "group: cursor-auto-merge-${{ github.event.workflow_run.head_sha || github.event.check_run.head_sha || github.event.check_suite.head_sha || github.event.sha || github.run_id }}"
    );
    expect(src).toContain("cancel-in-progress: false");
    // The old "none is cancelled" claim was wrong for a shared group.
    expect(src).not.toContain("none is cancelled");
    expect(src).toContain("at most one pending run per group");
    // A check_suite success from any app only triggers a re-evaluation;
    // the script gates still decide, so it cannot bypass them.
    expect(src).toContain("cannot bypass any gate");
  });

  it("does not use a review-thread trigger: GitHub has none, the sweep is the backstop", () => {
    const src = readFileSync(WORKFLOW, "utf8");
    // The workflow comment names pull_request_review_thread to explain its
    // absence, so assert on the trigger key, not the bare string.
    expect(src).not.toMatch(/^\s+pull_request_review_thread:/m);
    expect(src).toContain("hourly sweep");
  });

  it("uses a same-repo gate, not a branch prefix allowlist", () => {
    const merger = readFileSync(SCRIPT, "utf8");
    expect(merger).not.toContain("AUTOMERGE_BRANCH_PREFIXES");
    expect(merger).toContain("headRepository");
    expect(merger).toContain(".headRepository.nameWithOwner");
    expect(merger).toContain('DEFAULT_BRANCH="${DEFAULT_BRANCH:-main}"');
    expect(merger).toContain("dependabot");
    expect(merger).not.toMatch(/cursor\/\*\)/);
    const flow = readFileSync(DEV_WORKFLOW, "utf8");
    const policy = readFileSync(MERGE_POLICY, "utf8");
    const readme = readFileSync(join(__dirname, "..", "README.md"), "utf8");
    for (const src of [flow, policy, readme]) {
      expect(src).toContain("same-repo");
      expect(src).not.toContain("AUTOMERGE_BRANCH_PREFIXES");
    }
  });

  it("CI on main accepts workflow_dispatch so a GITHUB_TOKEN merge can still deploy", () => {
    const src = readFileSync(join(__dirname, "..", ".github/workflows/ci.yml"), "utf8");
    expect(src).toContain("workflow_dispatch:");
    expect(src).toContain("MAIN_DEPLOY:");
    expect(src).toContain("github.event_name == 'workflow_dispatch'");
    expect(src).toContain(".parents[0].sha");
  });

  it("main-failure-watch retries dispatched CI on main, not only push runs", () => {
    const src = readFileSync(join(__dirname, "..", ".github/workflows/main-failure-watch.yml"), "utf8");
    expect(src).toContain("github.event.workflow_run.event == 'workflow_dispatch'");
  });

  it("working agreement tells Cloud Agents the Action is the merge and not to stop", () => {
    const flow = readFileSync(DEV_WORKFLOW, "utf8");
    const policy = readFileSync(MERGE_POLICY, "utf8");
    expect(flow).toContain("cursor-automerge.yml");
    expect(flow).toContain("You do not `gh pr merge`");
    expect(flow).toContain("waiting for a human to merge");
    expect(policy).toContain("cursor-automerge.yml");
    expect(policy).toContain("must not stop to ask for a merge");
    expect(flow).toContain("Bugbot SUCCESS is not a substitute");
    expect(policy).toContain("Bugbot SUCCESS is not a substitute");
    const readme = readFileSync(join(__dirname, "..", "README.md"), "utf8");
    expect(readme).toContain("Bugbot SUCCESS is not a substitute");
    expect(readme).not.toContain("lupe SUCCESS when Bugbot did not conclude SUCCESS");
    const merger = readFileSync(SCRIPT, "utf8");
    expect(merger).toContain("Bugbot SUCCESS is not a substitute");
    expect(merger).not.toContain('AI_REVIEWER="bugbot"');
  });
});
