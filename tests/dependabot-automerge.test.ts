import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The Dependabot auto-merge script lives inline in the workflow (the job
 * does not check out the repo). These tests extract that script and run it
 * against a stub `gh`, the same way cursor-automerge.test.ts drives its
 * sibling.
 *
 * The 2026-10-06 20:15Z sweep evaluated labeled PRs #1969 and #1970, got
 * HTTP 403 from the check-runs API, and skipped both as "still running".
 * `gh` prints the error JSON on stdout and exits non-zero, but
 * `evaluate_pr || FAILED=1` disables `set -e` inside the function, so the
 * body `{"status":"403"}` was parsed as a check. That skip must fail the
 * job instead.
 */

const WORKFLOW = join(__dirname, "..", ".github", "workflows", "dependabot-automerge.yml");

const SHA = "a4c6b65495993afd5025aa5013f883f2748b96a0";
const REPO = "owner/repo";
const PR = 1970;

const sandboxes: string[] = [];
afterEach(() => {
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function extractRunScript(yaml: string): string {
  const lines = yaml.split("\n");
  const start = lines.findIndex((line) => /^ +run: \|$/.test(line));
  if (start < 0) throw new Error("run block not found");
  const body = lines.slice(start + 1);
  const first = body.find((line) => line.trim().length > 0);
  if (!first) throw new Error("run block is empty");
  const indent = first.match(/^ */)?.[0].length ?? 0;
  const pad = " ".repeat(indent);
  const out: string[] = [];
  for (const line of body) {
    if (line.trim().length === 0) {
      out.push("");
      continue;
    }
    if (!line.startsWith(pad)) break;
    out.push(line.slice(indent));
  }
  const script = `${out.join("\n").replace(/\n+$/, "")}\n`;
  if (!script.includes("evaluate_pr()")) throw new Error("extracted script is missing evaluate_pr");
  return script;
}

interface Sandbox {
  dir: string;
  bin: string;
}

function makeSandbox(): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), "dependabot-automerge-"));
  sandboxes.push(dir);
  const bin = join(dir, "bin");
  mkdirSync(bin);

  // Real gh on HTTP 403: the --jq filter is skipped, the raw error JSON
  // goes to stdout, "gh: ... (HTTP 403)" goes to stderr, and the process
  // exits non-zero. check-runs.fail / status.fail opt into that shape.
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
    --jq) next_is_jq=1 ;;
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

fail_like_gh() {
  local body="$1"
  if [ -n "$body" ]; then printf '%s' "$body"; fi
  echo "gh: Resource not accessible by integration (HTTP 403)" >&2
  exit 1
}

if [ "\${1:-}" = "workflow" ] && [ "\${2:-}" = "run" ]; then
  printf '%s\\n' "$*" >> "$STUB_DIR/workflow-runs.txt"
  if [ -f "$STUB_DIR/workflow-run-fail-codeql" ] && [ "\${3:-}" = "CodeQL" ]; then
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
  printf '%s\\n' "$*" >> "$STUB_DIR/merges.txt"
  exit 0
fi

if [ "\${1:-}" = "pr" ] && [ "\${2:-}" = "view" ]; then
  pr="\${3:-}"
  if [ "\$jq_filter" = ".state" ] && [ -f "$STUB_DIR/pr-state-late.json" ]; then
    apply_jq "\$(cat "$STUB_DIR/pr-state-late.json")"
    exit 0
  fi
  apply_jq "\$(cat "$STUB_DIR/pr-\${pr}.json")"
  exit 0
fi

if [ "\${1:-}" = "pr" ] && [ "\${2:-}" = "list" ]; then
  apply_jq "\$(cat "$STUB_DIR/pr-list.json")"
  exit 0
fi

if [ "\$endpoint" = "graphql" ]; then
  apply_jq "\$(cat "$STUB_DIR/graphql.json")"
  exit 0
fi

if [[ "\$endpoint" == *"/check-runs" ]]; then
  if [ -f "$STUB_DIR/check-runs.fail" ]; then
    fail_like_gh "\$(cat "$STUB_DIR/check-runs.fail")"
  fi
  if [ -f "$STUB_DIR/check-runs.exit0" ]; then
    cat "$STUB_DIR/check-runs.exit0"
    exit 0
  fi
  apply_jq "\$(cat "$STUB_DIR/check-runs.json")"
  exit 0
fi

if [[ "\$endpoint" == *"/status" ]]; then
  if [ -f "$STUB_DIR/status.fail" ]; then
    fail_like_gh "\$(cat "$STUB_DIR/status.fail")"
  fi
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

function writeJson(sb: Sandbox, name: string, value: unknown) {
  writeFileSync(join(sb.dir, name), JSON.stringify(value));
}

const ERROR_BODY = {
  message: "Resource not accessible by integration",
  documentation_url: "https://docs.github.com/rest/checks/runs#list-check-runs-for-a-git-reference",
  status: "403"
};

function seedEligiblePr(sb: Sandbox) {
  writeJson(sb, `pr-${PR}.json`, {
    headRefOid: SHA,
    state: "OPEN",
    isDraft: false,
    author: { login: "app/dependabot" },
    labels: [{ name: "dependabot-automerge" }]
  });
  writeJson(sb, "pr-list.json", [{ number: PR, author: { login: "app/dependabot" } }]);
  writeJson(sb, "status.json", { state: "success", total_count: 1, statuses: [] });
  writeJson(sb, "graphql.json", {
    data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } }
  });
}

function greenChecks() {
  return {
    check_runs: [
      { name: "Tests", status: "completed", conclusion: "success" },
      { name: "label-dependabot", status: "completed", conclusion: "skipped" },
      { name: "cursor-auto-merge", status: "completed", conclusion: "skipped" },
      { name: "lupe-bugbot-wake", status: "completed", conclusion: "skipped" }
    ]
  };
}

function run(sb: Sandbox): { status: number | null; out: string; merges: string; workflows: string } {
  const script = extractRunScript(readFileSync(WORKFLOW, "utf8"));
  const scriptPath = join(sb.dir, "automerge.sh");
  writeFileSync(scriptPath, script);
  const res = spawnSync("bash", [scriptPath], {
    cwd: sb.dir,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${sb.bin}:${process.env.PATH}`,
      STUB_DIR: sb.dir,
      GH_TOKEN: "test-token",
      REPO,
      EVENT_NAME: "schedule",
      HEAD_SHA: "",
      HEAD_BRANCH: "",
      REQUIRED_LABEL: "dependabot-automerge",
      EXCLUDE_CHECKS: '["label-dependabot", "cursor-auto-merge", "lupe-bugbot-wake"]'
    }
  });
  let merges = "";
  try {
    merges = readFileSync(join(sb.dir, "merges.txt"), "utf8");
  } catch {
    merges = "";
  }
  let workflows = "";
  try {
    workflows = readFileSync(join(sb.dir, "workflow-runs.txt"), "utf8");
  } catch {
    workflows = "";
  }
  return { status: res.status, out: `${res.stdout ?? ""}${res.stderr ?? ""}`, merges, workflows };
}

function topLevelPermissions(yaml: string): string {
  const lines = yaml.split("\n");
  const start = lines.findIndex((line) => /^permissions:/.test(line));
  const jobs = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  if (start < 0 || jobs < 0 || jobs < start) throw new Error("permissions block not found");
  // Inline empty block: `permissions: {}` carries no scopes.
  if (/^permissions:\s*\{\s*\}\s*$/.test(lines[start])) return lines[start];
  return lines.slice(start, jobs).join("\n");
}

// The permissions block on one job, sliced by indentation: entries sit at
// 6 spaces, the next key at 4 spaces or less ends the block.
function jobPermissions(yaml: string, job: string): string {
  const lines = yaml.split("\n");
  const jobs = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  if (jobs < 0) throw new Error("jobs block not found");
  const jobIdx = lines.findIndex((line, i) => i > jobs && new RegExp(`^  ${job}:\\s*$`).test(line));
  if (jobIdx < 0) throw new Error(`job ${job} not found`);
  const permIdx = lines.findIndex((line, i) => i > jobIdx && /^    permissions:\s*$/.test(line));
  if (permIdx < 0) throw new Error(`permissions block not found on job ${job}`);
  const out: string[] = [lines[permIdx]];
  for (let i = permIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().length === 0) {
      out.push("");
      continue;
    }
    if ((line.match(/^ */)?.[0].length ?? 0) <= 4) break;
    out.push(line);
  }
  return out.join("\n");
}

describe("dependabot auto-merge check-runs errors", () => {
  it("fails the run when check-runs returns the 403 body, and does not call it still running", () => {
    const sb = makeSandbox();
    seedEligiblePr(sb);
    writeFileSync(join(sb.dir, "check-runs.fail"), JSON.stringify(ERROR_BODY));
    const res = run(sb);
    expect(res.status).not.toBe(0);
    expect(res.out).toMatch(/Failed to list check runs for PR #1970/);
    expect(res.out).toMatch(/API error/);
    expect(res.out).not.toMatch(/still has checks running/);
    expect(res.out).not.toMatch(/null: 403/);
    expect(res.merges).toBe("");
  });

  it("fails the run when check-runs exits non-zero with an empty body", () => {
    const sb = makeSandbox();
    seedEligiblePr(sb);
    writeFileSync(join(sb.dir, "check-runs.fail"), "");
    const res = run(sb);
    expect(res.status).not.toBe(0);
    expect(res.out).toMatch(/Failed to list check runs for PR #1970/);
    expect(res.out).not.toMatch(/still has checks running/);
    expect(res.out).not.toMatch(/No relevant check runs found/);
    expect(res.merges).toBe("");
  });

  it("fails the run when the 403 body is returned with exit 0", () => {
    const sb = makeSandbox();
    seedEligiblePr(sb);
    writeFileSync(join(sb.dir, "check-runs.exit0"), JSON.stringify(ERROR_BODY));
    const res = run(sb);
    expect(res.status).not.toBe(0);
    expect(res.out).toMatch(/Failed to list check runs for PR #1970/);
    expect(res.out).not.toMatch(/still has checks running/);
    expect(res.merges).toBe("");
  });

  it("still waits, quietly, when a real check is in progress", () => {
    const sb = makeSandbox();
    seedEligiblePr(sb);
    writeJson(sb, "check-runs.json", {
      check_runs: [{ name: "Tests", status: "in_progress", conclusion: null }]
    });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/PR #1970 still has checks running/);
    expect(res.merges).toBe("");
  });

  it("squash-merges when every relevant check and status is success", () => {
    const sb = makeSandbox();
    seedEligiblePr(sb);
    writeJson(sb, "check-runs.json", greenChecks());
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/Squash-merging PR #1970/);
    expect(res.merges).toMatch(/pr merge 1970 /);
  });

  // A GITHUB_TOKEN squash-merge emits no push event, so CodeQL on main
  // never starts on its own. The merger dispatches it after a merge it
  // performed, at most once per merge, and a dispatch failure is logged,
  // never fatal.
  function codeqlDispatches(workflows: string): string[] {
    return workflows.split("\n").filter((line) => line.includes("workflow run CodeQL"));
  }

  it("dispatches CodeQL on main exactly once after a squash-merge", () => {
    const sb = makeSandbox();
    seedEligiblePr(sb);
    writeJson(sb, "check-runs.json", greenChecks());
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.merges).toMatch(/pr merge 1970 /);
    const codeql = codeqlDispatches(res.workflows);
    expect(codeql).toHaveLength(1);
    expect(codeql[0]).toMatch(/--ref main/);
  });

  it("does not dispatch CodeQL when the merge was already done by another run", () => {
    const sb = makeSandbox();
    seedEligiblePr(sb);
    writeJson(sb, "check-runs.json", greenChecks());
    writeFileSync(join(sb.dir, "merge-fail-until"), "1");
    writeJson(sb, "pr-state-late.json", { state: "MERGED" });
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.out).toMatch(/PR #1970 is now MERGED/);
    expect(codeqlDispatches(res.workflows)).toHaveLength(0);
  });

  it("logs a CodeQL dispatch failure and still exits 0", () => {
    const sb = makeSandbox();
    seedEligiblePr(sb);
    writeJson(sb, "check-runs.json", greenChecks());
    writeFileSync(join(sb.dir, "workflow-run-fail-codeql"), "");
    const res = run(sb);
    expect(res.status).toBe(0);
    expect(res.merges).toMatch(/pr merge 1970 /);
    expect(res.out).toMatch(/CodeQL dispatch on main failed/);
  });

  it("fails the run when the legacy commit-status read is denied", () => {
    const sb = makeSandbox();
    seedEligiblePr(sb);
    writeJson(sb, "check-runs.json", greenChecks());
    writeFileSync(join(sb.dir, "status.fail"), JSON.stringify(ERROR_BODY));
    const res = run(sb);
    expect(res.status).not.toBe(0);
    expect(res.out).toMatch(/Failed to read commit statuses for PR #1970/);
    expect(res.merges).toBe("");
  });
});

describe("dependabot auto-merge workflow permissions", () => {
  it("grants the auto-merge job the scopes it needs, and no write scope at workflow level", () => {
    const yaml = readFileSync(WORKFLOW, "utf8");
    // Workflow level is empty: a job added later starts with no write scopes.
    expect(topLevelPermissions(yaml)).not.toMatch(/:\s*write/);
    const job = jobPermissions(yaml, "auto-merge");
    expect(job).toMatch(/contents:\s*write/);
    expect(job).toMatch(/pull-requests:\s*write/);
    expect(job).toMatch(/checks:\s*read/);
    expect(job).toMatch(/statuses:\s*read/);
    // gh workflow run needs actions: write to dispatch CodeQL on main.
    expect(job).toMatch(/actions:\s*write/);
  });

  it("grants actions: write only on the auto-merge job", () => {
    const yaml = readFileSync(WORKFLOW, "utf8");
    expect(topLevelPermissions(yaml)).not.toMatch(/actions:\s*write/);
    expect(jobPermissions(yaml, "auto-merge")).toMatch(/actions:\s*write/);
    // Exactly one permission entry grants it; prose mentions in comments do not count.
    expect(yaml.match(/^ +actions:\s*write\s*$/gm)).toHaveLength(1);
  });
});
