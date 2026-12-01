#!/usr/bin/env bash
# Squash-merge a Cloud Agent PR only when the repo merge policy is satisfied.
#
# Cloud Agent PRs are opened as the human who started the run (not cursor[bot]),
# on a head branch in this same repo (any branch name). Dependabot's automerge
# keys on the bot author and a label; that cannot see these PRs. This script
# is the same strict gate plus two extras Dependabot does not need:
#   - Loupe (the lupe check) must have concluded SUCCESS. That Anthropic
#     review is the auto-merge reviewer. Bugbot SUCCESS is not a substitute,
#     including when Bugbot already passed. A non-success Bugbot (NEUTRAL,
#     including a spend-cap pause, failure, cancelled, timed_out, skipped,
#     action_required) does not fail this gate once lupe is SUCCESS. The
#     GitHub ruleset deliberately does not require Bugbot (Dependabot PRs
#     never get it), so a merge API call would otherwise succeed with no
#     review.
#   - mergeStateStatus must be CLEAN on two consecutive reads. Required
#     checks are created in waves; a one-shot "every existing check is
#     success" reading is the false-green trap from PR #1181.
#   - Check runs collapse to the latest run per check name (most recently
#     created or started, including runs still queued or in progress). A
#     superseded lupe FAILURE does not block a later lupe SUCCESS on the
#     same head, and a queued real lupe review is not hidden behind an
#     earlier draft skip SUCCESS.
#   - A lupe SUCCESS counts only when the workflow bot's lupe sticky
#     comment says it reviewed this head (lastReviewedSha equals the head
#     SHA). A draft skip SUCCESS, or a sticky for an earlier head, does
#     not satisfy the gate. Only a comment by github-actions[bot] counts.
#   - When the only non-success checks are the gate-held jobs (Vercel
#     Deploy, E2E, IndexNow ping when skipped) that failed on the e2e
#     thread gate, and the threads are now resolved, the gate re-runs
#     those jobs, capped at 3 attempts per workflow run, instead of
#     leaving the PR blocked forever. The rerun check runs before the
#     CLEAN refusal: a failed required check always leaves the PR BLOCKED,
#     so a CLEAN-only rerun could never fire on a real PR. A failed job
#     must carry the thread-gate marker or the legacy "e2e gate: N
#     unresolved review thread(s)" text (PRs blocked before the marker
#     existed carry that instead); a skipped job needs no marker. The cap
#     is tracked by the workflow run attempt (run_attempt > 2 refuses) and
#     by whether a run is still in progress, because filter=latest hides
#     the earlier attempt after a re-run, so counting same-name runs
#     would re-run on every sweep.
#   - GitHub computes that state lazily. Right after a push or a base
#     move, mergeStateStatus is UNKNOWN and mergeable is null (gh reports
#     the null as UNKNOWN). That is not a refusal. Poll until it is
#     computed or UNKNOWN_POLL_BUDGET_SECONDS elapses (default 75), then
#     apply every gate below unchanged. A known non-CLEAN state
#     (BLOCKED, DIRTY, UNSTABLE, BEHIND) is not polled. Seen 2026-11-15
#     on #2245 and #2247: the run skipped a green PR and the next look
#     was the hourly sweep.
#
# Drafts are skipped: that is the hold. Convert back to draft to stop a merge.
# Fork PRs are skipped: workflow_run / check_run run with a write token.
# A pull request whose base is not DEFAULT_BRANCH is skipped. Stacked PRs
# qualify again after the base merges and GitHub retargets them (or the
# branch is rebased) onto the default branch. The same gates then apply.
# Expected env: GH_TOKEN, REPO, EVENT_NAME, HEAD_SHA, HEAD_BRANCH.
# POLL_SECONDS defaults to 30 (the documented two-poll gap); tests set 0.
# MERGE_RETRY_SLEEP defaults to attempt*5; tests set 0.
# UNKNOWN_POLL_BUDGET_SECONDS defaults to 75; tests set 0 so a computed
# state still takes a single read. UNKNOWN_POLL_SLEEPS is the backoff
# schedule in seconds (default "2 4 8 16 32"); the last value repeats
# until the budget is spent.
# The gate is same-repo, not a branch prefix allowlist: the head must live in
# this repo (never a fork) and the base must be the default branch.
# Dependabot heads (dependabot/ branches) and the Dependabot author are
# excluded so dependabot-automerge.yml stays their only path.
set -euo pipefail

POLL_SECONDS="${POLL_SECONDS:-30}"
UNKNOWN_POLL_BUDGET_SECONDS="${UNKNOWN_POLL_BUDGET_SECONDS:-75}"
UNKNOWN_POLL_SLEEPS="${UNKNOWN_POLL_SLEEPS:-2 4 8 16 32}"
EXCLUDE_CHECKS="${EXCLUDE_CHECKS:-[\"label-dependabot\",\"auto-merge\",\"cursor-auto-merge\",\"lupe-bugbot-wake\"]}"
# Jobs that fail only because the e2e thread gate failed: Vercel Deploy
# fails on unresolved threads, E2E is skipped when its deploy dependency
# fails, and IndexNow ping needs vercel-deploy (ci.yml), so it is always
# skipped in that shape too. IndexNow is gate-held only when skipped: a
# failed IndexNow is a real failure, never a thread-gate shape.
GATE_HELD_CHECKS="${GATE_HELD_CHECKS:-[\"Vercel Deploy\",\"E2E (live AI + AiFlows)\",\"IndexNow ping\"]}"
THREAD_BLOCK_MARKER="e2e-gate-thread-block"
# The pre-marker thread-block failure text: before the distinct marker
# existed, e2e-gate.sh failed on open threads with "e2e gate: N unresolved
# review thread(s)...", so PRs blocked before this PR merges carry that
# instead of the marker. The match is narrowed to that shape on purpose:
# the gate's other errors ("e2e gate: check(s) failed", "commit status(es)
# failed", "timed out") are real failures, not thread blocks, and must
# never trigger a re-run. This is a regex, matched with grep -E.
LEGACY_GATE_TEXT="e2e gate: [0-9]+ unresolved review thread"
BUGBOT_CHECK="${BUGBOT_CHECK:-Cursor Bugbot}"
LUPE_CHECK="${LUPE_CHECK:-lupe}"
DEFAULT_BRANCH="${DEFAULT_BRANCH:-main}"
# The squash commit must be authored by github-actions[bot], not the human
# PR author, or Vercel's private-repo author check blocks about one in five
# production deploys. gh pr merge --author-email maps to GraphQL
# mergePullRequest.authorEmail, and the address must be verified on the
# merging actor. The workflow merges as github-actions[bot], so this is
# the official Actions noreply address. If GitHub rejects it, the job
# fails loudly; it never silently falls back to a human-authored squash.
MERGE_AUTHOR_EMAIL="41898282+github-actions[bot]@users.noreply.github.com"
# Budgets for the post-merge waits (seconds). Tests set 0 for a single read.
MAIN_SHA_WAIT_SECONDS="${MAIN_SHA_WAIT_SECONDS:-60}"
CI_RUN_WAIT_SECONDS="${CI_RUN_WAIT_SECONDS:-60}"

# True when the pull request is already merged. A GITHUB_TOKEN merge does
# not emit a push, so the caller must still dispatch CI on main.
pr_is_merged() {
  local pr="$1"
  local state
  state=$(gh pr view "$pr" --repo "$REPO" --json state --jq '.state' 2>/dev/null || echo "UNKNOWN")
  if [ "$state" = "MERGED" ]; then
    echo "PR #$pr is now MERGED."
    return 0
  fi
  return 1
}

# Poll one asynchronous merge until it finishes, or until the pull request
# itself is merged. Giving up while the request is still pending would skip
# the main CI dispatch, and a later sweep only looks at open pull requests.
poll_async_merge() {
  local pr="$1"
  local uuid="$2"
  local body status i limit
  limit="${ASYNC_POLL_LIMIT:-30}"
  i=1
  while [ "$i" -le "$limit" ]; do
    if ! body=$(gh api -H "Accept: application/vnd.github+json" \
        "repos/$REPO/pulls/${pr}/merge-async/${uuid}" 2>&1); then
      if pr_is_merged "$pr"; then
        return 0
      fi
      echo "Could not read asynchronous merge $uuid for PR #$pr: $body"
      return 1
    fi
    status=$(printf '%s' "$body" | jq -r '.status // empty' 2>/dev/null || true)
    case "$status" in
      merged)
        echo "Merged PR #$pr via asynchronous merge."
        return 0
        ;;
      failed)
        if pr_is_merged "$pr"; then
          return 0
        fi
        echo "Asynchronous merge failed for PR #$pr: $body"
        return 1
        ;;
      pending)
        sleep "${MERGE_RETRY_SLEEP:-5}"
        ;;
      *)
        if pr_is_merged "$pr"; then
          return 0
        fi
        echo "Unexpected asynchronous merge status for PR #$pr: $body"
        return 1
        ;;
    esac
    i=$((i + 1))
  done
  if pr_is_merged "$pr"; then
    return 0
  fi
  echo "Asynchronous merge for PR #$pr did not finish."
  return 1
}

# gh pr merge uses the synchronous GraphQL merge, which rejects a pull
# request that has another open PR based on it. The asynchronous REST
# merge is the call GitHub requires for that case. It also merges every
# open pull request below the one you name, and those never passed this
# gate, so this is only used when the pull request is based on main.
# Squash, direct, and only this PR's current head.
# Residual: the merge-async endpoint has no author parameter, and the
# GraphQL mergePullRequest authorEmail cannot be used here because the
# synchronous GraphQL merge is exactly what rejects a stacked PR. So a
# merge that goes through this async path may still be human-authored;
# the common `gh pr merge` path above is the one that sets the bot author,
# and that is how almost all Cloud Agent merges land.
stack_merge() {
  local pr="$1"
  local meta sha base body uuid status
  meta=$(gh pr view "$pr" --repo "$REPO" --json baseRefName,headRefOid)
  base=$(printf '%s' "$meta" | jq -r '.baseRefName // empty')
  sha=$(printf '%s' "$meta" | jq -r '.headRefOid // empty')
  if [ "$base" != "$DEFAULT_BRANCH" ]; then
    echo "PR #$pr is based on ${base:-<unknown>}, not ${DEFAULT_BRANCH}. Refusing the async merge: it would also land the open pull requests below this one without their own gate."
    return 1
  fi
  if ! body=$(gh api --method PUT \
      -H "Accept: application/vnd.github+json" \
      "repos/$REPO/pulls/${pr}/merge-async" \
      -f merge_method=squash \
      -f merge_action=direct_merge \
      -f sha="$sha" 2>&1); then
    # 409 means a merge for this pull request is already running. The body
    # still carries that request's uuid, so poll it instead of failing.
    uuid=$(printf '%s' "$body" | jq -r '.details.uuid // .uuid // empty' 2>/dev/null || true)
    if [ -z "$uuid" ]; then
      if pr_is_merged "$pr"; then
        return 0
      fi
      echo "Asynchronous merge request failed for PR #$pr: $body"
      return 1
    fi
    echo "Asynchronous merge already in flight for PR #$pr ($uuid)."
    poll_async_merge "$pr" "$uuid"
    return $?
  fi
  # The PUT succeeded, so this run initiated the merge request. The 409
  # branch above returns before this point: that merge belongs to the run
  # that started it, which dispatches CodeQL when it completes.
  MERGE_DONE_BY_US=1
  status=$(printf '%s' "$body" | jq -r '.status // empty' 2>/dev/null || true)
  if [ "$status" = "merged" ]; then
    echo "Merged PR #$pr via asynchronous merge."
    return 0
  fi
  uuid=$(printf '%s' "$body" | jq -r '.details.uuid // .uuid // empty' 2>/dev/null || true)
  if [ -z "$uuid" ]; then
    if pr_is_merged "$pr"; then
      return 0
    fi
    echo "Asynchronous merge for PR #$pr returned no uuid: $body"
    return 1
  fi
  poll_async_merge "$pr" "$uuid"
}

# True when a merge failure is a gateway error (502/503/504): the request
# may have reached GitHub and landed even though the response was lost, so
# a MERGED re-read after one means this run's attempt landed the merge.
merge_error_is_gateway() {
  case "$1" in
    *"non-200 OK status code: 502"*|*"non-200 OK status code: 503"*|*"non-200 OK status code: 504"*|*"Gateway Timeout"*|*"Bad Gateway"*|*"Service Unavailable"*)
      return 0
      ;;
  esac
  return 1
}

merge_with_retry() {
  local pr="$1"
  local attempt=1
  local max=5
  local out state
  MERGE_DONE_BY_US=0

  while [ "$attempt" -le "$max" ]; do
    if out=$(gh pr merge "$pr" --repo "$REPO" --squash --delete-branch --author-email "$MERGE_AUTHOR_EMAIL" 2>&1); then
      echo "Merged PR #$pr (attempt $attempt/$max)."
      MERGE_DONE_BY_US=1
      return 0
    fi

    echo "Merge attempt $attempt/$max for PR #$pr failed: $out"

    case "$out" in
      *"part of a stack"*|*"asynchronous merge REST API"*)
        stack_merge "$pr"
        return $?
        ;;
      *"authorEmail"*|*"author email"*|*"verified email"*)
        echo "GitHub rejected the bot author email $MERGE_AUTHOR_EMAIL for PR #$pr; refusing to fall back to a human-authored squash."
        return 1
        ;;
    esac

    # The merge may have landed even though the call failed: a gateway
    # timeout loses the response after GitHub records the merge, and
    # another run may have merged while we backed off. Re-read PR state
    # after every failed attempt, including errors that stay
    # non-retryable. A gateway error that landed is this run's merge
    # (MERGE_DONE_BY_US=1, so CodeQL is dispatched once); a rejected
    # attempt on a PR another run merged is not (MERGE_DONE_BY_US stays 0).
    state=$(gh pr view "$pr" --repo "$REPO" --json state --jq '.state' 2>/dev/null || echo "UNKNOWN")
    case "$state" in
      MERGED)
        if merge_error_is_gateway "$out"; then
          echo "PR #$pr is now MERGED (merge landed despite the gateway error)."
          MERGE_DONE_BY_US=1
        else
          echo "PR #$pr is now MERGED; nothing left to retry."
        fi
        return 0
        ;;
      CLOSED)
        echo "PR #$pr is now CLOSED; nothing left to retry."
        return 0
        ;;
      OPEN)
        :
        ;;
      *)
        echo "Could not read PR #$pr state (got '${state:-<empty>}'); assuming still open and retrying."
        ;;
    esac

    if merge_error_is_gateway "$out"; then
      : # retryable gateway error: the merge may not have landed
    else
      case "$out" in
        *"Base branch was modified"*|*"try the merge again"*|*"not mergeable"*)
          : # retryable race
          ;;
        *)
          echo "Non-retryable merge error; leaving PR #$pr for a human."
          return 1
          ;;
      esac
    fi

    sleep "${MERGE_RETRY_SLEEP:-$(( attempt * 5 ))}"
    attempt=$(( attempt + 1 ))
  done

  echo "Exhausted $max merge attempts for PR #$pr; the next sweep will retry."
  return 1
}

# Echo the merge commit SHA for a merged pull request, or nothing when it
# cannot be read. The post-merge waits are skipped when it is unknown, so
# a failed read degrades to the old dispatch, never to a skipped deploy.
merge_commit_sha() {
  local pr="$1"
  local sha
  sha=$(gh pr view "$pr" --repo "$REPO" --json mergeCommit --jq '.mergeCommit.oid' 2>/dev/null || echo "")
  if [ "$sha" = "null" ]; then
    sha=""
  fi
  printf '%s' "$sha"
}

# Wait until the default branch contains the merge commit, so the CI
# dispatch below runs on the merged code (or on a later main that
# includes it) and not on the pre-merge main. Main is ready when the
# merge commit equals the default branch HEAD, or is an ancestor of it:
# another PR may merge first and move main past the merge commit, and
# that must not fail the dispatch. The compare status decides: accept
# identical or ahead, keep waiting on behind (main has not reached the
# merge yet) or on a failed read. A zero budget takes a single read.
# Fails when the budget elapses without the branch reaching the merge
# commit. Records the main tip the wait just confirmed in DISPATCH_SHA
# by reading the branches endpoint once the status is accepted, so the
# CI-run lookup uses the SHA main had at dispatch time. The compare
# response has no head_commit field, so the tip never comes from there.
wait_for_main_sha() {
  local merge_sha="$1"
  local budget="${MAIN_SHA_WAIT_SECONDS:-60}"
  local elapsed=0
  local compare status tip
  while :; do
    compare=$(gh api "repos/$REPO/compare/$merge_sha...$DEFAULT_BRANCH" 2>/dev/null || echo "")
    status=$(printf '%s' "$compare" | jq -r '.status // empty' 2>/dev/null || true)
    if [ "$status" = "identical" ] || [ "$status" = "ahead" ]; then
      # The compare response carries no head_commit: the real API
      # returns status, ahead_by, behind_by, base_commit,
      # merge_base_commit, commits, and files. Read the main tip from
      # the branches endpoint once the status is accepted. Do not use
      # .commits[-1].sha: that list is paginated, capped at 250, and
      # empty when the status is identical. An empty read leaves
      # DISPATCH_SHA unset and dispatch_main_ci falls back to merge_sha.
      tip=$(gh api "repos/$REPO/branches/$DEFAULT_BRANCH" --jq '.commit.sha' 2>/dev/null || echo "")
      if [ -n "$tip" ]; then
        DISPATCH_SHA="$tip"
      fi
      if [ "$status" = "ahead" ]; then
        echo "Main is ahead of the merge commit $merge_sha (main is at ${tip:-<unknown>}); the merge is an ancestor, proceeding."
      fi
      return 0
    fi
    if [ "$elapsed" -ge "$budget" ]; then
      echo "Main is not at the merge commit $merge_sha after ${budget}s (compare status ${status:-<unknown>})."
      return 1
    fi
    sleep 5
    elapsed=$((elapsed + 5))
  done
}

# Wait until a CI run appears for the dispatch SHA (the main tip at
# dispatch time). A zero budget takes a single read. Fails when the
# budget elapses with no CI run, so a missed production deploy is
# visible instead of silent.
wait_for_ci_run() {
  local dispatch_sha="$1"
  local budget="${CI_RUN_WAIT_SECONDS:-60}"
  local elapsed=0
  local found
  while :; do
    found=$(gh api "repos/$REPO/actions/runs?head_sha=$dispatch_sha&per_page=10" --jq '[.workflow_runs[]? | select(.name == "CI")] | length' 2>/dev/null || echo "0")
    if [ "${found:-0}" -gt 0 ] 2>/dev/null; then
      return 0
    fi
    if [ "$elapsed" -ge "$budget" ]; then
      echo "No CI run appeared for $dispatch_sha after ${budget}s."
      return 1
    fi
    sleep 5
    elapsed=$((elapsed + 5))
  done
}

# GITHUB_TOKEN squash-merges do not emit a push event, so CI on main never
# starts on its own. workflow_dispatch is the documented exception. After
# a successful merge, wait until the default branch contains the merge
# commit, dispatch CI, and verify a CI run appears for the SHA main had
# at dispatch time. Fails the job when the branch never reaches the merge
# commit or no CI run appears, so a missed production deploy is visible.
# When the merge commit cannot be read, the waits are skipped and CI is
# dispatched as before.
dispatch_main_ci() {
  local pr="$1"
  local merge_sha dispatch_sha
  merge_sha=$(merge_commit_sha "$pr")
  DISPATCH_SHA=""
  if [ -n "$merge_sha" ]; then
    if ! wait_for_main_sha "$merge_sha"; then
      echo "CI dispatch on main failed: main never reached the merge commit $merge_sha for PR #$pr."
      return 1
    fi
  else
    echo "Could not determine the merge commit for PR #$pr; dispatching CI without waiting for main."
  fi
  echo "Dispatching CI on main (GITHUB_TOKEN merge created no push run)."
  if ! gh workflow run CI --repo "$REPO" --ref main; then
    return 1
  fi
  if [ -n "$merge_sha" ]; then
    # The dispatch ran on the main tip the wait just confirmed, which may
    # be ahead of the merge commit when another PR merged first. Look for
    # the CI run on that SHA, not only on the merge commit.
    dispatch_sha="${DISPATCH_SHA:-$merge_sha}"
    if ! wait_for_ci_run "$dispatch_sha"; then
      echo "CI dispatch on main failed: no CI run appeared for $dispatch_sha."
      return 1
    fi
  fi
  return 0
}

# Set to 1 when this run performed the merge itself. A second sweep that
# finds the PR already merged must not dispatch CodeQL again: at most one
# dispatch per merge.
MERGE_DONE_BY_US=0

# The main tip confirmed by wait_for_main_sha, set when the wait
# succeeds. dispatch_main_ci uses it as the CI-run lookup SHA, so the
# lookup follows the SHA main had at dispatch time.
DISPATCH_SHA=""

# Same gap as CI: a GITHUB_TOKEN merge emits no push event, so CodeQL on
# main never starts after a bot merge and fixed alerts stay open until the
# weekly schedule. Dispatch CodeQL on main after a merge this run
# performed. A dispatch failure is logged, never fatal: the weekly
# schedule still scans main.
dispatch_main_codeql() {
  echo "Dispatching CodeQL on main (GITHUB_TOKEN merge created no push run)."
  if ! gh workflow run CodeQL --repo "$REPO" --ref main; then
    echo "Warning: CodeQL dispatch on main failed; the weekly schedule will still scan main."
  fi
}

# Load the pull request fields gate_reasons decides on. Assignments update
# the caller's locals (bash dynamic scope). Do not declare those names
# local here.
refresh_pr_view() {
  local pr="$1"
  pr_json=$(gh pr view "$pr" --repo "$REPO" \
    --json headRefOid,headRefName,baseRefName,state,isDraft,mergeStateStatus,mergeable,isCrossRepository,headRepository,author)
  cur_sha=$(echo "$pr_json" | jq -r '.headRefOid')
  state=$(echo "$pr_json" | jq -r '.state')
  is_draft=$(echo "$pr_json" | jq -r '.isDraft')
  head_ref=$(echo "$pr_json" | jq -r '.headRefName')
  base_ref=$(echo "$pr_json" | jq -r '.baseRefName // empty')
  merge_state=$(echo "$pr_json" | jq -r 'if .mergeStateStatus == null then "null" else (.mergeStateStatus | tostring) end')
  # Absent means this response did not carry mergeable, so it cannot be
  # the "still computing" signal. JSON null is the REST shape of "not yet";
  # gh's GraphQL field uses UNKNOWN for the same pause.
  mergeable=$(echo "$pr_json" | jq -r 'if has("mergeable") then (if .mergeable == null then "null" else (.mergeable | tostring) end) else "ABSENT" end')
  is_cross=$(echo "$pr_json" | jq -r '.isCrossRepository')
  head_repo=$(echo "$pr_json" | jq -r '.headRepository.nameWithOwner // empty')
  author=$(echo "$pr_json" | jq -r '.author.login // empty')
}

# True when GitHub has not finished computing mergeability. A known
# non-CLEAN status is not this case.
merge_state_uncomputed() {
  case "$merge_state" in
    UNKNOWN|null|"") return 0 ;;
  esac
  case "$mergeable" in
    UNKNOWN|null|"") return 0 ;;
  esac
  return 1
}

# Echo a skip reason and return 1 when a gate that does not depend on
# mergeability fails. Return 0 when those gates pass. Stdout is the skip
# reason the caller captures, so this must stay quiet on success.
pr_identity_block() {
  local pr="$1"
  [ "$state" = "OPEN" ] || { echo "PR #$pr is $state"; return 1; }
  [ "$is_draft" = "false" ] || { echo "PR #$pr is a draft"; return 1; }
  [ "$is_cross" = "false" ] || { echo "PR #$pr is from a fork (isCrossRepository=$is_cross)"; return 1; }
  # Same-repo gate: the head must live in this repo. A fork is already
  # caught above; this is the explicit check the gate is named for.
  if [ "$head_repo" != "$REPO" ]; then
    echo "PR #$pr head is in ${head_repo:-<unknown>}, not $REPO"
    return 1
  fi
  # Dependabot stays on dependabot-automerge.yml. Match both the branch
  # prefix and the author login: gh reports the bot as "app/dependabot"
  # via `gh pr view --json author` and "dependabot[bot]" in payloads.
  case "$head_ref" in
    dependabot/*)
      echo "PR #$pr head is $head_ref, a Dependabot branch; dependabot-automerge.yml is its only path"
      return 1
      ;;
  esac
  case "$author" in
    "dependabot[bot]"|"app/dependabot")
      echo "PR #$pr author is $author, a Dependabot author; dependabot-automerge.yml is its only path"
      return 1
      ;;
  esac
  # Stacked PRs target another pull request, not the default branch. Merging
  # one from here would land work that has not passed this gate on its own,
  # or would land it before its base exists on the default branch. After the
  # base merges, GitHub retargets this PR (or a rebase does) and the next
  # sweep evaluates it normally.
  if [ "$base_ref" != "$DEFAULT_BRANCH" ]; then
    echo "PR #$pr is based on ${base_ref:-<unknown>}, not ${DEFAULT_BRANCH}. Skipping: a pull request whose base is not the default branch is not auto-merged. It qualifies again after that base merges and GitHub retargets this PR onto ${DEFAULT_BRANCH} (or the branch is rebased there)."
    return 1
  fi
  if [ -n "${HEAD_SHA:-}" ] && [ "$EVENT_NAME" != "schedule" ] && [ "$EVENT_NAME" != "workflow_dispatch" ]; then
    if [ "$cur_sha" != "$HEAD_SHA" ]; then
      echo "Stale run: PR #$pr head moved ($HEAD_SHA -> $cur_sha)"
      return 1
    fi
  fi
  return 0
}

# Poll while mergeability is uncomputed. Progress goes to stderr: stdout
# of gate_reasons is the skip reason, and any stdout would skip a PR whose
# gates then passed. A zero budget takes the single read already done.
wait_for_merge_state() {
  local pr="$1"
  local budget="${UNKNOWN_POLL_BUDGET_SECONDS}"
  local elapsed delay last idx advance
  local -a sleeps
  if [ "$budget" -le 0 ] || ! merge_state_uncomputed; then
    return 0
  fi
  elapsed=0
  last=2
  idx=0
  read -r -a sleeps <<< "${UNKNOWN_POLL_SLEEPS}"
  echo "PR #$pr merge state is not computed yet (mergeStateStatus=${merge_state:-<empty>}, mergeable=${mergeable:-<empty>}); polling for up to ${budget}s." >&2
  while merge_state_uncomputed && [ "$elapsed" -lt "$budget" ]; do
    if [ "$idx" -lt "${#sleeps[@]}" ]; then
      delay="${sleeps[$idx]}"
      idx=$((idx + 1))
    else
      delay="$last"
    fi
    case "$delay" in
      ''|*[!0-9]*) delay="$last" ;;
    esac
    last="$delay"
    advance="$delay"
    if [ $((elapsed + advance)) -gt "$budget" ]; then
      delay=$((budget - elapsed))
      advance="$delay"
    fi
    # A 0-second test sleep must still spend budget, or the loop never ends.
    if [ "$advance" -lt 1 ]; then
      advance=1
    fi
    if [ "$delay" -lt 0 ]; then
      delay=0
    fi
    echo "PR #$pr merge state still uncomputed (mergeStateStatus=${merge_state:-<empty>}, mergeable=${mergeable:-<empty>}); waiting ${delay}s." >&2
    if [ "$delay" -gt 0 ]; then
      sleep "$delay"
    fi
    elapsed=$((elapsed + advance))
    refresh_pr_view "$pr"
  done
  if merge_state_uncomputed; then
    echo "PR #$pr merge state still uncomputed after ${elapsed}s (mergeStateStatus=${merge_state:-<empty>}, mergeable=${mergeable:-<empty>})." >&2
  else
    echo "PR #$pr merge state computed: mergeStateStatus=${merge_state:-<empty>} mergeable=${mergeable:-<empty>}." >&2
  fi
}

# Echo the lastReviewedSha from the lupe sticky comment written by the
# workflow's bot account, or nothing when no such sticky exists. Only a
# comment by github-actions[bot] (user type Bot) counts: any other author
# carrying the same marker is ignored, so a forged marker cannot stand in
# for a real lupe review.
lupe_sticky_sha() {
  local pr="$1"
  # Paginate: a PR can carry more than one page of comments, and a sticky
  # past comment 30 must still be found. gh applies --jq page by page, so
  # a `last` in the filter would only ever see one page; fetch the raw
  # pages and concatenate them with jq -s first, then read the sticky.
  gh api --paginate "repos/$REPO/issues/$pr/comments" | jq -s -r '
    add
    | [ .[] | select(.user.login == "github-actions[bot]" and .user.type == "Bot")
      | .body | select(test("lupe-state:"))
      | (capture("lastReviewedSha\" *: *\"(?<sha>[0-9a-f]+)\"") | .sha // empty) ]
    | last // empty'
}

# Echo the number of unresolved review threads on a pull request.
# Cursor-paginated, the way e2e-gate.sh does it: a PR can carry more
# than one page of threads, and an unresolved thread beyond page one
# must still hold the gate.
unresolved_thread_count() {
  local pr="$1"
  gh api graphql --paginate \
    -F owner="${REPO%/*}" -F repo="${REPO#*/}" -F pr="$pr" \
    -f query='
    query($owner:String!, $repo:String!, $pr:Int!, $endCursor:String) {
      repository(owner:$owner, name:$repo) {
        pullRequest(number:$pr) {
          reviewThreads(first:100, after:$endCursor) {
            pageInfo { hasNextPage endCursor }
            nodes { isResolved }
          }
        }
      }
    }' --jq '[.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved == false)] | length' \
    | jq -s 'add // 0'
}

# Re-run gate-held jobs that failed only on the e2e thread gate, capped at
# 3 attempts per workflow run. Prints the skip reason and returns 0 when a
# re-run was actually triggered. Returns 1 when this is not a rerun case (a
# real failure, a run already at the attempt cap, a run still in progress,
# or threads still open), so the caller refuses normally. Arguments: pr
# number and the non-success check runs (newline-separated JSON, as produced
# by gate_reasons). The re-run goes through the Actions API
# (POST actions/runs/{run_id}/rerun-failed-jobs, run id taken from a failed
# job's details_url), which also re-runs the skipped E2E job: the
# check-runs rerequest endpoint is for a GitHub App's own check runs and
# cannot re-run an Actions workflow. The cap is tracked by the workflow run
# attempt (run_attempt > 2 refuses) and by whether a run is still in
# progress: filter=latest hides the earlier attempt after a re-run, so
# counting same-name runs would re-run on every sweep. A thread that
# reopens after attempt 2 gets one more re-run (attempt 3); after that the
# PR strands for a manual re-run.
rerun_gate_held() {
  local pr="$1" not_success="$2"
  local id name conclusion details_url annotations unresolved
  local run_id run_json run_attempt run_status rerun_out failed_run_id saw_failure

  # Every non-success check must be a gate-held job.
  if [ -n "$(printf '%s' "$not_success" | jq -s -r --argjson held "$GATE_HELD_CHECKS" \
      '.[] | select((.name) as $n | ($held | index($n)) | not) | .name')" ]; then
    return 1
  fi

  # A gate-held job may only fail or skip. A failed job must carry the
  # thread-gate marker (the distinct annotation e2e-gate.sh emits when it
  # fails on unresolved threads) or the legacy "e2e gate: N unresolved
  # review thread(s)" failure text, so PRs blocked before the marker
  # existed are covered. A skipped job (the E2E job, whose deploy
  # dependency failed) needs no marker. Anything else (cancelled, neutral,
  # timed_out, action_required) is not a thread-gate shape, and a failed
  # job without a marker is a real failure.
  failed_run_id=""
  saw_failure=""
  while IFS=$'\t' read -r id name conclusion details_url; do
    [ -n "$id" ] || continue
    case "$conclusion" in
      failure)
        # IndexNow ping is gate-held only when skipped. A failed IndexNow
        # is a real failure, never a thread-gate shape, so it never
        # triggers a re-run even if its annotations look gate-like.
        if [ "$name" = "IndexNow ping" ]; then
          return 1
        fi
        saw_failure=1
        annotations=$(gh api "repos/$REPO/check-runs/$id/annotations" --jq '.[] | .message' 2>/dev/null || true)
        if ! printf '%s' "$annotations" | grep -qE -e "$THREAD_BLOCK_MARKER" -e "$LEGACY_GATE_TEXT"; then
          return 1
        fi
        if [ -z "$failed_run_id" ]; then
          failed_run_id=$(printf '%s' "$details_url" | sed -n 's|.*/actions/runs/\([0-9][0-9]*\)/.*|\1|p')
        fi
        ;;
      skipped)
        ;;
      *)
        return 1
        ;;
    esac
  done < <(printf '%s' "$not_success" | jq -s -r '.[] | "\(.id)\t\(.name)\t\(.conclusion // "")\t\(.details_url // "")"')

  # At least one failed gate-held job is required: all-skipped is not a
  # rerun case, nothing failed. And the failed job must belong to a GitHub
  # Actions run we can re-run.
  if [ -z "$saw_failure" ]; then
    return 1
  fi
  if [ -z "$failed_run_id" ]; then
    echo "PR #$pr gate-held job(s) failed on the thread gate but no failed job has an Actions run id in its details_url; refusing to re-run"
    return 1
  fi

  # A run already on attempt 3 (the cap), or still in progress, was
  # already re-run twice (or is being re-run): the Ready event run and the
  # hourly sweep use different concurrency groups, so this is what stops
  # the second evaluation from re-running the same jobs again.
  if ! run_json=$(gh api "repos/$REPO/actions/runs/$failed_run_id" 2>&1); then
    echo "PR #$pr could not read workflow run $failed_run_id to check for a prior re-run: $run_json"
    return 1
  fi
  run_attempt=$(printf '%s' "$run_json" | jq -r '.run_attempt // 1')
  run_status=$(printf '%s' "$run_json" | jq -r '.status // empty')
  if [ "$run_attempt" -gt 2 ]; then
    echo "PR #$pr workflow run $failed_run_id is already on attempt $run_attempt (capped at 3 attempts); not re-running the gate-held job(s) again"
    return 1
  fi
  case "$run_status" in
    completed)
      ;;
    "")
      echo "PR #$pr workflow run $failed_run_id returned no status; refusing to re-run"
      return 1
      ;;
    *)
      echo "PR #$pr workflow run $failed_run_id is still $run_status; not re-running while a run is in progress"
      return 1
      ;;
  esac

  # No re-run while any review thread is still open.
  unresolved=$(unresolved_thread_count "$pr")
  if [ "$unresolved" -gt 0 ]; then
    return 1
  fi

  # Re-run the failed jobs (and their dependents, so the skipped E2E job
  # runs too). API errors fail loudly instead of being swallowed: a
  # silent refusal here would leave the PR blocked with no trace.
  if ! rerun_out=$(gh api --method POST "repos/$REPO/actions/runs/$failed_run_id/rerun-failed-jobs" 2>&1); then
    echo "PR #$pr failed to re-run workflow run $failed_run_id: $rerun_out"
    return 1
  fi
  echo "PR #$pr re-ran the gate-held job(s) that failed only on the thread gate; re-evaluating on the next sweep"
  return 0
}

# Print why this PR is not mergeable, or nothing if the gate is clear.
# Reads live API state; the caller re-invokes after POLL_SECONDS.
# Sets AI_REVIEWER to "lupe" when the reviewer half of the gate passes.
# The caller prints that into the merge line. Bugbot SUCCESS never sets it.
gate_reasons() {
  local pr="$1"
  AI_REVIEWER=""
  local pr_json cur_sha state is_draft head_ref base_ref merge_state mergeable
  local checks latest filtered incomplete not_success bugbot lupe lupe_ok
  local sticky_sha status_json status_total status_state unresolved

  refresh_pr_view "$pr"
  # Identity first, so a draft, a fork, or a stacked PR does not spend the
  # merge-state budget. After a poll, read them again: the head can move
  # while GitHub is still computing mergeability.
  if ! pr_identity_block "$pr"; then
    return 0
  fi
  wait_for_merge_state "$pr"
  if ! pr_identity_block "$pr"; then
    return 0
  fi

  # Read checks before the CLEAN refusal: a failed required check always
  # leaves the PR BLOCKED, so the gate-held rerun below must be reachable
  # on BLOCKED too. The lupe and sticky gates still apply first, so a
  # rerun never fires for a PR whose review has not passed on this head.
  checks=$(gh api --paginate "repos/$REPO/commits/$cur_sha/check-runs" \
    --jq '.check_runs[] | {name, status, conclusion, id, details_url, completed_at}')

  # Collapse to the latest run per check name: the highest check-run id,
  # including runs still queued or in progress. Check-run ids grow with
  # creation, so the highest id is the newest run. Sorting by started_at
  # instead lets a never-started cancelled or skipped check (no
  # started_at) sort after a later success and block the merge.
  # Collapsing to the latest completed run only would hide a queued real
  # lupe review behind an earlier draft skip SUCCESS.
  latest=$(printf '%s' "${checks:-}" | jq -s -c '
    sort_by(.name)
    | group_by(.name)
    | map(max_by(.id)) | .[]')

  filtered=$(printf '%s' "${latest:-}" | jq -s -c --argjson ex "$EXCLUDE_CHECKS" \
    '.[] | select((.name) as $n | ($ex | index($n)) | not)')

  if [ -z "$filtered" ]; then
    echo "No relevant check runs found for PR #$pr"
    return 0
  fi

  # A check counts as complete when it finished, or when GitHub recorded
  # a completion time and a terminal conclusion even though the status
  # field still says in_progress: the Dependency Audit run for #2321
  # stayed in_progress with conclusion success and a completed_at after
  # it finished, and that stale status blocked an auto-merge with "still
  # has checks running". A check with no completed_at and no conclusion
  # is genuinely still running and still blocks.
  incomplete=$(printf '%s' "$filtered" | jq -s -r '.[] | select(.status != "completed" and (.completed_at == null or .conclusion == null)) | .name')
  if [ -n "$incomplete" ]; then
    echo "PR #$pr still has checks running"
    return 0
  fi

  bugbot=$(printf '%s' "$filtered" | jq -s -c --arg n "$BUGBOT_CHECK" \
    '.[] | select(.name == $n)')
  lupe=$(printf '%s' "$filtered" | jq -s -c --arg n "$LUPE_CHECK" \
    '.[] | select(.name == $n)')
  lupe_ok=$(printf '%s' "$lupe" | jq -s -r \
    '.[] | select((.status == "completed" or (.completed_at != null and .conclusion != null)) and .conclusion == "success") | .name')
  # Loupe SUCCESS is required. Bugbot SUCCESS is not a substitute, so a
  # no-op skip that exits 0 without calling the model cannot ride through
  # on a Bugbot pass. A non-success Bugbot must not fail the generic
  # conclusion filter below: NEUTRAL is how a spend cap shows up, and this
  # gate's reviewer is Loupe.
  if [ -z "$lupe_ok" ]; then
    echo "PR #$pr has no lupe SUCCESS; refusing (Loupe is the auto-merge reviewer; Bugbot SUCCESS is not a substitute)"
    if [ -n "$bugbot" ]; then
      printf '%s' "$bugbot" | jq -s -r '.[] | "  - \(.name): \(.status)/\(.conclusion // "n/a")"'
    else
      echo "  - $BUGBOT_CHECK: missing"
    fi
    if [ -n "$lupe" ]; then
      printf '%s' "$lupe" | jq -s -r '.[] | "  - \(.name): \(.status)/\(.conclusion // "n/a")"'
    else
      echo "  - $LUPE_CHECK: missing"
    fi
    return 0
  fi
  AI_REVIEWER="lupe"

  # A lupe SUCCESS counts only when lupe actually reviewed this head. The
  # draft skip path concludes SUCCESS without a review, and a sticky for an
  # earlier head means the review predates this push.
  sticky_sha=$(lupe_sticky_sha "$pr")
  if [ "$sticky_sha" != "$cur_sha" ]; then
    echo "PR #$pr lupe SUCCESS is not a review of this head (sticky lastReviewedSha=${sticky_sha:-<none>} != $cur_sha); refusing"
    return 0
  fi

  not_success=$(printf '%s' "$filtered" | jq -s -c --arg n "$BUGBOT_CHECK" \
    '.[] | select(.name != $n) | select(.conclusion != "success")')
  if [ -n "$not_success" ]; then
    # A PR whose only non-success checks are gate-held jobs that failed
    # on the e2e thread gate, with the threads now resolved, gets a
    # re-run of those jobs (capped at 3 attempts per workflow run)
    # instead of staying blocked forever. This runs
    # on CLEAN and on BLOCKED: a failed required check blocks the merge
    # state, so a CLEAN-only rerun could never fire on a real PR.
    if [ "$merge_state" = "CLEAN" ] || [ "$merge_state" = "BLOCKED" ]; then
      if rerun_gate_held "$pr" "$not_success"; then
        return 0
      fi
    fi
    echo "PR #$pr has a non-success check"
    printf '%s' "$not_success" | jq -s -r '.[] | "  - \(.name): \(.conclusion // "n/a")"'
    return 0
  fi

  if [ "$merge_state" != "CLEAN" ]; then
    echo "PR #$pr mergeStateStatus is $merge_state, not CLEAN"
    return 0
  fi

  status_json=$(gh api "repos/$REPO/commits/$cur_sha/status" \
    --jq '{state: .state, total: .total_count}')
  status_total=$(echo "$status_json" | jq -r '.total')
  status_state=$(echo "$status_json" | jq -r '.state')
  if [ "$status_total" -gt 0 ] && [ "$status_state" != "success" ]; then
    echo "PR #$pr commit statuses not all green (state=$status_state)"
    return 0
  fi

  unresolved=$(unresolved_thread_count "$pr")
  if [ "$unresolved" -gt 0 ]; then
    echo "PR #$pr has $unresolved unresolved review thread(s)"
    return 0
  fi
}

evaluate_pr() {
  local pr="$1"
  local reasons reasons_file

  # Redirect instead of $(gate_reasons): command substitution runs the
  # function in a subshell, which would drop AI_REVIEWER before the merge line.
  reasons_file=$(mktemp)
  echo "Evaluating PR #$pr ..."
  gate_reasons "$pr" > "$reasons_file"
  reasons=$(cat "$reasons_file")
  if [ -n "$reasons" ]; then
    echo "$reasons; skipping."
    rm -f "$reasons_file"
    return 0
  fi

  if [ "$POLL_SECONDS" -gt 0 ]; then
    echo "First CLEAN read for PR #$pr; waiting ${POLL_SECONDS}s for a second."
    sleep "$POLL_SECONDS"
  fi

  gate_reasons "$pr" > "$reasons_file"
  reasons=$(cat "$reasons_file")
  rm -f "$reasons_file"
  if [ -n "$reasons" ]; then
    echo "Second read failed: $reasons; skipping."
    return 0
  fi

  echo "All checks green, ${AI_REVIEWER} SUCCESS, mergeStateStatus CLEAN, no unresolved threads. Squash-merging PR #$pr."
  merge_with_retry "$pr" || return 1
  # evaluate_pr runs as `evaluate_pr || FAILED=1`, which disables set -e
  # inside it, so its status is its last command. Capture the CI dispatch
  # exit code before the CodeQL `if` (which always returns 0) can hide
  # it: a failed CI dispatch must fail the job, or production CI never
  # starts and main-failure-watch sees no run to retry. The CodeQL
  # dispatch stays logged and non-fatal by design, and still runs once
  # for a merge this run performed.
  dispatch_main_ci "$pr"
  ci_status=$?
  if [ "$MERGE_DONE_BY_US" = "1" ]; then
    dispatch_main_codeql
  fi
  if [ "$ci_status" -ne 0 ]; then
    echo "CI dispatch on main failed (exit $ci_status); failing the job so the missing production CI run is visible."
  fi
  return "$ci_status"
}

PR_NUMBERS=""
case "$EVENT_NAME" in
  schedule|workflow_dispatch)
    list_json=$(gh pr list --repo "$REPO" --state open --limit 100 \
      --json number,headRefName,isDraft)
    PR_NUMBERS=""
    while IFS=$'\t' read -r number head_ref is_draft; do
      [ -n "$number" ] || continue
      [ "$is_draft" = "false" ] || continue
      # Dependabot heads are not this script's to merge; the gate in
      # pr_identity_block is the backstop, this keeps them out of the
      # sweep list. Every other same-repo head is a candidate.
      case "$head_ref" in
        dependabot/*) continue ;;
      esac
      PR_NUMBERS="${PR_NUMBERS}${PR_NUMBERS:+ }${number}"
    done < <(printf '%s\n' "$list_json" | jq -r '.[] | [.number, .headRefName, (.isDraft | tostring)] | @tsv')
    echo "Sweep: considering PR(s): ${PR_NUMBERS:-<none>}"
    ;;
  *)
    if [ -n "${HEAD_BRANCH:-}" ]; then
      PR_NUMBERS=$(gh pr list --repo "$REPO" --head "$HEAD_BRANCH" \
        --state open --json number --jq '.[0].number // empty')
    else
      PR_NUMBERS=$(gh api "repos/$REPO/commits/$HEAD_SHA/pulls" |
        jq -r --arg sha "$HEAD_SHA" \
          '[.[] | select(.state == "open" and .head.sha == $sha)][0].number // empty')
    fi
    ;;
esac

if [ -z "$PR_NUMBERS" ]; then
  echo "No candidate PRs for $EVENT_NAME (sha: ${HEAD_SHA:-<none>}, branch: ${HEAD_BRANCH:-<none>}); nothing to do."
  exit 0
fi

FAILED=0
for pr in $PR_NUMBERS; do
  echo "::group::PR #$pr"
  evaluate_pr "$pr" || FAILED=1
  echo "::endgroup::"
done

exit "$FAILED"
