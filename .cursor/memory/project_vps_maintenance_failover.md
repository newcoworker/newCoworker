---
name: vps-maintenance-failover
description: Automatic failover to a pool or purchased VPS runs only when Hostinger reports maintenance. A hung or stopped box stays on auto-recovery.
metadata:
  type: project
---

# VPS maintenance failover

Failover opens only when Hostinger state or status is exactly `maintenance`
and the voice-bridge stale streak is at least 2. `stopped`, `running`,
`suspended`, `installing`, and an empty or unknown read do not open one.
Those stay on auto-recovery: SSH restart the bridge, then Hostinger restart,
then start, with the existing caps and the per-attempt email.

Maintenance is not a recovery power action. `planBridgeRecovery` returns
`none` before the attempt caps, so a maintenance box does not get started
or restarted and does not burn a recovery attempt.

The health cron calls the sweep every run, including when nothing is stale,
so a tenant already on a temp box can fail back. Maintenance is the list
API `status`, which can still say maintenance while the single-VM GET
`state` says running. A running or stopped detail read also checks the
list. The request path string lives in `voice_bridge_recover.ts`, not in
the Edge `index.ts`, so the cron timeout scanner does not treat the health
job as a second route.

`businesses.hostinger_vps_id` stays on the home VM for the whole failover.
The cron keeps polling that id. Do not call `updateBusinessStatus` with a
vps id, and do not call `orchestrateProvisioning`. That orchestrator retargets
`subscriptions.hostinger_billing_subscription_id`, repoints
`hostinger_vps_id`, and on a failed adopt falls through to a purchase and
`vpsPool.retire`.

Pool claim uses `chooseFailoverPoolVm` (running, not the home id, pool
runway) and then `claimSpecificAvailableVps`. `claimAvailableVps` returns
the business's already-assigned home box first, which is the box in
maintenance.

Purchase runs only when `FAILOVER_SPEND_CAP_CENTS` is a positive integer and
the plan is allowlisted. An empty `FAILOVER_ALLOWLISTED_PLANS` means the
tenant's own deployed size (`resolveDeployedVpsSize`), not the next-purchase
size. A missing or non-positive cap refuses the purchase and emails Brian.
The window cap defaults to the per-purchase cap. `purchaseCount` is set when
the job starts, before the charge, so a lost result cannot buy a second box.
Max one purchase per failover row.

The purchase hostname is `fo-` plus the rest of `defaultPurchaseHostname`.
The `nc-` prefix is what the fail-but-charge reconciler claims. Buy through
`provisionVpsForBusiness` so the post-install script embeds the SSH key.
Hostinger drops `public_key_ids`. A `PostPurchaseProvisionError` carries the
charged vm id. Record that id and deploy it. Do not buy again.

`recordVpsAssigned` writes `hostinger_billing_subscription_id` as null when
the field is omitted from the caller's point of view only if you pass null.
Omit the key unless a real id resolved. Null wipes an existing billing id.

Two assigned inventory rows during a failover (home and temp) are
intentional. Term renewal's "refuse if assigned rows >= 2" may fire. That
is safer than buying a third box.

`releaseVpsToPool` has no ownership check. `canReleaseTempBox` must see
`assigned_business_id` equal to this business and temp different from home
before release. Fail back only when the home Hostinger state is exactly
`running`. Quiesce the temp voice-bridge and cloudflared before redeploying
home, or both fight the tunnel. A failed failback returns to `restore_temp`
with no cooldown so calls come back. That phase is not `deploy_temp`: a
running home VM releases a pre-cutover temp box, and would otherwise return
the working temp box on the next sweep. `restore_verify` waits for the temp
heartbeat before `active`. The attempt count is kept across that redeploy
and the next failback, so a home VM that stays `running` with a dead bridge
stops after 3 tries instead of looping. After 3 attempts the phase is `failed`.

SSH key lookup for a redeploy is `getActiveVpsSshKey(vmId)` first. The
newest key for the business can be the other box.

The long work (purchase, adopt, redeploy, quiesce) runs in Next `after()`
after the row is saved as `job:running`. The completion update is
`where detail = job:running`. The route `maxDuration` is 1800. A job still
`job:running` after the 40 minute lease (longer than the 30 minute route)
is treated as lost and retried. A home VM that is `running` again before
the active phase closes the row: no temp box means completed, a temp box
whose routing never moved is released, and a temp box already taking calls
starts failback. A `verify_home` heartbeat miss returns to `restore_temp`
with no cooldown so the temp bridge comes back. The next sweep redeploys
that box. It does not release it just because the home VM is `running`.

`vps_failovers` is central only, not a residency moved table. Privacy
exempt: ops ledger, not person content, with cascade on the business.
Service-role grants are in the same migration. One open row per business
(partial unique index). Do not open a failover while a `vps_migration_locks`
lease is held. An already-open failover still advances, including failback.
