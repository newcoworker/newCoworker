---
name: project_usage_allowance_meter
description: "SMS, chat, and voice allowances share usage_allowance_snapshot. Additional packs do not expire. Only the monthly plan allowance resets."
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
debited oldest purchase first. A send that crosses the cap takes only the
plan room that is left, then packs. `release_sms_outbound_slot` refunds the
grants on that charge id. Passing `p_charge_id` is the exact path. Without
it, the latest settled charge with the same unit count is refunded.

The window is a timestamp (`billing_window_bounds`). A charge before the
anchor on the anchor's calendar date belongs to the previous period. Date
rows with no charge still count. Old sends are not rewritten into charges.

Additional packs do not expire: SMS, purchased AI credit, bundled membership
AI credit, and voice. Null `expires_at` means no expiry. Only the monthly
plan allowance resets. `clear_additional_pack_expiry()` clears a date when
the grant is not voided and still has unused balance. It does not increase
remaining. A spent grant (remaining 0) and a voided grant are left alone.
An already-expired grant that still has leftover units becomes spendable
again, because the old filter only hid that leftover. Clearing the date does
not by itself make the raw `credit_micros` the spendable balance. A new AI
pack pays older windows' uncovered overflow first
(`chat_pay_down_prior_overflow`, oldest window first, oldest grant first).
`settle_chat_prior_overflow()` runs that for grants that already exist, so a
past window's overflow is taken out of `credit_micros`. BA Fitness's Sep 18
2026 spend of 22,181,233 against a $10 plan leaves 2,818,767 of the $15 pack
spendable. Amy Laidlaw's prior windows are under the plan, so her $5 pack
stays whole. `chat_active_credit_micros` also drops pack use recorded on a
charge for a window that has closed. Use in the open window stays in the
fuse cap. Counting those closed-window charges again inside paydown would
take the same overflow twice.

Voice already splits included seconds then bonus grants and stores
`bonus_grant_allocations`. The voice snapshot lists remaining and expiry. It
does not re-settle calls. The voice plan card still uses `voicePlanMeter`.

The voice bridge retries one SMS auto-reload before the cap alert, same as
the Edge senders. It authenticates with `VOICE_BRIDGE_SMS_RELOAD_SECRET`,
checked only by `POST /api/internal/usage-pack-auto-reload-now`. It is not
`INTERNAL_CRON_SECRET`. The full client deploy writes it into
`/opt/voice-bridge/.env`. A voice-bridge-only redeploy does not. Blank keeps
a value already on the box. The app value and the deploy-runner value must
be the same string. The name was not set on Vercel when this shipped.
SMS and AI plan cards do not. Their TypeScript grant meters were removed so
a second formula cannot drift from the snapshot.

`usage_meter_charges` is the allowance ledger. Settled rows stay for the
life of that ledger: deleting them would restate the live allowance and
re-open chat overflow that a pack already paid. Refunded rows are not read.
End-user erasure deletes refunded charges linked from the erased
`sms_outbound_log` rows, and retention ages out refunded charges. Neither
path deletes a settled row.

Related: [[project_weighted_sms_metering]], [[project_sms_window_anchored_to_billing_period]], [[project_plan_card_period_grants]].
