#!/usr/bin/env bash
# Dispatch lupe.yml onto the PR branch after Cursor Bugbot finishes
# non-success.
#
# check_run workflows always load from the default branch. The review job
# cannot live in this workflow under the name "lupe": a later unrelated
# check_run would skip that job, and the checks API returns the latest run
# per name, which would erase a real review. Dispatching lupe.yml on the PR
# head branch attaches a fresh check named lupe to that SHA.
#
# Do not dispatch when a lupe check for this head is already in progress or
# already succeeded. lupe.yml cancels in-progress runs for the same PR, so a
# second start aborts the review the pull_request job already began. A
# succeeded check whose "Loupe review" step was skipped is not coverage:
# Bugbot was SUCCESS then, and this wake exists because it is not now.
#
# Expected env: GH_TOKEN, REPO, HEAD_SHA.
# PR_NUMBER and HEAD_BRANCH are set when the check_run payload lists the PR.
# Either may be empty or the literal "null" when it does not.
set -euo pipefail

: "${REPO:?REPO is required}"
: "${HEAD_SHA:?HEAD_SHA is required}"

log() { echo "$*" >&2; }

PR_NUMBER="${PR_NUMBER:-}"
HEAD_BRANCH="${HEAD_BRANCH:-}"
if [ "$PR_NUMBER" = "null" ]; then PR_NUMBER=""; fi
if [ "$HEAD_BRANCH" = "null" ]; then HEAD_BRANCH=""; fi

if [ -z "$PR_NUMBER" ]; then
  PR_NUMBER=$(gh api "repos/$REPO/commits/$HEAD_SHA/pulls" \
    --jq '[.[] | select(.state == "open")][0].number // empty')
fi

if [ -z "$PR_NUMBER" ]; then
  log "No open PR for $HEAD_SHA; nothing to dispatch."
  exit 0
fi

if [ -z "$HEAD_BRANCH" ]; then
  HEAD_BRANCH=$(gh pr view "$PR_NUMBER" --repo "$REPO" --json headRefName --jq '.headRefName')
fi

case "$HEAD_BRANCH" in
  dependabot/*)
    log "PR #$PR_NUMBER is a Dependabot branch; not dispatching Loupe."
    exit 0
    ;;
esac

# A late Bugbot completion for an older commit must not start a run on the
# branch tip. That dispatch targets the current branch, and cancel-in-progress
# would abort the review already running for the newer head.
current_sha=$(gh pr view "$PR_NUMBER" --repo "$REPO" --json headRefOid --jq '.headRefOid')
if [ -n "$current_sha" ] && [ "$current_sha" != "null" ] && [ "$current_sha" != "$HEAD_SHA" ]; then
  log "PR #$PR_NUMBER head is $current_sha, not $HEAD_SHA; not dispatching."
  exit 0
fi

# Check runs are filed on the SHA Bugbot used. A workflow-run head_sha
# filter can miss the pull_request job when that run is recorded against
# the merge commit, and the missed dispatch then cancels it.
raw=$(gh api --paginate "repos/$REPO/commits/${HEAD_SHA}/check-runs" \
  --jq '.check_runs[] | select(.name == "lupe") | {status, conclusion}')
if [ -n "$raw" ]; then
  in_flight=$(printf '%s\n' "$raw" | jq -s '[.[] | select(.status != "completed")] | length')
  if [ "$in_flight" -gt 0 ]; then
    log "Loupe check is already in progress for $HEAD_SHA; not dispatching."
    exit 0
  fi
fi

# A queued workflow run may not have published its check yet.
saw_skipped_review=0
runs=$(gh api "repos/$REPO/actions/workflows/lupe.yml/runs?head_sha=${HEAD_SHA}&per_page=10" \
  --jq '.workflow_runs[] | {id, status, conclusion}')
if [ -n "$runs" ]; then
  run_flight=$(printf '%s\n' "$runs" | jq -s '[.[] | select(.status != "completed")] | length')
  if [ "$run_flight" -gt 0 ]; then
    log "Loupe is already running for $HEAD_SHA; not dispatching."
    exit 0
  fi
  ids=$(printf '%s\n' "$runs" | jq -r 'select(.status == "completed") | .id')
  for id in $ids; do
    reviewed=$(gh api "repos/$REPO/actions/runs/${id}/jobs" \
      --jq '[.jobs[].steps[]? | select(.name == "Loupe review" and .conclusion == "success")] | length')
    if [ "${reviewed:-0}" -gt 0 ]; then
      log "Loupe already reviewed $HEAD_SHA (run $id); not dispatching."
      exit 0
    fi
    skipped=$(gh api "repos/$REPO/actions/runs/${id}/jobs" \
      --jq '[.jobs[].steps[]? | select(.name == "Loupe review" and .conclusion == "skipped")] | length')
    if [ "${skipped:-0}" -gt 0 ]; then
      saw_skipped_review=1
    fi
  done
fi

# A succeeded lupe check is coverage, unless the only success is the gate
# skip (Bugbot was SUCCESS then, and this wake is the non-success that
# followed). A failed check is not coverage and is not in flight, so a
# later wake may dispatch again.
if [ -n "$raw" ] && [ "$saw_skipped_review" != 1 ]; then
  succeeded=$(printf '%s\n' "$raw" | jq -s '[.[] | select(.status == "completed" and .conclusion == "success")] | length')
  if [ "${succeeded:-0}" -gt 0 ]; then
    log "Loupe already succeeded for $HEAD_SHA; not dispatching."
    exit 0
  fi
fi

# pull_request runs are the primary path. This wake only matters once the
# branch actually contains lupe.yml; dispatching a ref that lacks the file
# 404s and would not create a lupe check.
if ! gh api "repos/$REPO/contents/.github/workflows/lupe.yml" -f ref="$HEAD_BRANCH" --jq .path >/dev/null; then
  log "lupe.yml is not on $HEAD_BRANCH; cannot dispatch a lupe check onto that head."
  exit 1
fi

log "Dispatching lupe.yml for PR #$PR_NUMBER on $HEAD_BRANCH."
gh workflow run lupe.yml --repo "$REPO" --ref "$HEAD_BRANCH" -f "pr_number=$PR_NUMBER"
