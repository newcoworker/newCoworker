/**
 * Stripe API version for every Stripe client in this repo.
 *
 * stripe-node 23 pins `2026-09-30.endive`. Keep this literal in lockstep
 * with that package: the SDK rejects any other `apiVersion`.
 */
export const STRIPE_API_VERSION = "2026-09-30.endive" as const;
