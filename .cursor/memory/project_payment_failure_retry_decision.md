# Payment failure retry decision

Scar Fairy, Oct 20 2026: invoice `in_1USeuRFv205jOP2f185Iplds` ($279 monthly Standard, `subscription_cycle`) declined `card_declined` / `insufficient_funds`, advice `try_again_later`. `autoCancelOnPaymentFailure` canceled `sub_1UHmb8Fv205jOP2fgiVIVR1e` within a second, so Stripe Smart Retries never ran. `attempt_count` stayed 1 and `next_payment_attempt` became null because the subscription was gone, not because retries were exhausted.

`decidePaymentFailureAction` in `src/lib/billing/payment-failed.ts`:

- Uncollectible invoice, or `invoice.marked_uncollectible`: cancel and start grace.
- Hard decline (stolen, lost, pickup, fraudulent, expired, bad number or cvc, invalid account, card not supported, advice `do_not_try_again`, and the other codes in `HARD_DECLINE_CODES`), even if Stripe still shows a next attempt: cancel and start grace.
- `attempt_count > 1` and `next_payment_attempt` null: cancel and start grace (retries exhausted).
- First soft or unknown decline, including when `next_payment_attempt` is null: do not cancel. A thin webhook must not cancel.
- Next attempt set and the decline is not hard: do not cancel.

`do_not_honor` is hard for unattended auto-reload pack charges and soft here, because Smart Retries retries that issuer response.

`customer.subscription.updated` with status `past_due` does not cancel and does not fall through to the status mirror (that mirror would write `pending`). `unpaid` and `paused` still cancel. An admin `pause_collection` comp stays status `active`. Stripe-initiated delete still uses `externalStripeCancel` for grace. The Sep 16 stamp-before-cancel (`project_payment_failed_cancel_race.md`) stays: `cancel_reason=payment_failed` is written before `subscriptions.cancel`, and status stays active until the plan runs.

Owner and ops mail read a PaymentIntent / latest-charge snapshot (decline code, advice, card brand, last4, expiry, attempt count, next retry in the business timezone, fallback `America/Phoenix`). When the row has no `grace_ends_at` yet and we are about to cancel, the owner mail uses now + 30 days, because the cancel runs in `after()`. When we are not canceling, the mail names the next retry and does not say the workspace is paused.

Owner billing mail from this path is `email_log` source `notification` with labels `["billing", template]` (`payment-declined`, `cancel-confirmation`, `refund-issued`). Do not add a `billing` source: `email_log` is a residency-moved table and the CHECK would need a box schema regen.

Admin retry and hosted-invoice reinstate (no migration, no fleet redeploy; ships with the Vercel deploy):

`src/lib/billing/retry-payment-reinstate.ts` is the shared core. The admin lever is `GET/POST /api/admin/retry-payment` (`requireAdmin`, so MFA), rendered on `/admin/[businessId]` when the row has a Stripe customer, is not wiped, and is not pending. One confirm click is one `invoices.pay` with idempotency key `retry-pay_${invoiceId}_${attemptId}`. A decline changes nothing and returns the decline code, advice, card, and `hosted_invoice_url`.

If the invoice is paid (including already paid) and the Stripe subscription is still `active`, `past_due`, `trialing`, `unpaid`, or `incomplete`, clear failure stamps only when `cancel_reason` is `payment_failed`. Do not clear a `user_period_end` cancel. If Stripe is canceled, `cancel_reason` is `payment_failed`, and grace has not ended (`grace_ends_at` null is allowed: the stamp-before-grace race), create a new subscription on the same customer and copied price items with `trial_end` at the paid invoice period end, idempotency key `reinstate-sub_${businessId}_${invoiceId}` shared by the admin route and `invoice.paid`. Metadata keeps promotion and profile fields and drops `lifecycleAction`, `checkoutKind`, `subscriptionKind`, `recontract`, and `previousSubscriptionId`. `businessId`, `tier`, `billingPeriod`, and `commitmentMonths` are forced from the row.

`invoice.paid` calls `applyInvoicePaidReinstate` before the normal status write. A replay for the old canceled subscription, after the row already points at a different id, skips that write so it cannot stomp the new period. A refused reinstate also skips the write, so a wiped or grace-ended row is not marked active.

VPS: `start_vm` does not tolerate 404. Restart only when `vps_stopped_at` is set and the provider is Hostinger. A wiped workspace is refused. If the row is wiped after `subscriptions.create`, cancel the new subscription (`prorate: false`, `invoice_now: false`). An already-reinstated row does not send a second owner email. Owner mail template is `payment-received` (same `email_log` source and labels as above). Ops mail is `ops-payment-reinstated`. Audit action is `retry_payment_reinstate` on confirm only, not on the preview GET.
