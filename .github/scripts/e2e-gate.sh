#!/usr/bin/env bash
# e2e-gate.sh, hold a gated job (the Vercel preview deploy, the live-AI e2e
# suite) until EVERY other signal on the PR is green, then let it run.
#
# Why this exists: `needs:` can only gate on jobs in the same workflow file,
# but the repo's merge bar spans other workflows (CodeQL's Analyze, audit)
# and GitHub Apps (Cursor Bugbot, GitGuardian, Vercel), plus "every review
# thread resolved", which is not a check at all. This script polls the
# check-runs API, the commit-status API, and the reviewThreads GraphQL until
# all of them pass, mirroring the repo merge policy:
#
#   - every check run must have conclusion "success". A check whose
#     GitHub-side status is still "in_progress" is green once its
#     conclusion reads "success": the conclusion is the verdict and the
#     status flip can lag behind it (Dependency Audit did exactly this on
#     PR #2298, stuck at in_progress with conclusion success, and the gate
#     burned its whole timeout waiting on a check that had already passed).
#     A check still in_progress with an empty conclusion keeps polling.
#     NEUTRAL is NOT a pass: Cursor Bugbot reports neutral ("skipping")
#     open review conversations, and also when a spend cap pauses it.
#     A non-success Bugbot stays a blocker until threads are resolved AND
#     either Bugbot flips to SUCCESS or the lupe check (job name "lupe")
#     has SUCCESS. Loupe reviews every PR: Bugbot SUCCESS does
#     not skip that review. A Loupe success does not waive unresolved
#     threads.
#   - every commit status context must be "success" (GitGuardian/Vercel
#     report here on some plans; harmless overlap if they use check runs).
#   - zero unresolved review threads. Unlike a pending check, a thread can
#     never resolve itself, someone has to fix the finding, so this fails
#     IMMEDIATELY instead of polling out the whole timeout on a wait that
#     cannot succeed. Resolve the threads, then re-run this job.
#
# Hard failures (failure / cancelled / timed_out / action_required / error /
# unresolved threads) exit immediately, except Cursor Bugbot: a non-success
# Bugbot is polled, not failed, so a spend-cap NEUTRAL or a late failure can
# still be covered by lupe before this gate kills the deploy. Pending states
# poll until GATE_TIMEOUT_MINS, then fail with a summary. "Re-run failed
# jobs" picks the gate back up after a human resolves whatever it was
# waiting on.
#
# Expected env: GH_TOKEN, REPO ("owner/name"), SHA, PR (number).
set -euo pipefail

# The gate must never wait on any job that is ITSELF behind this gate:
# "Vercel Deploy" runs the gate before deploying and "E2E (live AI +
# AiFlows)" `needs` the deploy, so including either would deadlock the
# deploy's gate against the queued e2e check. The dependabot / Cloud Agent
# automation jobs (labeler + auto-merge evaluators) skip BY DESIGN on PRs
# they do not own. Their "skipped" check runs are plumbing, not merge
# signals. auto-merge and cursor-auto-merge land mid-run (workflow_run after
# CI/CodeQL/Dependency Audit complete), so without the exclusion they would
# hard-fail every other PR's gate and every re-run.
# lupe-bugbot-wake is the check_run dispatcher. It skips on every unrelated
# check completion, so a "skipped" conclusion is plumbing, not a merge signal.
# The nightly suite is not a PR bar. A failed or cancelled run on this SHA
# must not hold the preview deploy.
# Render Smoke (local Supabase) is the pre-merge render check (PR #2416,
# BRIEF G). It is excluded from the gate until it has been green on 10
# runs; then NCPO removes it from this list and it becomes a merge bar.
EXCLUDED_CHECKS='["E2E (live AI + AiFlows)", "Vercel Deploy", "label-dependabot", "auto-merge", "cursor-auto-merge", "lupe-bugbot-wake", "E2E full suite (nightly)", "Decide whether to run nightly e2e", "Render Smoke (local Supabase)"]'
BUGBOT_CHECK="${BUGBOT_CHECK:-Cursor Bugbot}"
LUPE_CHECK="${LUPE_CHECK:-lupe}"

GATE_TIMEOUT_MINS="${GATE_TIMEOUT_MINS:-20}"
POLL_SECONDS="${POLL_SECONDS:-30}"

deadline=$(( $(date +%s) + GATE_TIMEOUT_MINS * 60 ))
attempt=0

while true; do
  attempt=$(( attempt + 1 ))
  blockers=""

  # --- Check runs (Actions jobs across ALL workflows + most GitHub Apps) ---
  # filter=latest does NOT collapse separate workflow runs that share a
  # check name: NCPO queried one SHA three ways (filter=latest, filter=all,
  # no filter) and all three returned both lupe runs on #2411, an older
  # cancelled run and a newer successful one. They are two workflow runs,
  # not two attempts of one run. So the script collapses to the newest run
  # per name itself: the highest check run id per name is the newest run,
  # because check run ids grow with creation. Timestamps cannot order the
  # runs: a newer queued run has a null started_at, and jq sorts null
  # before any timestamp, so the older completed run would win and the gate
  # would open on a stale success (or hard-fail on a stale cancellation)
  # while the replacement run is already queued. lupe_ok, hard_failed, and
  # not_green below all read this reduced set.
  check_runs=$(gh api "repos/${REPO}/commits/${SHA}/check-runs" --paginate -q '
    .check_runs[] | {name, status, conclusion, started_at, completed_at, id}' | jq -s '
    sort_by([.name, .id]) | group_by(.name) | map(last)')
  # lupe SUCCESS covers a non-success Bugbot for this deploy gate. Once it
  # has success, a non-success Cursor Bugbot (NEUTRAL spend cap,
  # missing is already absent, failure, cancelled, skipped) is not a deploy
  # blocker. Unresolved threads are still a hard stop further down. Until
  # lupe succeeds, Bugbot stays in not_green so this gate keeps polling
  # instead of opening early. The conclusion is the verdict: a lupe run
  # still reading in_progress with conclusion success covers Bugbot, the
  # same as any other check.
  lupe_ok=$(jq -r --arg n "$LUPE_CHECK" '
    map(select(.name == $n and .conclusion == "success")) | length
  ' <<<"$check_runs")
  # A check is green when its conclusion is "success", even if its status
  # still reads in_progress: GitHub can report the conclusion before the
  # status flips. A check in_progress with an empty conclusion is still a
  # blocker and keeps polling.
  not_green=$(jq -r --argjson excluded "$EXCLUDED_CHECKS" --arg bugbot "$BUGBOT_CHECK" --argjson lupeOk "$lupe_ok" '
    map(select(.name as $n | $excluded | index($n) | not))
    | map(select((.name == $bugbot and $lupeOk > 0) | not))
    | map(select(.conclusion != "success"))
    | .[] | "\(.name): \(.status)/\(.conclusion // "-")"' <<<"$check_runs")
  # Terminal non-success conclusions fail the gate immediately, including
  # "skipped", which never flips on its own (per the merge policy a skipped
  # check is NOT passing; waiting on it would just burn the timeout).
  # This keys on the conclusion alone, so a failure verdict hard-fails
  # even while the status still reads in_progress.
  # Cursor Bugbot is the exception: failure / cancelled / skipped / neutral
  # are polled, not failed, so Loupe can finish and cover that Bugbot.
  # A failed lupe check is still a hard failure (no successful AI review).
  hard_failed=$(jq -r --argjson excluded "$EXCLUDED_CHECKS" --arg bugbot "$BUGBOT_CHECK" '
    map(select(.name as $n | $excluded | index($n) | not))
    | map(select(.name != $bugbot))
    | map(select(.conclusion as $c
        | ["failure", "cancelled", "timed_out", "action_required", "skipped"] | index($c)))
    | .[] | .name' <<<"$check_runs")
  if [ -n "$hard_failed" ]; then
    echo "::error::e2e gate: check(s) failed, $(tr '\n' ' ' <<<"$hard_failed")"
    exit 1
  fi
  [ -n "$not_green" ] && blockers+="checks not green:"$'\n'"$not_green"$'\n'

  # --- Commit statuses (legacy status API, some apps report here) ---
  statuses=$(gh api "repos/${REPO}/commits/${SHA}/status" -q '
    .statuses | map({context, state}) | unique_by(.context)')
  status_failed=$(jq -r '
    map(select(.state == "failure" or .state == "error")) | .[] | .context' <<<"$statuses")
  if [ -n "$status_failed" ]; then
    echo "::error::e2e gate: commit status(es) failed, $(tr '\n' ' ' <<<"$status_failed")"
    exit 1
  fi
  status_pending=$(jq -r '
    map(select(.state != "success")) | .[] | "\(.context): \(.state)"' <<<"$statuses")
  [ -n "$status_pending" ] && blockers+="statuses not green:"$'\n'"$status_pending"$'\n'

  # --- Review threads: every conversation resolved (merge-policy item 2) ---
  # Cursor-paginated: a PR can carry more than one page of threads, and an
  # unresolved thread beyond page one must still hold the gate.
  # Fails FAST: threads only resolve through human/agent action (fix the
  # finding, mark it resolved), which in practice takes longer than the gate
  # timeout, polling would just burn runner minutes before failing anyway.
  owner="${REPO%%/*}"
  name="${REPO##*/}"
  unresolved=$(gh api graphql --paginate \
    -F owner="$owner" -F name="$name" -F pr="$PR" \
    -f query='query($owner: String!, $name: String!, $pr: Int!, $endCursor: String) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $pr) {
          reviewThreads(first: 100, after: $endCursor) {
            pageInfo { hasNextPage endCursor }
            nodes { isResolved }
          }
        }
      }
    }' -q '[.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved | not)] | length' \
    | jq -s 'add // 0')
  if [ "$unresolved" -gt 0 ]; then
    # The marker is the signal the auto-merge gate reads back: a failed
    # Vercel Deploy / E2E check whose annotations carry
    # e2e-gate-thread-block failed only because threads were open, so once
    # they resolve the gate may re-request the job once per head SHA.
    echo "::error::e2e-gate-thread-block: ${unresolved} unresolved review thread(s), fix/resolve them, then re-run this job (threads cannot self-resolve, so polling would not help)."
    exit 1
  fi

  if [ -z "$blockers" ]; then
    echo "e2e gate: every other check is green and all threads are resolved, gate open."
    exit 0
  fi

  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "::error::e2e gate: timed out after ${GATE_TIMEOUT_MINS}m waiting on:"
    echo "$blockers"
    echo "Fix/resolve the blockers, then re-run this job (no new commit needed unless code must change)."
    exit 1
  fi

  echo "e2e gate poll #${attempt}, still waiting on:"
  echo "$blockers"
  sleep "$POLL_SECONDS"
done
