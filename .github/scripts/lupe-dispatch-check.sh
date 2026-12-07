#!/usr/bin/env bash
# Create and complete the lupe check-run on the pull request head for a
# workflow_dispatch run of lupe.yml.
#
# A dispatched run loads lupe.yml from the default branch, so its own job
# check named lupe lands on the default branch SHA, not the PR head. The
# merge gate reads check-runs on the PR head SHA, so a dispatched review
# left no lupe check there and auto-merge refused. This script creates a
# check-run named exactly lupe on the target PR head SHA (in_progress at
# the start) and completes it with the job's real conclusion. A failed or
# cancelled review completes as failure, never success, so the gate refuses
# the head. A gate skip (draft, fork, Dependabot, stale head) still
# completes as success, the same as the pull_request_target job check.
#
# Expected env: GH_TOKEN, REPO. Usage:
#   lupe-dispatch-check.sh create <head-sha>   # prints the check-run id
#   lupe-dispatch-check.sh complete <check-run-id> <job-status>
set -euo pipefail

: "${REPO:?REPO is required}"

mode="${1:-}"
case "$mode" in
  create)
    sha="${2:-}"
    if ! printf '%s\n' "$sha" | grep -Eq '^[0-9a-f]{40}$'; then
      echo "No pull request head SHA to review (got '${sha:-}')." >&2
      exit 1
    fi
    gh api --method POST "repos/$REPO/check-runs" \
      -f name=lupe -f head_sha="$sha" -f status=in_progress \
      --jq .id
    ;;
  complete)
    id="${2:-}"
    status="${3:-}"
    case "$status" in
      success) conclusion=success ;;
      failure|cancelled) conclusion=failure ;;
      *)
        echo "Unknown job status '${status:-}'." >&2
        exit 1
        ;;
    esac
    gh api --method PATCH "repos/$REPO/check-runs/$id" \
      -f status=completed -f conclusion="$conclusion"
    ;;
  *)
    echo "Usage: $0 create <head-sha> | complete <check-run-id> <job-status>" >&2
    exit 1
    ;;
esac
