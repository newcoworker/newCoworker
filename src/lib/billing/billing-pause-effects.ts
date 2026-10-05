/**
 * Side effects of a billing pause, beyond the membership's own
 * `pause_collection`.
 *
 * Brian, 2026-10-05: a pause freezes everything. The membership invoice is
 * already voided. This module does the two things that used to keep moving:
 *
 *  - Bundled membership packs (and priority-support coverage, when the
 *    tenant has that add-on) stop aging. `freeze_billing_pause_entitlements`
 *    holds them; `thaw_billing_pause_entitlements` gives the paused time
 *    back on resume. One-time purchased packs are not frozen.
 *  - Priority support is a second Stripe subscription. It gets the same
 *    `pause_collection` as the membership, and resume clears it. Without
 *    that, the add-on keeps charging $400/month through the pause.
 *
 * Auto-reload is intentionally not touched. The 2026-08-28 decision stands:
 * that charge is the tenant's own top-up instruction.
 *
 * Callers pass the pause state they are about to mirror. Entering a pause
 * freezes; leaving thaws; staying paused (a webhook redelivery, or a change
 * to the auto-resume date) re-syncs the add-on and does not freeze again.
 * A pause that was already on the row before `billing_paused_at` existed
 * (no stamp) is treated as entering, so the first observation after this
 * shipped still freezes whatever grants are still live.
 */

import type Stripe from "stripe";
import {
  pauseStateFromStripeSubscription,
  type BillingPauseState,
  type PauseCollectionParams,
  type ResumeCollectionParams
} from "@/lib/billing/admin-billing-controls";
import { getLivePrioritySupportSubscription } from "@/lib/db/priority-support";
import { getStripe } from "@/lib/stripe/client";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

export type PauseCollectionUpdate = PauseCollectionParams | ResumeCollectionParams;

type PauseRpcClient = {
  rpc: (
    name: string,
    args: Record<string, string>
  ) => Promise<{ error: { message: string } | null }>;
};

export type PauseEffectsDeps = {
  getLivePrioritySupport?: typeof getLivePrioritySupportSubscription;
  getStripe?: () => {
    subscriptions: {
      retrieve: (id: string) => Promise<Stripe.Subscription>;
      update: (id: string, params: PauseCollectionUpdate) => Promise<unknown>;
    };
  };
  createClient?: () => Promise<PauseRpcClient>;
};

/**
 * Stripe update body that puts an add-on on the same pause as the membership,
 * or clears it. Shared with the admin route's revert path.
 */
export function pauseCollectionParamsFromState(state: BillingPauseState): PauseCollectionUpdate {
  if (!state.billing_paused) return { pause_collection: null };
  const resumesMs = state.billing_pause_resumes_at
    ? Date.parse(state.billing_pause_resumes_at)
    : NaN;
  if (!Number.isFinite(resumesMs)) {
    return { pause_collection: { behavior: "void" } };
  }
  return {
    pause_collection: { behavior: "void", resumes_at: Math.floor(resumesMs / 1000) }
  };
}

/**
 * When the pause stamp on the row should be. Null once collection is running.
 * An in-progress pause keeps the original start so a later webhook does not
 * shrink the frozen interval.
 */
function billingPausedAtForTransition(input: {
  wasPaused: boolean;
  previousPausedAt: string | null;
  nowPaused: boolean;
  now: Date;
}): string | null {
  if (!input.nowPaused) return null;
  if (input.wasPaused && input.previousPausedAt) return input.previousPausedAt;
  return input.now.toISOString();
}

function resumeUnixSeconds(iso: string | null): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / 1000);
}

/** True when the add-on's Stripe pause already matches the membership. */
function addonPauseAlreadyMatches(
  stripeSub: unknown,
  membership: BillingPauseState
): boolean {
  const actual = pauseStateFromStripeSubscription(stripeSub);
  if (actual.billing_paused !== membership.billing_paused) return false;
  return (
    resumeUnixSeconds(actual.billing_pause_resumes_at) ===
    resumeUnixSeconds(membership.billing_pause_resumes_at)
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function callPauseRpc(
  name: "freeze_billing_pause_entitlements" | "thaw_billing_pause_entitlements",
  args: Record<string, string>,
  deps: PauseEffectsDeps
): Promise<void> {
  const createClient =
    deps.createClient ??
    (createSupabaseServiceClient as unknown as () => Promise<PauseRpcClient>);
  const db = await createClient();
  const { error } = await db.rpc(name, args);
  if (error) throw new Error(`${name}: ${error.message}`);
}

/**
 * Make the priority-support subscription's collection match the membership.
 * No live add-on is a no-op. A Stripe read or write failure throws so the
 * caller can retry (the webhook) or revert the membership (the admin route):
 * leaving the add-on charging is the bug this exists to close.
 */
export async function syncAddonPauseWithMembership(
  params: { businessId: string; membership: BillingPauseState },
  deps: PauseEffectsDeps = {}
): Promise<void> {
  const getLive = deps.getLivePrioritySupport ?? getLivePrioritySupportSubscription;
  const live = await getLive(params.businessId);
  if (!live?.stripe_subscription_id) return;

  const stripe = (deps.getStripe ?? getStripe)();
  let current: Stripe.Subscription;
  try {
    current = await stripe.subscriptions.retrieve(live.stripe_subscription_id);
  } catch (err) {
    throw new Error(
      `billing pause: could not read priority support subscription: ${errorMessage(err)}`
    );
  }
  if (addonPauseAlreadyMatches(current, params.membership)) return;

  try {
    await stripe.subscriptions.update(
      live.stripe_subscription_id,
      pauseCollectionParamsFromState(params.membership)
    );
  } catch (err) {
    throw new Error(
      `billing pause: could not update priority support subscription: ${errorMessage(err)}`
    );
  }
}

export type ApplyBillingPauseEffectsParams = {
  businessId: string;
  wasPaused: boolean;
  previousPausedAt: string | null;
  next: BillingPauseState;
  now: Date;
};

/**
 * Freeze or thaw entitlements and sync the add-on, for one pause transition.
 * Returns the `billing_paused_at` the caller should write with the mirror.
 */
export async function applyBillingPauseEffects(
  params: ApplyBillingPauseEffectsParams,
  deps: PauseEffectsDeps = {}
): Promise<{ billing_paused_at: string | null }> {
  const nowPaused = params.next.billing_paused;
  const billingPausedAt = billingPausedAtForTransition({
    wasPaused: params.wasPaused,
    previousPausedAt: params.previousPausedAt,
    nowPaused,
    now: params.now
  });
  // A pause with no start stamp has not been frozen yet (rows paused before
  // this column existed, or a crash between the Stripe write and the stamp).
  const stamped = params.wasPaused && params.previousPausedAt != null;
  const entering = nowPaused && !stamped;
  const leaving = !nowPaused && params.wasPaused;

  if (entering || leaving || stamped) {
    await syncAddonPauseWithMembership(
      { businessId: params.businessId, membership: params.next },
      deps
    );
  }

  if (entering) {
    // entering means nowPaused, and billingPausedAtForTransition always
    // stamps an instant in that case.
    await callPauseRpc(
      "freeze_billing_pause_entitlements",
      {
        p_business_id: params.businessId,
        p_paused_at: billingPausedAt as string
      },
      deps
    );
  } else if (leaving) {
    const pausedAt = params.previousPausedAt ?? params.now.toISOString();
    await callPauseRpc(
      "thaw_billing_pause_entitlements",
      {
        p_business_id: params.businessId,
        p_paused_at: pausedAt,
        p_resumed_at: params.now.toISOString()
      },
      deps
    );
  }

  return { billing_paused_at: billingPausedAt };
}

/**
 * The membership is going away (cancel, plan change, resubscribe) while a
 * pause was in effect. Thaw and unpause the add-on. A tenant who was not
 * paused is untouched, so callers can invoke this unconditionally.
 */
export async function releaseBillingPauseIfHeld(
  wasPaused: boolean,
  params: { businessId: string; pausedAt: string | null; now: Date },
  deps: PauseEffectsDeps = {}
): Promise<void> {
  if (!wasPaused) return;
  await applyBillingPauseEffects(
    {
      businessId: params.businessId,
      wasPaused: true,
      previousPausedAt: params.pausedAt,
      next: { billing_paused: false, billing_pause_resumes_at: null },
      now: params.now
    },
    deps
  );
}
