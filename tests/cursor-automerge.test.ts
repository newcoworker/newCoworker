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
const MERGE_SHA = "mmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmm";
// A main tip one commit past the merge commit: main is ahead of it.
const NEW_TIP = "nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn";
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
  mergeCommit?: { oid?: string };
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
  if [ -f "$STUB_DIR/workflow-run-fail-codeql" ] && [ "\${3:-}" = "CodeQL" ]; then
    echo "gh: HTTP 403: Resource not accessible by integration" >&2
    exit 1
  fi
  if [ -f "$STUB_DIR/workflow-run-fail-ci" ] && [ "\${3:-}" = "CI" ]; then
    echo "gh: HTTP 403: Resource not accessible by integration" >&2
    exit 1
  fi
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
  # With --paginate, gh prints one JSON object per page and applies --jq
  # to each page in turn. The stub mirrors that when graphql-pages.json
  # lists the pages; otherwise it falls back to the single graphql.json.
  if printf '%s\n' "$@" | grep -q -- "--paginate" && [ -f "$STUB_DIR/graphql-pages.json" ]; then
    page_count=$(jq 'length' "$STUB_DIR/graphql-pages.json")
    i=0
    while [ "$i" -lt "$page_count" ]; do
      apply_jq "$(jq -c ".[$i]" "$STUB_DIR/graphql-pages.json")"
      i=$((i + 1))
    done
  else
    apply_jq "\$(cat "$STUB_DIR/graphql.json")"
  fi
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

if [[ "\$endpoint" == *"/issues/"*"/comments" ]]; then
  # The real API returns 30 comments per page. Without --paginate the
  # script sees only the first page. With --paginate, gh prints one JSON
  # array per page, and --jq is applied to each page in turn, so a "last"
  # in the filter only ever sees one page. The stub mirrors that, so a
  # sticky past comment 30 only resolves when the script paginates, and
  # a "last" across pages only works when the script concatenates the
  # pages (jq -s) before filtering.
  raw="\$(cat "$STUB_DIR/issue-comments.json")"
  if printf '%s\n' "\$@" | grep -q -- "--paginate"; then
    total=\$(printf '%s' "$raw" | jq 'length')
    start=0
    while [ "$start" -lt "$total" ]; do
      page=\$(printf '%s' "$raw" | jq -c ".[\$start:\$((start + 30))]")
      apply_jq "$page"
      start=$((start + 30))
    done
  else
    apply_jq "\$(printf '%s' "$raw" | jq -c '.[0:30]')"
  fi
  exit 0
fi

if [[ "\$endpoint" == *"/annotations" ]]; then
  if [ -f "$STUB_DIR/annotations.json" ]; then
    apply_jq "\$(cat "$STUB_DIR/annotations.json")"
  else
    apply_jq "[]"
  fi
  exit 0
fi

if [[ "\$endpoint" == *"/rerun-failed-jobs" ]]; then
  if [ -f "$STUB_DIR/rerun-fail" ]; then
    echo "HTTP 500: Internal Server Error" >&2
    exit 1
  fi
  printf '%s\\n' "\$*" >> "$STUB_DIR/reruns.txt"
  # A re-run starts a new attempt of the same workflow run, so a second
  # evaluation sees it in progress and does not re-run again.
  if [ -f "$STUB_DIR/workflow-run.json" ]; then
    jq '.run_attempt = ((.run_attempt // 1) + 1) | .status = "in_progress"' "$STUB_DIR/workflow-run.json" > "$STUB_DIR/workflow-run.json.tmp" && mv "$STUB_DIR/workflow-run.json.tmp" "$STUB_DIR/workflow-run.json" || true
  fi
  printf '%s\\n' '{"id":999,"run_attempt":2,"status":"in_progress"}'
  exit 0
fi

if [[ "\$endpoint" == *"/actions/runs/"* ]]; then
  if [ -f "$STUB_DIR/workflow-run-fail" ]; then
    echo "HTTP 500: Internal Server Error" >&2
    exit 1
  fi
  if [ -f "$STUB_DIR/workflow-run.json" ]; then
    apply_jq "\$(cat "$STUB_DIR/workflow-run.json")"
  else
    apply_jq '{"id":999,"run_attempt":1,"status":"completed"}'
  fi
  exit 0
fi

if [[ "\$endpoint" == *"/actions/runs"* ]]; then
  # List workflow runs (e.g. ?head_sha=...): the post-merge CI check polls
  # this until a CI run for the dispatch SHA appears. Filter by the
  # head_sha in the query, the way the real API does, so a run for a
  # different SHA does not satisfy the wait.
  if [ -f "$STUB_DIR/actions-runs.json" ]; then
    raw="\$(cat "$STUB_DIR/actions-runs.json")"
    head_sha=\$(printf '%s' "\$endpoint" | sed -n 's/.*head_sha=\\([^&]*\\).*/\\1/p')
    if [ -n "\$head_sha" ]; then
      raw=\$(printf '%s' "\$raw" | jq -c --arg sha "\$head_sha" '{total_count: ([.workflow_runs[]? | select(.head_sha == \$sha)] | length), workflow_runs: [.workflow_runs[]? | select(.head_sha == \$sha)]}')
    fi
    apply_jq "\$raw"
  else
    apply_jq '{"total_count":0,"workflow_runs":[]}'
  fi
  exit 0
fi

if [[ "\$endpoint" == *"/compare/"* ]]; then
  # Default-branch compare for the post-merge main-SHA wait: status is
  # identical, ahead, behind, or diverged. The real compare payload has
  # no head_commit key, so the stub must not invent one: the main tip
  # comes from the branches read below.
  if [ -f "$STUB_DIR/compare.json" ]; then
    apply_jq "\$(cat "$STUB_DIR/compare.json")"
  else
    apply_jq '{"status":"identical","ahead_by":0,"behind_by":0}'
  fi
  exit 0
fi

if [[ "\$endpoint" == *"/branches/"* ]]; then
  # Default-branch read for the main tip, once the compare status is
  # accepted. The branches endpoint is the source of the dispatch SHA.
  if [ -f "$STUB_DIR/branch.json" ]; then
    apply_jq "\$(cat "$STUB_DIR/branch.json")"
  else
    apply_jq '{"name":"main","commit":{"sha":""}}'
  fi
  exit 0
fi

if [[ "\$endpoint" == *"/rerequest" ]]; then
  # Retained only so fail-first checks against the pre-round-2 script
  # exercise its check-runs rerequest endpoint; the script no longer
  # calls it (Actions runs use rerun-failed-jobs).
  printf '%s\\n' "\$*" >> "$STUB_DIR/reruns.txt"
  printf '%s\\n' '{"id":1,"status":"completed","conclusion":"success"}'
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
  seedComments(sb, [lupeSticky(SHA)]);
}

// A lupe sticky comment as the workflow's bot account writes it: the
// summary marker plus the lupe-state block carrying lastReviewedSha.
function lupeSticky(
  sha: string,
  author: { login: string; type: string } = { login: "github-actions[bot]", type: "Bot" }
) {
  return {
    user: author,
    body: `<!-- lupe-summary -->\n\n## Lupe review\n\n<!-- lupe-state: {"version":1,"lastReviewedSha":"${sha}","findingCount":0} -->`
  };
}

function seedComments(sb: Sandbox, comments: unknown[]) {
  writeJson(sb, "issue-comments.json", comments);
}

function run(
  sb: Sandbox,
  env: Record<string, string> = {}
): { status: number | null; out: string; merges: string; log: string; workflows: string; reruns: string } {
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
  const rerunsPath = join(sb.dir, "reruns.txt");
  return {
    status: res.status,
    out: `${res.stdout}${res.stderr}`,
    merges: readFileSyncExists(mergesPath),
    log: readFileSyncExists(logPath),
    workflows: readFileSyncExists(workflowsPath),
    reruns: readFileSyncExists(rerunsPath)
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
    expect(res.merges).not.toMatch(/--author-email/);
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
    expect(res.merges).not.toMatch(/--author-email/);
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
    expect(res.merges).not.toMatch(/--author-email/);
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
    expect(res.merges).not.toMatch(/--author-email/);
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

  // A check run can report status in_progress with a terminal conclusion
  // and a completed_at after it finished (#2321: Dependency Audit stayed
  // in_progress with conclusion success and completed_at 01:18:26Z, and
  // that stale status blocked the auto-merge). That shape counts as
  // complete and must not block the merge.
  it("merges when a check reports in_progress with a terminal conclusion and a completed_at", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 87);
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "completed", conclusion: "success" },
        { name: "Cursor Bugbot", status: "completed", conclusion: "success" },
        { name: "lupe", status: "completed", conclusion: "success" },
        { name: "Dependency Audit", status: "in_progress", conclusion: "success", completed_at: "2026-11-23T18:18:26Z" }
      ]
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).not.toMatch(/still has checks running/);
    expect(res.merges).toMatch(/pr merge 87 /);
  });

  // Guard: a check with no completed_at and no conclusion is genuinely
  // still running and still blocks.
  it("still blocks when a check has no completed_at and no conclusion", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 88);
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "completed", conclusion: "success" },
        { name: "Cursor Bugbot", status: "completed", conclusion: "success" },
        { name: "lupe", status: "completed", conclusion: "success" },
        { name: "Dependency Audit", status: "in_progress", conclusion: null }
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
    expect(res.merges).not.toMatch(/--author-email/);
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
    expect(res.merges).not.toMatch(/--author-email/);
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

  // A GITHUB_TOKEN squash-merge emits no push event, so CodeQL on main
  // never starts on its own. The merger dispatches it after a merge it
  // performed, at most once per merge, and a dispatch failure is logged,
  // never fatal.
  function codeqlDispatches(workflows: string): string[] {
    return workflows.split("\n").filter((line) => line.includes("workflow run CodeQL"));
  }

  it("dispatches CodeQL on main exactly once after a direct squash-merge", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 100);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.merges).toMatch(/pr merge 100 /);
    expect(res.workflows).toMatch(/workflow run CI /);
    const codeql = codeqlDispatches(res.workflows);
    expect(codeql).toHaveLength(1);
    expect(codeql[0]).toMatch(/--ref main/);
  });

  it("dispatches CodeQL on main once after an async merge", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 102);
    writeFileSync(
      join(sb.dir, "merge-error.txt"),
      "GraphQL: This pull request is part of a stack and must be merged using the asynchronous merge REST API.\n"
    );
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/via asynchronous merge/);
    const codeql = codeqlDispatches(res.workflows);
    expect(codeql).toHaveLength(1);
    expect(codeql[0]).toMatch(/--ref main/);
  });

  it("does not dispatch CodeQL when the merge was already done by another run", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 101);
    writeFileSync(join(sb.dir, "merge-fail-until"), "1");
    writeJson(sb, "pr-state-late.json", { state: "MERGED" });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/PR #101 is now MERGED/);
    expect(res.workflows).toMatch(/workflow run CI /);
    expect(codeqlDispatches(res.workflows)).toHaveLength(0);
  });

  it("logs a CodeQL dispatch failure and still exits 0", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 103);
    writeFileSync(join(sb.dir, "workflow-run-fail-codeql"), "");
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.merges).toMatch(/pr merge 103 /);
    expect(res.out).toMatch(/CodeQL dispatch on main failed/);
    expect(res.workflows).toMatch(/workflow run CI /);
  });

  // Bugbot High (PR #2363): evaluate_pr is invoked as
  // `evaluate_pr || FAILED=1`, which disables set -e inside it, so the
  // function's status is its last command. dispatch_main_ci used to be
  // last; the new CodeQL `if` always returns 0 and now hides a failed CI
  // dispatch, so the merge job succeeds without starting production CI
  // and main-failure-watch never sees a run to retry. The CI dispatch
  // exit code is captured and returned, while a CodeQL dispatch failure
  // stays logged and non-fatal by design.
  it("fails the job when the CI dispatch fails after a direct squash-merge", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 104);
    writeFileSync(join(sb.dir, "workflow-run-fail-ci"), "");
    const res = run(sb);
    expect(res.status).toBe(1);
    expect(res.merges).toMatch(/pr merge 104 /);
    expect(res.workflows).toMatch(/workflow run CI /);
    expect(res.out).toMatch(/CI dispatch on main failed/);
    // The merge still happened, so CodeQL is still dispatched once.
    expect(codeqlDispatches(res.workflows)).toHaveLength(1);
  });

  it("fails the job when the CI dispatch fails and the merge was already done by another run", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 105);
    writeFileSync(join(sb.dir, "merge-fail-until"), "1");
    writeJson(sb, "pr-state-late.json", { state: "MERGED" });
    writeFileSync(join(sb.dir, "workflow-run-fail-ci"), "");
    const res = run(sb);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/PR #105 is now MERGED/);
    expect(res.workflows).toMatch(/workflow run CI /);
    expect(res.out).toMatch(/CI dispatch on main failed/);
    expect(codeqlDispatches(res.workflows)).toHaveLength(0);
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

  // The bot-author approach was rejected by GitHub: run 46788138168
  // (Dec 1) failed with "GraphQL: Invalid email address
  // (mergePullRequest)" because the github-actions[bot] noreply address
  // is not a verified email of the merging actor. The script no longer
  // passes --author-email, so the squash is authored by the merging
  // actor. Vercel's private-repo author check needs a different fix,
  // tracked separately.
  it("squash-merges without --author-email", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 110);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.merges).toMatch(/pr merge 110 .*--squash.*--delete-branch/);
    expect(res.merges).not.toMatch(/--author-email/);
  });

  it("treats an authorEmail merge error as a generic non-retryable error", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 111);
    writeFileSync(
      join(sb.dir, "merge-error.txt"),
      "GraphQL: authorEmail must be a verified email address\n"
    );
    const res = run(sb);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/Non-retryable merge error/);
    expect(res.out).not.toMatch(/refusing to fall back/);
    expect(res.merges).toBe("");
    expect(res.workflows).toBe("");
    expect(readFileSyncExists(join(sb.dir, "merge-attempts")).trim()).toBe("1");
  });

  // #2365 (Nov 30): the auto-merge run's `gh pr merge` returned
  // "non-200 OK status code: 504 Gateway Timeout" AFTER GitHub had
  // recorded the merge, so merge_with_retry called it non-retryable,
  // returned 1, and never dispatched CI on main. A gateway error is
  // retryable, and after every failed attempt the PR state is re-read:
  // when the PR is MERGED, the merge counts as success.
  it("treats a 504 Gateway Timeout as retryable and dispatches CI when the PR is already MERGED", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 112);
    writeFileSync(
      join(sb.dir, "merge-error.txt"),
      "non-200 OK status code: 504 Gateway Timeout\n"
    );
    writeJson(sb, "pr-state-late.json", { state: "MERGED" });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/now MERGED/);
    expect(res.out).toMatch(/gateway error/);
    expect(res.merges).toBe("");
    expect(res.workflows).toMatch(/workflow run CI /);
    expect(codeqlDispatches(res.workflows)).toHaveLength(1);
  });

  it("retries a 504 when the PR is still OPEN, then fails after exhausting attempts", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 113);
    writeFileSync(
      join(sb.dir, "merge-error.txt"),
      "non-200 OK status code: 504 Gateway Timeout\n"
    );
    writeJson(sb, "pr-state-late.json", { state: "OPEN" });
    const res = run(sb);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/Exhausted 5 merge attempts/);
    expect(res.merges).toBe("");
    expect(res.workflows).toBe("");
    expect(readFileSyncExists(join(sb.dir, "merge-attempts")).trim()).toBe("5");
  });

  it("retries 502 and 503 gateway errors", () => {
    for (const [pr, error] of [
      [114, "non-200 OK status code: 502 Bad Gateway\n"],
      [115, "non-200 OK status code: 503 Service Unavailable\n"]
    ] as const) {
      const sb = makeSandbox();
      seedGreenPr(sb, pr);
      writeFileSync(join(sb.dir, "merge-error.txt"), error);
      writeJson(sb, "pr-state-late.json", { state: "OPEN" });
      const res = run(sb);
      expect(res.status, error).toBe(1);
      expect(res.out, error).toMatch(/Exhausted 5 merge attempts/);
      expect(res.merges, error).toBe("");
      expect(res.workflows, error).toBe("");
      expect(readFileSyncExists(join(sb.dir, "merge-attempts")).trim(), error).toBe("5");
    }
  });

  it("re-reads PR state after a non-retryable 403 and dispatches CI when the PR is already MERGED", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 116);
    writeFileSync(join(sb.dir, "merge-error.txt"), "HTTP 403: Resource not accessible by integration\n");
    writeJson(sb, "pr-state-late.json", { state: "MERGED" });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/now MERGED/);
    expect(res.merges).toBe("");
    expect(res.workflows).toMatch(/workflow run CI /);
    // Another run landed this merge, so CodeQL is not dispatched again.
    expect(codeqlDispatches(res.workflows)).toHaveLength(0);
  });

  // #2367 lupe follow-up (main-sha-exact-match-wait): main may move past
  // the merge commit before the post-merge wait finishes, when another
  // PR merges first. The wait must accept main at or ahead of the merge
  // commit, and the CI-run lookup must use the SHA main had at dispatch
  // time (the tip the wait just confirmed), not only the merge commit.
  function seedCompare(sb: Sandbox, value: { status: string; headSha: string }) {
    // The real compare payload has no head_commit key (verified against
    // the live API): status, ahead_by, behind_by, base_commit,
    // merge_base_commit, commits, and files only. The main tip comes
    // from the branches read, seeded here as branch.json.
    writeJson(sb, "compare.json", {
      status: value.status,
      ahead_by: value.status === "ahead" ? 1 : 0,
      behind_by: value.status === "behind" ? 1 : 0
    });
    writeJson(sb, "branch.json", { name: "main", commit: { sha: value.headSha } });
  }

  // After a successful merge, CI on main is dispatched only once the
  // default branch is at the merge commit, and the job fails if no CI
  // run appears for that SHA, so a missed production deploy is visible.
  it("waits for main to reach the merge commit and verifies a CI run for it before finishing", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 117, { mergeCommit: { oid: MERGE_SHA } });
    seedCompare(sb, { status: "identical", headSha: MERGE_SHA });
    writeJson(sb, "actions-runs.json", {
      total_count: 1,
      workflow_runs: [{ id: 1, name: "CI", head_sha: MERGE_SHA, status: "completed", conclusion: "success" }]
    });
    const res = run(sb, { MAIN_SHA_WAIT_SECONDS: "0", CI_RUN_WAIT_SECONDS: "0" });
    expect(res.status).toBe(0);
    expect(res.merges).toMatch(/pr merge 117 /);
    expect(res.log).toMatch(/compare\//);
    expect(res.log).toMatch(/branches\/main/);
    expect(res.log).toMatch(/actions\/runs\?head_sha=mmmm/);
    expect(res.workflows).toMatch(/workflow run CI /);
  });

  it("fails the job when main never reaches the merge commit", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 118, { mergeCommit: { oid: MERGE_SHA } });
    seedCompare(sb, { status: "behind", headSha: "dddddddddddddddddddddddddddddddddddddddd" });
    const res = run(sb, { MAIN_SHA_WAIT_SECONDS: "0" });
    expect(res.status).toBe(1);
    expect(res.merges).toMatch(/pr merge 118 /);
    expect(res.out).toMatch(/not at the merge commit/);
    expect(res.workflows).not.toMatch(/workflow run CI /);
  });

  it("fails the job when no CI run appears for the merge commit", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 119, { mergeCommit: { oid: MERGE_SHA } });
    seedCompare(sb, { status: "identical", headSha: MERGE_SHA });
    writeJson(sb, "actions-runs.json", { total_count: 0, workflow_runs: [] });
    const res = run(sb, { CI_RUN_WAIT_SECONDS: "0" });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/No CI run appeared/);
    expect(res.log).toMatch(/branches\/main/);
    expect(res.workflows).toMatch(/workflow run CI /);
  });

  it("dispatches CI when main is ahead of the merge commit and a CI run for the current main SHA exists", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 120, { mergeCommit: { oid: MERGE_SHA } });
    seedCompare(sb, { status: "ahead", headSha: NEW_TIP });
    writeJson(sb, "actions-runs.json", {
      total_count: 1,
      workflow_runs: [{ id: 1, name: "CI", head_sha: NEW_TIP, status: "completed", conclusion: "success" }]
    });
    const res = run(sb, { MAIN_SHA_WAIT_SECONDS: "0", CI_RUN_WAIT_SECONDS: "0" });
    expect(res.status).toBe(0);
    expect(res.merges).toMatch(/pr merge 120 /);
    expect(res.out).not.toMatch(/not at the merge commit/);
    expect(res.workflows).toMatch(/workflow run CI /);
    // The CI-run lookup must use the dispatch SHA (the main tip), not
    // the merge commit: a run for the merge SHA alone would not satisfy
    // it once main has moved on.
    expect(res.log).toMatch(/branches\/main/);
    expect(res.log).toMatch(/actions\/runs\?head_sha=nnnn/);
    expect(res.log).not.toMatch(/actions\/runs\?head_sha=mmmm/);
  });

  it("fails the job when main is ahead but no CI run appears for the dispatch SHA, even when one exists for the merge commit", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 121, { mergeCommit: { oid: MERGE_SHA } });
    seedCompare(sb, { status: "ahead", headSha: NEW_TIP });
    writeJson(sb, "actions-runs.json", {
      total_count: 1,
      workflow_runs: [{ id: 1, name: "CI", head_sha: MERGE_SHA, status: "completed", conclusion: "success" }]
    });
    const res = run(sb, { MAIN_SHA_WAIT_SECONDS: "0", CI_RUN_WAIT_SECONDS: "0" });
    expect(res.status).toBe(1);
    expect(res.merges).toMatch(/pr merge 121 /);
    expect(res.out).toMatch(/No CI run appeared/);
    expect(res.out).toMatch(/nnnn/);
    expect(res.log).toMatch(/branches\/main/);
    expect(res.workflows).toMatch(/workflow run CI /);
  });

  it("merges when an earlier lupe FAILURE is superseded by a later lupe SUCCESS on the same head", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 60);
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "completed", conclusion: "success" },
        { name: "Cursor Bugbot", status: "completed", conclusion: "success" },
        {
          name: "lupe",
          status: "completed",
          conclusion: "failure",
          started_at: "2026-11-23T23:10:00Z",
          created_at: "2026-11-23T23:10:00Z"
        },
        {
          name: "lupe",
          status: "completed",
          conclusion: "success",
          started_at: "2026-11-23T23:13:00Z",
          created_at: "2026-11-23T23:13:00Z"
        }
      ]
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/Squash-merging PR #60/);
    expect(res.merges).toMatch(/pr merge 60 /);
    expect(res.workflows).toMatch(/workflow run CI /);
  });

  it("refuses when lupe failed and there is no later lupe success", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 61);
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "completed", conclusion: "success" },
        { name: "Cursor Bugbot", status: "completed", conclusion: "success" },
        {
          name: "lupe",
          status: "completed",
          conclusion: "failure",
          started_at: "2026-11-23T23:10:00Z",
          created_at: "2026-11-23T23:10:00Z"
        }
      ]
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/no lupe SUCCESS/);
    expect(res.merges).toBe("");
  });

  it("refuses as pending when a draft skip lupe SUCCESS is followed by a lupe run still queued", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 62);
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "completed", conclusion: "success" },
        { name: "Cursor Bugbot", status: "completed", conclusion: "success" },
        {
          name: "lupe",
          status: "completed",
          conclusion: "success",
          started_at: "2026-11-23T22:48:00Z",
          created_at: "2026-11-23T22:48:00Z"
        },
        {
          name: "lupe",
          status: "queued",
          conclusion: null,
          started_at: null,
          created_at: "2026-11-23T23:05:00Z"
        }
      ]
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/still has checks running/);
    expect(res.merges).toBe("");
  });

  it("refuses as pending when a draft skip lupe SUCCESS is followed by a lupe run still in progress", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 63);
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "completed", conclusion: "success" },
        { name: "Cursor Bugbot", status: "completed", conclusion: "success" },
        {
          name: "lupe",
          status: "completed",
          conclusion: "success",
          started_at: "2026-11-23T22:48:00Z",
          created_at: "2026-11-23T22:48:00Z"
        },
        {
          name: "lupe",
          status: "in_progress",
          conclusion: null,
          started_at: "2026-11-23T23:05:00Z",
          created_at: "2026-11-23T23:05:00Z"
        }
      ]
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/still has checks running/);
    expect(res.merges).toBe("");
  });

  it("refuses when lupe succeeded but the sticky reviewed a different head", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 64);
    seedComments(sb, [lupeSticky("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")]);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/not a review of this head/);
    expect(res.merges).toBe("");
  });

  it("refuses when lupe succeeded but there is no bot sticky at all (draft skip)", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 65);
    seedComments(sb, []);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/not a review of this head/);
    expect(res.merges).toBe("");
  });

  it("refuses when only a non-bot comment carries a matching lupe-state marker", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 66);
    seedComments(sb, [lupeSticky(SHA, { login: "brianlane", type: "User" })]);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/not a review of this head/);
    expect(res.merges).toBe("");
  });

  // The e2e thread gate fails Vercel Deploy with the distinct
  // e2e-gate-thread-block annotation; once the threads resolve, the
  // auto-merge gate re-runs that job once per workflow run attempt
  // instead of leaving the PR blocked forever. Vercel Deploy and E2E are
  // jobs in the same CI workflow run, so every held run gets a details_url
  // into that run; the script takes the run id from it for
  // rerun-failed-jobs.
  const WORKFLOW_RUN_ID = 999;

  function gateHeldChecks(sb: Sandbox, held: Array<Record<string, unknown>>) {
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "completed", conclusion: "success", id: 1, started_at: "2026-11-23T23:00:00Z", created_at: "2026-11-23T23:00:00Z" },
        { name: "Cursor Bugbot", status: "completed", conclusion: "success", id: 2, started_at: "2026-11-23T23:00:00Z", created_at: "2026-11-23T23:00:00Z" },
        { name: "lupe", status: "completed", conclusion: "success", id: 3, started_at: "2026-11-23T23:01:00Z", created_at: "2026-11-23T23:01:00Z" },
        ...held.map((run) => ({
          ...run,
          details_url: `https://github.com/${REPO}/actions/runs/${WORKFLOW_RUN_ID}/job/${run.id as number}`
        }))
      ]
    });
  }

  function seedWorkflowRun(sb: Sandbox, run: { run_attempt?: number; status?: string } = {}) {
    writeJson(sb, "workflow-run.json", {
      id: WORKFLOW_RUN_ID,
      run_attempt: run.run_attempt ?? 1,
      status: run.status ?? "completed"
    });
  }

  function threadBlockAnnotations(sb: Sandbox) {
    writeJson(sb, "annotations.json", [
      { message: "e2e-gate-thread-block: 2 unresolved review thread(s), fix/resolve them, then re-run this job (threads cannot self-resolve, so polling would not help)." }
    ]);
  }

  // The pre-marker thread-block failure text: before the distinct marker
  // existed, e2e-gate.sh failed on open threads with this message, so PRs
  // blocked before this PR merges carry it instead of the marker.
  function legacyGateAnnotations(sb: Sandbox) {
    writeJson(sb, "annotations.json", [
      { message: "e2e gate: 2 unresolved review thread(s), fix/resolve them, then re-run this job (threads cannot self-resolve, so polling would not help)." }
    ]);
  }

  // Annotations carrying one exact e2e-gate.sh message, for the gate-error
  // shapes that must never trigger a re-run.
  function gateAnnotations(sb: Sandbox, message: string) {
    writeJson(sb, "annotations.json", [{ message }]);
  }

  it("re-runs a gate-held job that failed only on the thread gate, once, when threads are now resolved", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 70);
    gateHeldChecks(sb, [
      { name: "Vercel Deploy", status: "completed", conclusion: "failure", id: 101, started_at: "2026-11-23T23:05:00Z", created_at: "2026-11-23T23:05:00Z" },
      { name: "E2E (live AI + AiFlows)", status: "completed", conclusion: "skipped", id: 102, started_at: "2026-11-23T23:06:00Z", created_at: "2026-11-23T23:06:00Z" }
    ]);
    threadBlockAnnotations(sb);
    seedWorkflowRun(sb);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/re-ran the gate-held job/);
    expect(res.merges).toBe("");
    expect(res.reruns).toMatch(/actions\/runs\/999\/rerun-failed-jobs/);
  });

  it("does not re-run a gate-held job while review threads are still open", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 71);
    gateHeldChecks(sb, [
      { name: "Vercel Deploy", status: "completed", conclusion: "failure", id: 101, started_at: "2026-11-23T23:05:00Z", created_at: "2026-11-23T23:05:00Z" },
      { name: "E2E (live AI + AiFlows)", status: "completed", conclusion: "skipped", id: 102, started_at: "2026-11-23T23:06:00Z", created_at: "2026-11-23T23:06:00Z" }
    ]);
    threadBlockAnnotations(sb);
    seedWorkflowRun(sb);
    writeJson(sb, "graphql.json", {
      data: { repository: { pullRequest: { reviewThreads: { nodes: [{ isResolved: false }] } } } }
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/has a non-success check/);
    expect(res.merges).toBe("");
    expect(res.reruns).toBe("");
  });

  it("does not re-run a gate-held job that failed for a real build failure", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 72);
    gateHeldChecks(sb, [
      { name: "Vercel Deploy", status: "completed", conclusion: "failure", id: 101, started_at: "2026-11-23T23:05:00Z", created_at: "2026-11-23T23:05:00Z" },
      { name: "E2E (live AI + AiFlows)", status: "completed", conclusion: "skipped", id: 102, started_at: "2026-11-23T23:06:00Z", created_at: "2026-11-23T23:06:00Z" }
    ]);
    writeJson(sb, "annotations.json", [
      { message: "Error: Command \"npm run build\" exited with 1" }
    ]);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/has a non-success check/);
    expect(res.merges).toBe("");
    expect(res.reruns).toBe("");
  });

  // filter=latest returns only the latest attempt per check, so "once" is
  // tracked by the workflow run attempt, not by counting same-name runs.
  // A thread that reopens after attempt 2 gets one more re-run (attempt 3);
  // attempt 3 is the cap, so a run already there never re-runs again.
  it("does not re-run a gate-held job whose workflow run is already on attempt 3", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 73);
    gateHeldChecks(sb, [
      { name: "Vercel Deploy", status: "completed", conclusion: "failure", id: 101, started_at: "2026-11-23T23:05:00Z", created_at: "2026-11-23T23:05:00Z" },
      { name: "E2E (live AI + AiFlows)", status: "completed", conclusion: "skipped", id: 102, started_at: "2026-11-23T23:06:00Z", created_at: "2026-11-23T23:06:00Z" }
    ]);
    threadBlockAnnotations(sb);
    seedWorkflowRun(sb, { run_attempt: 3 });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/already on attempt 3/);
    expect(res.out).toMatch(/capped at 3 attempts/);
    expect(res.merges).toBe("");
    expect(res.reruns).toBe("");
  });

  it("re-runs a gate-held job whose workflow run is already on attempt 2 when threads are now resolved", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 74);
    gateHeldChecks(sb, [
      { name: "Vercel Deploy", status: "completed", conclusion: "failure", id: 101, started_at: "2026-11-23T23:05:00Z", created_at: "2026-11-23T23:05:00Z" },
      { name: "E2E (live AI + AiFlows)", status: "completed", conclusion: "skipped", id: 102, started_at: "2026-11-23T23:06:00Z", created_at: "2026-11-23T23:06:00Z" }
    ]);
    threadBlockAnnotations(sb);
    seedWorkflowRun(sb, { run_attempt: 2 });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/re-ran the gate-held job/);
    expect(res.merges).toBe("");
    expect(res.reruns).toMatch(/actions\/runs\/999\/rerun-failed-jobs/);
  });

  // A failed required check leaves the PR BLOCKED, so the rerun check runs
  // before the CLEAN refusal: without that, the addendum can never fire
  // on a real PR.
  it("re-runs a gate-held job on a BLOCKED PR when threads are now resolved", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 80, { mergeStateStatus: "BLOCKED" });
    gateHeldChecks(sb, [
      { name: "Vercel Deploy", status: "completed", conclusion: "failure", id: 101, started_at: "2026-11-23T23:05:00Z", created_at: "2026-11-23T23:05:00Z" },
      { name: "E2E (live AI + AiFlows)", status: "completed", conclusion: "skipped", id: 102, started_at: "2026-11-23T23:06:00Z", created_at: "2026-11-23T23:06:00Z" }
    ]);
    threadBlockAnnotations(sb);
    seedWorkflowRun(sb);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/re-ran the gate-held job/);
    expect(res.out).not.toMatch(/mergeStateStatus is BLOCKED/);
    expect(res.merges).toBe("");
    expect(res.reruns).toMatch(/actions\/runs\/999\/rerun-failed-jobs/);
  });

  it("re-runs when Vercel Deploy failed with the legacy e2e gate text and E2E is skipped", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 81, { mergeStateStatus: "BLOCKED" });
    gateHeldChecks(sb, [
      { name: "Vercel Deploy", status: "completed", conclusion: "failure", id: 101, started_at: "2026-11-23T23:05:00Z", created_at: "2026-11-23T23:05:00Z" },
      { name: "E2E (live AI + AiFlows)", status: "completed", conclusion: "skipped", id: 102, started_at: "2026-11-23T23:06:00Z", created_at: "2026-11-23T23:06:00Z" }
    ]);
    legacyGateAnnotations(sb);
    seedWorkflowRun(sb);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/re-ran the gate-held job/);
    expect(res.merges).toBe("");
    expect(res.reruns).toMatch(/actions\/runs\/999\/rerun-failed-jobs/);
  });

  // The exact #2322 shape: Vercel Deploy failed on the thread gate, and
  // both E2E and IndexNow ping are skipped, because IndexNow needs
  // vercel-deploy. A skipped IndexNow is gate-held; a failed one is not.
  it("re-runs the exact #2322 shape: Vercel Deploy failed, E2E and IndexNow both skipped", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 87, { mergeStateStatus: "BLOCKED" });
    gateHeldChecks(sb, [
      { name: "Vercel Deploy", status: "completed", conclusion: "failure", id: 101, started_at: "2026-11-23T23:05:00Z", created_at: "2026-11-23T23:05:00Z" },
      { name: "E2E (live AI + AiFlows)", status: "completed", conclusion: "skipped", id: 102, started_at: "2026-11-23T23:06:00Z", created_at: "2026-11-23T23:06:00Z" },
      { name: "IndexNow ping", status: "completed", conclusion: "skipped", id: 103, started_at: "2026-11-23T23:07:00Z", created_at: "2026-11-23T23:07:00Z" }
    ]);
    gateAnnotations(sb, "e2e gate: 1 unresolved review thread(s), fix/resolve them, then re-run this job (threads cannot self-resolve, so polling would not help).");
    seedWorkflowRun(sb);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/re-ran the gate-held job/);
    expect(res.merges).toBe("");
    expect(res.reruns).toMatch(/actions\/runs\/999\/rerun-failed-jobs/);
  });

  it("does not re-run when IndexNow ping failed, even with a gate-looking annotation", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 88, { mergeStateStatus: "BLOCKED" });
    gateHeldChecks(sb, [
      { name: "Vercel Deploy", status: "completed", conclusion: "failure", id: 101, started_at: "2026-11-23T23:05:00Z", created_at: "2026-11-23T23:05:00Z" },
      { name: "E2E (live AI + AiFlows)", status: "completed", conclusion: "skipped", id: 102, started_at: "2026-11-23T23:06:00Z", created_at: "2026-11-23T23:06:00Z" },
      { name: "IndexNow ping", status: "completed", conclusion: "failure", id: 103, started_at: "2026-11-23T23:07:00Z", created_at: "2026-11-23T23:07:00Z" }
    ]);
    gateAnnotations(sb, "e2e gate: 1 unresolved review thread(s), fix/resolve them, then re-run this job (threads cannot self-resolve, so polling would not help).");
    seedWorkflowRun(sb);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/has a non-success check/);
    expect(res.merges).toBe("");
    expect(res.reruns).toBe("");
  });

  // The legacy match is narrowed to the thread-block shape only. The
  // gate's other errors share the "e2e gate:" prefix but are real
  // failures, so none of them may trigger a re-run.
  it("does not re-run when Vercel Deploy failed with 'e2e gate: check(s) failed'", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 89, { mergeStateStatus: "BLOCKED" });
    gateHeldChecks(sb, [
      { name: "Vercel Deploy", status: "completed", conclusion: "failure", id: 101, started_at: "2026-11-23T23:05:00Z", created_at: "2026-11-23T23:05:00Z" },
      { name: "E2E (live AI + AiFlows)", status: "completed", conclusion: "skipped", id: 102, started_at: "2026-11-23T23:06:00Z", created_at: "2026-11-23T23:06:00Z" }
    ]);
    gateAnnotations(sb, "e2e gate: check(s) failed, Tests");
    seedWorkflowRun(sb);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/has a non-success check/);
    expect(res.merges).toBe("");
    expect(res.reruns).toBe("");
  });

  it("does not re-run when Vercel Deploy failed with 'e2e gate: commit status(es) failed'", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 90, { mergeStateStatus: "BLOCKED" });
    gateHeldChecks(sb, [
      { name: "Vercel Deploy", status: "completed", conclusion: "failure", id: 101, started_at: "2026-11-23T23:05:00Z", created_at: "2026-11-23T23:05:00Z" },
      { name: "E2E (live AI + AiFlows)", status: "completed", conclusion: "skipped", id: 102, started_at: "2026-11-23T23:06:00Z", created_at: "2026-11-23T23:06:00Z" }
    ]);
    gateAnnotations(sb, "e2e gate: commit status(es) failed, ci");
    seedWorkflowRun(sb);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/has a non-success check/);
    expect(res.merges).toBe("");
    expect(res.reruns).toBe("");
  });

  it("does not re-run when Vercel Deploy failed with 'e2e gate: timed out'", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 91, { mergeStateStatus: "BLOCKED" });
    gateHeldChecks(sb, [
      { name: "Vercel Deploy", status: "completed", conclusion: "failure", id: 101, started_at: "2026-11-23T23:05:00Z", created_at: "2026-11-23T23:05:00Z" },
      { name: "E2E (live AI + AiFlows)", status: "completed", conclusion: "skipped", id: 102, started_at: "2026-11-23T23:06:00Z", created_at: "2026-11-23T23:06:00Z" }
    ]);
    gateAnnotations(sb, "e2e gate: timed out after 10m waiting on: Tests");
    seedWorkflowRun(sb);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/has a non-success check/);
    expect(res.merges).toBe("");
    expect(res.reruns).toBe("");
  });

  it("does not re-run while the workflow run is still in progress", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 82, { mergeStateStatus: "BLOCKED" });
    gateHeldChecks(sb, [
      { name: "Vercel Deploy", status: "completed", conclusion: "failure", id: 101, started_at: "2026-11-23T23:05:00Z", created_at: "2026-11-23T23:05:00Z" },
      { name: "E2E (live AI + AiFlows)", status: "completed", conclusion: "skipped", id: 102, started_at: "2026-11-23T23:06:00Z", created_at: "2026-11-23T23:06:00Z" }
    ]);
    threadBlockAnnotations(sb);
    seedWorkflowRun(sb, { status: "in_progress" });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/still in_progress/);
    expect(res.merges).toBe("");
    expect(res.reruns).toBe("");
  });

  it("logs and refuses when the re-run API call fails", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 83, { mergeStateStatus: "BLOCKED" });
    gateHeldChecks(sb, [
      { name: "Vercel Deploy", status: "completed", conclusion: "failure", id: 101, started_at: "2026-11-23T23:05:00Z", created_at: "2026-11-23T23:05:00Z" },
      { name: "E2E (live AI + AiFlows)", status: "completed", conclusion: "skipped", id: 102, started_at: "2026-11-23T23:06:00Z", created_at: "2026-11-23T23:06:00Z" }
    ]);
    threadBlockAnnotations(sb);
    seedWorkflowRun(sb);
    writeFileSync(join(sb.dir, "rerun-fail"), "");
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/failed to re-run workflow run 999/);
    expect(res.merges).toBe("");
    expect(res.reruns).toBe("");
  });

  // The Ready event run and the hourly sweep use different concurrency
  // groups, so they can evaluate back to back. The second one must see
  // the re-run already in progress and not call the API again.
  it("makes one re-run call across two back-to-back evaluations", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 84, { mergeStateStatus: "BLOCKED" });
    gateHeldChecks(sb, [
      { name: "Vercel Deploy", status: "completed", conclusion: "failure", id: 101, started_at: "2026-11-23T23:05:00Z", created_at: "2026-11-23T23:05:00Z" },
      { name: "E2E (live AI + AiFlows)", status: "completed", conclusion: "skipped", id: 102, started_at: "2026-11-23T23:06:00Z", created_at: "2026-11-23T23:06:00Z" }
    ]);
    threadBlockAnnotations(sb);
    seedWorkflowRun(sb);
    const first = run(sb);
    expect(first.status).toBe(0);
    expect(first.reruns).toMatch(/rerun-failed-jobs/);
    const second = run(sb);
    expect(second.status).toBe(0);
    expect(second.merges).toBe("");
    const calls = second.reruns.split("\n").filter((line) => line.includes("rerun-failed-jobs"));
    expect(calls).toHaveLength(1);
  });

  // The collapse keeps the highest check-run id per name: two runs with
  // the same started_at must resolve to the higher id, not whichever the
  // input order happened to list last.
  it("picks the higher id when two runs share the same started_at", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 85);
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "completed", conclusion: "success", id: 20, started_at: "2026-11-23T23:00:00Z", created_at: "2026-11-23T23:00:00Z" },
        { name: "Tests", status: "completed", conclusion: "failure", id: 10, started_at: "2026-11-23T23:00:00Z", created_at: "2026-11-23T23:00:00Z" },
        { name: "Cursor Bugbot", status: "completed", conclusion: "success", id: 2, started_at: "2026-11-23T23:00:00Z", created_at: "2026-11-23T23:00:00Z" },
        { name: "lupe", status: "completed", conclusion: "success", id: 3, started_at: "2026-11-23T23:01:00Z", created_at: "2026-11-23T23:01:00Z" }
      ]
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.merges).toMatch(/pr merge 85 /);
  });

  // A check run that never started has no started_at, so sorting by
  // started_at puts it last even when it was created first: a
  // never-started cancelled lupe run must not beat a later lupe
  // SUCCESS. The collapse keeps the highest check-run id per name,
  // and ids grow with creation, so the later success wins.
  it("a never-started cancelled check does not beat a later success", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 87);
    writeJson(sb, "check-runs.json", {
      check_runs: [
        { name: "Tests", status: "completed", conclusion: "success", id: 1, started_at: "2026-11-23T23:00:00Z" },
        { name: "Cursor Bugbot", status: "completed", conclusion: "success", id: 2, started_at: "2026-11-23T23:00:00Z" },
        { name: "lupe", status: "completed", conclusion: "cancelled", id: 10, started_at: null },
        { name: "lupe", status: "completed", conclusion: "success", id: 20, started_at: "2026-11-23T23:05:00Z" }
      ]
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.merges).toMatch(/pr merge 87 /);
  });

  // The unresolved-thread count must page through all review threads,
  // the way e2e-gate.sh does: an unresolved thread past the first 100
  // must still hold the gate.
  it("counts an unresolved thread past the first 100 review threads", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 88);
    const page1 = {
      data: { repository: { pullRequest: { reviewThreads: { nodes: Array.from({ length: 100 }, () => ({ isResolved: true })) } } } }
    };
    const page2 = {
      data: { repository: { pullRequest: { reviewThreads: { nodes: [{ isResolved: false }] } } } }
    };
    writeJson(sb, "graphql.json", page1);
    writeJson(sb, "graphql-pages.json", [page1, page2]);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/1 unresolved review thread/);
    expect(res.merges).toBe("");
  });

  // The lupe sticky read paginates: a sticky at comment 31 or later must
  // still be found, not hidden behind the first page of 30.
  it("finds a lupe sticky at comment 31 or later", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 86);
    const comments: unknown[] = Array.from({ length: 30 }, (_, i) => ({
      user: { login: `filler-${i}`, type: "User" },
      body: `filler comment ${i}`
    }));
    comments.push(lupeSticky(SHA));
    for (let i = 0; i < 4; i++) {
      comments.push({ user: { login: `filler-late-${i}`, type: "User" }, body: `late filler ${i}` });
    }
    seedComments(sb, comments);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.merges).toMatch(/pr merge 86 /);
  });

  // The sticky read must see all pages at once: an older sticky for a
  // previous head on page 1 and the current-head sticky at comment 31
  // must resolve to the current head. With jq applied page by page, the
  // `last` in the filter returns one sha per page and the read refuses.
  it("uses the newest lupe sticky when an older sticky sits on an earlier page", () => {
    const sb = makeSandbox();
    seedGreenPr(sb, 92);
    const oldSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const comments: unknown[] = Array.from({ length: 29 }, (_, i) => ({
      user: { login: `filler-${i}`, type: "User" },
      body: `filler comment ${i}`
    }));
    comments.push(lupeSticky(oldSha));
    comments.push(lupeSticky(SHA));
    for (let i = 0; i < 4; i++) {
      comments.push({ user: { login: `filler-late-${i}`, type: "User" }, body: `late filler ${i}` });
    }
    seedComments(sb, comments);
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.merges).toMatch(/pr merge 92 /);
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

  it("evaluates a PR right away when it is marked Ready", () => {
    const src = readFileSync(WORKFLOW, "utf8");
    // The ready_for_review trigger fires on the pull_request_target event,
    // which loads the workflow from the default branch, never the PR.
    expect(src).toContain("pull_request_target:");
    expect(src).toContain("types: [ready_for_review]");
    expect(src).toContain("github.event_name == 'pull_request_target'");
    expect(src).toContain("github.event.action == 'ready_for_review'");
    // The head SHA and branch for a Ready event come from the PR payload.
    expect(src).toContain("github.event.pull_request.head.sha");
    expect(src).toContain("github.event.pull_request.head.ref");
    // The only checkout pins the default branch, so the job never checks
    // out or runs PR head code.
    const checkouts = src.match(/uses: actions\/checkout@[^\n]*/g);
    expect(checkouts).not.toBeNull();
    expect(checkouts!.length).toBe(1);
    expect(src).toContain("ref: ${{ github.event.repository.default_branch }}");
  });

  it("e2e-gate emits a distinct thread-block marker the auto-merge gate reads back", () => {
    const gate = readFileSync(join(__dirname, "..", ".github/scripts/e2e-gate.sh"), "utf8");
    expect(gate).toContain("e2e-gate-thread-block");
    const merger = readFileSync(SCRIPT, "utf8");
    expect(merger).toContain("e2e-gate-thread-block");
    expect(merger).toContain("rerun_gate_held");
    // The re-run goes through the Actions API, not check-runs rerequest,
    // and is tracked by workflow run attempt; the legacy "e2e gate:" text
    // covers PRs blocked before the marker existed.
    expect(merger).toContain("rerun-failed-jobs");
    expect(merger).toContain("run_attempt");
    expect(merger).toContain("e2e gate:");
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
      "group: cursor-auto-merge-${{ github.event.workflow_run.head_sha || github.event.check_run.head_sha || github.event.check_suite.head_sha || github.event.pull_request.head.sha || github.event.sha || github.run_id }}"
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

  it("CodeQL on main accepts workflow_dispatch so a GITHUB_TOKEN merge can still scan", () => {
    const src = readFileSync(join(__dirname, "..", ".github/workflows/codeql.yml"), "utf8");
    expect(src).toContain("workflow_dispatch:");
    // The other triggers stay as they are: push and pull_request run the
    // scan on PRs, schedule is the weekly backstop.
    expect(src).toContain("push:");
    expect(src).toContain("pull_request:");
    expect(src).toContain("schedule:");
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
