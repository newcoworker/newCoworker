#!/usr/bin/env bash
# Decide whether Loupe should review this pull request.
#
# Loupe is fallback-only. Cursor Bugbot SUCCESS means exit without calling
# the model. A missing Bugbot check, or a finished non-success conclusion
# (neutral, failure, cancelled, timed_out, skipped, action_required), means
# review. While Bugbot is still queued or in progress, poll until
# WAIT_SECONDS (default 9 minutes) and then review anyway if it has not
# reached SUCCESS.
#
# Prints a single word on stdout: "skip" or "review". Diagnostics go to
# stderr so the workflow can capture the decision with command substitution.
#
# Expected env: GH_TOKEN, REPO, PR (pull request number).
# SHA, when set, must still be the PR head or the run is stale and skips.
# WAIT_SECONDS defaults to 540. POLL_SECONDS defaults to 15 and doubles up
# to MAX_POLL_SECONDS (60). Tests set WAIT_SECONDS=0 and POLL_SECONDS=0.
set -euo pipefail

BUGBOT_CHECK="${BUGBOT_CHECK:-Cursor Bugbot}"
WAIT_SECONDS="${WAIT_SECONDS:-540}"
POLL_SECONDS="${POLL_SECONDS:-15}"
MAX_POLL_SECONDS="${MAX_POLL_SECONDS:-60}"

: "${REPO:?REPO is required}"
: "${PR:?PR is required}"

log() { echo "$*" >&2; }

pr_json=$(gh pr view "$PR" --repo "$REPO" \
  --json isDraft,isCrossRepository,headRefOid,headRefName,author)
is_draft=$(echo "$pr_json" | jq -r '.isDraft')
is_cross=$(echo "$pr_json" | jq -r '.isCrossRepository')
sha=$(echo "$pr_json" | jq -r '.headRefOid')
head_ref=$(echo "$pr_json" | jq -r '.headRefName // ""')
author=$(echo "$pr_json" | jq -r '.author.login // ""')

if [ "$is_draft" = "true" ]; then
  log "PR #$PR is a draft; skipping Loupe."
  echo skip
  exit 0
fi
if [ "$is_cross" = "true" ]; then
  log "PR #$PR is from a fork; skipping Loupe."
  echo skip
  exit 0
fi
# Dependabot PRs never receive Bugbot. Reviewing them would post threads
# that dependabot-automerge and the ruleset both refuse to merge through.
# The ruleset omits Bugbot for that reason. Loupe stays off this path too.
case "$author" in
  "dependabot[bot]"|"app/dependabot")
    log "PR #$PR is from Dependabot; skipping Loupe."
    echo skip
    exit 0
    ;;
esac
case "$head_ref" in
  dependabot/*)
    log "PR #$PR is a Dependabot branch; skipping Loupe."
    echo skip
    exit 0
    ;;
esac
if [ -n "${SHA:-}" ] && [ "$SHA" != "$sha" ]; then
  log "Stale run: PR #$PR head moved ($SHA -> $sha); skipping."
  echo skip
  exit 0
fi

# skip: Bugbot already SUCCESS. review: terminal non-success or missing.
# wait: at least one Bugbot run is not completed, and none succeeded.
classify() {
  local raw runs success pending
  raw=$(gh api --paginate "repos/$REPO/commits/$sha/check-runs" \
    --jq '.check_runs[] | {name, status, conclusion}')
  if [ -z "$raw" ]; then
    runs='[]'
  else
    runs=$(printf '%s\n' "$raw" | jq -s -c --arg n "$BUGBOT_CHECK" \
      '[.[] | select(.name == $n)]')
  fi
  success=$(echo "$runs" | jq -r '[.[] | select(.status == "completed" and .conclusion == "success")] | length')
  if [ "${success:-0}" -gt 0 ]; then
    echo skip
    return 0
  fi
  pending=$(echo "$runs" | jq -r '[.[] | select(.status != "completed")] | length')
  if [ "${pending:-0}" -gt 0 ]; then
    echo wait
    return 0
  fi
  echo review
}

deadline=$(( $(date +%s) + WAIT_SECONDS ))
poll="$POLL_SECONDS"
while true; do
  decision=$(classify)
  case "$decision" in
    skip)
      log "Cursor Bugbot concluded SUCCESS on $sha; skipping Loupe."
      echo skip
      exit 0
      ;;
    review)
      log "Cursor Bugbot is not SUCCESS on $sha; Loupe will review."
      echo review
      exit 0
      ;;
    wait)
      now=$(date +%s)
      if [ "$now" -ge "$deadline" ]; then
        log "Cursor Bugbot still not finished after ${WAIT_SECONDS}s; Loupe will review."
        echo review
        exit 0
      fi
      log "Cursor Bugbot still running on $sha; waiting ${poll}s."
      sleep "$poll"
      if [ "$poll" -lt "$MAX_POLL_SECONDS" ]; then
        poll=$(( poll * 2 ))
        if [ "$poll" -gt "$MAX_POLL_SECONDS" ]; then
          poll="$MAX_POLL_SECONDS"
        fi
      fi
      ;;
    *)
      log "Unexpected gate decision '${decision:-<empty>}'."
      exit 1
      ;;
  esac
done
