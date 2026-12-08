#!/usr/bin/env bash
# Dispatch lupe.yml from the default branch after Cursor Bugbot finishes
# non-success.
#
# check_run workflows always load from the default branch. The review job
# cannot live in this workflow under the name "lupe": a later unrelated
# check_run would skip that job, and the checks API returns the latest run
# per name, which would erase a real review. Dispatching lupe.yml from the
# default branch runs the review definition from main's: a PR that edits
# lupe.yml cannot change its own review. The dispatched run's own job check
# named lupe lands on the default branch SHA, not the PR head; lupe.yml
# creates the lupe check on the PR head itself via the Checks API.
#
# Do not dispatch when a lupe check for this head is already in progress.
# lupe.yml cancels in-progress runs for the same PR, so a second start aborts
# the review the pull_request_target job already began.
#
# A succeeded lupe check is not coverage. The gate skip (a draft, fork, or
# Dependabot PR, or a stale head) also concludes success and never calls
# the model. Bugbot SUCCESS is not a skip. Coverage is the commit status
# context loupe-reviewed, which the
# workflow writes only after the model review step succeeds. That status is
# on the head SHA, so it does not depend on workflow-run head_sha or on
# matching a step name.
#
# Expected env: GH_TOKEN, REPO, HEAD_SHA, DEFAULT_BRANCH.
# PR_NUMBER and HEAD_BRANCH are set when the check_run payload lists the PR.
# Either may be empty or the literal "null" when it does not.
set -euo pipefail

: "${REPO:?REPO is required}"
: "${HEAD_SHA:?HEAD_SHA is required}"
: "${DEFAULT_BRANCH:?DEFAULT_BRANCH is required}"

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

# An in-progress lupe check is the pull_request review. Dispatching would
# cancel it. A completed success is not coverage: the gate skip uses the
# same conclusion.
raw=$(gh api --paginate "repos/$REPO/commits/${HEAD_SHA}/check-runs" \
  --jq '.check_runs[] | select(.name == "lupe") | {status, conclusion}')
if [ -n "$raw" ]; then
  in_flight=$(printf '%s\n' "$raw" | jq -s '[.[] | select(.status != "completed")] | length')
  if [ "$in_flight" -gt 0 ]; then
    log "Loupe check is already in progress for $HEAD_SHA; not dispatching."
    exit 0
  fi
fi

# A queued run may not have published its check yet. Only an in-flight run
# blocks here. A completed run is not coverage, even when its model step
# succeeded: that step list is missed when the run is recorded against the
# merge commit.
#
# A run is in flight for this PR in two shapes. A pull_request_target run
# sits on the PR head SHA under the PR title, so match it by head_sha. A
# dispatched run sits on the default-branch SHA under the run name
# "lupe review for PR #N", so match it by display title. The number is
# anchored at the end, so a run for PR #471 does not block a wake for
# PR #47.
#
# The newest-30 page misses both shapes: a queued pull_request_target run
# and a dispatched run that fell off the page. Query unfinished runs only,
# by status, so the page is the whole set.
runs=""
for run_status in queued in_progress waiting requested pending; do
  page=$(gh api "repos/$REPO/actions/workflows/lupe.yml/runs?status=${run_status}&per_page=100" \
    --jq '.workflow_runs[] | {id, status, head_sha, display_title}')
  if [ -n "$page" ]; then
    runs=$(printf '%s\n%s' "$runs" "$page")
  fi
done
if [ -n "$runs" ]; then
  run_flight=$(printf '%s\n' "$runs" | jq -s --arg pr "$PR_NUMBER" --arg sha "$HEAD_SHA" '[.[] | select(.status != "completed" and (.head_sha == $sha or ((.display_title // "") | test("PR #" + $pr + "$"))))] | length')
  if [ "$run_flight" -gt 0 ]; then
    log "Loupe is already running for PR #$PR_NUMBER; not dispatching."
    exit 0
  fi
fi

# loupe-reviewed is written only after the model review step succeeds.
# Missing (including a 404 when the commit has no statuses) means the gate
# skip, or a failed review, and this wake should dispatch.
status_state=$(gh api "repos/$REPO/commits/${HEAD_SHA}/status" \
  --jq '[.statuses[]? | select(.context == "loupe-reviewed")] | .[0].state // ""' || true)
if [ "$status_state" = "success" ]; then
  log "Loupe already reviewed $HEAD_SHA; not dispatching."
  exit 0
fi

# The review definition always comes from the default branch. Dispatching
# a ref that lacks the file 404s and would not create a lupe check, so fail
# loudly when lupe.yml is not on the default branch.
# gh api treats -f as a POST body. The contents endpoint then returns 404
# even when the file is on the branch. Pass ref in the query string so this
# stays a GET.
if ! gh api "repos/$REPO/contents/.github/workflows/lupe.yml?ref=${DEFAULT_BRANCH}" --jq .path >/dev/null; then
  log "lupe.yml is not on $DEFAULT_BRANCH; cannot dispatch."
  exit 1
fi

log "Dispatching lupe.yml from $DEFAULT_BRANCH for PR #$PR_NUMBER."
gh workflow run lupe.yml --repo "$REPO" --ref "$DEFAULT_BRANCH" -f "pr_number=$PR_NUMBER"
