#!/usr/bin/env tsx
/**
 * Full `deploy-client.sh` rollout across every per-tenant VPS (automated,
 * uses the same programmatic SSH path as `redeploy-voice-bridge.ts`, not an
 * interactive SSH session).
 *
 * What it does on each host:
 *   1. Unpack `vps/` from THIS runner's checkout of `--ref` into the staged
 *      repo. The box does not contact GitHub. It has no credentials, and a
 *      fetch there dies asking for a username.
 *   2. `install` fresh `vps/scripts/deploy-client.sh` to `/opt/deploy-client.sh`
 *   3. Run `/opt/deploy-client.sh` with the **same env injection shape** as
 *      `src/lib/provisioning/orchestrate.ts` (BUSINESS_ID + TIER per row, plus
 *      platform secrets from the caller's process env)
 *
 * `--ref` is a commit this checkout already has (`main`, `origin/main`, or a
 * sha). It is resolved here, before any SSH. A missing ref fails closed.
 * This script does not fetch. Fetch on the runner first if you want a newer
 * main. Uncommitted edits under `vps/` are warned about and not shipped.
 * `deploy-client.sh` is told to skip its own refresh
 * (`SKIP_STAGED_REPO_GIT_REFRESH=1`) so a checkout of the old origin ref
 * cannot put the previous tree back. The full deploy still runs, including
 * the data-api schema refresh.
 *
 * This re-seeds Rowboat Mongo (workflow/agents), rewrites vault, restarts
 * voice-bridge + chat-worker, etc., the same as initial provision's deploy
 * phase, **without** buying a new VM.
 *
 * Usage:
 *   set -a && source .env && set +a
 *   npx tsx scripts/redeploy-deploy-client.ts
 *   npx tsx scripts/redeploy-deploy-client.ts --ref main
 *   npx tsx scripts/redeploy-deploy-client.ts --business <uuid>
 *   npx tsx scripts/redeploy-deploy-client.ts --dry-run
 *   npx tsx scripts/redeploy-deploy-client.ts --json
 *   npx tsx scripts/redeploy-deploy-client.ts --force
 *   npx tsx scripts/redeploy-deploy-client.ts --drain-timeout-secs 300
 *
 * `--dry-run` resolves the ref, lists targets, and reports each target's
 * live-call state. It does not SSH, mint a gateway token, or touch a tunnel.
 * The live-call check is a read-only Supabase query, so reporting it
 * changes nothing.
 *
 * Live calls: before each box the script polls `voice_active_sessions`
 * until no call is live, checking every 15s for at most
 * `--drain-timeout-secs` (default 600, 10 minutes). On timeout the box is
 * SKIPPED: no SSH, no token mint, no deploy. The run continues with the
 * next box and exits 1, so a skip never reads as done. Re-run later, or
 * pass --force to redeploy anyway and hang up the live calls. A live-call
 * check that itself fails skips the box the same way: "we could not tell"
 * is never downgraded to "safe to drop calls".
 *
 * Per-tenant gateway token: each box is deployed with its OWN unique gateway
 * token (the bearer / Rowboat tool-call JWT secret / outbound API key), resolved
 * or minted per business from `vps_gateway_tokens` and CONFIRMED after a
 * successful deploy. The shared platform `ROWBOAT_GATEWAY_TOKEN` env value is NO
 * LONGER injected onto boxes here, it stays a platform-internal secret. Running
 * this against a legacy box still on the shared token therefore ROTATES it onto a
 * fresh per-tenant token.
 *
 * Required env (mirrors orchestrator + voice-bridge redeploy):
 *   NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL alone, we alias it for you)
 *   SUPABASE_SERVICE_ROLE_KEY
 *   HOSTINGER_API_TOKEN
 *   TELNYX_* (see orchestrate.ts envVars), etc.
 *
 * Per-tenant voice: when `BRIDGE_MEDIA_WSS_ORIGIN` is not set on the runner,
 * the script loads `media_wss_origin` / `bridge_media_wss_origin` from
 * Supabase for each business so a fleet redeploy does not blank the bridge.
 *
 * Optional:
 *   VOICE_BRIDGE_SMS_RELOAD_SECRET, written into voice-bridge .env. The app
 *      must have the same value. It authenticates only
 *      POST /api/internal/usage-pack-auto-reload-now. It is not
 *      INTERNAL_CRON_SECRET. Blank keeps the value already on the box.
 *   INTERNAL_CRON_SECRET, written into chat-worker .env (summarizer callback)
 *   CLOUDFLARE_TUNNEL_TOKEN, omit on redeploy if tunnel already on host;
 *      empty avoids re-running `cloudflared service install`
 *
 * Keep `buildDeployEnvPrefix` in `scripts/lib/deploy-client-run.ts` in sync
 * with `runOrchestrator`'s envVars block when adding new deploy-time secrets.
 */

import {
  deployClientRepoRoot,
  resolveDeployClientSource,
  runGit,
  type DeployClientSource
} from "./lib/deploy-client-redeploy-source";
import {
  ensureNextPublicSupabaseUrlOrExit,
  listTenantVpsTargets,
  parseTenantVpsRedeployArgs,
  requireServiceRoleAndHostingerToken,
  type TenantVpsRedeployResult
} from "./lib/redeploy-tenant-vps";
import { redeployDeployClientTarget } from "./lib/deploy-client-run";
import {
  describeDrainTimeout,
  formatLiveCallState,
  readLiveCallState,
  waitForLiveCallsToEnd
} from "./lib/redeploy-live-calls";

async function main(): Promise<void> {
  const args = parseTenantVpsRedeployArgs(
    process.argv.slice(2),
    "Usage: tsx scripts/redeploy-deploy-client.ts [--ref main] [--business <uuid>] [--dry-run] [--json] [--force] [--drain-timeout-secs <n>]\n"
  );
  ensureNextPublicSupabaseUrlOrExit();
  const hostingerToken = requireServiceRoleAndHostingerToken();

  const targets = await listTenantVpsTargets(args.businessId);
  if (targets.length === 0) {
    process.stdout.write(
      args.businessId
        ? `no per-tenant VPS for business ${args.businessId}\n`
        : "no per-tenant VPSes provisioned\n"
    );
    process.exit(0);
  }

  let source: DeployClientSource;
  try {
    source = resolveDeployClientSource(args.ref, runGit(deployClientRepoRoot()));
  } catch (err) {
    process.stderr.write(
      `[redeploy-deploy-client] ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(1);
  }
  process.stderr.write(
    `[redeploy-deploy-client] source ${source.ref} @ ${source.commit} (this runner's checkout; the box does not fetch)\n`
  );
  if (source.worktreeDiffers) {
    process.stderr.write(
      `[redeploy-deploy-client] WARN: vps/ in the working tree differs from ${source.commit}. Shipping the committed tree at that ref.\n`
    );
  }

  if (process.argv.includes("--dry-run")) {
    process.stdout.write(
      `[redeploy-deploy-client] dry-run: ${targets.length} target(s) at ${source.commit}. No SSH, no token mint.\n`
    );
    if (args.force) {
      process.stdout.write(
        `[redeploy-deploy-client] dry-run: --force: each box would be redeployed immediately; any live calls would be hung up.\n`
      );
    } else {
      process.stdout.write(
        `[redeploy-deploy-client] dry-run: each box waits up to ${args.drainTimeoutSecs}s for live calls to end first; a box whose calls do not end in time is skipped and the run exits 1.\n`
      );
    }
    for (const t of targets) {
      const state = await readLiveCallState(t.businessId);
      process.stdout.write(`DRY  ${t.businessId} vps=${t.hostingerVpsId} tier=${t.tier} ${formatLiveCallState(state, args.force)}\n`);
    }
    process.exit(0);
  }

  const results: TenantVpsRedeployResult[] = [];
  for (const t of targets) {
    process.stderr.write(`\n=== ${t.businessId} (vps=${t.hostingerVpsId}) ===\n`);
    let drainWaitedMs = 0;
    let liveCallsAtStart = 0;
    if (args.force) {
      process.stderr.write(
        `[redeploy-deploy-client] WARN: --force: redeploying even if calls are live; live calls on this box will be hung up.\n`
      );
    } else {
      const drain = await waitForLiveCallsToEnd(t.businessId, {
        timeoutMs: args.drainTimeoutSecs * 1000
      });
      drainWaitedMs = drain.waitedMs;
      liveCallsAtStart = drain.liveAtStart;
      if (!drain.drained) {
        const detail = describeDrainTimeout(drain, args.drainTimeoutSecs * 1000);
        process.stderr.write(`[redeploy-deploy-client] ${detail}\n`);
        results.push({
          ...t,
          ok: false,
          detail,
          drainWaitedMs,
          liveCallsAtStart
        });
        if (!args.json) {
          process.stdout.write(`SKIP ${t.businessId} detail=${detail}\n`);
        }
        continue;
      }
      if (drain.waitedMs > 0) {
        process.stderr.write(
          `[redeploy-deploy-client] live calls on ${t.businessId} ended after ${Math.round(drain.waitedMs / 1000)}s; proceeding.\n`
        );
      }
    }
    const r = await redeployDeployClientTarget(t, args.ref, hostingerToken, source);
    results.push({ ...r, drainWaitedMs, liveCallsAtStart });
    if (args.json) continue;
    if (r.ok) {
      process.stdout.write(`OK  ${t.businessId} (ip=${r.publicIp}) ref=${args.ref}\n`);
    } else {
      process.stdout.write(`FAIL ${t.businessId} ip=${r.publicIp ?? "?"} detail=${r.detail ?? ""}\n`);
    }
    if (r.stdoutTail) process.stderr.write(r.stdoutTail + "\n");
  }

  if (args.json) {
    process.stdout.write(JSON.stringify({ ref: args.ref, results }, null, 2) + "\n");
  }

  const failures = results.filter((r) => !r.ok);
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(`fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
