---
name: project_usage_allowance_meter
description: "SMS, chat, and voice allowances share usage_allowance_snapshot. Crossing SMS sends split plan then packs. Purchased AI credit does not expire; SMS packs do."
metadata:
  node_type: memory
  type: project
---

`usage_allowance_snapshot(business_id, resource)` is the only total the plan
card, the Messaging and AI usage panel, and the ops usage email may show.
`sms_billing_window_usage` returns that same SMS payload (its `sms_text_units`
is `sent_units`). Do not sum `daily_usage` in TypeScript for a cap surface.

Each SMS charge row records plan units, pack debits, and overage in the same
fractions as `daily_usage.sms_text_units` (an MMS is 2.2, not 2). Packs are
debited earliest expiry first. A send that crosses the cap takes only the
plan room that is left, then packs. `release_sms_outbound_slot` refunds the
grants on that charge id. Passing `p_charge_id` is the exact path. Without
it, the latest settled charge with the same unit count is refunded.

The window is a timestamp (`billing_window_bounds`). A charge before the
anchor on the anchor's calendar date belongs to the previous period. Date
rows with no charge still count. There is no backfill of old sends.

Purchased AI credit (`expires_at` null) does not expire. Bundled membership
credit keeps its expiry. A new AI pack pays older windows' uncovered overflow
first (oldest window first) and only the leftover raises the current cap.
SMS packs still expire. That disagreement is intentional.

Voice already splits included seconds then bonus grants and stores
`bonus_grant_allocations`. The voice snapshot lists remaining and expiry. It
does not re-settle calls.

Related: [[project_weighted_sms_metering]], [[project_sms_window_anchored_to_billing_period]], [[project_plan_card_period_grants]].
