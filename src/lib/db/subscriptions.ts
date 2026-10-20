import { createSupabaseServiceClient } from "@/lib/supabase/server";
import type { BillingPeriod } from "@/lib/plans/tier";
import type { MembershipPackAddonsRow } from "@/lib/billing/membership-pack-addons";
import { stripeSubscriptionPeriodSeconds } from "../../../supabase/functions/_shared/stripe_voice_period";

export type { BillingPeriod };

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type CancelReason =
  | "user_refund"
  | "user_period_end"
  | "payment_failed"
  | "admin_force"
  | "upgrade_switch"
  | "stripe_external";

export type SubscriptionRow = {
  id: string;
  business_id: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  tier: "starter" | "standard" | "enterprise";
  /**
   * DB status enum. App code never writes `past_due`. A retryable decline
   * leaves the row active while Stripe retries. A terminal failure flips
   * the row to `canceled` with `grace_ends_at` set. `past_due` stays in
   * the type for historical rows.
   */
  status: "active" | "past_due" | "canceled" | "pending";
  billing_period: BillingPeriod | null;
  renewal_at: string | null;
  commitment_months: number | null;
  /** Stripe subscription.current_period_start (UTC), for voice ledger §4 */
  stripe_current_period_start: string | null;
  stripe_current_period_end: string | null;
  stripe_subscription_cached_at: string | null;
  /**
   * Read cache of the Stripe subscription's addonVoice/addonSms/addonChat
   * metadata (§20260822034834). Stripe stays authoritative; this exists so the
   * dashboard can render the packs a tenant already carries without a Stripe
   * call on every billing-page load.
   */
  membership_pack_addons: MembershipPackAddonsRow | null;
  /** Lifecycle bookkeeping (§20260501000000_subscription_lifecycle) */
  customer_profile_id: string | null;
  canceled_at: string | null;
  cancel_reason: CancelReason | null;
  /** Data-retention deadline. canceled_in_grace ≡ canceled + grace_ends_at>now + wiped_at null. */
  grace_ends_at: string | null;
  wiped_at: string | null;
  vps_stopped_at: string | null;
  /** Hostinger billing subscription id, used to DELETE /api/billing/v1/subscriptions/{id}. */
  hostinger_billing_subscription_id: string | null;
  cancel_at_period_end: boolean;
  stripe_refund_id: string | null;
  refund_amount_cents: number | null;
  /**
   * Term contracts only (§20260713000000_contract_auto_renew). false = roll
   * to month-to-month at the renewal price at term end (commitment schedule
   * in place); true = the Stripe subscription renews for another full term at
   * the contract price (schedule released). Toggled via /api/billing/auto-renew.
   */
  contract_auto_renew: boolean;
  /**
   * Mirror of Stripe's `pause_collection` (§20260821200258_admin_billing_pause).
   * true = an operator comped this tenant: Stripe voids the invoices it
   * generates, and the subscription status stays `active` so service keeps
   * running. Written by /api/admin/billing-pause and by the
   * customer.subscription.updated webhook, both from the Stripe response.
   *
   * Since 2026-10-05 a pause also freezes bundled pack expiry and
   * priority-support coverage, and pauses the priority-support subscription.
   * See src/lib/billing/billing-pause-effects.ts.
   */
  billing_paused: boolean;
  /** Mirror of `pause_collection.resumes_at`; null = paused until resumed. */
  billing_pause_resumes_at: string | null;
  /**
   * When the current pause began (§20261005160853). Null while collection is
   * running. Thaw adds this interval back onto frozen entitlements.
   */
  billing_paused_at: string | null;
  /**
   * Mirror of the Stripe discount attached to this LIVE subscription
   * (§20260826042127_admin_membership_discount), applied by an operator on
   * /admin/[businessId] through /api/admin/membership-discount. Distinct from
   * `promotions`, which prices a promo code at signup and never touches a
   * subscription that is already being billed.
   *
   * Every column is written FROM a Stripe response: the route writes them from
   * its expanded subscription, and the customer.subscription.updated webhook
   * clears them when Stripe reports no discount. Null coupon id = none live.
   * The declared shape is `MembershipDiscountState` in
   * src/lib/billing/membership-discount.ts, which is what produces these.
   */
  discount_coupon_id: string | null;
  /** Coupon `name`: the operator's reason, shown on the customer's invoice. */
  discount_name: string | null;
  discount_percent_off: number | null;
  discount_amount_off_cents: number | null;
  discount_duration: "once" | "repeating" | "forever" | null;
  discount_duration_in_months: number | null;
  /** Stripe discount.start. The discount lands on the NEXT invoice. */
  discount_started_at: string | null;
  /** Stripe discount.end; null for `once` and `forever`, per Stripe. */
  discount_ends_at: string | null;
  /**
   * When the first-month month-to-month intro nudge email was claimed/sent
   * (§ monthly_intro_nudge migration). Null until the daily sweep stamps it.
   */
  monthly_intro_nudge_sent_at: string | null;
  /**
   * The concrete end of the intro-priced first cycle, stamped ONLY by the
   * admin billing-date comp (the lever that re-anchors period_start and
   * breaks the derived isFirstBillingCycle signal). Null everywhere else;
   * the nudge gate accepts either signal. Audit M3.
   */
  monthly_intro_ends_at: string | null;
  /**
   * When the pre-term contract rollover nudge email was claimed/sent
   * for the current prepaid term (§ contract_term_nudge migration). Null
   * until the daily sweep stamps it, and set back to null when a new
   * 12/24-month term starts on this row so the next term can be warned.
   */
  contract_term_nudge_sent_at: string | null;
  created_at: string;
};

/** Map Stripe Subscription billing period fields into our cache columns (voice §4.2). */
export function subscriptionPeriodCacheFromStripe(sub: {
  current_period_start: number;
  current_period_end: number;
}): Pick<
  SubscriptionRow,
  "stripe_current_period_start" | "stripe_current_period_end" | "stripe_subscription_cached_at"
> {
  return {
    stripe_current_period_start: new Date(sub.current_period_start * 1000).toISOString(),
    stripe_current_period_end: new Date(sub.current_period_end * 1000).toISOString(),
    stripe_subscription_cached_at: new Date().toISOString()
  };
}

export type SubscriptionPeriodStripeCache = ReturnType<typeof subscriptionPeriodCacheFromStripe>;

/**
 * Stripe SDK typings omit period fields on some Subscription shapes; narrow at runtime.
 *
 * The shape rule itself (top-level fields on the legacy API, per-item fields on
 * `2025-03-31.basil` and later) lives in ONE place,
 * `stripeSubscriptionPeriodSeconds` in
 * `supabase/functions/_shared/stripe_voice_period.ts`, which the voice Edge
 * reader also uses. Keeping a second copy here is what let the Edge reader sit
 * on the dead top-level-only shape for a month while this one was correct.
 *
 * Returns `{}` when neither shape yields two finite integer seconds. Idempotent
 * and call-safe for unknown inputs.
 */
export function stripeSubscriptionPeriodCache(
  sub: unknown
): SubscriptionPeriodStripeCache | Record<string, never> {
  const period = stripeSubscriptionPeriodSeconds(sub);
  if (!period) {
    return {};
  }
  return subscriptionPeriodCacheFromStripe({
    current_period_start: period.start,
    current_period_end: period.end
  });
}

export async function createSubscription(
  data: {
    id: string;
    business_id: string;
    stripe_customer_id: string | null;
    stripe_subscription_id: string | null;
    tier: "starter" | "standard" | "enterprise";
    status: "active" | "past_due" | "canceled" | "pending";
    billing_period?: BillingPeriod | null;
    renewal_at?: string | null;
    commitment_months?: number | null;
    stripe_current_period_start?: string | null;
    stripe_current_period_end?: string | null;
    stripe_subscription_cached_at?: string | null;
    customer_profile_id?: string | null;
    hostinger_billing_subscription_id?: string | null;
  },
  client?: SupabaseClient
): Promise<SubscriptionRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const {
    stripe_current_period_start = null,
    stripe_current_period_end = null,
    stripe_subscription_cached_at = null,
    customer_profile_id = null,
    hostinger_billing_subscription_id = null,
    ...rest
  } = data;
  const { data: row, error } = await db
    .from("subscriptions")
    .insert({
      ...rest,
      stripe_current_period_start,
      stripe_current_period_end,
      stripe_subscription_cached_at,
      customer_profile_id,
      hostinger_billing_subscription_id
    })
    .select()
    .single();

  if (error) throw new Error(`createSubscription: ${error.message}`);
  return row as SubscriptionRow;
}

export async function getSubscription(
  businessId: string,
  client?: SupabaseClient
): Promise<SubscriptionRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("subscriptions")
    .select()
    .eq("business_id", businessId)
    .order("created_at", { ascending: false })
    .limit(1)
    .single();

  if (error) return null;
  return data as SubscriptionRow;
}

/**
 * Live (active / past_due) subscription for a business, newest first.
 *
 * Distinct from {@link getSubscription}, which is newest-row-wins across
 * every status: an abandoned `pending` checkout created after the paid
 * row would shadow it there. Callers that stamp Hostinger billing or
 * cancel leftover carts must look at the live row.
 */
async function getLiveSubscription(
  businessId: string,
  client?: SupabaseClient
): Promise<SubscriptionRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("subscriptions")
    .select()
    .eq("business_id", businessId)
    .in("status", ["active", "past_due"])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) return null;
  return (data as SubscriptionRow | null) ?? null;
}

/**
 * Write `hostingerBillingSubscriptionId` onto the live subscription row.
 *
 * Returns false when there is nothing to write: a null id (never wipe a
 * known link), no live row, the live row already matches, or `onlyIfMissing`
 * and the live row already has a different id (partial cutover: do not
 * clobber). Throws on a write error.
 */
export async function persistHostingerBillingIdOnLiveSubscription(
  businessId: string,
  hostingerBillingSubscriptionId: string | null | undefined,
  options?: { onlyIfMissing?: boolean; client?: SupabaseClient }
): Promise<boolean> {
  if (!hostingerBillingSubscriptionId) return false;
  const client = options?.client;
  const live = await getLiveSubscription(businessId, client);
  if (!live) return false;
  if (live.hostinger_billing_subscription_id === hostingerBillingSubscriptionId) {
    return false;
  }
  if (options?.onlyIfMissing && live.hostinger_billing_subscription_id) {
    return false;
  }
  await updateSubscription(
    live.id,
    { hostinger_billing_subscription_id: hostingerBillingSubscriptionId },
    client
  );
  return true;
}

/**
 * Close unpaid `pending` carts on a business that already has a live
 * subscription. KIN's Aug 21 abandoned checkout sat next to the Aug 24
 * paid row and made fleet audits print the tenant twice.
 *
 * Uses {@link cancelSubscriptionIfStripeless} so a checkout webhook that
 * attaches a Stripe id between our read and write cannot be cancelled.
 * Returns how many rows flipped.
 */
export async function cancelUnpaidPendingSiblings(
  businessId: string,
  client?: SupabaseClient
): Promise<number> {
  const live = await getLiveSubscription(businessId, client);
  if (!live) return 0;
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("subscriptions")
    .select("id")
    .eq("business_id", businessId)
    .eq("status", "pending")
    .is("stripe_subscription_id", null);
  if (error) throw new Error(`cancelUnpaidPendingSiblings: ${error.message}`);
  let canceled = 0;
  for (const row of (data ?? []) as Array<{ id: string }>) {
    if (row.id === live.id) continue;
    if (await cancelSubscriptionIfStripeless(row.id, client)) canceled += 1;
  }
  return canceled;
}

export async function getSubscriptionById(
  id: string,
  client?: SupabaseClient
): Promise<SubscriptionRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.from("subscriptions").select().eq("id", id).maybeSingle();
  if (error) throw new Error(`getSubscriptionById: ${error.message}`);
  return (data as SubscriptionRow | null) ?? null;
}

export async function getSubscriptionByStripeSubscriptionId(
  stripeSubscriptionId: string,
  client?: SupabaseClient
): Promise<SubscriptionRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("subscriptions")
    .select()
    .eq("stripe_subscription_id", stripeSubscriptionId)
    .order("created_at", { ascending: false })
    .limit(1)
    .single();

  if (error) return null;
  return data as SubscriptionRow;
}

export async function listSubscriptionsByBusinessIds(
  businessIds: string[],
  client?: SupabaseClient
): Promise<Map<string, SubscriptionRow>> {
  if (businessIds.length === 0) return new Map();
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("subscriptions")
    .select()
    .in("business_id", businessIds)
    .order("created_at", { ascending: false });

  if (error) throw new Error(`listSubscriptionsByBusinessIds: ${error.message}`);

  const map = new Map<string, SubscriptionRow>();
  for (const row of (data ?? []) as SubscriptionRow[]) {
    if (!map.has(row.business_id)) {
      map.set(row.business_id, row);
    }
  }
  return map;
}

const SUBSCRIPTION_TIER_PAGE = 1000;

function isSubscriptionTier(value: unknown): value is SubscriptionRow["tier"] {
  return value === "starter" || value === "standard" || value === "enterprise";
}

/**
 * Every subscription tier per business, including canceled rows.
 *
 * `listSubscriptionsByBusinessIds` keeps only the newest row. Hardware
 * purchase sizing needs the older plans too: a kvm2 pin on a Starter is the
 * Standard default when a Standard row exists, and the current plan's
 * default otherwise. Pages past the 1000-row response cap so a full history
 * cannot be silently truncated into the wrong size. Ordered oldest first:
 * a null pin was never replaced, so the first tier is the plan the live
 * box was built as.
 */
export async function listSubscriptionTiersByBusinessIds(
  businessIds: string[],
  client?: SupabaseClient,
  pageSize: number = SUBSCRIPTION_TIER_PAGE
): Promise<Map<string, SubscriptionRow["tier"][]>> {
  const map = new Map<string, Set<SubscriptionRow["tier"]>>();
  if (businessIds.length === 0) return new Map();
  const db = client ?? (await createSupabaseServiceClient());
  const size = pageSize > 0 ? pageSize : SUBSCRIPTION_TIER_PAGE;
  let from = 0;
  for (;;) {
    const { data, error } = await db
      .from("subscriptions")
      .select("business_id, tier")
      .in("business_id", businessIds)
      .order("created_at", { ascending: true })
      .range(from, from + size - 1);
    if (error) throw new Error(`listSubscriptionTiersByBusinessIds: ${error.message}`);
    const rows = (data ?? []) as Array<{ business_id: string; tier: unknown }>;
    for (const row of rows) {
      if (!isSubscriptionTier(row.tier)) continue;
      const have = map.get(row.business_id) ?? new Set<SubscriptionRow["tier"]>();
      have.add(row.tier);
      map.set(row.business_id, have);
    }
    if (rows.length < size) break;
    from += size;
  }
  const out = new Map<string, SubscriptionRow["tier"][]>();
  for (const [id, tiers] of map) out.set(id, [...tiers]);
  return out;
}

/** Subscription tiers for one business. Empty when they have no rows. */
export async function listSubscriptionTiersForBusiness(
  businessId: string,
  client?: SupabaseClient
): Promise<SubscriptionRow["tier"][]> {
  const map = await listSubscriptionTiersByBusinessIds([businessId], client);
  return map.get(businessId) ?? [];
}

/**
 * EVERY subscription row across all businesses, newest first, history
 * included (older canceled rows under a resubscribe, wiped rows). Powers the
 * admin revenue analytics, which needs cancels for churn, not just the
 * newest-per-business row that {@link listSubscriptionsByBusinessIds} keeps.
 */
export async function listAllSubscriptions(
  client?: SupabaseClient
): Promise<SubscriptionRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("subscriptions")
    .select()
    .order("created_at", { ascending: false });
  if (error) throw new Error(`listAllSubscriptions: ${error.message}`);
  return (data ?? []) as SubscriptionRow[];
}

export type LiveSubscriptionBusinessIds = {
  /** Live (active/past_due) subscription BACKED BY A STRIPE PAYMENT. */
  stripeBacked: Set<string>;
  /**
   * Live subscription with NO Stripe linkage, admin-created enterprise
   * rows, internal pilots, skip-payment accounts. Nobody is being charged.
   */
  stripeless: Set<string>;
  /**
   * Live subscription that has already scheduled cancel-at-period-end.
   * Lifecycle disables Hostinger auto-renewal on purpose for these; the
   * billing-posture cron must NOT auto-heal them back on.
   */
  cancelAtPeriodEnd: Set<string>;
};

/**
 * Which of `businessIds` have ANY subscription in a live billing state
 * (`active` / `past_due`), regardless of row age, split by whether a real
 * Stripe payment backs it. Deliberately NOT newest-row-wins like
 * {@link listSubscriptionsByBusinessIds}: a newer `pending` row (resubscribe
 * checkout in flight) must not shadow an older `active` one when the caller
 * is deciding whether a tenant is paying.
 *
 * The Stripe split exists for the VPS billing-posture cron: only a tenant
 * with a REAL payment relationship justifies auto-spending platform money
 * (re-enabling Hostinger renewal). A Stripe-less active row, the Residency
 * Pilot's internal subscription, admin-created enterprise accounts, must
 * never trigger an automatic billing change; those are surfaced report-only.
 * A business with both kinds of rows counts as stripeBacked.
 *
 * `cancelAtPeriodEnd` is the set of businesses whose live row already has
 * `cancel_at_period_end = true`, still "live" for Stripe, but Hostinger
 * renewal was deliberately disabled and must not be healed.
 */
export async function listBusinessIdsWithLiveSubscription(
  businessIds: string[],
  client?: SupabaseClient
): Promise<LiveSubscriptionBusinessIds> {
  if (businessIds.length === 0) {
    return {
      stripeBacked: new Set(),
      stripeless: new Set(),
      cancelAtPeriodEnd: new Set()
    };
  }
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("subscriptions")
    .select("business_id, stripe_subscription_id, cancel_at_period_end")
    .in("business_id", businessIds)
    .in("status", ["active", "past_due"]);

  if (error) throw new Error(`listBusinessIdsWithLiveSubscription: ${error.message}`);
  const rows = (data ?? []) as Array<{
    business_id: string;
    stripe_subscription_id: string | null;
    cancel_at_period_end: boolean | null;
  }>;
  const stripeBacked = new Set(
    rows.filter((r) => r.stripe_subscription_id !== null).map((r) => r.business_id)
  );
  const stripeless = new Set(
    rows
      .filter((r) => r.stripe_subscription_id === null && !stripeBacked.has(r.business_id))
      .map((r) => r.business_id)
  );
  const cancelAtPeriodEnd = new Set(
    rows.filter((r) => r.cancel_at_period_end === true).map((r) => r.business_id)
  );
  return { stripeBacked, stripeless, cancelAtPeriodEnd };
}

/**
 * Which of `businessIds` have ANY subscription row that is Stripe-linked and
 * not canceled, i.e. Stripe either IS billing (active/past_due) or MAY
 * start billing any second (a paid checkout's `pending` row whose webhook
 * is still activating). Any-row semantics like
 * {@link listBusinessIdsWithLiveSubscription}, but deliberately wider: this
 * is the "would deleting this account orphan Stripe billing?" predicate,
 * shared by the release-to-pool guard and the adopt-time cascade's
 * delete guard.
 */
export async function listBusinessIdsWithStripeLinkedSubscription(
  businessIds: string[],
  client?: SupabaseClient
): Promise<Set<string>> {
  if (businessIds.length === 0) return new Set();
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("subscriptions")
    .select("business_id")
    .in("business_id", businessIds)
    .not("stripe_subscription_id", "is", null)
    .neq("status", "canceled");

  if (error) throw new Error(`listBusinessIdsWithStripeLinkedSubscription: ${error.message}`);
  return new Set(((data ?? []) as Array<{ business_id: string }>).map((r) => r.business_id));
}

/**
 * Compare-and-swap cancel for the admin release-to-pool flow: flip the row
 * to `canceled` ONLY IF it is still Stripe-less at write time. A checkout
 * webhook can attach a `stripe_subscription_id` to this very row between
 * the caller's guard read and this write, blindly cancelling then would
 * mask the linkage from the adopt-time delete guard (which ignores
 * canceled rows) and let the cascade delete an account Stripe is billing.
 * Returns true when the row was cancelled, false when the CAS lost (row
 * became Stripe-linked, or was already cancelled by a concurrent writer).
 *
 * `grace_ends_at` is cleared so the grace sweep never wipes the account,
 * deletion stays with the adopt-time cascade.
 */
export async function cancelSubscriptionIfStripeless(
  id: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("subscriptions")
    .update({
      status: "canceled",
      canceled_at: new Date().toISOString(),
      cancel_reason: "admin_force",
      grace_ends_at: null
    })
    .eq("id", id)
    .is("stripe_subscription_id", null)
    .neq("status", "canceled")
    .select("id");
  if (error) throw new Error(`cancelSubscriptionIfStripeless: ${error.message}`);
  return ((data ?? []) as Array<{ id: string }>).length > 0;
}

export async function updateSubscription(
  id: string,
  update: Partial<
    Pick<
      SubscriptionRow,
      | "status"
      | "stripe_subscription_id"
      | "stripe_customer_id"
      | "stripe_current_period_start"
      | "stripe_current_period_end"
      | "stripe_subscription_cached_at"
      | "customer_profile_id"
      | "membership_pack_addons"
      | "canceled_at"
      | "cancel_reason"
      | "grace_ends_at"
      | "wiped_at"
      | "vps_stopped_at"
      | "hostinger_billing_subscription_id"
      | "cancel_at_period_end"
      | "stripe_refund_id"
      | "refund_amount_cents"
      | "tier"
      | "billing_period"
      | "renewal_at"
      | "commitment_months"
      | "contract_auto_renew"
      | "billing_paused"
      | "billing_pause_resumes_at"
      | "billing_paused_at"
      | "monthly_intro_ends_at"
      | "contract_term_nudge_sent_at"
      | "discount_coupon_id"
      | "discount_name"
      | "discount_percent_off"
      | "discount_amount_off_cents"
      | "discount_duration"
      | "discount_duration_in_months"
      | "discount_started_at"
      | "discount_ends_at"
    >
  >,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db.from("subscriptions").update(update).eq("id", id);
  if (error) throw new Error(`updateSubscription: ${error.message}`);
}

/**
 * Conditional update: applies `update` ONLY if the row still has
 * `wiped_at IS NULL`. Returns the updated row when the predicate
 * matched, or `null` when the row was wiped between caller's read and
 * this write (i.e. an interleaved grace-sweep finalized the prior
 * lifetime).
 *
 * Used by `runResubscribeFromCheckout` to avoid silently resurrecting
 * a row whose data backup has already been deleted by the grace-sweep.
 * Without this guard the orchestrator's final
 * `updateSubscription({status:"active", wiped_at:null, ...})` would
 * overwrite the wipe stamp and leave us with a row that claims active
 * service on a fresh VPS that has none of the customer's data.
 */
/**
 * Conditional canceled-write for a payment-failure teardown.
 *
 * Matches only while the row is still the payment_failed cancel of
 * `stripeSubscriptionId`. A reinstate that cleared the reason or stored
 * a new Stripe subscription id updates zero rows, so the in-flight
 * cancel cannot mark that restore canceled.
 */
export async function updateSubscriptionIfPaymentFailedCancel(
  id: string,
  stripeSubscriptionId: string,
  update: Parameters<typeof updateSubscription>[1],
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("subscriptions")
    .update(update)
    .eq("id", id)
    .eq("cancel_reason", "payment_failed")
    .eq("stripe_subscription_id", stripeSubscriptionId)
    .select("id");
  if (error) throw new Error(`updateSubscriptionIfPaymentFailedCancel: ${error.message}`);
  return ((data ?? []) as Array<{ id: string }>).length > 0;
}

export async function updateSubscriptionIfNotWiped(
  id: string,
  update: Parameters<typeof updateSubscription>[1],
  client?: SupabaseClient
): Promise<SubscriptionRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("subscriptions")
    .update(update)
    .eq("id", id)
    .is("wiped_at", null)
    .select();
  if (error) throw new Error(`updateSubscriptionIfNotWiped: ${error.message}`);
  const rows = (data ?? []) as SubscriptionRow[];
  return rows[0] ?? null;
}

/**
 * Returns true if the subscription is in the data-retention grace window:
 * canceled, a grace deadline is set in the future, and the wipe hasn't run.
 * Keeps lifecycle callers from duplicating this predicate.
 */
export function isCanceledInGrace(
  row: Pick<SubscriptionRow, "status" | "grace_ends_at" | "wiped_at">,
  now: Date = new Date()
): boolean {
  if (row.status !== "canceled") return false;
  if (row.wiped_at !== null) return false;
  if (!row.grace_ends_at) return false;
  return new Date(row.grace_ends_at).getTime() > now.getTime();
}

/**
 * A Stripe billing period at most this long is a MONTHLY cycle (rollover
 * phase), not a prepaid 12/24-month term. 32 days > any calendar month.
 */
const MONTHLY_PERIOD_MAX_MS = 32 * 24 * 60 * 60 * 1000;

/**
 * True when a term (12/24-month) subscription has finished its commitment
 * and is in the month-to-month rollover phase. This is when the billing page
 * offers "Start a new contract" at the contract rate, and when
 * /api/billing/change-plan allows a same-plan re-contract. Monthly plans
 * have no commitment and never qualify.
 *
 * Two signals are BOTH required:
 * - `renewal_at` (stamped at checkout as start + commitment months) has
 *   passed, the original term is over; and
 * - the cached Stripe billing period is monthly-length, with auto-renew ON
 *   the subscription renews for another FULL prepaid term (12/24-month
 *   period) but `renewal_at` is never advanced, so a past `renewal_at`
 *   alone cannot distinguish "rolling month-to-month" from "inside a
 *   renewed contract". Missing/unparseable period bounds fail toward
 *   "still committed" (no cap exemption, no re-contract CTA).
 */
export function isCommitmentElapsed(
  row: Pick<
    SubscriptionRow,
    "billing_period" | "renewal_at" | "stripe_current_period_start" | "stripe_current_period_end"
  >,
  now: Date = new Date()
): boolean {
  if (!row.billing_period || row.billing_period === "monthly") return false;
  if (!row.renewal_at) return false;
  const at = new Date(row.renewal_at).getTime();
  if (!Number.isFinite(at) || at > now.getTime()) return false;
  if (!row.stripe_current_period_start || !row.stripe_current_period_end) return false;
  const periodStart = new Date(row.stripe_current_period_start).getTime();
  const periodEnd = new Date(row.stripe_current_period_end).getTime();
  if (!Number.isFinite(periodStart) || !Number.isFinite(periodEnd)) return false;
  return periodEnd - periodStart <= MONTHLY_PERIOD_MAX_MS;
}

/**
 * True when `row` represents live (or plausibly-live) paid service that a
 * fresh onboarding checkout must NOT shadow with a new `pending` row:
 *
 * - `active`, live service; the Billing page (change-plan / reactivate) is
 *   the only legitimate way to alter it.
 * - canceled-in-grace, the customer can still reactivate the existing
 *   subscription with its data intact; a parallel new signup would fork it.
 * - any non-canceled row that already has a `stripe_subscription_id`, a paid
 *   checkout whose webhook processing may still be in flight.
 *
 * Deliberately NOT blocking: unpaid `pending` rows (abandoned checkouts must
 * stay retryable) and fully-canceled/wiped rows (a past customer may sign up
 * again from scratch).
 */
export function isCheckoutBlockingSubscription(
  row: Pick<SubscriptionRow, "status" | "grace_ends_at" | "wiped_at" | "stripe_subscription_id">,
  now: Date = new Date()
): boolean {
  if (row.status === "active") return true;
  if (isCanceledInGrace(row, now)) return true;
  return row.status !== "canceled" && row.stripe_subscription_id !== null;
}

/**
 * Finds a subscription row across `businessIds` that must block a NEW
 * onboarding checkout (see `isCheckoutBlockingSubscription`). Scans every
 * row, not just the latest per business, because an abandoned `pending`
 * row can sit on top of (and hide) an older `active` one, which is exactly
 * the shadowing incident this guard exists to prevent.
 *
 * Throws on a query error: this is a security gate, and failing open on a
 * transient DB blip would let a duplicate paid subscription through.
 */
export async function findCheckoutBlockingSubscription(
  businessIds: string[],
  now: Date = new Date(),
  client?: SupabaseClient
): Promise<SubscriptionRow | null> {
  if (businessIds.length === 0) return null;
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("subscriptions")
    .select()
    .in("business_id", businessIds)
    .order("created_at", { ascending: false });
  if (error) throw new Error(`findCheckoutBlockingSubscription: ${error.message}`);
  for (const row of (data ?? []) as SubscriptionRow[]) {
    if (isCheckoutBlockingSubscription(row, now)) return row;
  }
  return null;
}

/**
 * Lists subscriptions that are canceled, past their grace deadline, and have
 * not yet been wiped. Used by the daily subscription-grace-sweep cron.
 *
 * Ordered oldest-first so a misbehaving wipe for a single row cannot starve
 * even older rows on later runs.
 */
export async function listGraceExpiredSubscriptions(
  now: Date = new Date(),
  limit = 50,
  client?: SupabaseClient
): Promise<SubscriptionRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("subscriptions")
    .select()
    .eq("status", "canceled")
    .is("wiped_at", null)
    .not("grace_ends_at", "is", null)
    .lt("grace_ends_at", now.toISOString())
    .order("grace_ends_at", { ascending: true })
    .limit(limit);
  if (error) throw new Error(`listGraceExpiredSubscriptions: ${error.message}`);
  return (data ?? []) as SubscriptionRow[];
}
