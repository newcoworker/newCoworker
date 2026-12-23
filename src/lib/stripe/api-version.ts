/**
 * Stripe API version for every Stripe client in this repo.
 *
 * stripe-node 23.4 pins `2026-12-16.endive`. Keep this literal in lockstep
 * with that package: the SDK rejects any other `apiVersion`.
 * Endive versions after `2026-09-30.endive` are additive. The breaking
 * changes in that first Endive release (Checkout `payment_method_types`
 * removed, PayTo update fields removed) stay handled. This bump does not
 * add a new breaking change: the 2026-12-16 release only marks PIX fields
 * required on Charge, PaymentAttemptRecord, and PaymentRecord
 * `payment_method_details.pix.bank_transaction_id` and on PaymentIntent
 * `next_action.pix_display_qr_code`, and this repo reads none of them
 * (card details only, through an untyped record).
 */
export const STRIPE_API_VERSION = "2026-12-16.endive" as const;
