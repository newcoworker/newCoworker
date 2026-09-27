---
name: project-plan-change-cutover-assignment
description: A paid plan change must not pool the live box unless a different VM is assigned in inventory and the voice bridge is heartbeating; businesses.tier must be written both directions
metadata:
  type: project
---

KIN 2026-09-18 (`a912aff5-dd87-49fb-ad6a-477acefb66c0`): paid Standard → Starter. `upgrade_switch` returned vm 1936826 to the pool (~8:25 AM PT) while `businesses.hostinger_vps_id` still pointed at it, `businesses.tier` stayed `standard`, and no inventory row was assigned. Voice-bridge last heartbeat 2026-09-18T15:24:37Z; inbound calls failed. The worker had started at 8:24:46 with no assigned box.

Brian 2026-09-18: do not release or replace a tenant's box while that box
still has paid Hostinger time (`vps_inventory.expires_at` in the future).
KIN's kvm2 (vm 1936826) had `expires_at` 2026-09-28 and was still pooled
by `upgrade_switch`. Entitlements (`businesses.tier`) still flip immediately.
Hardware moves only when that paid-through instant is at or past now, and
only then if size changes or a same-tier term alignment needs a newly
bought box. Unknown expiry fails toward keep.

Rules that must hold on upgrade, downgrade, and same-size moves:

1. `boxHasPaidTimeLeft` / `shouldMigrateHardwareForPlanChange`: a live box
   with prepaid time is never replaced. Term alignment and size changes wait
   until lapse (the same `expires_at` signal the pool already uses).
2. Never `releaseVpsToPool` unless `isReplacementVm` (new id !== old id),
   inventory `state=assigned` to this business, deploy did not fail, the
   voice bridge heartbeat is healthy, AND the old box's paid-through is
   at/past now.
3. Write `businesses.tier` via `updateBusinessEntitlementTier` (`.select()`
   read-back) as soon as the new subscription row exists, both directions.
4. Log `changePlan: complete` only when the tier write landed, a box is
   actually assigned, and the bridge is heartbeating.
5. Generic heal (`healPlanChangeAftereffects`, provisioning-retry every
   5 min): copy live `subscriptions.tier` onto `businesses.tier`; if the
   business points at a numeric VM with zero assigned inventory and that
   inventory row is `available`, `claimSpecificAvailableVps` (never steal
   a row assigned to someone else), start the VM, wait for a heartbeat.
   No hardcoded business id. A failed tier sync must not skip the reclaim.

Hardware size on the next purchase is a separate decision from the prepaid
keep. `businesses.vps_size` is the deployed record: provisioning writes it
for every new box, including a tier default, so a Standard signup is stored
as kvm2. That is not an operator choice. KIN's 2026-09-27 term renewal
bought another kvm2 (vm 2013952, paid through 2026-10-27) because the sweep
treated that pin as the size to buy. Clearing the pin would not have bought
kvm1 either: a null pin on a live Starter with no other plan is the legacy
kvm2 fallback (`resolveDeployedVpsSize`).

`resolveHardwarePurchaseSize` is what every purchase path uses (plan change
after lapse, resubscribe, term-renewal sweep, contract-upgrade sweep, admin
re-provision, skip-payment). Signup, provisioning-retry, and BYOS enrollment
do not: signup has no leftover pin, a retry must buy the size stored on the
job, and BYOS labels the customer's own machine.

Rules:

1. `vps_size_override` wins, including when it equals a previous plan's
   default. That is how an operator keeps kvm2 on a Starter who used to be
   Standard. Admin migrate-size sets it when the target is not the tier
   default, and clears it when the target is the tier default.
2. A deployed pin equal to the current tier default stays.
3. A deployed pin equal to the default of another tier this business has
   actually subscribed to is a leftover. Buy the current tier default.
   Standard kvm2 down to Starter buys kvm1. Starter kvm1 up to Standard
   buys kvm2. Standard kvm2 up to Enterprise buys kvm8.
4. Any other deployed pin stays: legacy Starter explicitly pinned kvm2
   with only Starter rows, a kvm4 escalation, Enterprise on kvm1 (HQ).
   The backfill in `vps_size_override` freezes those unexplained pins so a
   later subscription cannot reclassify them.
5. A null pin with no live box, or a null pin after another plan exists,
   buys the current tier default. A null pin on a live box with no other
   plan stays legacy hardware.
6. A same-size repurchase still needs the 10% savings gate. A tier resize
   does not: skipping it because the new SKU is not cheaper would leave an
   Enterprise upgrade on kvm2. A missing catalog price still skips.
7. Do not write the new size onto `vps_size` while the live box is still
   the old size. The sweep buys the new size at the next renewal. The
   orchestrator pins it only after cutover. A redeploy of a kvm2 box with
   a kvm1 pin would push a no-Ollama profile onto Ollama hardware.

Related: [[project_change_plan_deleted_webhook_ordering]], [[project_orchestrate_input_rebuilt_field_by_field]].
