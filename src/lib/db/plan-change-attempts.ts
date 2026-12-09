/**
 * Ledger for paid plan changes that have not committed yet (cutover guard).
 *
 * Backed by `plan_change_attempts` (migration 20261209003648). One row per
 * fresh Stripe subscription minted by a change-plan or resubscribe checkout.
 * The webhook inserts the row as `pending` before touching hardware, and
 * marks it `committed` as soon as the new subscriptions row exists. A row
 * that never commits is rolled back by `plan-change-rollback.ts`, inline on
 * a failed deploy or from the provisioning watchdog once the run that owned
 * it is past its 30-minute route budget.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type PlanChangeFlow = "changePlan" | "resubscribe";

export type PlanChangeAttemptStatus =
  | "pending"
  | "committed"
  | "aborted"
  | "rolling_back"
  | "rolled_back";

export type PlanChangeAttemptRow = {
  stripe_subscription_id: string;
  business_id: string;
  flow: PlanChangeFlow;
  old_vm_id: string | null;
  old_vps_size: string | null;
  old_business_status: string | null;
  customer_profile_id: string | null;
  lifetime_bumped: boolean;
  lifetime_rolled_back: boolean;
  status: PlanChangeAttemptStatus;
  detail: Record<string, unknown>;
  started_at: string;
  updated_at: string;
};

export type BeginPlanChangeAttemptInput = {
  stripeSubscriptionId: string;
  businessId: string;
  flow: PlanChangeFlow;
  oldVmId: string | null;
  oldVpsSize: string | null;
  oldBusinessStatus: string | null;
};

const COLUMNS =
  "stripe_subscription_id, business_id, flow, old_vm_id, old_vps_size, old_business_status, " +
  "customer_profile_id, lifetime_bumped, lifetime_rolled_back, status, detail, started_at, updated_at";

/**
 * Insert the `pending` row. Returns `{ started: true }` when this call
 * created it, or the row that was already there (a webhook re-delivery of
 * the same checkout), which the caller must not run a second time.
 */
export async function beginPlanChangeAttempt(
  input: BeginPlanChangeAttemptInput,
  client?: SupabaseClient
): Promise<{ started: true } | { started: false; existing: PlanChangeAttemptRow }> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("plan_change_attempts")
    .upsert(
      {
        stripe_subscription_id: input.stripeSubscriptionId,
        business_id: input.businessId,
        flow: input.flow,
        old_vm_id: input.oldVmId,
        old_vps_size: input.oldVpsSize,
        old_business_status: input.oldBusinessStatus,
        status: "pending"
      },
      { onConflict: "stripe_subscription_id", ignoreDuplicates: true }
    )
    .select("stripe_subscription_id");
  if (error) throw new Error(`beginPlanChangeAttempt: ${error.message}`);
  if (Array.isArray(data) && data.length > 0) return { started: true };
  const existing = await getPlanChangeAttempt(input.stripeSubscriptionId, db);
  if (!existing) {
    throw new Error(
      `beginPlanChangeAttempt: insert skipped but no row for ${input.stripeSubscriptionId}`
    );
  }
  return { started: false, existing };
}

async function getPlanChangeAttempt(
  stripeSubscriptionId: string,
  db: SupabaseClient
): Promise<PlanChangeAttemptRow | null> {
  const { data, error } = await db
    .from("plan_change_attempts")
    .select(COLUMNS)
    .eq("stripe_subscription_id", stripeSubscriptionId)
    .maybeSingle();
  if (error) throw new Error(`getPlanChangeAttempt: ${error.message}`);
  return (data as unknown as PlanChangeAttemptRow | null) ?? null;
}

/** Patch the row (status, lifetime flags, detail). */
export async function updatePlanChangeAttempt(
  stripeSubscriptionId: string,
  patch: Partial<
    Pick<
      PlanChangeAttemptRow,
      "status" | "customer_profile_id" | "lifetime_bumped" | "lifetime_rolled_back" | "detail"
    >
  >,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("plan_change_attempts")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("stripe_subscription_id", stripeSubscriptionId);
  if (error) throw new Error(`updatePlanChangeAttempt: ${error.message}`);
}

/**
 * Atomically move a row from one of `from` to `rolling_back`. Returns the
 * claimed row, or null when another caller already committed, aborted, or
 * claimed it. The status filter (plus, for the watchdog, the staleness
 * bound) in the WHERE is the lock.
 */
export async function claimPlanChangeRollback(
  stripeSubscriptionId: string,
  from: PlanChangeAttemptStatus[],
  staleBeforeIso?: string,
  client?: SupabaseClient
): Promise<PlanChangeAttemptRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const query = db
    .from("plan_change_attempts")
    .update({ status: "rolling_back", updated_at: new Date().toISOString() })
    .eq("stripe_subscription_id", stripeSubscriptionId)
    .in("status", from);
  // The claim bumps updated_at, so with a staleness bound a second caller
  // (an overlapping watchdog tick) can never claim the row the first one
  // is still rolling back.
  const bounded = staleBeforeIso ? query.lt("updated_at", staleBeforeIso) : query;
  const { data, error } = await bounded.select(COLUMNS).maybeSingle();
  if (error) throw new Error(`claimPlanChangeRollback: ${error.message}`);
  return (data as unknown as PlanChangeAttemptRow | null) ?? null;
}

/**
 * Rows the watchdog should roll back: `pending` or a stalled
 * `rolling_back` whose last write is older than `cutoffIso`.
 */
export async function listStalePlanChangeAttempts(
  cutoffIso: string,
  client?: SupabaseClient
): Promise<PlanChangeAttemptRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("plan_change_attempts")
    .select(COLUMNS)
    .in("status", ["pending", "rolling_back"])
    .lt("updated_at", cutoffIso)
    .order("updated_at", { ascending: true })
    .limit(10);
  if (error) throw new Error(`listStalePlanChangeAttempts: ${error.message}`);
  return (data as unknown as PlanChangeAttemptRow[] | null) ?? [];
}
