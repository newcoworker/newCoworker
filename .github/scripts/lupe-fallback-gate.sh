#!/usr/bin/env bash
# Decide whether Loupe should review this pull request.
#
# Loupe reviews every pull request. Cursor Bugbot SUCCESS does not skip the
# review and does not short-circuit it. A missing Bugbot check, a finished
# non-success conclusion, and an in-progress Bugbot run are the same
# decision: review. Drafts, forks, Dependabot, and a stale head SHA still
# skip, and those runs exit without calling the model.
#
# Prints a single word on stdout: "skip" or "review". Diagnostics go to
# stderr so the workflow can capture the decision with command substitution.
#
# Expected env: GH_TOKEN, REPO, PR (pull request number).
# SHA, when set, must still be the PR head or the run is stale and skips.
set -euo pipefail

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

log "Loupe will review PR #$PR ($sha)."
echo review
exit 0
