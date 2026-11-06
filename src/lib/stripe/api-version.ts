/**
 * Stripe API version for every Stripe client in this repo.
 *
 * stripe-node 23.1 pins `2026-10-28.endive`. Keep this literal in lockstep
 * with that package: the SDK rejects any other `apiVersion`.
 * Endive versions after `2026-09-30.endive` are additive. The breaking
 * changes in that first Endive release (Checkout `payment_method_types`
 * removed, PayTo update fields removed) stay handled. This bump does not
 * add a new breaking change.
 */
export const STRIPE_API_VERSION = "2026-10-28.endive" as const;
