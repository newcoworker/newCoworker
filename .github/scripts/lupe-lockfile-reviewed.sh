#!/usr/bin/env bash
# Record a lockfile-only pull request head as Loupe-reviewed.
#
# Loupe drops lockfiles when it compresses the diff, so a lockfile-only
# PR leaves nothing reviewable: the Action logs "lupe: no reviewable
# changes.", exits 0, and writes neither the lupe-state sticky nor a
# cost. cursor-automerge only accepts a lupe SUCCESS whose sticky
# lastReviewedSha equals the head, so such a PR could never merge.
#
# This helper closes that gap, strictly. It records the head only when
# every check below holds, and otherwise records nothing (exit 0, the
# merge gate keeps refusing, which is the safe side):
#   - the gate decided "review" and the review step concluded success
#   - not a fork, not Dependabot, not a draft (re-read from the API)
#   - credentials were present (GH_TOKEN and ANTHROPIC_API_KEY)
#   - the review log carries the no-reviewable-changes line and the
#     Action recorded no cost (a real review records cost instead)
#   - the PR file list is non-empty, complete (its count equals the
#     PR's changed_files and is under the API's 3000-file truncation
#     cap), and every changed file (including a rename's previous
#     path) is a lockfile Loupe drops
#   - the PR head is still the SHA the workflow resolved, re-checked
#     immediately before writing, so a moved head is never recorded
# An API failure while verifying exits 1: unverified never counts as
# reviewed, and a failed lupe check blocks the merge until a re-run.
#
# Expected env: GH_TOKEN, ANTHROPIC_API_KEY, REPO, PR, SHA,
# GATE_DECISION, FORK_SKIP, DEPENDABOT_SKIP, REVIEW_CONCLUSION,
# LUPE_LOG (review step log file), COST_PRESENT (true/false).
set -euo pipefail

log() { echo "$*"; }
skip() {
  log "Not recording loupe-reviewed: $1"
  exit 0
}

[ -n "${GH_TOKEN:-}" ] || skip "missing GitHub token."
[ -n "${ANTHROPIC_API_KEY:-}" ] || skip "missing model API key."
[ -n "${REPO:-}" ] || skip "missing repository."
case "${PR:-}" in
  '' | *[!0-9]*) skip "missing pull_request number." ;;
esac
if ! printf '%s\n' "${SHA:-}" | grep -Eq '^[0-9a-f]{40}$'; then
  skip "missing target head SHA."
fi
[ "${GATE_DECISION:-}" = "review" ] || skip "gate decision was not review."
[ "${REVIEW_CONCLUSION:-}" = "success" ] || skip "review step did not succeed."
[ "${FORK_SKIP:-}" != "true" ] || skip "fork pull request."
[ "${DEPENDABOT_SKIP:-}" != "true" ] || skip "Dependabot pull request."
[ "${COST_PRESENT:-}" != "true" ] || skip "Loupe recorded a cost; that review speaks for itself."
if [ -z "${LUPE_LOG:-}" ] || [ ! -f "$LUPE_LOG" ] ||
  ! grep -Fq "lupe: no reviewable changes." "$LUPE_LOG"; then
  skip "review log has no no-reviewable-changes line."
fi

pr_json=$(gh api "repos/$REPO/pulls/$PR")
is_draft=$(echo "$pr_json" | jq -r '.draft')
head_sha=$(echo "$pr_json" | jq -r '.head.sha // ""')
head_repo=$(echo "$pr_json" | jq -r '.head.repo.full_name // ""')
author=$(echo "$pr_json" | jq -r '.user.login // ""')
head_ref=$(echo "$pr_json" | jq -r '.head.ref // ""')
changed_files=$(echo "$pr_json" | jq -r '.changed_files // ""')
[ "$is_draft" != "true" ] || skip "pull request is a draft."
[ "$head_repo" = "$REPO" ] || skip "pull request head is not in this repository."
case "$author" in
  "dependabot[bot]" | "app/dependabot") skip "Dependabot pull request." ;;
esac
case "$head_ref" in
  dependabot/*) skip "Dependabot branch." ;;
esac
[ "$head_sha" = "$SHA" ] || skip "head moved since the target was resolved ($SHA -> $head_sha)."

# Every changed file must be a lockfile Loupe drops, by basename, and
# the list must not be empty. A rename away from a source file counts
# as a source change, so the previous path is checked too.
files_tsv=$(gh api --paginate "repos/$REPO/pulls/$PR/files" |
  jq -s -r 'add // [] | .[] | [.filename, (.previous_filename // "")] | @tsv')
[ -n "$files_tsv" ] || skip "pull request changes no files."
# The pulls files API stops at 3000 files, so a truncated list could
# hide a reviewable file behind lockfiles. Record only a complete
# list: the listed count must equal the PR's changed_files, and a
# count at the cap is never trusted. Fail closed (skip, exit 0).
case "$changed_files" in
  '' | *[!0-9]*) skip "pull request changed_files is missing; cannot verify the file list is complete." ;;
esac
listed_files=$(printf '%s\n' "$files_tsv" | grep -c '')
if [ "$listed_files" -ge 3000 ]; then
  skip "pull request lists $listed_files files, at the API truncation cap; cannot verify the file list is complete."
fi
if [ "$listed_files" -ne "$changed_files" ]; then
  skip "pull request file list is truncated ($listed_files listed, $changed_files changed); cannot verify it is lockfile-only."
fi
while IFS="$(printf '\t')" read -r filename previous; do
  for path in "$filename" "$previous"; do
    [ -n "$path" ] || continue
    case "${path##*/}" in
      package-lock.json | pnpm-lock.yaml | yarn.lock | bun.lock | bun.lockb) ;;
      *) skip "changed file $path is reviewable; not a lockfile-only diff." ;;
    esac
  done
done <<EOF
$files_tsv
EOF

body="<!-- lupe-summary -->

## Lupe review

No reviewable changes: this pull request only changes lockfiles, which Loupe does not review.

<!-- lupe-state: {\"version\":1,\"lastReviewedSha\":\"$SHA\",\"findingCount\":0} -->"

# The sticky is the github-actions[bot] summary comment, the same one
# cursor-automerge reads. Update it when present, create it otherwise.
sticky_id=$(gh api --paginate "repos/$REPO/issues/$PR/comments" |
  jq -s -r '
    add // []
    | [ .[] | select(.user.login == "github-actions[bot]" and .user.type == "Bot")
      | select(.body | test("<!-- lupe-summary -->")) | .id ]
    | last // empty')

# Last stale-head guard: never record a head that moved while the
# checks above ran. A new run reviews the new head.
current_sha=$(gh api "repos/$REPO/pulls/$PR" --jq .head.sha)
[ "$current_sha" = "$SHA" ] || skip "head moved before recording ($SHA -> $current_sha)."

if [ -n "$sticky_id" ]; then
  gh api --method PATCH "repos/$REPO/issues/comments/$sticky_id" -f body="$body" >/dev/null
  log "Updated lupe sticky comment $sticky_id for lockfile-only head $SHA."
else
  gh api --method POST "repos/$REPO/issues/$PR/comments" -f body="$body" >/dev/null
  log "Created lupe sticky comment for lockfile-only head $SHA."
fi

gh api --method POST "repos/$REPO/statuses/$SHA" \
  -f state=success \
  -f context=loupe-reviewed \
  -f description="Loupe reviewed this head (lockfile-only, no reviewable changes)" >/dev/null
log "Recorded loupe-reviewed for lockfile-only head $SHA."
