#!/usr/bin/env bash
# Session-start hook: put docs/CONTEXT-PACK.md in this checkout before the
# session goes looking for it, warn if CLAUDE.md is no longer import-only,
# and (Claude Code only) pin auto-memory at this checkout's .cursor/memory/.
#
# The pack is generated and gitignored, and a fresh worktree (Cursor
# `newCoworker-wt-<name>`, or Claude Code under .claude/worktrees/) is
# populated with tracked files only. Without this copy, every worktree
# session opens with a failed read and re-buys the orientation the pack
# exists to provide. The generator (scripts/context-pack.ts) mirrors into
# every checkout that exists when it runs; this hook covers worktrees created
# after the last regeneration. Wired from .cursor/hooks.json and from
# .claude/settings.json.
#
# Copy, not symlink: the generator replaces the main copy by rename, and a
# symlinked pack could change or vanish under a session that already read it.
# Stdout lands in the session's context, so the messages below talk to the
# agent.
set -euo pipefail

rel="docs/CONTEXT-PACK.md"
root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || exit 0
main=$(dirname "$common")

# Private repo mount: memory, tenant docs and live fixtures live in
# newcoworker/newCoworker-private, mounted at .nc-private and reached
# through symlinks. By default, check out the pinned commit only
# (plain `git submodule update --init`): it never moves the gitlink, so
# the public checkout stays clean, and it never discards unpushed
# submodule commits. Before updating, the hook refuses to move HEAD when
# it holds commits that are not on any remote branch: a detached HEAD is
# the normal .nc-private checkout, so unpushed work there is easy to
# abandon by accident. The check only runs when the submodule is checked
# out, and the recorded pin is never treated as unpushed work. Quiet,
# non-interactive (GIT_TERMINAL_PROMPT=0 so a
# missing login cannot stall the session on /dev/tty), and never fails
# the session when the private repo is unreachable (CI checkouts have no
# private access; the symlinks just dangle there).
#
# To pull the latest private main instead, set NC_PRIVATE_PULL=1. That
# enters the submodule and fast-forwards its main branch to origin/main,
# but only when the submodule has no unpushed commits, no uncommitted
# changes, and no HEAD commits that are not on any remote branch (any of
# those skips the pull with a warning, so unpushed work is never
# discarded). The fast-forward is checked before HEAD moves, so a failed
# pull never leaves the submodule off the pinned commit. A successful pull
# moves the submodule HEAD, so the public checkout's gitlink records the
# new pointer: record it with `git add .nc-private` (and commit it in a
# pointer-bump PR), or restore the pinned checkout with
# `git submodule update --init .nc-private`. The pull is opt-in precisely
# so a routine session start never leaves a dirty gitlink behind.
if [ -f "$root/.gitmodules" ]; then
  # Never move the submodule HEAD when it holds commits that are not on
  # any remote branch. A detached HEAD is the normal .nc-private checkout,
  # so unpushed work there is easy to abandon by accident: the default
  # `git submodule update --init` would move HEAD back to the pinned
  # commit, and the pull path's `git checkout main` would abandon anything
  # that existed only on HEAD. Warn and skip the sync instead; the session
  # must never fail because of this, so the message is a warning and the
  # script carries on.
  #
  # Two refinements to the guard:
  # - Only run it when the submodule is actually checked out
  #   ([ -e .nc-private/.git ]). An uninitialized submodule is an empty
  #   directory, and `git -C` there would walk up and run the check
  #   against the parent public repo instead, falsely skipping the
  #   `submodule update --init` that would populate it.
  # - The recorded pin and FETCH_HEAD are not unpushed work. A pin bump
  #   fetches the SHA without moving origin/main, so without these the
  #   guard would treat the pin itself as unpushed and stop syncing.
  #   (The pin is only excluded when it resolves locally; FETCH_HEAD
  #   only when it exists.)
  unpushed=""
  if [ -e "$root/.nc-private/.git" ]; then
    pin=$(git -C "$root" rev-parse "HEAD:.nc-private" 2>/dev/null || true)
    extra=""
    if [ -n "$pin" ] && git -C "$root/.nc-private" cat-file -e "$pin" 2>/dev/null; then
      extra="$pin"
    fi
    if git -C "$root/.nc-private" rev-parse --verify -q FETCH_HEAD >/dev/null 2>&1; then
      extra="$extra FETCH_HEAD"
    fi
    # $extra is intentionally unquoted: it holds zero, one, or two
    # exclusion refs for rev-list (word splitting is the point).
    # shellcheck disable=SC2086
    unpushed=$(git -C "$root/.nc-private" rev-list HEAD --not --remotes $extra 2>/dev/null || true)
  fi
  if [ -n "$unpushed" ]; then
    echo "Private repo: .nc-private HEAD has commits not on any remote branch. Leaving the submodule alone; push them or move them onto a branch first."
  elif [ "${NC_PRIVATE_PULL:-}" = "1" ]; then
    (
      cd "$root/.nc-private" 2>/dev/null || exit 0
      # If the submodule is not initialized yet, populate it first. The
      # pull runs git inside .nc-private; against an empty directory git
      # would walk up and operate on the parent public repo instead.
      if [ ! -e .git ]; then
        if ! GIT_TERMINAL_PROMPT=0 git -C "$root" submodule update --init .nc-private >/dev/null 2>&1; then
          echo "Private repo: .nc-private is not initialized and the update failed. Skipping the pull."
          exit 0
        fi
      fi
      if [ -n "$(git status --porcelain 2>/dev/null)" ]; then
        echo "Private repo: .nc-private has uncommitted changes. Skipping the pull; commit or stash them first."
        exit 0
      fi
      if ! GIT_TERMINAL_PROMPT=0 git fetch -q origin main 2>/dev/null; then
        echo "Private repo: fetch failed. Leaving the pinned checkout."
        exit 0
      fi
      if [ -n "$(git log origin/main..main 2>/dev/null)" ]; then
        echo "Private repo: .nc-private main has unpushed commits. Skipping the pull; push them first."
        exit 0
      fi
      # Fast-forward without moving HEAD until the move is known to
      # succeed: verify local main is an ancestor of origin/main, then
      # jump straight to origin/main. The old code checked out local main
      # first, which rewound the submodule off the pinned commit and
      # dirtied the public gitlink even when the pull then failed.
      # (No local main yet is fine: checkout -B creates it.)
      if git show-ref --verify -q refs/heads/main && ! git merge-base --is-ancestor main origin/main 2>/dev/null; then
        echo "Private repo: .nc-private main has diverged from origin/main. Leaving the submodule as-is."
        exit 0
      fi
      if ! git checkout -q -B main origin/main 2>/dev/null; then
        echo "Private repo: cannot move main to origin/main. Leaving the submodule as-is."
        exit 0
      fi
      echo "Private repo: pulled latest main into .nc-private. The public gitlink moved; record it with git add .nc-private, or restore the pinned checkout with git submodule update --init .nc-private."
    ) || true
  else
    GIT_TERMINAL_PROMPT=0 git -C "$root" submodule update --init .nc-private >/dev/null 2>&1 || true
  fi
fi

if [ "$root" != "$main" ] && [ -f "$main/$rel" ]; then
  if [ ! -f "$root/$rel" ] || [ "$main/$rel" -nt "$root/$rel" ]; then
    mkdir -p "$root/docs"
    # -p preserves mtime, so the age reported below stays the generation age.
    cp -p "$main/$rel" "$root/$rel"
  fi
fi

if [ ! -f "$root/$rel" ]; then
  echo "Context pack: $rel is missing. Generate it with: npx tsx scripts/context-pack.ts (works from this checkout; writes the pack into every checkout, this one included)."
else
  # Age from mtime: the file is generated, never hand-edited, and the copy
  # above preserves timestamps. stat -c is the GNU (Linux) form, stat -f
  # the macOS form; GNU stat must go first because GNU stat -f prints a
  # filesystem dump for %m instead of failing cleanly.
  mtime=$(stat -c %Y "$root/$rel" 2>/dev/null || stat -f %m "$root/$rel" 2>/dev/null || echo 0)
  age_h=$(( ($(date +%s) - mtime) / 3600 ))
  if [ "$age_h" -ge 24 ]; then
    echo "Context pack: $rel is ${age_h}h old. Regenerate it before leaning on it: npx tsx scripts/context-pack.ts (works from this checkout; refreshes every checkout, this one included)."
  else
    echo "Context pack: $rel is ready (generated ${age_h}h ago)."
  fi
fi

# CLAUDE.md must stay @ imports of .cursor/rules and MEMORY.md. /init and
# /import copy rule text into it; say so here so a local session notices
# before CI does.
if [ -f "$root/CLAUDE.md" ]; then
  python3 - "$root/CLAUDE.md" <<'PY' || true
import re, sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
ok = re.compile(r"^@\.cursor/(rules/[A-Za-z0-9._-]+\.mdc|memory/MEMORY\.md)$")
bad = [ln for ln in lines if not ok.match(ln)]
if bad:
    print(
        "CLAUDE.md is not import-only. Restore it to @ imports of "
        ".cursor/rules/*.mdc and .cursor/memory/MEMORY.md. "
        "Do not run /init or /import; they copy. "
        "Do not use this session's working agreements until that file is restored."
    )
    for ln in bad[:8]:
        print(f"  unexpected: {ln[:120]}")
PY
fi

# Claude Code only: pin auto-memory writes at this checkout's .cursor/memory/.
# settings.local.json is gitignored; the path must be absolute. Cursor sessions
# do not set CLAUDE_PROJECT_DIR, so they skip this.
if [ -n "${CLAUDE_PROJECT_DIR:-}" ]; then
  python3 - "$root" <<'PY' || true
import json, sys
from pathlib import Path
root = Path(sys.argv[1])
mem = str(root / ".cursor" / "memory")
path = root / ".claude" / "settings.local.json"
if path.exists():
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        print(
            "Claude settings.local.json is unreadable. Not rewriting it. "
            "Set autoMemoryDirectory yourself to this checkout's .cursor/memory/."
        )
        sys.exit(0)
    if not isinstance(loaded, dict):
        print(
            "Claude settings.local.json is not an object. Not rewriting it. "
            "Set autoMemoryDirectory yourself to this checkout's .cursor/memory/."
        )
        sys.exit(0)
    data = loaded
else:
    data = {}
if data.get("autoMemoryDirectory") != mem:
    data["autoMemoryDirectory"] = mem
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
print(
    "Claude auto-memory is pinned to .cursor/memory/ in this checkout. "
    "When saving a project memory, write it there and update MEMORY.md. "
    "Do not write under ~/.claude/projects/."
)
PY
fi
