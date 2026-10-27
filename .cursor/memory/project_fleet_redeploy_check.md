---
name: fleet-redeploy-check
description: "Read-only way to tell whether tenant VPS boxes actually run current main, instead of guessing from PR dates"
metadata: 
  node_type: memory
  type: project
  originSessionId: 362dcc28-eb3a-4e93-bea8-1bd62ac9eec4
  modified: 2026-10-27T21:55:00.000Z
---

A merged `vps/` change is not live until the fleet redeploys, and the tracker
notes about "the fleet is behind on PR X" go stale fast. Check the boxes
directly instead of reasoning from merge dates:

```bash
tsx debug/vps-exec.ts <businessId> "cd /opt/newcoworker-repo && git log --oneline -1"
```

The staged repo's `git log` is not the commit a full client deploy shipped.
`scripts/redeploy-deploy-client.ts` packs `vps/` from the runner, extracts it
over SSH, and removes `.git` so a later checkout cannot put the previous tree
back. `deploy-client.sh` also skips its own refresh. Read the commit the
script prints (`source <ref> @ <sha>`).

Chat-worker rollout (`debug/update-all-vps.ts`, `debug/deploy-worker.ts`,
and the admin "Update chat worker" job) packs `vps/chat-worker` and
`vps/scripts/heartbeat.sh` from the runner (CLI, `git archive` of `--ref`,
default `origin/main`) or from the deployed bundle (admin, ustar). The box
does not fetch. A missing ref fails before SSH. Read the commit the script
prints (`source <ref> @ <sha>`). The old on-box `git fetch && git reset`
failed with exit 128 after full client deploys removed `.git`, and because
that fetch was not the last command in an `&&` list, `set -e` did not stop
the script. It then rsynced whatever tree was already there.

Voice-bridge is separate. That redeploy packs `vps/voice-bridge` from the
runner's checkout and the box repo does not move. Read the commit the script
prints (`source <ref> @ <sha>`), or grep the deployed tree, for example
`grep -c translatorTierAllowed /opt/voice-bridge/src/index.ts`.

`vps-exec.ts` runs as root on a live box, so keep the command read-only.

Pick the right redeploy script per subtree, because they are not
interchangeable: `vps/voice-bridge` needs
`tsx debug/redeploy-voice-bridge.ts --all` (`--dry-run` first; it skips tenants
mid-call), `vps/chat-worker` needs `tsx debug/update-all-vps.ts`, and
`vps/scripts/deploy-client.sh` changes need nothing because they only affect
future deploys. Scope the work with
`git log --oneline <boxHead>..HEAD -- vps/` before touching anything.

On 2026-08-03 all boxes sat at #1062 while `main` was at #1136, but only three
`vps/` commits were actually missing, so the honest gap was far smaller than the
PR-number distance suggested.

## The boxes drift apart, so redeploy the WHOLE fleet, then verify each one

2026-08-28: after rolling one tenant, the other four were still on two
different old commits (`8701c5f` and `a9badee`) with no copy of the change.
Per-box HEADs diverge, so "the fleet is on X" is never a single answer. Roll
every box and re-read every HEAD afterwards.

## `scripts/redeploy-voice-bridge.ts` does NOT load `.env` itself

It reads `process.env` and exits early (code 2) with a bare
`missing NEXT_PUBLIC_SUPABASE_URL` / `missing HOSTINGER_API_TOKEN`. The caller
must pre-load:

```bash
set -a && source .env && set +a
```

Two traps around that, both hit on 2026-08-28:

- Shell state does NOT persist between tool calls, so the `source` has to be in
  the SAME command as the redeploy. A loop that forgot it "succeeded" on four
  boxes that were never touched.
- Do not judge the result from filtered output. `... | grep -E ...` swallows the
  `missing ...` line, and a following bare `$?` reads the grep/echo, not the
  script (see [[pipe-exit-code-masks-failures]]). Log to a file, then verify
  against the box.

Sourcing `.env` prints `line 59: Coworker: command not found`
(`MICROSOFT_PUBLISHER_NAME=New Coworker` is unquoted). It is NOISE: sourcing
continues and every later var, `HOSTINGER_API_TOKEN` at line 135 included,
loads fine. Only `MICROSOFT_PUBLISHER_NAME` ends up empty. Measuring it with
`source .env | head` will show vars missing, but that is the pipe running
`source` in a subshell, not a truncated load.

`sshExec` takes `{host, port, username: key.ssh_username, privateKeyPem:
key.private_key_pem, command, timeoutMs}`. Wrong field names fail with
`Invalid username`, and `resolveTenantVpsPublicIp(vpsId, token, logPrefix)`
needs the token passed explicitly or every box reports `401 Unauthenticated`.

Related: [[zapier-publish-state]], [[pipe-exit-code-masks-failures]].

## Full client redeploy does not fetch on the box (2026-10-16)

`scripts/redeploy-deploy-client.ts` used to `git fetch` and `checkout` in the
staged repo on each box. The https remote has no credentials, so every box
died with `fatal: could not read Username for 'https://github.com'` before
`deploy-client.sh` ran. The data-api schema refresh never happened, so boxes
did not pick up `contacts.phone_unreachable_at` or `phone_unreachable_reason`.

The script now packs `vps/` with `git archive` from the runner's checkout of
`--ref` (default `main`, a ref this checkout already has; it does not fetch)
and sends that tar on SSH stdin (`bash -s`). It then removes `.git` in the
staged repo so `deploy-client.sh` cannot check out an old origin ref and
replace the archive. The remote script also sets
`SKIP_STAGED_REPO_GIT_REFRESH=1`, which `deploy-client.sh` honors by skipping
its own fetch. The archive is ustar plus a pax
global header, which GNU tar on the box extracts. Commit timestamps are what
make `deploy-client.sh`'s later `rsync -a` copy changed files: an epoch mtime
with an unchanged size would skip the new bytes (the same trap the in-process
ustar packer fixed by recording real mtimes). A missing ref, a tree with no
`deploy-client.sh`, or a `schema.sql` missing those two columns fails before
any SSH. Uncommitted edits under `vps/` are warned about and not shipped.
Per-box failure reporting is unchanged. Do not run the fleet redeploy from a
cloud agent unless asked.

## Voice-bridge redeploy does not fetch on the box (2026-10-03)

`debug/redeploy-voice-bridge.ts` is the fleet path (`--all`, `--dry-run`,
mid-call skip). It used to run `git fetch && git reset` on each box, then
rsync `/opt/newcoworker-repo/vps/voice-bridge` into `/opt/voice-bridge`. The
https remote has no credentials, so fetch died with `could not read Username
for 'https://github.com'`. `set -e` does **not** abort when the failing
command is not the last one in an `&&` list, so the script continued and
built the tree already on the box. A healthy old image exited 0.

The script now packs `vps/voice-bridge` from the runner's checkout of `--ref`
(default `origin/main`) and sends that tar over SSH stdin. The box does not
run git. A ref the runner does not have fails before SSH. It does not fetch
on the runner either: fetch there yourself if you want a newer main.
Uncommitted edits in the working tree are warned about and not shipped.

`scripts/redeploy-voice-bridge.ts` is the older helper. Its fetch is a bare
command under `set -e`, so the same auth error fails closed, but the box is
still the git client. Do not use it for a fleet roll.

Chat-worker no longer fetches on the box (2026-10-27). Same archive pattern
as voice-bridge: CLI `git archive`, admin ustar, `bash -s` stdin, then the
existing rsync, heartbeat install, capture-env reconcile, and compose rebuild.
`MEMORY_CAPTURE` in `worker.mjs` is the code marker. A missing ref fails
before any box is touched.

`debug/redeploy-aiflow-render.ts` no longer fetches on the box (2026-10-21).
Full client deploys remove `.git`, so the old fetch died with
`not a git repository` and the render container stayed on the previous tree.
The script now packs `vps/aiflow-render` from the runner's checkout of `--ref`
(default `origin/main`) and sends that tar over SSH stdin. A ref the runner
does not have fails before SSH. It does not fetch on the runner either.
