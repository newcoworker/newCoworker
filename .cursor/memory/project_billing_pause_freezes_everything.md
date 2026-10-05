---
name: billing-pause-freezes-everything
description: "Brian 2026-10-05: a billing pause freezes bundled pack expiry and priority-support coverage, and pauses the priority-support subscription. Auto-reload still charges."
metadata:
  node_type: memory
  type: project
---

A billing pause is "everything paused" except pack auto-reload.

What freezes or stops:

- The membership invoice is voided (`pause_collection` behavior `void`). That part is older.
- Bundled membership grants (`stripe_checkout_session_id` starting with `inv_`) do not lapse at the period boundary. `freeze_billing_pause_entitlements` holds `expires_at` and `thaw_billing_pause_entitlements` adds the paused duration back onto the original expiry. One-time purchased packs (`cs_` / `pi_`) are not frozen.
- Priority support, the second Stripe subscription, gets the same `pause_collection`. Resume clears it. Starting or restarting the add-on while the membership is paused is refused (`membership_billing_paused`).
- When a live (non-canceled) `priority_support_subscriptions` row exists, `priority_support_until` is frozen the same way. A white-glove rider with no add-on row is not frozen. If an admin comp overwrites `priority_support_until` during the pause, thaw keeps that date because it no longer equals `priority_support_pause_sentinel`.

What does not stop:

- Service. The subscription stays `active`. The box, DID, and AiFlows keep running.
- Auto-reload. The 2026-08-28 decision stands (migration `20260828043648`). That charge is the tenant's own top-up. Stopping it drained packs.

The 100-year `expires_at` written during a freeze is a hold, not an entitlement. Thaw must run on resume, on subscription delete, and when change-plan or resubscribe replaces a paused membership. A row left on the hold means thaw did not run. `subscriptions.billing_paused_at` is the start of the current pause; a pause that was already on the row with a null stamp is frozen on the next observation.

Related: [[project_priority_support_second_stripe_subscription]].
