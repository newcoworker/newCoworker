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

# Do not dispatch over a run that is already in flight or that already
# posted a review for this SHA. cancel-in-progress on lupe.yml would abort
# the pull_request job's review, and a second dispatch would review the
# same head again. A completed run whose "Loupe review" step was skipped
# only means Bugbot was SUCCESS at that time. This wake exists because
# Bugbot is non-success now, so that skip is not coverage.
runs=$(gh api "repos/$REPO/actions/workflows/lupe.yml/runs?head_sha=${HEAD_SHA}&per_page=10" \
  --jq '.workflow_runs[] | {id, status, conclusion}')
if [ -n "$runs" ]; then
  in_flight=$(printf '%s\n' "$runs" | jq -s '[.[] | select(.status != "completed")] | length')
  if [ "$in_flight" -gt 0 ]; then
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
  done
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
