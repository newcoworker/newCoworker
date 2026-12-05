#!/usr/bin/env bash
# pointer-only-check.sh — report whether this run's diff touches only the
# .nc-private submodule pointer, so CI jobs can skip their heavy work and
# still report success (a job-level skip would report "skipped", which the
# merge policy treats as blocking, so the gating is step-by-step inside
# each job; see the "Detect pointer-only change" step in ci.yml and
# codeql.yml).
#
# Writes pointer_only=true|false to $GITHUB_OUTPUT. FAILS CLOSED: any
# error, any unusable input, or an empty file list means
# pointer_only=false (run the full suite). A pointer-only diff is exactly
# one changed file and it is .nc-private.
#
# Inputs (env): GH_TOKEN, REPO, EVENT_NAME, PR_NUMBER (pull_request),
# BEFORE and SHA (push). Other events (workflow_dispatch, schedule) have
# no natural diff, so they fail closed. The script itself never fails:
# it always exits 0, so a broken check can only run the full suite, never
# red a job.
set -euo pipefail

emit() {
  # $1 is true|false.
  printf 'pointer_only=%s\n' "$1" >> "${GITHUB_OUTPUT:-/dev/stdout}"
  exit 0
}

if [ -z "${GH_TOKEN:-}" ] || [ -z "${REPO:-}" ] || [ -z "${EVENT_NAME:-}" ]; then
  emit false
fi

files=""
if [ "$EVENT_NAME" = "pull_request" ]; then
  [ -n "${PR_NUMBER:-}" ] || emit false
  files=$(gh api "repos/$REPO/pulls/$PR_NUMBER/files" --paginate -q '.[].filename' 2>/dev/null) || emit false
elif [ "$EVENT_NAME" = "push" ]; then
  [ -n "${BEFORE:-}" ] || emit false
  # An all-zero BEFORE means a new branch or force push: no usable diff.
  printf '%s' "$BEFORE" | grep -q '^0*$' && emit false
  [ -n "${SHA:-}" ] || emit false
  compare=$(gh api "repos/$REPO/compare/$BEFORE...$SHA" 2>/dev/null) || emit false
  files=$(jq -r '(.files // [])[].filename' <<<"$compare" 2>/dev/null) || emit false
else
  emit false
fi

# Exactly one changed file, and it is the submodule pointer. Anything
# else (including an empty list) runs the full suite.
if [ "$files" = ".nc-private" ]; then
  emit true
fi
emit false
